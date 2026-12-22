// The local web server. It hands out shells, so it only listens on this computer, and everything but the page itself needs a session.
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Machines, UserError } from './machines.js';
import { PeerChat } from './peerchat.js';
import { Reboots } from './reboots.js';
import { Runs } from './runs.js';
import { expandSubnet } from './scan.js';
import { openSecrets } from './secrets.js';
import { Sessions, hash } from './sessions.js';
import { isSessionName, pane, scrollAction, validSessionName } from './shell.js';
import { IN_DOCKER, Store, lock, newId, proof } from './store.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const VENDOR = {
  'xterm.mjs': '@xterm/xterm/lib/xterm.mjs',
  'xterm.css': '@xterm/xterm/css/xterm.css',
  'addon-fit.mjs': '@xterm/addon-fit/lib/addon-fit.mjs',
  'addon-web-links.mjs': '@xterm/addon-web-links/lib/addon-web-links.mjs',
  'addon-clipboard.mjs': '@xterm/addon-clipboard/lib/addon-clipboard.mjs',
  'dockview.js': 'dockview-core/dist/dockview-core.min.js',
};
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

const clamp = (n, lo, hi, fallback) => (n !== '' && n !== null && Number.isFinite(Number(n)) ? Math.max(lo, Math.min(hi, Math.round(Number(n)))) : fallback);

async function findPackageFile(rel) {
  // Next to us in a clone; further up when installed as a dependency or with npx.
  for (let dir = ROOT; ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'node_modules', rel);
    if (await fs.access(file).then(() => true, () => false)) return file;
    if (dir === path.dirname(dir)) throw new Error(`${rel} is missing. Run npm install.`);
  }
}

export async function startApp({ port = 7422, dataDir, autoScan = true, runTiming, rebootTiming, peerchatOnThisComputer = true } = {}) {
  const store = new Store(dataDir);
  const lockFile = await lock(store);
  const sessions = new Sessions(store);
  const machines = new Machines(store, await openSecrets(store));
  const runs = new Runs(machines, runTiming);
  const reboots = new Reboots(machines, runs, rebootTiming);
  const peerchat = new PeerChat(machines, { port: () => store.data.settings.peerchatPort, local: peerchatOnThisComputer });

  // The page is read once, at the start: after an update on disk, the running server keeps serving the page it matches.
  // An open page reloads itself when `build` changes, which is after a restart.
  const pages = new Map();
  const digest = createHash('sha256');
  for (const f of (await fs.readdir(path.join(ROOT, 'public'))).filter((x) => TYPES[path.extname(x)]).sort()) {
    pages.set(f, await fs.readFile(path.join(ROOT, 'public', f)));
    digest.update(f).update(pages.get(f));
  }
  const build = digest.digest('hex').slice(0, 12);

  const http = createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!(err instanceof UserError)) console.error(err);
      if (res.headersSent) return res.end();
      send(res, err instanceof UserError ? 400 : 500, { error: err instanceof UserError ? err.message : `Something went wrong: ${err.message}` });
    });
  });
  await new Promise((resolve, reject) => { http.once('error', reject); http.listen(port, '127.0.0.1', resolve); });
  port = http.address().port;
  lockFile.take(port);
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  function send(res, code, body, headers = {}) {
    const raw = typeof body === 'string' || Buffer.isBuffer(body);
    res.writeHead(code, { ...HEADERS, 'content-type': raw ? 'text/plain; charset=utf-8' : 'application/json', ...headers });
    res.end(raw ? body : JSON.stringify(body));
  }

  // Checking the Host header stops a website from pointing its own name at 127.0.0.1; checking Origin stops it from
  // calling us directly. A WebSocket is not covered by the browser's same-origin rule, so there Origin is required.
  // A browser can't put a header on a WebSocket, so there the token travels as the second subprotocol.
  const tokenOf = (req) => req.headers.authorization?.replace(/^Bearer /, '') || (req.headers['sec-websocket-protocol'] || '').split(/,\s*/)[1];
  function allowed(req, needOrigin) {
    if (!hosts.has(req.headers.host)) return false;
    const { origin } = req.headers;
    if (origin ? origin !== `http://${req.headers.host}` : needOrigin) return false;
    return sessions.isValid(tokenOf(req));
  }

  const newLink = () => `http://127.0.0.1:${port}/#code=${sessions.newCode()}`;
  const linkFile = (url = newLink()) => store.writePrivate('open.html', `<!doctype html><meta charset="utf-8"><title>pi-c2</title><meta http-equiv="refresh" content="0;url=${url}">`);

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (!hosts.has(req.headers.host)) return send(res, 403, 'Forbidden');
    if (url.pathname === '/ping') return send(res, 200, `pi-c2 ${proof(lockFile.secret, url.searchParams.get('nonce') || '')}`);
    if (url.pathname === '/link' && req.method === 'POST' && !req.headers.origin && hash(req.headers.authorization) === hash(lockFile.secret)) {
      const link = newLink();
      linkFile(link);
      return send(res, 200, { url: link });
    }
    if (url.pathname === '/api/session' && req.method === 'POST' && req.headers.origin === `http://${req.headers.host}`) {
      const token = sessions.exchange((await readJson(req)).code);
      return token ? send(res, 200, { token }) : send(res, 403, { error: 'This link was already used or is too old.' });
    }
    if (url.pathname.startsWith('/api/')) {
      if (!allowed(req, req.method !== 'GET')) return send(res, 403, { error: 'This page needs a new link from pi-c2.' });
      return api(req, res, url.pathname.slice(5));
    }
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed');
    if (url.pathname.startsWith('/vendor/')) {
      const rel = VENDOR[url.pathname.slice(8)];
      return rel ? sendFile(res, await findPackageFile(rel)) : send(res, 404, 'Not found');
    }
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    return pages.has(name) ? send(res, 200, pages.get(name), { 'content-type': TYPES[path.extname(name)] }) : send(res, 404, 'Not found');
  }

  async function sendFile(res, file) {
    const body = await fs.readFile(file).catch(() => null);
    return body ? send(res, 200, body, { 'content-type': TYPES[path.extname(file)] }) : send(res, 404, 'Not found');
  }

  const actions = {
    scan: () => { machines.runScan(); },
    login: async (b) => ({ id: await machines.login(b) }),
    'machine/connect': (b) => { machines.reconnect(b.id); },
    'machine/disconnect': (b) => { machines.connection(b.id)?.stop(); },
    'machine/rename': (b) => machines.rename(b.id, b.name),
    'machine/remove': (b) => machines.remove(b.id),
    'machine/new-session': (b) => {
      if (!validSessionName(b.name)) throw new UserError('Use a short name without spaces at the start, dots or colons.');
      return machines.newSession(b.id, b.name);
    },
    'reboot/check': async () => ({ machines: await reboots.check() }),
    'reboot/start': (b) => reboots.start(b),
    'peerchat/use': async (b) => peerchat.use(String(b.id)),
    'peerchat/start': async () => ({ url: await peerchat.start() }),
    'credential/save': async (b) => ({ id: await machines.saveCredential(b) }),
    'credential/delete': (b) => machines.deleteCredential(b.id),
    'credential/test': (b) => machines.testCredential(b.id, b.machineId),
    'macro/save': (b) => {
      const clean = { name: String(b.name || '').trim(), command: String(b.command || '').trim(), confirm: !!b.confirm };
      if (!clean.name || !clean.command) throw new UserError('A macro needs a name and a command.');
      const old = store.data.macros.find((m) => m.id === b.id);
      if (old) Object.assign(old, clean); else store.data.macros.push({ id: newId(), ...clean });
      store.save(); push();
    },
    'macro/delete': (b) => { store.data.macros = store.data.macros.filter((m) => m.id !== b.id); store.save(); push(); },
    'run/start': (b) => runs.start(b),
    'run/cancel': (b) => runs.cancel(b.id, b.machineId),
    'run/force-stop': (b) => runs.forceStop(b.id, b.machineId),
    'run/close': (b) => runs.dismiss(b.id, { stop: !!b.stop, force: !!b.force }),
    'run/clear': () => runs.clearFinished(),
    'layout/current': (b) => { store.data.currentLayout = b.layout ?? null; store.save(); },
    'layout/save': (b) => {
      const name = String(b.name || '').trim().slice(0, 40);
      if (!name || name === '__proto__') throw new UserError('Give the layout a name.');
      store.data.layouts[name] = b.layout; store.save(); push();
    },
    'layout/delete': (b) => { delete store.data.layouts[b.name]; store.save(); push(); },
    'settings/save': (b) => {
      const extraSubnets = (b.extraSubnets || []).map((s) => String(s).trim()).filter(Boolean);
      try { extraSubnets.forEach(expandSubnet); } catch (err) { throw new UserError(err.message); }
      const links = (b.links || []).map((l) => ({ name: String(l.name || '').trim(), url: String(l.url || '').trim() })).filter((l) => l.url);
      for (const l of links) if (!/^https?:\/\//i.test(l.url)) throw new UserError(`${l.url} must start with http:// or https://`);
      store.data.settings = { minCols: clamp(b.minCols, 40, 240, 80), fontSize: clamp(b.fontSize, 8, 28, 13), scanAtStart: b.scanAtStart !== false, peerchatPort: clamp(b.peerchatPort, 1, 65535, 8090), extraSubnets, links };
      store.save(); push(); peerchat.lookSoon();
    },
  };

  async function readJson(req) {
    req.setEncoding('utf8'); // a letter may be split over two chunks
    let text = '';
    for await (const chunk of req) { text += chunk; if (text.length > 2e6) throw new UserError('Too much data.'); }
    try { return JSON.parse(text || '{}') || {}; } catch { throw new UserError('Bad request.'); }
  }

  async function api(req, res, name) {
    if (req.method === 'GET' && name === 'layout') return send(res, 200, { layout: store.data.currentLayout });
    const action = Object.hasOwn(actions, name) ? actions[name] : null;
    if (!action || req.method !== 'POST') return send(res, 404, { error: 'Not found' });
    return send(res, 200, (await action(await readJson(req))) || {});
  }

  // --- live updates ---

  const wss = new WebSocketServer({ noServer: true, handleProtocols: () => 'pi-c2', maxPayload: 4 * 1024 * 1024 });
  const watchers = new Set();
  const snapshot = () => JSON.stringify({
    build,
    ...machines.view(reboots), runs: runs.view(), peerchat: peerchat.view(), inDocker: IN_DOCKER, macros: store.data.macros, settings: store.data.settings, layouts: store.data.layouts,
  });
  let pushTimer = null;
  let last = '';
  function push() {
    pushTimer ??= setTimeout(() => {
      pushTimer = null;
      const now = snapshot();
      if (now === last) return;
      last = now;
      for (const ws of watchers) ws.send(now);
    }, 60);
  }
  machines.on('change', push);
  runs.on('change', push);

  // destroySoon closes both directions, so a client that keeps its side open can't hold us up.
  const refuse = (socket, status) => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroySoon(); };

  http.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    if (!allowed(req, true)) return refuse(socket, '403 Forbidden');
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/ws/state') {
      return wss.handleUpgrade(req, socket, head, (ws) => {
        ws.token = tokenOf(req);
        watchers.add(ws);
        ws.on('close', () => watchers.delete(ws)).on('error', () => {});
        ws.send(snapshot());
        peerchat.pageOpened();
      });
    }
    if (url.pathname === '/ws/terminal') return wss.handleUpgrade(req, socket, head, (ws) => terminal(ws, url.searchParams));
    return refuse(socket, '404 Not Found');
  });

  // A page that stays open keeps its session alive; one that expired after all is sent back to the login.
  const sessionTimer = setInterval(() => { for (const ws of watchers) if (!sessions.isValid(ws.token)) ws.close(); }, 3600 * 1000);

  /** One panel. Binary frames are terminal bytes both ways; text frames are JSON control messages. */
  async function terminal(ws, params) {
    const early = [];
    let stream = null;
    const tell = (msg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };
    const finish = (msg) => { tell(msg); ws.close(); };
    let onMessage = (data, binary) => early.push([data, binary]);
    ws.on('message', (data, binary) => onMessage(data, binary));
    ws.on('error', () => {});
    // Closing the channel only detaches from tmux; the session goes on.
    // ssh2 reports a channel as closed only when its output has been read to the end, so let the rest run out.
    const drop = () => { if (!stream) return; stream.removeAllListeners('data'); stream.resume(); stream.close(); };
    ws.on('close', drop);

    const id = params.get('machine');
    const name = params.get('session') || null;
    let conn;
    try {
      conn = machines.connection(id);
      if (conn?.state !== 'online') return finish({ type: 'offline' });
      if (name !== null) {
        if (!isSessionName(name)) throw new UserError('This is not a tmux session name.');
        if (!(await machines.sessionExists(id, name))) { await machines.refreshSessions(id); return finish({ type: 'no-session' }); }
      }
      stream = await conn.openTerminal({ session: name, cols: clamp(params.get('cols'), 20, 500, 100), rows: clamp(params.get('rows'), 5, 300, 30) });
    } catch (err) {
      return finish({ type: conn?.state === 'online' ? 'error' : 'offline', message: err.message });
    }
    if (ws.readyState !== ws.OPEN) return drop();
    tell({ type: 'open' });

    stream.on('data', (d) => {
      ws.send(d, () => { if (stream.isPaused() && ws.bufferedAmount < 256 * 1024) stream.resume(); });
      if (ws.bufferedAmount > 1024 * 1024) stream.pause(); // a slow browser must not fill our memory
    });
    stream.stderr.on('data', (d) => ws.send(d));
    stream.on('error', () => {});
    // An intact connection means the person detached or the program ended; otherwise the panel waits and comes back.
    let ended = false;
    stream.on('exit', () => { ended = true; });
    stream.on('close', async () => {
      const done = ended && conn.state === 'online';
      if (done && ws.readyState === ws.OPEN) await machines.refreshSessions(id);
      finish({ type: done ? 'ended' : 'offline' });
    });

    let flags = null;
    let scrolledBack = false;
    const readFlags = async () => {
      if (flags && Date.now() - flags.at < 1000) return flags;
      const r = await conn.exec(`tmux display-message -p -t ${pane(name)} '#{mouse_any_flag}|#{pane_in_mode}|#{alternate_on}'`);
      const [mouse, inMode, alternate] = r.stdout.trim().split('|').map((x) => x === '1');
      flags = { mouse, inMode, alternate, at: Date.now() };
      return flags;
    };
    const control = async (msg) => {
      if (msg.type === 'resize') return stream.setWindow(clamp(msg.rows, 5, 300, 30), clamp(msg.cols, 20, 500, 100), 0, 0);
      if (msg.type !== 'scroll' || name === null) return undefined;
      const f = await readFlags();
      const act = scrollAction(f, { up: !!msg.up, lines: clamp(msg.lines, 1, 200, 3), col: clamp(msg.col, 1, 500, 1), row: clamp(msg.row, 1, 300, 1) });
      if (act.write) return stream.write(act.write);
      if (!act.mode) return undefined;
      // copy-mode -e leaves scrollback by itself when you reach the bottom again.
      await conn.exec(`${act.enter ? `tmux copy-mode -e -t ${pane(name)}; ` : ''}tmux send-keys -t ${pane(name)} -X -N ${act.lines} ${act.mode}`);
      scrolledBack = true;
      flags = null;
      return undefined;
    };
    // One at a time and in order, so a key pressed right after scrolling can't overtake it.
    let chain = Promise.resolve();
    onMessage = (data, binary) => {
      chain = chain.then(async () => {
        if (!binary) return control(JSON.parse(data.toString()));
        if (scrolledBack) {
          // In tmux's scrollback, letters are commands. Typing should go to the program, so leave scrollback first.
          scrolledBack = false;
          flags = null;
          await conn.exec(`[ "$(tmux display-message -p -t ${pane(name)} '#{pane_in_mode}')" = 1 ] && tmux send-keys -t ${pane(name)} -X cancel`);
        }
        return stream.write(data);
      }).catch(() => {});
    };
    for (const [data, binary] of early) onMessage(data, binary);
  }

  machines.startAll();
  runs.resume();
  if (autoScan && store.data.settings.scanAtStart) machines.runScan();

  return {
    /** A new login link each time; every link works once. */
    get url() { return newLink(); },
    /** The same as a private file that sends the browser there. */
    linkFile: () => linkFile(),
    port, store, machines, runs, reboots, peerchat,
    async close() {
      clearInterval(sessionTimer);
      runs.close();
      reboots.close();
      peerchat.close();
      machines.stopAll();
      for (const ws of wss.clients) ws.terminate();
      http.closeAllConnections();
      await Promise.race([new Promise((resolve) => http.close(resolve)), new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
      lockFile.release();
    },
  };
}
