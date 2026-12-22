// Finds peerChat (a chat room for the agents on your machines) and makes it one click away. It is recognised by the
// Server header it sends with every answer, so no login is needed to find it.
import http from 'node:http';
import net from 'node:net';
import { UserError } from './machines.js';

const LOOK_MS = 60000;
const LOCAL = 'this computer';
const idOf = (r) => r.machineId || LOCAL;
const PROBE = `
[ -n "$XDG_RUNTIME_DIR" ] || export XDG_RUNTIME_DIR="/run/user/$(id -u)"
for scope in user system; do
  echo "$scope|$(systemctl --$scope show peerchat.service -p LoadState,ActiveState,UnitFileState 2>/dev/null | tr '\\n' '|')"
done
exit 0`;

/** Does peerChat answer there? `createConnection` replaces the network, for a look through SSH; Node ignores it when `agent` is set. */
function answers({ host, port, createConnection }) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/', ...(createConnection ? { createConnection } : { agent: false }) }, (res) => {
      resolve(/^peerchat\//i.test(res.headers.server || ''));
      req.destroy();
    });
    // Our own clock: Node's timeout option does nothing on a connection through SSH.
    const timer = setTimeout(() => { resolve(false); req.destroy(); }, 1500);
    req.on('error', () => resolve(false)).on('close', () => { clearTimeout(timer); resolve(false); });
  });
}

export class PeerChat {
  constructor(machines, { port, local = true }) {
    Object.assign(this, { machines, port, local });
    this.running = []; // {machineId, name, url, direct}: `url` usually leads through SSH, `direct` is the machine's own address
    this.installed = null; // {machineId, name, scope}: there, but not running
    this.tunnels = new Map(); // machine id -> local server
    this.ready = '';
    this.lookedAt = 0;
    machines.on('change', () => {
      const ready = this.online().map((m) => m.id).join();
      if (ready === this.ready) return;
      this.ready = ready;
      this.lookSoon();
    });
    // Repeat only for people who have peerChat. For everyone else a look follows a machine that connects or a page that opens.
    this.timer = setInterval(() => { if (this.home() || this.installed) this.look(); }, LOOK_MS);
    this.lookSoon();
  }

  online() { return this.machines.list.filter((m) => this.machines.connections.get(m.id)?.info); }

  /** A page was opened: look again, unless that was done a moment ago. */
  pageOpened() { if (Date.now() - this.lookedAt > 20000) this.lookSoon(); }

  lookSoon() { clearTimeout(this.soon); this.soon = setTimeout(() => this.look(), 300); }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.soon);
    for (const id of [...this.tunnels.keys()]) this.closeTunnel(id);
  }

  view() {
    const home = this.home();
    return { running: this.running.map((r) => ({ id: idOf(r), name: r.name, url: r.url, direct: r.direct, usual: idOf(r) === home, movedFrom: r.movedFrom })), installed: this.installed && { machineId: this.installed.machineId, name: this.installed.name } };
  }

  /** The place this person uses. Any machine can claim to be peerChat, so a new one never takes over the button. */
  home() {
    const { peerchatHome } = this.machines.store.data;
    return peerchatHome === LOCAL || this.machines.list.some((m) => m.id === peerchatHome) ? peerchatHome : null;
  }

  use(id) {
    if (!this.running.some((r) => idOf(r) === id)) throw new UserError('peerChat is not running there any more.');
    this.machines.store.data.peerchatHome = id;
    this.machines.store.save();
    this.sort();
    this.machines.emit('change');
  }

  sort() { this.running.sort((a, b) => (idOf(b) === this.home()) - (idOf(a) === this.home())); }

  /** One look at a time; a second request while looking gets the same answer. */
  look() {
    this.looking ??= this.lookNow().catch(() => {}).finally(() => { this.looking = null; });
    return this.looking;
  }

  async lookNow() {
    this.lookedAt = Date.now();
    const machines = this.online();
    const found = (await Promise.all([
      this.local && answers({ host: '127.0.0.1', port: this.port() }).then((yes) => yes && { machineId: null, name: 'this computer', url: `http://127.0.0.1:${this.port()}/`, direct: null }),
      ...machines.map((m) => this.on(m)),
    ])).filter(Boolean);
    // More than one answer usually means one is only a relay: the machine where the service runs comes first.
    const units = found.length === 1 ? [] : (await Promise.all(machines.map((m) => this.unit(m)))).filter(Boolean);
    const isHome = (f) => units.some((u) => u.active && u.machineId === f.machineId);
    found.sort((a, b) => isHome(b) - isHome(a));
    if (this.closed) return;
    // Offer to start it only when none is running anywhere: a second one would be a second, separate room. A disabled
    // service was switched off on purpose.
    this.installed = found.length ? null : units.find((u) => u.enabled && !u.active) || null;
    this.running = found;
    if (found.length && !this.home()) { this.machines.store.data.peerchatHome = idOf(found[0]); this.machines.store.save(); }
    this.sort();
    // A tunnel stays open while its machine is away, so an open tab works again afterwards. It closes when the machine is
    // here and peerChat isn't: something else could be listening there by now.
    for (const id of [...this.tunnels.keys()]) {
      const gone = machines.some((m) => m.id === id) && !found.some((f) => f.machineId === id);
      if (gone || !this.machines.list.some((m) => m.id === id)) this.closeTunnel(id);
    }
    this.machines.emit('change');
  }

  /** The way through SSH comes first: it works even where the browser itself may not reach the machine (macOS asks for
   *  a "Local Network" permission per app, a firewall may be in between, or peerChat listens on its own machine only). */
  async on(m) {
    for (const port of new Set([this.port(), 80])) {
      const direct = (await answers({ host: m.host, port })) && `http://${m.host}${port === 80 ? '' : `:${port}`}/`;
      const stream = await this.forward(m.id, port).catch(() => null);
      const inside = stream && (await answers({ host: '127.0.0.1', port, createConnection: () => stream }));
      stream?.destroy();
      if (inside) {
        const local = await this.tunnel(m.id, port);
        return { machineId: m.id, name: m.name, url: `http://127.0.0.1:${local}/`, direct: direct || null, movedFrom: local === m.peerchatLocalPort ? null : m.peerchatLocalPort };
      }
      if (direct) return { machineId: m.id, name: m.name, url: direct, direct };
    }
    return null;
  }

  forward(id, port) {
    return new Promise((resolve, reject) => {
      const client = this.machines.connections.get(id)?.client;
      if (!client) return reject(new Error('Not connected.'));
      let late = false;
      const timer = setTimeout(() => { late = true; reject(new Error('No answer.')); }, 5000);
      client.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (err, stream) => {
        clearTimeout(timer);
        if (err) return reject(err);
        if (late) return stream.close();
        stream.on('error', () => {});
        return resolve(stream);
      });
    });
  }

  /** The same as `ssh -L`, for as long as pi-c2 runs. Returns the local port. */
  async tunnel(id, port) {
    const old = this.tunnels.get(id);
    if (old?.to === port) return old.server.address().port;
    this.closeTunnel(id);
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {}).on('close', () => sockets.delete(socket));
      this.forward(id, port).then((stream) => {
        stream.on('error', () => {}).on('close', () => socket.destroy());
        socket.on('close', () => stream.close());
        socket.pipe(stream).pipe(socket);
      }, () => socket.destroy());
    });
    const listen = (at) => new Promise((resolve, reject) => { server.once('error', reject).listen(at, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    // The same local port every time, so that bookmarks and what the page has saved in the browser keep working. When
    // another program has it, use a free one for now; the page says so.
    const m = this.machines.list.find((x) => x.id === id);
    await listen(m?.peerchatLocalPort || 0).catch(() => listen(0));
    if (this.closed) { server.close(); throw new Error('Closed.'); }
    this.tunnels.set(id, { server, sockets, to: port });
    if (m && !m.peerchatLocalPort) { m.peerchatLocalPort = server.address().port; this.machines.store.save(); }
    return server.address().port;
  }

  closeTunnel(id) {
    const t = this.tunnels.get(id);
    this.tunnels.delete(id);
    t?.server.close();
    for (const s of t?.sockets || []) s.destroy();
  }

  async unit(m) {
    const out = await this.machines.connection(m.id).exec(PROBE).then((r) => r.stdout, () => '');
    const units = out.split('\n').filter((l) => /\|LoadState=loaded(\||$)/.test(l)).map((l) => ({
      machineId: m.id, name: m.name, scope: l.split('|')[0], active: /\|ActiveState=active(\||$)/.test(l), enabled: /UnitFileState=enabled(\||$)/.test(l),
    }));
    return units.find((u) => u.active) || units.find((u) => u.enabled) || units[0] || null;
  }

  /** Start the service, wait until it answers, and return its address. */
  async start() {
    await this.look();
    if (this.running.length) return this.running[0].url;
    const unit = this.installed;
    if (!unit) throw new UserError('No peerChat was found that could be started.');
    const r = await this.machines.connection(unit.machineId).exec(unit.scope === 'user'
      ? '[ -n "$XDG_RUNTIME_DIR" ] || export XDG_RUNTIME_DIR="/run/user/$(id -u)"; systemctl --user start peerchat.service'
      : 'sudo -n systemctl start peerchat.service');
    if (r.code !== 0) throw new UserError(unit.scope === 'system' ? `Starting it needs the sudo password of ${unit.name}. Open a shell there and run: sudo systemctl start peerchat` : `peerChat did not start on ${unit.name}: ${r.stderr.trim()}`);
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await this.look();
      if (this.running.length) return this.running[0].url;
    }
    throw new UserError(`peerChat was started on ${unit.name}, but it doesn't answer on port ${this.port()}. Its log: journalctl --user -u peerchat`);
  }
}
