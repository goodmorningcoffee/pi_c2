import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { recommend } from '../setup/computer.js';
import { plist, unit } from '../setup/service.js';
import { wrap } from '../setup/tui.js';
import { fakePi } from './fake-pi.js';

const base = { platform: 'linux', memoryMb: 8000, headless: false, overSsh: false, canRunService: true, docker: null };

test('the recommendation fits the computer', () => {
  const best = (c) => recommend({ ...base, ...c }).recommended;
  assert.equal(best({ platform: 'darwin', isLaptop: true }), 'manual');
  assert.equal(best({}), 'manual');
  assert.equal(best({ headless: true, isPi: true }), 'service');
  assert.equal(best({ headless: true, isWsl: true }), 'manual');
  assert.equal(best({ headless: true, canRunService: false }), 'manual');
  assert.deepEqual(recommend({ ...base, docker: '28' }).ways, ['manual', 'service', 'docker']);
  assert.deepEqual(recommend({ ...base, platform: 'darwin', docker: '28' }).ways, ['manual', 'service'], 'no Docker on a Mac');
  assert.equal(best({ headless: true, inContainer: true }), 'manual');
  assert.equal(best({ overSsh: true, isLaptop: true }), 'manual');
  assert.match(recommend({ ...base, isEc2: true, headless: true }).notes.join(), /VPN/);
  assert.match(recommend({ ...base, memoryMb: 430 }).notes.join(), /430 MB/);
});

test('service files survive odd paths', () => {
  assert.match(unit(['/opt/my node', '/home/a/100%/$x "q"/pi-c2.js']), /^ExecStart="\/opt\/my node" "\/home\/a\/100%%\/\$\$x \\"q\\"\/pi-c2\.js"$/m);
  assert.match(plist(['/a & b/<node>'], '/log'), /<string>\/a &amp; b\/&lt;node&gt;<\/string>/);
});

test('long text is wrapped, and colours do not count', () => {
  assert.deepEqual(wrap('one two three', '> ', 9), ['> one two', '> three']);
  assert.deepEqual(wrap('\x1b[1mone\x1b[0m two', '', 7), ['\x1b[1mone\x1b[0m two']);
});

test('the setup screens: scan, choose, log in, retry, share a login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-c2-setup-'));
  const pis = [await fakePi({ name: 'kitchen' }), await fakePi({ name: 'garage' })];
  const tmux = (...args) => new Promise((resolve, reject) => {
    execFile('tmux', ['-S', path.join(dir, 'tmux'), ...args], (err, out) => (err ? reject(err) : resolve(out)));
  });
  t.after(async () => { await tmux('kill-server').catch(() => {}); for (const p of pis) await p.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const data = path.join(dir, 'data');
  const program = fileURLToPath(new URL('setup-screen.js', import.meta.url));
  await tmux('new-session', '-d', '-s', 's', '-x', '100', '-y', '60', '-e', 'PI_C2_SECRETS=file', '-e', `XDG_CONFIG_HOME=${dir}`, '-e', `HOME=${dir}`, // never the real service of whoever runs this
     `"${process.execPath}" "${program}" "${data}" ${pis.map((p) => p.port).join(' ')}; sleep 20`);
  const screen = () => tmux('capture-pane', '-p', '-t', 's', '-S', '-100');
  const see = async (text) => {
    for (let i = 0; i < 200; i++) {
      const now = await screen();
      if (now.slice(now.lastIndexOf('✓ ')).includes(text) || now.trimEnd().split('\n').slice(-8).join('\n').includes(text)) return now;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`"${text}" did not appear:\n${await screen()}`);
  };
  const keys = (...k) => tmux('send-keys', '-t', 's', ...k);

  assert.match(await see('How do you want to run'), /› When I need it \(recommended\)/);
  await keys('Enter');
  await see('log in to them now?'); await keys('Enter');
  assert.match(await see('Which machines'), /without SSH: sleepy/);
  await keys('Space'); await keys('Space'); await keys('Enter');
  await see('Username'); await keys('pi', 'Enter');
  await see('How do you log in?'); await keys('Enter');
  await see('Password'); await keys('wrong'); await keys('Enter');
  await see('Keep using the password?'); await keys('Enter');
  assert.match(await see('Try again?'), /refused this login/);
  await keys('Enter');
  await see('? Username'); await keys('pi', 'Enter');
  await see('? How do you log in?'); await keys('Enter');
  await see('? Password'); await keys('raspberry');
  assert.ok(!(await see('(hidden)')).includes('raspberry'), 'a password is never on screen');
  await keys('Enter');
  await see('? Keep using the password?'); await keys('Enter');
  await see('Use the same login'); await keys('Enter');
  const before = await see('Start pi-c2 now?');
  assert.match(before, /kitchen is saved/);
  assert.match(before, /garage is saved/);
  assert.ok(!/raspberry$|wrong/m.test(before), 'nor afterwards');
  await keys('Down'); await keys('Enter');
  await see('RESULT {"start":false}');
  const saved = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8'));
  assert.equal(saved.settings.scanAtStart, true);
  assert.deepEqual(saved.machines.map((m) => m.name), ['kitchen', 'garage']);
  assert.deepEqual(saved.credentials.map((c) => c.kind), ['appkey'], 'one shared key, no saved password');
});
