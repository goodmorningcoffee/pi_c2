import assert from 'node:assert/strict';
import test from 'node:test';
import { busiest, explainFailure, lockProblem } from '../server/health.js';
import { looksLikePrompt, packRun, parseInfo, q, scrollAction, validSessionName } from '../server/shell.js';
import { Sessions } from '../server/sessions.js';
import { expandSubnet, localSubnets, parseArp, parsePtr, reverseQuery } from '../server/scan.js';

test('quoting survives quotes and shell characters', () => {
  assert.equal(q(`it's $HOME`), `'it'\\''s $HOME'`);
});

test('info output is parsed, including odd session names', () => {
  const info = parseInfo('host|mypi\nip|10.0.0.5 fd00::5 \nmac|b8:27:eb:00:00:01\nmac|junk\nmodel|Raspberry Pi 5\nreboot|1\ntmux|1\nsession|2|1|0\nsession|0|3|my|work\nsession|0|1|c2-run-ab\npane|claude|0\npane|sh|c2-run-ab\nrun|0|5|0|\nrun|c2-run-ab|7|1|' + packRun('Job', 'echo "a|b"') + '\nrun|c2-run-old|8|0|\n');
  assert.equal(info.hostname, 'mypi');
  assert.equal(info.rebootNeeded, true);
  assert.deepEqual(info.sessions.map((s) => [s.name, s.command]), [['0', 'claude'], ['my|work', ''], ['c2-run-ab', 'sh']]);
  assert.deepEqual([info.ips, info.macs], [['10.0.0.5', 'fd00::5'], ['b8:27:eb:00:00:01']]);
  assert.deepEqual(info.runs, [{ session: 'c2-run-ab', startedAt: 7000, dead: true, name: 'Job', command: 'echo "a|b"' }, { session: 'c2-run-old', startedAt: 8000, dead: false, name: 'Earlier run', command: '' }]);
});

test('subnets: private networks only, with sane sizes', () => {
  const hosts = expandSubnet('192.168.7.9/24');
  assert.equal(hosts.length, 254);
  assert.deepEqual([hosts[0], hosts.at(-1)], ['192.168.7.1', '192.168.7.254']);
  assert.equal(expandSubnet('10.0.0.0/30').length, 2);
  for (const bad of ['8.8.8.0/24', '10.0.0.0/8', '192.168.1.0', '192.168.300.0/24', 'x; rm']) assert.throws(() => expandSubnet(bad));
});

test('large local networks are narrowed to /24', () => {
  const nets = localSubnets({ lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1', cidr: '127.0.0.1/8' }], a: [{ family: 'IPv4', address: '10.1.2.3', cidr: '10.1.2.3/16' }], b: [{ family: 'IPv4', address: '203.0.113.5', cidr: '203.0.113.5/24' }] });
  assert.deepEqual(nets, ['10.1.2.3/24']);
});

test('ARP tables from macOS and Linux', () => {
  const mac = parseArp('? (192.168.1.5) at dc:a6:32:7:8:9 on en0 ifscope [ethernet]\n? (192.168.1.6) at (incomplete) on en0\n? (224.0.0.251) at 1:0:5e:0:0:fb on en0');
  assert.deepEqual([...mac], [['192.168.1.5', 'dc:a6:32:07:08:09']]);
  const linux = parseArp('IP address HW type Flags HW address Mask Device\n192.168.1.7 0x1 0x2 b8:27:eb:11:22:33 * eth0\n192.168.1.8 0x1 0x0 00:00:00:00:00:00 * eth0');
  assert.deepEqual([...linux], [['192.168.1.7', 'b8:27:eb:11:22:33']]);
});

test('mDNS answers: a real shape, and garbage', () => {
  const query = reverseQuery('192.168.1.5');
  const answer = Buffer.concat([query, Buffer.from([0xc0, 12, 0, 12, 0, 1, 0, 0, 0, 10, 0, 12, 4]), Buffer.from('mypi'), Buffer.from([5]), Buffer.from('local'), Buffer.from([0])]);
  answer[7] = 1;
  assert.equal(parsePtr(answer), 'mypi.local');
  assert.equal(parsePtr(Buffer.from('nonsense that is long enough')), null);
  const loop = Buffer.concat([Buffer.from([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from([0xc0, 12])]);
  assert.equal(parsePtr(loop), null);
});

test('the wheel goes to whoever can use it', () => {
  const at = { up: true, lines: 6, col: 4, row: 9 };
  assert.deepEqual(scrollAction({ mouse: true }, at), { write: '\x1b[<64;4;9M'.repeat(2) });
  assert.deepEqual(scrollAction({ alternate: true }, { ...at, up: false, lines: 2 }), { write: '\x1b[B\x1b[B' });
  assert.deepEqual(scrollAction({}, at), { mode: 'scroll-up', lines: 6, enter: true });
  assert.deepEqual(scrollAction({}, { ...at, up: false }), {});
  assert.deepEqual(scrollAction({ inMode: true, mouse: true }, { ...at, up: false }), { mode: 'scroll-down', lines: 6 });
});

test('questions are recognised, ordinary output is not', () => {
  for (const s of ['[sudo] password for pi: ', 'Do you want to continue? [Y/n] ', 'Are you sure (yes/no/[fingerprint])? ', '*** pi.conf (Y/I/N/O/D/Z) [default=N] ? ']) assert.ok(looksLikePrompt(s), s);
  for (const s of ['Setting up passwd (1:4.17) ...', 'Reading package lists... Done', '']) assert.ok(!looksLikePrompt(s), s);
});

test('problems are explained', () => {
  assert.match(lockProblem('x\nWaiting for cache lock: Could not get lock /var/lib/dpkg/lock-frontend. It is hel\nd by process 309 (apt)... 174s').text, /apt, process 309/);
  assert.equal(lockProblem('Reading package lists... Done'), null);
  const why = (output, more = {}) => explainFailure({ command: 'sudo apt update', output, code: 100, ...more });
  assert.match(why("E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a'").fix, /configure -a/);
  assert.match(why('write error: No space left on device').text, /disk is full/);
  assert.match(why('half done', { forced: true }).fix, /configure -a/);
  assert.equal(explainFailure({ command: 'make', output: '', forced: true }).fix, undefined);
  assert.equal(why('something else'), null);
});

test('working and stuck processes are told apart', () => {
  const p = (pid, ticks, stat = 'S', name = `p${pid}`) => ({ pid, ticks, stat, name });
  assert.equal(busiest([p(1, 10), p(2, 50)], [p(1, 10), p(2, 90)]), 'p2');
  assert.equal(busiest([p(1, 10)], [p(1, 11)]), null);
  assert.equal(busiest([p(1, 10)], [p(1, 10), p(3, 0)]), 'p3');
  assert.equal(busiest([p(1, 10)], [p(1, 10, 'D')]), 'p1');
});

test('session names', () => {
  for (const ok of ['0', 'claude', 'my work', "o'brien"]) assert.ok(validSessionName(ok), ok);
  for (const bad of ['', ' x', 'a;', 'a:b', 'a.b', '=x', 'a\nb', null, 'x'.repeat(65)]) assert.ok(!validSessionName(bad), String(bad));
});

test('login links and sessions run out', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const files = {};
  const store = { readPrivate: (n) => files[n] ?? null, writePrivate: (n, text) => { files[n] = text; } };
  const sessions = new Sessions(store);
  const late = sessions.newCode();
  t.mock.timers.tick(10 * 60e3 + 1);
  assert.equal(sessions.exchange(late), null, 'a link after 10 minutes');
  const token = sessions.exchange(sessions.newCode());
  t.mock.timers.tick(29 * 864e5);
  assert.ok(sessions.isValid(token), 'used after 29 days');
  t.mock.timers.tick(29 * 864e5);
  assert.ok(new Sessions(store).isValid(token), 'counted from the last use, also after a restart');
  t.mock.timers.tick(31 * 864e5);
  assert.ok(!sessions.isValid(token), 'unused for 31 days');
});
