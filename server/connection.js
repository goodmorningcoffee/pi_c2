// One SSH connection to one machine. It stays up, reconnects by itself, and carries every terminal and command.
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import ssh2 from 'ssh2';
import { INFO_SCRIPT, attachCommand, parseInfo, sh } from './shell.js';

const RETRY_SECONDS = [2, 4, 8, 15, 30];
const REFRESH_MS = 15000;
const REFUSED_MS = 60000;
// OpenSSH allows 10 channels per connection. Commands need some of them too.
const MAX_TERMINALS = 8;
const BUSY = 'This machine allows no more SSH channels at the moment. Close a panel and try again.';
const isBusy = (err) => /channel open failure/i.test(err.message);

export const fingerprint = (key) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

/**
 * Read the host key a server claims to have, without logging in. A claim only: anyone can repeat a public key. It is
 * proven when a connection that insists on this key succeeds.
 */
export function probeHostKey(host, port = 22, timeout = 5000) {
  return new Promise((resolve) => {
    const client = new ssh2.Client();
    let found = null;
    const done = () => { clearTimeout(timer); client.destroy(); resolve(found); };
    const timer = setTimeout(done, timeout);
    client.on('error', done).on('close', done);
    client.connect({ host, port, username: 'probe', readyTimeout: timeout, hostVerifier: (key) => { found = fingerprint(key); return false; } });
  });
}

function explain(err) {
  if (err.level === 'client-authentication') return 'The machine refused this login. Check the username and password.';
  const byCode = {
    ECONNREFUSED: 'The machine is there, but SSH is not running on it.',
    EHOSTUNREACH: 'No route to this machine. Is it on, and are you on the same network?',
    ENETUNREACH: 'No route to this machine. Are you on the right network?',
    ETIMEDOUT: 'No answer. Is the machine on?',
    ENOTFOUND: 'This name was not found on the network.',
  };
  if (byCode[err.code]) return byCode[err.code];
  if (/timed out/i.test(err.message)) return 'No answer. Is the machine on?';
  return err.message;
}

const MAX_OUTPUT = 2 ** 20; // characters; pi-c2's own commands print far less

export class Connection extends EventEmitter {
  /**
   * @param {object} opts
   * @param {() => {host: string, port: number, hostKeys: string[]}} opts.target `hostKeys` empty = accept any; read on every attempt, so an address change is picked up
   * @param {() => Promise<{username: string, methods: object[]}>} opts.login
   * @param {() => boolean} [opts.patient] true while the machine restarts: keep trying, quickly
   * @param {boolean} [opts.once] connect once and never retry (used to test a login)
   */
  constructor({ target, login, once = false, patient = () => false }) {
    super();
    Object.assign(this, { target, login, once, patient });
    this.state = 'offline'; // offline | connecting | online | login-failed | hostkey-changed
    this.message = '';
    this.info = null;
    this.tries = 0;
    this.wanted = false;
    this.terminals = 0;
  }

  setState(state, message = '') {
    this.state = state;
    this.message = message;
    this.emit('change');
  }

  async start() {
    this.wanted = true;
    clearTimeout(this.retryTimer);
    if (this.state === 'connecting' || this.state === 'online') return;
    this.refusal = null;
    this.setState('connecting');
    const { host, port, hostKeys } = this.target();
    let login;
    try {
      login = await this.login();
    } catch (err) {
      return this.setState('login-failed', err.message);
    }
    if (!this.wanted) return this.setState('offline');

    const client = new ssh2.Client();
    this.client = client;
    let problem = null;
    let settled = false;
    const queue = [...login.methods];

    let refreshTimer;
    client.on('ready', () => {
      this.tries = 0;
      this.refusedSince = null;
      refreshTimer = setInterval(() => this.refresh(), REFRESH_MS);
      this.setState('online');
      this.refresh();
    });
    client.on('error', (err) => { problem ??= { state: err.level === 'client-authentication' ? 'login-failed' : 'offline', message: explain(err) }; });
    client.on('close', () => {
      if (settled) return;
      settled = true;
      clearInterval(refreshTimer);
      if (this.client === client) this.client = null;
      this.info = null;
      const end = this.refusal || problem || { state: 'offline', message: this.wanted ? 'The connection dropped.' : '' };
      // A machine that is still starting up refuses every login for a moment. That isn't a wrong password.
      // Only for a minute: after that it is a real refusal, and repeating it could lock the account.
      if (this.patient() && end.state === 'login-failed') {
        this.refusedSince ??= Date.now();
        if (Date.now() - this.refusedSince < REFUSED_MS) end.state = 'offline';
      } else this.refusedSince = null;
      this.setState(end.state, end.message);
      // Never repeat a refused login or a changed host key by itself: both need a person.
      if (this.wanted && !this.once && end.state === 'offline') {
        const wait = this.patient() ? 4 : RETRY_SECONDS[Math.min(this.tries++, RETRY_SECONDS.length - 1)];
        this.retryTimer = setTimeout(() => this.start(), wait * 1000);
      }
    });

    try {
      client.connect({
        host, port, username: login.username,
        readyTimeout: this.patient() ? 6000 : 12000, keepaliveInterval: 10000, keepaliveCountMax: 3,
        hostVerifier: (key) => {
          this.seenHostKey = fingerprint(key);
          if (!hostKeys.length || hostKeys.includes(this.seenHostKey)) return true;
          problem = {
            state: 'hostkey-changed',
            message: `This machine has a different host key than expected: ${this.seenHostKey}. Normal after a reinstall; otherwise something else may be answering at this address.`,
          };
          return false;
        },
        authHandler: (_left, _partial, next) => next(queue.shift() || false),
      });
    } catch (err) {
      problem = { state: 'login-failed', message: err.message };
      client.emit('close');
    }
  }

  /** Hang up, and stay away until a person has looked at it. */
  refuse(state, message) {
    this.refusal = { state, message };
    this.info = null;
    this.client?.end();
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    if (this.client) this.client.end();
    else this.setState('offline');
  }

  /** Resolves once connected, or rejects with the reason it could not. */
  async connectOnce() {
    const result = new Promise((resolve, reject) => {
      const check = () => {
        if (this.state === 'connecting') return;
        this.off('change', check);
        if (this.state === 'online') resolve();
        else reject(Object.assign(new Error(this.message || 'Could not connect.'), { state: this.state }));
      };
      this.on('change', check);
    });
    this.start();
    return result;
  }

  /** Run a command. Rejects when it did not finish; err.timedOut tells a hang from a lost connection. */
  async exec(script, options) {
    for (let tries = 0; ; tries++) {
      try { return await this.execOnce(script, options); } catch (err) {
        if (!isBusy(err)) throw err;
        if (tries === 5) throw new Error(BUSY);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
  }

  execOnce(script, { timeout = 15000, input = '' } = {}) {
    return new Promise((resolve, reject) => {
      if (this.state !== 'online') return reject(new Error('Not connected.'));
      this.client.exec(sh(script), (err, stream) => {
        if (err) return reject(err);
        let stdout = '', stderr = '', code = null, exited = false;
        const timer = setTimeout(() => { try { stream.signal('KILL'); } catch { /* not supported there */ } stream.close(); reject(Object.assign(new Error('The command took too long.'), { timedOut: true })); }, timeout);
        stream.setEncoding('utf8');
        stream.stderr.setEncoding('utf8');
        const keep = (d, err) => {
          if (err) stderr += d; else stdout += d;
          if (stdout.length + stderr.length < MAX_OUTPUT) return;
          clearTimeout(timer);
          stdout = stderr = '';
          stream.removeAllListeners('data').resume();
          stream.stderr.removeAllListeners('data').resume();
          stream.close();
          reject(new Error('The command printed too much.'));
        };
        stream.on('data', (d) => keep(d));
        stream.stderr.on('data', (d) => keep(d, true));
        stream.on('exit', (c) => { code = c; exited = true; });
        stream.on('close', () => {
          clearTimeout(timer);
          // Without an exit status we know nothing: the connection was cut, and the output may be cut too.
          if (exited) resolve({ code, stdout, stderr }); else reject(new Error('The connection closed.'));
        });
        stream.end(input);
      });
    });
  }

  async refresh() {
    const { client } = this;
    try {
      const { stdout } = await this.exec(INFO_SCRIPT);
      if (this.client !== client || this.state !== 'online') return;
      this.info = parseInfo(stdout);
      this.emit('change');
    } catch { /* dropped or slow: the close handler or the next refresh deals with it */ }
  }

  /** A terminal: attached to a tmux session, or a plain login shell when `session` is null. */
  openTerminal({ session, cols, rows }) {
    return new Promise((resolve, reject) => {
      if (this.state !== 'online') return reject(new Error('Not connected.'));
      if (this.terminals >= MAX_TERMINALS) return reject(new Error(`${MAX_TERMINALS} panels are open on this machine, the most one SSH connection can carry. Close one first.`));
      this.terminals++;
      const { client } = this;
      const pty = { term: 'xterm-256color', cols, rows, width: 0, height: 0 };
      let counted = true;
      const gone = () => { if (counted) { counted = false; this.terminals--; client.off('close', gone); } };
      client.once('close', gone);
      const done = (err, stream) => {
        if (err) { gone(); return reject(isBusy(err) ? new Error(BUSY) : err); }
        stream.on('close', gone);
        return resolve(stream);
      };
      if (session === null) this.client.shell(pty, done);
      else this.client.exec(attachCommand(session), { pty }, done);
    });
  }
}
