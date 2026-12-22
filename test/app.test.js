import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import WebSocket from 'ws';
import { startApp } from '../server/app.js';
import { packRun } from '../server/shell.js';
import { Store, askForLink, lock, readLock } from '../server/store.js';
import { fakePi } from './fake-pi.js';

process.env.PI_C2_SECRETS = 'file';

async function until(check, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function setup(t, options, runTiming, rebootTiming) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-c2-'));
  const pi = await fakePi(options);
  const app = await startApp({ port: 0, dataDir, autoScan: false, runTiming, rebootTiming, peerchatOnThisComputer: false });
  const apps = [app];
  t.after(async () => { for (const a of apps) await a.close(); await pi.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${app.port}`;
  const { token } = await fetch(`${origin}/api/session`, { method: 'POST', headers: { origin }, body: JSON.stringify({ code: app.url.split('code=')[1] }) }).then((r) => r.json());
  const authorization = `Bearer ${token}`;
  const post = async (action, body) => {
    const r = await fetch(`${origin}/api/${action}`, { method: 'POST', headers: { authorization, origin }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const login = (extra) => post('login', { host: '127.0.0.1', port: pi.port, username: 'pi', kind: 'password', secret: 'raspberry', ...extra });
  const machine = () => app.machines.view(app.reboots).machines[0];
  const terminal = (session) => {
    const query = new URLSearchParams({ machine: machine().id, cols: 100, rows: 30, ...(session === null ? {} : { session }) });
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws/terminal?${query}`, ['pi-c2', token], { headers: { origin } });
    const t2 = { ws, text: '', messages: [] };
    ws.on('message', (d, binary) => { if (binary) t2.text += d; else t2.messages.push(JSON.parse(d).type); });
    return t2;
  };
  return { app, apps, pi, post, login, machine, terminal, dataDir, origin, token };
}

// Every test has its own machine and its own server, so they can all run at once.
describe('app', { concurrency: true }, () => {
test('nobody gets in without a session, the right host and the right origin', async (t) => {
  const { app, origin, token, dataDir } = await setup(t);
  const authorization = `Bearer ${token}`;
  const status = (urlPath, headers = {}) => new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: app.port, path: urlPath, headers }, (r) => { r.resume(); resolve(r.statusCode); });
  });
  assert.equal(await status('/'), 200, 'the empty page is public');
  assert.equal(await status('/api/layout'), 403);
  assert.equal(await status('/api/layout', { authorization }), 200);
  assert.equal(await status('/api/layout', { authorization: 'Bearer wrong' }), 403);
  assert.equal(await status('/api/layout', { authorization, host: `evil.example:${app.port}` }), 403);
  assert.equal(await status('/', { host: `evil.example:${app.port}` }), 403);
  assert.equal(await status('/../server/app.js'), 404);
  assert.equal(await status('/vendor/..%2f..%2fpackage.json'), 404);
  assert.equal((await fetch(`${origin}/api/scan`, { method: 'POST', headers: { authorization, origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${origin}/api/scan`, { method: 'POST', headers: { authorization } })).status, 403);
  const code = app.url.split('code=')[1];
  const trade = (o) => fetch(`${origin}/api/session`, { method: 'POST', headers: { origin: o }, body: JSON.stringify({ code }) }).then((r) => r.status);
  assert.equal(await trade('https://evil.example'), 403);
  assert.equal(await trade(origin), 200);
  assert.equal(await trade(origin), 403, 'a link works once');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8').includes(token));
  const wsOpens = (key, headers) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws/state`, ['pi-c2', key], { headers });
    ws.on('open', () => { ws.close(); resolve(true); }).on('error', () => resolve(false));
  });
  assert.equal(await wsOpens(token, { origin }), true);
  assert.equal(await wsOpens(token, { origin: 'https://evil.example' }), false);
  assert.equal(await wsOpens(token, {}), false);
  assert.equal(await wsOpens('wrong', { origin }), false);
});

test('a second pi-c2 on the same settings is refused, a stale lock is not', async (t) => {
  const { app, dataDir } = await setup(t);
  const err = await startApp({ port: 0, dataDir, autoScan: false }).catch((e) => e);
  assert.match(err.message, /already running/);
  assert.match((await askForLink(err.running)).url, new RegExp(`:${app.port}/#code=`));
  assert.equal(await askForLink({ ...err.running, secret: 'guess' }), null);
  await app.close();
  fs.writeFileSync(path.join(dataDir, 'lock'), JSON.stringify({ id: 'gone', port: app.port, pid: process.pid }));
  fs.writeFileSync(path.join(dataDir, 'runs.json'), '{"not": "a list"}');
  await (await startApp({ port: 0, dataDir, autoScan: false })).close();
});

test('a login insists on the host key that was shown', async (t) => {
  const { app, pi, login } = await setup(t);
  const { probeHostKey } = await import('../server/connection.js');
  const shown = await probeHostKey('127.0.0.1', pi.port);
  const impostor = await fakePi();
  t.after(() => impostor.close());
  assert.match((await login({ port: impostor.port, expectedHostKey: shown })).error, /different host key/);
  assert.equal(impostor.seen.passwordLogins, 0);
  assert.equal(app.machines.list.length, 0);
  assert.equal((await login({ expectedHostKey: shown })).status, 200);
});

test('machines are followed to a new address, but clones are not mistaken for them', async (t) => {
  const { app, pi, login } = await setup(t, { name: 'kitchen', ips: '127.0.0.1 127.0.0.9' });
  const garage = await fakePi({ name: 'garage', host: '127.0.0.3', port: pi.port });
  await login({});
  await login({ host: '127.0.0.3' });
  const m = app.machines;
  await until(() => m.view().machines.every((x) => x.ready), 'both online');
  const seen = (host, key) => ({ host, port: pi.port, ssh: true, mac: '', hostKey: key });
  const [k, g] = m.list;
  const keys = [k.hostKey, g.hostKey];
  m.found = [seen('127.0.0.9', keys[0]), seen('127.0.0.8', keys[0])];
  m.linkFound();
  assert.deepEqual(m.found.map((d) => d.machineId), [k.id, null], 'a second address is recognised, a clone is not');
  // The router swaps their addresses.
  await pi.close(); await garage.close();
  const swapped = [await fakePi({ name: 'kitchen', host: '127.0.0.3', port: pi.port, hostKey: pi.key }), await fakePi({ name: 'garage', host: '127.0.0.1', port: pi.port, hostKey: garage.key })];
  await until(() => m.view().machines.every((x) => x.state === 'hostkey-changed'), 'both see another key');
  m.found = [seen('127.0.0.1', keys[1]), seen('127.0.0.3', keys[0])];
  await m.followMovedMachines();
  assert.deepEqual([k.host, g.host], ['127.0.0.3', '127.0.0.1']);
  await until(() => m.view().machines.every((x) => x.ready), 'both online again');
  // Kitchen goes away, and a clone of it shows up elsewhere.
  await swapped[0].close();
  await until(() => m.view().machines[0].state === 'offline', 'kitchen gone');
  const clone = await fakePi({ name: 'clone', host: '127.0.0.5', port: pi.port, hostKey: pi.key });
  m.found = [seen('127.0.0.5', keys[0])];
  await m.followMovedMachines();
  assert.equal(k.host, '127.0.0.3');
  await clone.close(); await swapped[1].close();
});

test('a program that took the port of a stopped pi-c2 learns nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-c2-lock-'));
  const store = new Store(dir);
  const heard = [];
  const stranger = http.createServer((req, res) => { heard.push(`${req.method} ${req.url} ${req.headers.authorization || ''}`); res.end('pi-c2 whatever'); });
  await new Promise((r) => stranger.listen(0, '127.0.0.1', r));
  t.after(() => { stranger.closeAllConnections(); stranger.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const mine = await lock(store);
  mine.take(stranger.address().port); // as if pi-c2 crashed and left its lock behind
  await lock(store); // does not throw: that is not pi-c2
  assert.equal(await askForLink(readLock(store)), null);
  assert.ok(heard.length >= 2 && heard.every((h) => h.startsWith('GET /ping?nonce=') && !h.includes(mine.secret)), heard.join());
});

test('a machine that never stops printing is cut off', async (t) => {
  const { app, pi, login, machine } = await setup(t);
  await login({});
  await until(() => machine().ready, 'online');
  const conn = app.machines.connections.get(machine().id);
  await assert.rejects(conn.exec('yes'), /printed too much/);
  assert.equal((await conn.exec('echo fine')).stdout.trim(), 'fine');
  assert.ok(pi.port);
});

test('clones that swap addresses are never mixed up', async (t) => {
  const { app, pi, login } = await setup(t, { macs: ['b8:27:eb:00:00:0a'] });
  const twin = { macs: ['b8:27:eb:00:00:0b'], hostKey: pi.key };
  const second = await fakePi({ ...twin, host: '127.0.0.3', port: pi.port });
  await login({});
  await login({ host: '127.0.0.3' });
  const m = app.machines;
  await until(() => m.view().machines.every((x) => x.ready), 'both online');
  await pi.close(); await second.close();
  const swapped = [await fakePi({ macs: ['b8:27:eb:00:00:0a'], hostKey: pi.key, host: '127.0.0.3', port: pi.port }), await fakePi({ ...twin, port: pi.port })];
  t.after(async () => { for (const p of swapped) await p.close(); });
  await until(() => m.view().machines.every((x) => /Another machine answers/.test(x.message)), 'both notice the stranger');
  assert.match((await login({})).error, /another machine answers there now/, 'also when the address is typed in again');
  assert.deepEqual(m.list.map((x) => x.macs[0].slice(-1)), ['a', 'b'], 'what was known is kept');
  m.found = ['127.0.0.1', '127.0.0.3'].map((host) => ({ host, port: pi.port, ssh: true, mac: '', hostKey: m.list[0].hostKey }));
  await m.followMovedMachines();
  assert.deepEqual(m.list.map((x) => x.host), ['127.0.0.3', '127.0.0.1']);
  await until(() => m.view().machines.every((x) => x.ready), 'both online again');
});

test('panels that close while they open or print don\'t use up the limit', async (t) => {
  const { app, pi, login, machine, terminal } = await setup(t);
  await login({});
  await until(() => machine().ready, 'online');
  const conn = app.machines.connections.get(machine().id);
  for (let i = 0; i < 6; i++) { const p = terminal(null); p.ws.on('error', () => {}); p.ws.on('open', () => setTimeout(() => p.ws.close(), i * 15)); }
  const loud = terminal(null);
  await until(() => loud.messages.includes('open'), 'a panel');
  loud.ws.send(Buffer.from('yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'));
  await until(() => loud.text.length > 1e5, 'a lot of output');
  loud.ws.pause();
  await new Promise((r) => setTimeout(r, 500));
  loud.ws.terminate();
  await until(() => conn.terminals === 0, 'every place to be free again');
});

test('a typed address of a saved machine still insists on its host key', async (t) => {
  const { app, pi, login } = await setup(t);
  await login({});
  const { hostKey } = app.machines.list[0];
  await pi.close();
  const impostor = await fakePi({ port: pi.port });
  t.after(() => impostor.close());
  assert.match((await login({})).error, /another host key answers/);
  assert.equal(impostor.seen.passwordLogins, 0);
  assert.equal(app.machines.list[0].hostKey, hostKey);
});

test('peerChat is found, also through SSH, and started when it is off', async (t) => {
  // peerChat listens inside the machine only, so nothing but the SSH tunnel reaches it.
  const { app, pi, post, login, machine } = await setup(t, { host: '127.0.0.2' });
  const room = (header) => new Promise((resolve) => {
    const s = http.createServer((_req, res) => { res.setHeader('server', header); res.end('the room'); });
    s.listen(0, '127.0.0.1', () => resolve(s));
    t.after(() => { s.closeAllConnections(); s.close(); });
  });
  pi.forwards[8090] = (await room('nginx')).address().port;
  await login({ host: '127.0.0.2' });
  await until(() => app.machines.view().machines[0].ready, 'online');
  await app.peerchat.look();
  assert.deepEqual(app.peerchat.view(), { running: [], installed: null }, 'another web server is not peerChat');
  assert.match((await post('peerchat/start')).error, /No peerChat was found/);

  fs.writeFileSync(path.join(pi.home, 'peerchat.unit'), 'LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n');
  await app.peerchat.look();
  assert.equal(app.peerchat.view().installed, null, 'switched off on purpose');
  fs.writeFileSync(path.join(pi.home, 'peerchat.unit'), 'LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n');
  await app.peerchat.look();
  assert.equal(app.peerchat.view().installed.name, 'fakepi');

  const starting = post('peerchat/start');
  await until(() => fs.existsSync(path.join(pi.home, 'peerchat-started')), 'the start command');
  pi.forwards[8090] = (await room('peerChat/1 Python/3.13')).address().port;
  const { url } = await starting;
  assert.deepEqual(app.peerchat.view(), { running: [{ id: machine().id, name: 'fakepi', url, direct: null, usual: true, movedFrom: null }], installed: null });
  assert.equal(await fetch(url).then((r) => r.text()), 'the room');
  await pi.drop();
  await until(() => !app.peerchat.view().running.length, 'no button while the machine is away');
  await until(() => app.peerchat.view().running[0]?.url === url, 'the same address when it is back');
  assert.equal(await fetch(url).then((r) => r.text()), 'the room');
});

test('looking for peerChat: silent ports, newcomers, a taken address, and one that stopped', async (t) => {
  const { app, pi, post, login, machine } = await setup(t);
  const listen = (handler) => new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
    t.after(() => { s.closeAllConnections(); s.close(); });
  });
  const room = await listen((_req, res) => { res.setHeader('server', 'peerchat/1'); res.end('the room'); });
  const silent = await listen(() => {});
  pi.forwards[8090] = room.address().port;
  await login({});
  await until(() => app.peerchat.view().running[0]?.usual, 'the room');
  const home = app.peerchat.view().running[0];

  const other = await fakePi({ name: 'newcomer', host: '127.0.0.9', forwards: { 8090: silent.address().port } });
  t.after(() => other.close());
  fs.writeFileSync(path.join(other.home, 'peerchat.unit'), 'LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n');
  await login({ host: '127.0.0.9', port: other.port });
  await until(() => app.machines.view().machines.every((m) => m.ready), 'both online');
  const started = Date.now();
  await app.peerchat.look();
  await app.peerchat.look();
  assert.ok(Date.now() - started < 9000, 'a silent port does not hold it up');
  assert.equal(app.peerchat.view().running.length, 1);

  other.forwards[8090] = room.address().port;
  await app.peerchat.look();
  const both = app.peerchat.view().running;
  assert.deepEqual(both.map((r) => [r.name, r.usual]), [['fakepi', true], ['newcomer', false]], 'a newcomer does not take over');
  await post('peerchat/use', { id: both[1].id });
  assert.equal(app.peerchat.view().running[0].name, 'newcomer', 'unless you choose it');
  await post('peerchat/use', { id: home.id });

  pi.forwards[8090] = silent.address().port;
  await app.peerchat.look();
  await assert.rejects(fetch(home.url), 'the tunnel is closed when peerChat has stopped');
  const squatter = http.createServer((_req, res) => res.end('give me your password'));
  await new Promise((r) => squatter.listen(Number(new URL(home.url).port), '127.0.0.1', r));
  t.after(() => { squatter.closeAllConnections(); squatter.close(); });
  pi.forwards[8090] = room.address().port;
  await app.peerchat.look();
  const again = app.peerchat.view().running[0];
  assert.equal(again.movedFrom, Number(new URL(home.url).port), 'the page can warn about the old address');
  assert.equal(await fetch(again.url).then((r) => r.text()), 'the room');
  assert.ok(machine());
});

test('machines cloned from one SD card stay two machines', async (t) => {
  const { app, pi, login } = await setup(t);
  const clone = await fakePi({ hostKey: pi.key, name: 'clone' });
  t.after(() => clone.close());
  await Promise.all([login({}), login({})]);
  assert.equal(app.machines.list.length, 1, 'the same machine twice at once is one machine');
  await login({ port: clone.port });
  assert.deepEqual(app.machines.list.map((m) => m.port), [pi.port, clone.port]);
});

test('a first login installs a key, and the password is saved nowhere', async (t) => {
  const { app, pi, login, machine, dataDir } = await setup(t);
  assert.match((await login({ secret: 'wrong', installKey: true })).error, /refused this login/);
  assert.equal(app.machines.list.length, 0);
  assert.equal((await login({ installKey: true })).status, 200);
  await until(() => machine().ready, 'the machine to be ready');
  assert.equal(machine().name, 'fakepi');
  assert.equal(pi.seen.passwordLogins, 1);
  assert.equal(app.machines.view().credentials[0].kind, 'appkey');
  for (const f of fs.readdirSync(dataDir)) {
    const file = path.join(dataDir, f);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes('raspberry') && !text.includes(Buffer.from('raspberry').toString('base64')), f);
    assert.equal(fs.statSync(file).mode & 0o077, 0, `${f} is readable by others`);
  }
  // Logging in again must not add the key twice.
  await login({ installKey: true });
  assert.equal(fs.readFileSync(path.join(pi.home, '.ssh/authorized_keys'), 'utf8').trim().split('\n').length, 1);
  assert.equal(app.machines.list.length, 1);
});

test('a machine that refuses keys says so, and works with a saved password', async (t) => {
  const { app, login, machine } = await setup(t, { acceptKeys: false });
  assert.match((await login({ installKey: true })).error, /doesn't accept key logins/);
  assert.equal(app.machines.list.length, 0);
  assert.equal((await login({})).status, 200);
  await until(() => machine().ready, 'the machine to be ready');
  assert.ok(!JSON.stringify(app.machines.view()).includes('raspberry'));
});

test('a changed host key blocks the login before any password is sent', async (t) => {
  const { app, pi, login, machine } = await setup(t);
  await login({});
  await until(() => machine().ready, 'the machine to be ready');
  const impostor = await fakePi();
  t.after(() => impostor.close());
  app.machines.list[0].port = impostor.port;
  app.machines.reconnect(machine().id);
  await until(() => machine().state === 'hostkey-changed', 'the host key warning');
  assert.equal(impostor.seen.passwordLogins, 0);
  assert.match((await login({ machineId: machine().id, port: impostor.port })).error, /different host key/);
  assert.equal(impostor.seen.passwordLogins, 0);
  assert.equal((await login({ machineId: machine().id, port: impostor.port, acceptNewHostKey: true })).status, 200);
  await until(() => machine().state === 'online', 'the new key to be accepted');
});

test('panels attach to tmux, and closing one only detaches', async (t) => {
  const { pi, login, machine, terminal } = await setup(t);
  await pi.sh('tmux new-session -d -s 0 -x 100 -y 30');
  await login({});
  await until(() => machine().sessions.length, 'the session list');
  const a = terminal('0');
  await until(() => a.messages.includes('open'), 'the terminal to open');
  a.ws.send(Buffer.from('echo result-$((40+2))\r'));
  await until(() => a.text.includes('result-42'), 'output');
  a.ws.close();
  await until(async () => (await pi.sh('tmux list-clients')) === '', 'the client to detach');
  assert.match(await pi.sh('tmux list-sessions'), /^0:/);
  const b = terminal('missing');
  await until(() => b.messages.length, 'an answer');
  assert.deepEqual(b.messages, ['no-session']);
  const c = terminal(null);
  await until(() => c.messages.includes('open'), 'the shell');
  c.ws.send(Buffer.from('exit\r'));
  await until(() => c.messages.includes('ended'), 'the shell to end');
});

test('scrolling back and then typing reaches the program', async (t) => {
  const { pi, login, machine, terminal } = await setup(t);
  await pi.sh('tmux new-session -d -s main -x 100 -y 30; tmux send-keys -t main "seq 1 200" Enter');
  await login({});
  await until(() => machine().sessions.length, 'the session list');
  const a = terminal('main');
  await until(() => a.messages.includes('open'), 'the terminal to open');
  a.ws.send(JSON.stringify({ type: 'scroll', up: true, lines: 10, col: 1, row: 1 }));
  await until(async () => (await pi.sh('tmux display-message -p -t main "#{pane_in_mode} #{scroll_position}"')) === '1 10', 'scrollback');
  a.ws.send(Buffer.from('echo typed-$((1+1))\r'));
  await until(async () => /typed-2/.test(await pi.sh('tmux capture-pane -p -t main')), 'the typed command');
});

test('the wheel reaches a full-screen program that asked for the mouse', async (t) => {
  const { pi, login, machine, terminal } = await setup(t);
  const program = String.raw`stty raw -echo; printf "\033[?1049h\033[?1000h\033[?1006hready"; cat > got`;
  fs.writeFileSync(path.join(pi.home, 'app.sh'), program);
  await pi.sh('tmux new-session -d -s main -x 100 -y 30 "sh app.sh"');
  await login({});
  await until(() => machine().sessions.length, 'the session list');
  const a = terminal('main');
  await until(() => a.text.includes('ready'), 'the program to draw');
  a.ws.send(JSON.stringify({ type: 'scroll', up: true, lines: 6, col: 5, row: 7 }));
  await until(() => fs.readFileSync(path.join(pi.home, 'got'), 'latin1') === '\x1b[<64;5;7M'.repeat(2), 'the wheel');
});

test('a dropped connection comes back by itself', async (t) => {
  const { pi, login, machine } = await setup(t);
  await login({});
  await until(() => machine().ready, 'the machine to be ready');
  pi.drop();
  await until(() => machine().state === 'offline', 'the drop to be noticed');
  await until(() => machine().ready, 'the reconnect');
});

test('macros report success, failure, questions and survive a dropped connection', async (t) => {
  const { app, pi, post, login, machine } = await setup(t, {}, { graceMs: 200 });
  await login({});
  await until(() => machine().ready, 'the machine to be ready');
  const run = async (command) => {
    const { id } = await post('run/start', { command, machineIds: [machine().id] });
    return () => app.runs.find(id).targets[0];
  };
  const good = await run(`echo "it's fine"; true`);
  await until(() => good().state === 'done', 'success');
  assert.equal(good().output, "it's fine");
  const bad = await run('echo no; exit 7');
  await until(() => bad().state === 'failed', 'failure');
  assert.equal(bad().code, 7);
  const asks = await run('printf "Do you want to continue? [Y/n] "; read answer; echo "got $answer"');
  await until(() => asks().state === 'waiting', 'the question');
  await pi.sh('tmux send-keys -t "$(tmux list-sessions -F "#S" | grep c2-run-)" y Enter');
  await until(() => asks().state === 'done', 'the answer');
  assert.match(asks().output, /got y/);
  const semicolon = await run('find /etc/hostname -exec echo found {} \\;');
  await until(() => semicolon().state === 'done', 'the command that ends in a semicolon');
  const long = await run('sleep 4; echo finished');
  await until(() => long().state === 'running', 'the start');
  pi.drop();
  await until(() => long().state === 'done', 'the end after a drop', 15000);
  assert.match(long().output, /finished/);
  await until(async () => (await pi.sh('tmux list-sessions -F "#S" 2>/dev/null | grep c2-run-')) === '', 'the clean-up');
  assert.match((await post('run/start', { command: 'true', machineIds: [] })).error, /at least one/);
});

test('one entry per macro: it is not started twice, and any run can be closed', async (t) => {
  const { app, pi, post, login, machine } = await setup(t, {}, { graceMs: 0 });
  await login({});
  await until(() => machine().ready, 'the machine to be ready');
  const start = (command) => post('run/start', { name: 'Job', command, machineIds: [machine().id] });
  const sessions = () => pi.sh('tmux list-sessions -F "#S" 2>/dev/null | grep -c c2-run-');
  await start('echo one');
  await until(() => app.runs.view()[0].targets[0].state === 'done', 'the first run');
  await start('echo one');
  assert.equal(app.runs.view().length, 1);
  await until(() => app.runs.view()[0].targets[0].state === 'done', 'the second run');
  await post('run/clear', {});
  assert.equal(app.runs.view().length, 0);

  await until(async () => (await sessions()) === '0', 'the old session to be tidied up');
  const { id } = await start('sleep 60');
  await until(async () => (await sessions()) === '1', 'the long run');
  assert.match((await start('sleep 60')).error, /still running on fakepi/);
  await post('run/close', { id });
  assert.equal(app.runs.view().length, 0);
  assert.equal(await sessions(), '1', 'hiding must not stop it');
  assert.match((await start('sleep 60')).error, /still running/);
  assert.equal(app.runs.view().length, 1, 'and it is shown again');
  await until(() => app.runs.view()[0].targets[0].state === 'running', 'running');
  assert.equal((await post('run/close', { id, stop: true })).status, 200);
  assert.equal(app.runs.view().length, 1, 'it stays in view until it has ended');
  await until(async () => (await sessions()) === '0', 'the stop');
  await until(() => app.runs.runs.length === 0, 'the hidden run to be forgotten');
});

test('a restarted pi-c2 follows the runs it left behind', async (t) => {
  const { app, pi, login } = await setup(t);
  await pi.sh(`tmux new-session -d -s c2-run-old "echo bye" \\; set-option -w remain-on-exit on \\; set-option @pi_c2_run ${packRun('Old job', 'echo bye')}; tmux new-session -d -s c2-run-busy "sleep 60"`);
  await login({});
  await until(() => app.runs.view().length === 2, 'both runs to be listed');
  const find = (name) => app.runs.view().find((r) => r.name === name)?.targets[0];
  await until(() => find('Old job').state === 'done', 'the old result');
  assert.equal(find('Old job').output, 'bye');
  assert.equal(find('Earlier run').state, 'running');
});

test('results survive a restart, including commands that finished while pi-c2 was off', async (t) => {
  const { app, apps, pi, post, login, machine, dataDir } = await setup(t);
  await login({});
  await until(() => machine().ready, 'the machine to be ready');
  const start = (name, command) => post('run/start', { name, command, machineIds: [machine().id] });
  const target = (a, name) => a.runs.view().find((r) => r.name === name)?.targets[0];
  await start('Before', 'echo early');
  await until(() => target(app, 'Before').state === 'done', 'the first result');
  await start('During', 'sleep 2; echo late; exit 3');
  await start('After', 'sleep 60');
  await start('Lost', 'sleep 60');
  await until(() => ['During', 'After', 'Lost'].every((n) => target(app, n).state === 'running'), 'the runs to start');
  const lost = target(app, 'Lost').session;
  await app.close();
  await pi.sh(`tmux kill-session -t ${lost}`);
  await until(() => pi.sh('tmux list-panes -a -F "#{pane_dead}" | grep 1'), 'the command to finish meanwhile');

  const again = await startApp({ port: 0, dataDir, autoScan: false });
  apps.push(again);
  assert.equal(target(again, 'Before').output, 'early');
  await until(() => target(again, 'During').state === 'failed', 'the result from while it was off');
  assert.deepEqual([target(again, 'During').code, target(again, 'During').output], [3, 'late']);
  await until(() => target(again, 'Lost').state === 'error', 'the lost run to be reported');
  assert.equal(target(again, 'After').state, 'running');
  assert.equal(again.runs.view().length, 4, 'nothing is listed twice');
});

test('stuck, working and stubborn runs are told apart, and force stop kills everything', async (t) => {
  const { app, pi, post, login, machine } = await setup(t, {}, { quietMs: 1500, checkMs: 1000, ignoredStopMs: 1500 });
  await login({});
  await until(() => machine().ready, 'the machine to be ready');
  const start = async (command) => {
    const { id } = await post('run/start', { command, machineIds: [machine().id] });
    return { id, now: () => app.runs.find(id).targets[0] };
  };
  const idle = await start('sleep 61');
  const busy = await start('while :; do :; done');
  const stubborn = await start(`sh -c 'trap : INT TERM HUP; while :; do sleep 62; done'`);
  await until(() => idle.now().health?.kind === 'stuck', 'the stuck alert');
  await until(() => busy.now().health?.kind === 'busy', 'the busy note');
  assert.equal(busy.now().health.level, 'info');
  const kill = (r) => post('run/force-stop', { id: r.id, machineId: machine().id });
  await until(() => stubborn.now().state === 'running', 'the stubborn run');
  await post('run/cancel', { id: stubborn.id, machineId: machine().id });
  await until(() => stubborn.now().health?.kind === 'ignored-stop', 'the hint to force stop');
  const [a, b, c] = await Promise.all([idle, busy, stubborn].map(kill));
  assert.deepEqual([a.status, b.status, c.status], [200, 200, 200]);
  for (const r of [idle, busy, stubborn]) assert.deepEqual([r.now().state, r.now().message, r.now().health.text], ['failed', '', 'Force stopped.']);
  assert.equal(await pi.sh('tmux list-sessions 2>/dev/null; for p in $(pgrep -fx "sleep 6[12]"); do [ "$(readlink /proc/$p/cwd)" = "$HOME" ] && echo $p; done'), '');
});

test('a reboot is verified, and the machine logs in and gets its sessions back', async (t) => {
  const { app, pi, post, login, machine } = await setup(t, { sudoPassword: 'raspberry' });
  await pi.sh('tmux new-session -d -s claude; tmux new-session -d -s "my work"');
  await login({});
  await until(() => machine()?.sessions.length === 2, 'the sessions');
  const { machines: [info] } = await post('reboot/check', {});
  assert.deepEqual([info.needsPassword, info.running], [true, []]);
  const reboot = (password) => post('reboot/start', { machines: [{ id: machine().id, password }] });
  assert.match((await reboot('wrong')).problems[0].message, /sudo did not accept the password/);
  assert.equal(machine().reboot, null);
  const phases = new Set();
  app.machines.on('change', () => phases.add(machine().reboot?.phase));
  assert.equal((await reboot('raspberry')).status, 200);
  assert.equal((await reboot('raspberry')).status, 200, 'asking twice is not an error');
  await until(() => machine().reboot.phase === 'back', 'the machine to be back', 15000);
  assert.ok(phases.has('stopping') && phases.has('down'), [...phases].join());
  assert.deepEqual(machine().sessions.map((s) => s.name).sort(), ['claude', 'my work']);
});

test('a reboot that did not happen is reported', async (t) => {
  const { post, login, machine } = await setup(t, { reallyReboots: false }, {}, { notStartedMs: 5000 });
  await login({});
  await until(() => machine().ready, 'the machine to be ready');
  await post('reboot/start', { machines: [{ id: machine().id }] });
  await until(() => machine().reboot.phase === 'failed', 'the failure', 15000);
  assert.match(machine().reboot.message, /did not restart/);
  assert.equal(machine().state, 'online');
});

test('shared logins cannot be deleted while in use, and removing a machine removes its password', async (t) => {
  const { app, post, login, machine, dataDir } = await setup(t);
  await login({});
  const { id, credentialId } = machine();
  assert.match((await post('credential/delete', { id: credentialId })).error, /still uses this login/);
  assert.equal((await post('credential/test', { id: credentialId, machineId: id })).status, 200);
  await post('machine/remove', { id });
  assert.equal(app.machines.view().credentials.length, 0);
  assert.equal(fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8'), '{}');
});
});
