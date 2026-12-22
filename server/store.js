// Settings on disk: one JSON file in a folder only your user can read. No passwords: those are in secrets.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';

export const IN_DOCKER = process.env.PI_C2_DOCKER === '1'; // set in the Dockerfile

export const newId = () => randomBytes(6).toString('hex');

export function defaultDataDir() {
  if (process.env.PI_C2_HOME) return process.env.PI_C2_HOME;
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'pi-c2');
}

const defaults = () => ({
  version: 1,
  machines: [],
  credentials: [],
  macros: [
    { id: newId(), name: 'Update packages', command: 'sudo apt update && sudo apt full-upgrade -y', confirm: false },
    { id: newId(), name: 'Health check', command: 'uptime; free -h; df -h /; vcgencmd measure_temp 2>/dev/null || true', confirm: false },
  ],
  layouts: {},
  currentLayout: null,
  settings: { minCols: 80, fontSize: 13, peerchatPort: 8090, scanAtStart: true, extraSubnets: [], links: [] },
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

export function readLock(store) {
  try { return JSON.parse(store.readPrivate('lock') || 'null'); } catch { return null; } // damaged: the same as none
}

/** One pi-c2 per settings folder: two would overwrite each other's settings. The error carries the one that `running`. */
export async function lock(store) {
  const old = readLock(store);
  if (old?.port) {
    const answer = await isPiC2(old);
    // No answer in time may be a suspended pi-c2, if its process is there. Its number means nothing when it runs in Docker.
    if (answer === true || (answer === 'slow' && alive(old.pid))) throw Object.assign(new Error('pi-c2 is already running with these settings.'), { running: old });
  }
  const secret = randomBytes(24).toString('base64url'); // proves that whoever asks for a link can read this folder
  return {
    secret,
    take: (port) => store.writePrivate('lock', JSON.stringify({ port, pid: process.pid, secret, docker: IN_DOCKER })),
    release: () => fs.rmSync(path.join(store.dir, 'lock'), { force: true }),
  };
}

/** Shows knowledge of the lock's secret without giving it away. */
export const proof = (secret, nonce) => createHmac('sha256', secret).update(String(nonce)).digest('hex');

/** Is that really the pi-c2 of this folder? The port may belong to somebody else's program by now. true, false or 'slow'. */
function isPiC2({ port, secret }) {
  const nonce = newId();
  return fetch(`http://127.0.0.1:${port}/ping?nonce=${nonce}`, { signal: AbortSignal.timeout(1500) })
    .then(async (r) => (await r.text()) === `pi-c2 ${proof(secret, nonce)}`)
    .catch((err) => (err.name === 'TimeoutError' ? 'slow' : false));
}

/** A new login link from the pi-c2 that is already running, or null. */
export const askForLink = async ({ port, secret }) => (await isPiC2({ port, secret })) !== true ? null : fetch(`http://127.0.0.1:${port}/link`, { method: 'POST', headers: { authorization: secret }, signal: AbortSignal.timeout(2000) })
  .then((r) => (r.ok ? r.json() : null), () => null);

export class Store {
  constructor(dir = defaultDataDir()) {
    dir = path.resolve(dir);
    this.dir = dir;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    } catch (err) {
      throw new Error(`pi-c2 can't use its settings folder ${dir} (${err.code}). It has to belong to the user that runs pi-c2.${IN_DOCKER ? ' Docker makes a missing folder as root: stop the container, remove that empty folder, make it yourself with mkdir, and start again.' : ''}`);
    }
    this.file = path.join(dir, 'config.json');
    this.data = defaults();
    if (fs.existsSync(this.file)) {
      let saved;
      try {
        saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (err) {
        throw new Error(`${this.file} is not valid JSON (${err.message}). Fix it or move it away, then start again.`);
      }
      this.data = { ...this.data, ...saved, settings: { ...this.data.settings, ...saved.settings } };
    } else {
      this.save();
    }
  }

  save() { this.writePrivate('config.json', JSON.stringify(this.data, null, 2) + '\n'); }

  // Write to a temporary file first, and make sure it is on the disk, so a crash or a power cut never leaves half a file.
  writePrivate(name, text) {
    const file = path.join(this.dir, name);
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    return file;
  }

  readPrivate(name) {
    try { return fs.readFileSync(path.join(this.dir, name), 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }
}
