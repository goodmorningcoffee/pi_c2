// Who may use the page. A login link carries a code that works once, for a short time. The page trades it for a session
// token, which it keeps in its own storage: unlike a cookie, that is never sent to another server on this computer.
import { createHash, randomBytes } from 'node:crypto';

const CODE_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const SESSION_MS = 30 * DAY_MS; // counted from the last use
export const hash = (s) => createHash('sha256').update(String(s)).digest('hex');

export class Sessions {
  constructor(store) {
    this.store = store;
    this.codes = new Map(); // hash -> expiry
    let saved = [];
    try { saved = JSON.parse(store.readPrivate('sessions.json') || '[]'); } catch { /* damaged: everyone needs a new link */ }
    // Only hashes are on disk. Keeping them lets an open page carry on after a restart.
    this.sessions = new Map((Array.isArray(saved) ? saved : []).filter((s) => s?.until > Date.now()).map((s) => [s.hash, s.until]));
  }

  newCode() {
    const code = randomBytes(24).toString('base64url');
    this.codes.set(hash(code), Date.now() + CODE_MS);
    return code;
  }

  /** A session token for a valid code, or null. */
  exchange(code) {
    const key = hash(code);
    const until = this.codes.get(key);
    this.codes.delete(key);
    if (!until || until < Date.now()) return null;
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(hash(token), Date.now() + SESSION_MS);
    this.sessions = new Map([...this.sessions].slice(-20));
    this.save();
    return token;
  }

  save() { this.store.writePrivate('sessions.json', JSON.stringify([...this.sessions].map(([h, u]) => ({ hash: h, until: u })))); }

  isValid(token) {
    const key = hash(token || '');
    const until = this.sessions.get(key) || 0;
    if (until <= Date.now()) return false;
    if (until < Date.now() + SESSION_MS - DAY_MS) { this.sessions.set(key, Date.now() + SESSION_MS); this.save(); }
    return true;
  }
}
