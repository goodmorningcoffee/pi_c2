// The saved machines, their logins, and what the last scan found.
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ssh2 from 'ssh2';
import { Connection, probeHostKey } from './connection.js';
import { cleanName, q, RUN_PREFIX, session as sessionTarget } from './shell.js';
import { scanNetwork } from './scan.js';
import { newId } from './store.js';

const KEY_FILE = 'id_ed25519';
const expandHome = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

export class UserError extends Error {}

/**
 * Is this the same hardware? Host keys can't tell: Pis made from one SD card image share them. Network card addresses
 * can; the hostname is the second best. null = can't tell.
 */
export function sameHardware(a, b) {
  if (a?.macs?.length && b?.macs?.length) return a.macs.some((x) => b.macs.includes(x));
  return a?.hostname && b?.hostname ? a.hostname === b.hostname : null;
}

const otherCards = (a, b) => !!(a.macs?.length && b.macs?.length) && !sameHardware(a, b);
const OTHER_MACHINE = 'Another machine answers at this address. It has the same host key, as copies of one SD card do, but a different network card. If the addresses changed, a scan sorts it out. If it is the same machine with another network card, choose Log in and tick the box.';

export class Machines extends EventEmitter {
  constructor(store, secrets) {
    super();
    this.store = store;
    this.secrets = secrets;
    this.connections = new Map();
    this.patient = new Set(); // machines that are restarting
    this.found = [];
    this.scan = { running: false, finishedAt: null, error: '' };
  }

  get list() { return this.store.data.machines; }
  get credentials() { return this.store.data.credentials; }

  machine(id) {
    const m = this.list.find((x) => x.id === id);
    if (!m) throw new UserError('This machine is no longer saved.');
    return m;
  }

  connection(id) {
    this.machine(id);
    return this.connections.get(id);
  }

  startAll() { for (const m of this.list) this.connect(m.id); }

  stopAll() { for (const c of this.connections.values()) c.stop(); }

  connect(id) {
    const m = this.machine(id);
    let conn = this.connections.get(id);
    if (!conn) {
      conn = new Connection({
        target: () => ({ host: m.host, port: m.port, hostKeys: [m.hostKey].filter(Boolean) }),
        login: () => this.loginFor(m.credentialId),
        patient: () => this.patient.has(id),
      });
      conn.on('change', () => {
        // Clones share a host key, so after an address change another Pi can answer here. Never work on the wrong one.
        if (conn.info && otherCards(m, conn.info)) return conn.refuse('hostkey-changed', OTHER_MACHINE);
        this.remember(m, conn.info);
        this.emit('change');
        if (conn.info?.runs.length) this.emit('runs-seen', id, conn.info.runs);
        return undefined;
      });
      this.connections.set(id, conn);
    }
    conn.start();
    return conn;
  }

  /** What the hardware is, for recognising it at another address. */
  remember(m, info) {
    if (!info || (m.hostname === info.hostname && String(m.macs) === String(info.macs))) return;
    Object.assign(m, { hostname: info.hostname, macs: info.macs });
    this.store.save();
    this.linkFound();
  }

  // --- logins ---

  /** pi-c2's own SSH key, made the first time it is needed. */
  appKey() {
    let priv = this.store.readPrivate(KEY_FILE);
    if (!priv?.trim()) {
      const pair = ssh2.utils.generateKeyPairSync('ed25519', { comment: 'pi-c2' });
      priv = pair.private;
      this.store.writePrivate(KEY_FILE, priv);
      this.store.writePrivate(`${KEY_FILE}.pub`, `${pair.public}\n`);
    }
    const key = ssh2.utils.parseKey(priv);
    if (key instanceof Error) throw new UserError(`pi-c2's own key is damaged (${path.join(this.store.dir, KEY_FILE)}). Delete that file and log in with a password again.`);
    return { private: priv, public: `${key.type} ${key.getPublicSSH().toString('base64')} pi-c2` };
  }

  async methodsFor({ kind, username, keyPath }, secret) {
    if (kind === 'appkey') return [{ type: 'publickey', username, key: this.appKey().private }];
    if (kind === 'agent') {
      if (!process.env.SSH_AUTH_SOCK) throw new UserError('No SSH agent is running on this computer.');
      return [{ type: 'agent', username, agent: process.env.SSH_AUTH_SOCK }];
    }
    if (kind === 'key') {
      const key = await fs.readFile(expandHome(keyPath)).catch(() => { throw new UserError(`Can't read the key file ${keyPath}.`); });
      const parsed = ssh2.utils.parseKey(key, secret || undefined);
      if (parsed instanceof Error) throw new UserError(`Can't use ${keyPath}: ${parsed.message}`);
      return [{ type: 'publickey', username, key, passphrase: secret || undefined }];
    }
    if (!secret) throw new UserError('No password is saved for this login. Enter it again.');
    return [
      { type: 'password', username, password: secret },
      { type: 'keyboard-interactive', username, prompt: (_n, _i, _l, prompts, finish) => finish(prompts.map(() => secret)) },
    ];
  }

  /** Only passwords and key files have a secret. Most key files have no passphrase, so go on without one if need be. */
  async secretFor({ id, kind }) {
    if (kind === 'password') return this.secrets.get(id);
    return kind === 'key' ? this.secrets.get(id).catch(() => null) : null;
  }

  async loginFor(credentialId) {
    const c = this.credentials.find((x) => x.id === credentialId);
    if (!c) throw new UserError('This machine has no saved login. Log in again.');
    return { username: c.username, methods: await this.methodsFor(c, await this.secretFor(c)) };
  }

  cleanCredential(input, old = {}) {
    const c = {
      kind: input.kind ?? old.kind,
      username: String(input.username ?? old.username ?? '').trim(),
      label: String(input.label ?? old.label ?? '').trim(),
      keyPath: String(input.keyPath ?? old.keyPath ?? '').trim(),
    };
    if (!['password', 'key', 'agent', 'appkey'].includes(c.kind)) throw new UserError('Choose how to log in.');
    if (!c.username) throw new UserError('Enter a username.');
    if (c.kind === 'key' && !c.keyPath) throw new UserError('Enter the path of the key file.');
    if (c.kind !== 'key') c.keyPath = '';
    c.label ||= c.username;
    return c;
  }

  async saveCredential(input) {
    const old = input.id ? this.credentials.find((c) => c.id === input.id) : null;
    if (input.id && !old) throw new UserError('This login no longer exists.');
    const clean = this.cleanCredential(input, old || {});
    const id = old?.id || newId();
    const kindChanged = old && old.kind !== clean.kind;
    if (clean.kind === 'password' && !input.secret && (!old || kindChanged)) throw new UserError('Enter a password.');
    if (input.secret) await this.secrets.set(id, input.secret);
    else if (kindChanged) await this.secrets.delete(id);
    if (old) Object.assign(old, clean);
    else this.credentials.push({ id, ...clean });
    this.store.save();
    if (old) for (const m of this.list) if (m.credentialId === id) this.reconnect(m.id);
    this.emit('change');
    return id;
  }

  async deleteCredential(id) {
    const users = this.list.filter((m) => m.credentialId === id).map((m) => m.name);
    if (users.length) throw new UserError(`${users.join(', ')} still uses this login. Change that first.`);
    await this.secrets.delete(id);
    this.store.data.credentials = this.credentials.filter((c) => c.id !== id);
    this.store.save();
    this.emit('change');
  }

  /** Try a saved login on a saved machine without touching its live connection. */
  async testCredential(id, machineId) {
    const m = this.machine(machineId);
    await this.tryLogin({ ...m, hostKeys: [m.hostKey] }, () => this.loginFor(id), async () => {});
  }

  async tryLogin(target, login, whenIn) {
    const conn = new Connection({ target: () => target, login, once: true });
    try {
      await conn.connectOnce();
      return await whenIn(conn);
    } catch (err) {
      throw err instanceof UserError ? err : new UserError(err.message);
    } finally {
      conn.stop();
    }
  }

  // --- machines ---

  /**
   * First login on a machine, or a new login for a saved one. With `installKey`, the password is used once to add
   * pi-c2's own key and is not saved. `expectedHostKey` is the key the person was shown: the login insists on it.
   */
  async login({ machineId, host, port, name, credentialId, installKey = false, expectedHostKey = null, acceptNewHostKey = false, ...input }) {
    const saved = machineId ? this.machine(machineId) : null;
    host = String(host ?? saved?.host ?? '').trim();
    port = Number(port || saved?.port || 22);
    if (!host || /[\s/]/.test(host)) throw new UserError('Enter an address, like 192.168.1.20 or mypi.local.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError('The port must be a number from 1 to 65535.');

    const existing = credentialId ? this.credentials.find((c) => c.id === credentialId) : null;
    if (credentialId && !existing) throw new UserError('This login no longer exists.');
    const draft = existing || this.cleanCredential(input);
    if (!existing && draft.kind === 'password' && !input.secret) throw new UserError('Enter a password.');
    const login = existing
      ? () => this.loginFor(existing.id)
      : async () => ({ username: draft.username, methods: await this.methodsFor(draft, input.secret) });

    // A saved machine's key counts at its address too, also when the address was typed in again. When the person accepts
    // a new key, that is the key they were shown; the old one stays welcome, in case the machine itself is back.
    const old = saved || this.list.find((m) => m.host === host && m.port === port);
    const target = { host, port, hostKeys: acceptNewHostKey && !expectedHostKey ? [] : [old?.hostKey, (acceptNewHostKey || !old) && expectedHostKey].filter(Boolean) };
    const result = await this.tryLogin(target, login, async (conn) => {
      await conn.refresh();
      const { hostname = '', macs = [] } = conn.info || {};
      if (old && !(saved && acceptNewHostKey) && otherCards(old, { macs })) throw new UserError(saved ? OTHER_MACHINE : `${old.name} is saved at this address, but another machine answers there now. If the addresses changed, a scan sorts it out. If you don't need ${old.name} any more, remove it first.`);
      if (installKey && draft.kind !== 'appkey') await this.installKey(conn);
      return { hostKey: conn.seenHostKey, hostname, macs };
    }).catch((err) => {
      if (old && !saved && /different host key/.test(err.message)) throw new UserError(`${old.name} is saved at this address, but another host key answers there. If this is a new machine, remove ${old.name} first. Otherwise choose Change login in its menu.`);
      throw err;
    });
    if (installKey && draft.kind !== 'appkey') {
      const appLogin = async () => ({ username: draft.username, methods: await this.methodsFor({ kind: 'appkey', username: draft.username }) });
      await this.tryLogin({ ...target, hostKeys: [result.hostKey] }, appLogin, async () => {}).catch(() => {
        throw new UserError("The key was added, but the machine doesn't accept key logins. Untick the key option to save the password instead.");
      });
    }

    let useCredential = existing?.id;
    if (installKey && draft.kind !== 'appkey') {
      const have = this.credentials.find((c) => c.kind === 'appkey' && c.username === draft.username);
      useCredential = have?.id || await this.saveCredential({ kind: 'appkey', username: draft.username, label: `${draft.username} (pi-c2 key)` });
    } else if (!existing) {
      useCredential = await this.saveCredential({ ...draft, secret: input.secret });
    }
    // Decided last, so two logins at the same moment end up as one machine. The same Pi may also have two addresses.
    const mine = this.list.filter((m) => this.usernameOf(m) === draft.username);
    const live = this.machineAt({ host, port, hostKey: result.hostKey });
    const same = saved || mine.find((m) => m.host === host && m.port === port) || mine.find((m) => m === live)
      || mine.find((m) => m.macs?.length && result.macs.length && m.hostKey === result.hostKey && sameHardware(m, result));
    if (same && !saved && this.connections.get(same.id)?.state === 'online') ({ host, port } = same); // its address works: keep it
    const machine = same || { id: newId() };
    const oldCredential = machine.credentialId;
    Object.assign(machine, {
      name: cleanName(name) || machine.name || cleanName(result.hostname) || host,
      host, port, hostKey: result.hostKey, credentialId: useCredential, hostname: result.hostname, macs: result.macs,
    });
    if (!same) this.list.push(machine);
    this.store.save();
    // A login that was replaced and that nothing else uses would only be a leftover password.
    if (oldCredential && oldCredential !== useCredential && !this.list.some((m) => m.credentialId === oldCredential)) {
      await this.deleteCredential(oldCredential);
    }
    this.linkFound();
    this.reconnect(machine.id);
    return machine.id;
  }

  async installKey(conn) {
    const line = this.appKey().public;
    const r = await conn.exec(`
      umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys || exit 1
      grep -qxF ${q(line)} ~/.ssh/authorized_keys && exit 0
      [ -z "$(tail -c 1 ~/.ssh/authorized_keys)" ] || echo >> ~/.ssh/authorized_keys
      echo ${q(line)} >> ~/.ssh/authorized_keys`);
    if (r.code !== 0) throw new UserError(`Couldn't add the key: ${r.stderr.trim() || 'unknown error'}`);
  }

  usernameOf(m) { return this.credentials.find((c) => c.id === m.credentialId)?.username || ''; }

  reconnect(id) {
    const old = this.connections.get(id);
    if (old) { old.removeAllListeners(); old.stop(); this.connections.delete(id); }
    this.connect(id);
  }

  rename(id, name) {
    const clean = cleanName(name);
    if (!clean) throw new UserError('Enter a name.');
    this.machine(id).name = clean;
    this.store.save();
    this.emit('change');
  }

  async remove(id) {
    const m = this.machine(id);
    const conn = this.connections.get(id);
    if (conn) { conn.removeAllListeners(); conn.stop(); this.connections.delete(id); }
    this.store.data.machines = this.list.filter((x) => x.id !== id);
    this.store.save();
    if (!this.list.some((x) => x.credentialId === m.credentialId)) await this.deleteCredential(m.credentialId);
    this.linkFound();
    this.emit('change');
  }

  async newSession(id, name) {
    const conn = this.connection(id);
    const r = await conn.exec(`tmux new-session -d -s ${q(name)}`);
    if (r.code !== 0) throw new UserError(r.stderr.trim() || 'tmux could not start a session.');
    await conn.refresh();
  }

  /** The session list is stale: get it before the page acts on it. */
  async refreshSessions(id) { await this.connections.get(id)?.refresh(); }

  async sessionExists(id, name) {
    return (await this.connection(id).exec(`tmux has-session -t ${sessionTarget(name)}`)).code === 0;
  }

  // --- the network ---

  async runScan() {
    if (this.scan.running) return;
    this.scan = { ...this.scan, running: true, error: '' };
    this.emit('change');
    try {
      this.found = await scanNetwork({
        extraSubnets: this.store.data.settings.extraSubnets,
        known: [...this.list, ...this.found.filter((d) => d.ssh)].map((d) => d.host),
        probeHostKey,
      });
      this.scan.finishedAt = Date.now();
      this.linkFound();
      await this.followMovedMachines();
      this.linkFound();
    } catch (err) {
      this.scan.error = err.message;
    }
    this.scan.running = false;
    this.emit('change');
  }

  /** Whose address is this? Only a connected machine can be sure of its own addresses. */
  machineAt(d) {
    const online = (m) => this.connections.get(m.id)?.state === 'online';
    const here = (m) => m.host === d.host && m.port === d.port;
    return this.list.find((m) => online(m) && (here(m) || (m.hostKey === d.hostKey && this.connections.get(m.id).info?.ips.includes(d.host))))
      || this.list.find((m) => here(m) && m.hostKey === d.hostKey) || this.list.find(here)
      || this.list.find((m) => d.mac && m.macs?.includes(d.mac) && (!d.hostKey || d.hostKey === m.hostKey));
  }

  /**
   * Saved machines that got a new address, possibly each other's. The host key says where to look. A login there has to
   * prove both the key and that it is the same hardware, before the address is changed.
   */
  async followMovedMachines() {
    const online = (m) => this.connections.get(m.id)?.state === 'online';
    const moves = await Promise.all(this.list.filter((m) => !online(m)).map(async (m) => {
      const places = this.found.filter((d) => d.hostKey && d.hostKey === m.hostKey && !(d.host === m.host && d.port === m.port) && !this.list.some((x) => online(x) && this.machineAt(d) === x));
      const answers = await Promise.all(places.map((d) => this.tryLogin({ host: d.host, port: d.port, hostKeys: [m.hostKey] }, () => this.loginFor(m.credentialId), async (conn) => {
        await conn.refresh();
        return sameHardware(m, conn.info);
      }).catch(() => false)));
      const place = places[answers.indexOf(true)] || (places.length === 1 && answers[0] === null ? places[0] : null);
      return place && { m, host: place.host, port: place.port };
    }));
    for (const move of moves) {
      if (!move || !this.list.includes(move.m) || online(move.m)) continue;
      Object.assign(move.m, { host: move.host, port: move.port });
      this.reconnect(move.m.id);
    }
    if (moves.some(Boolean)) this.store.save();
  }

  linkFound() {
    for (const d of this.found) d.machineId = this.machineAt(d)?.id || null;
  }

  // --- what the page sees: never a secret ---

  view(reboots) {
    return {
      machines: this.list.map((m) => {
        const c = this.connections.get(m.id);
        return {
          id: m.id, name: m.name, host: m.host, port: m.port, hostKey: m.hostKey, credentialId: m.credentialId,
          username: this.credentials.find((x) => x.id === m.credentialId)?.username || '',
          state: c?.state || 'offline', message: c?.message || '',
          newHostKey: c?.state === 'hostkey-changed' ? c.seenHostKey : null,
          model: c?.info?.model || '', rebootNeeded: c?.info?.rebootNeeded || false, ready: !!c?.info,
          hasTmux: c?.info?.hasTmux || false,
          reboot: reboots?.view(m.id) || null,
          sessions: (c?.info?.sessions || []).filter((s) => !s.name.startsWith(RUN_PREFIX)),
        };
      }),
      credentials: this.credentials.map(({ id, kind, label, username, keyPath }) => ({ id, kind, label, username, keyPath })),
      found: this.found,
      scan: this.scan,
      secretsIn: this.secrets.label,
    };
  }
}
