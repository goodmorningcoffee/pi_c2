// Restarting machines, and proving that it happened: Linux makes a new boot id at every start, so a new id after
// reconnecting means a real reboot, and the old id means only the connection dropped.
import { UserError } from './machines.js';
import { RUN_PREFIX, q, session } from './shell.js';

const CHECK = `
sudo -n true 2>/dev/null && echo nopassword
for p in apt apt-get dpkg; do pgrep -x $p >/dev/null 2>&1 && echo packages; done
exit 0`;
const START = `
IFS= read -r password
printf '%s\\n' "$password" | sudo -S -p '' sh -c 'if command -v systemctl >/dev/null 2>&1; then systemctl reboot; else reboot; fi'`;

export class Reboots {
  constructor(machines, runs, { notStartedMs = 90000, notBackMs = 300000 } = {}) {
    Object.assign(this, { machines, runs, timing: { notStartedMs, notBackMs } });
    this.records = new Map(); // machine id -> {phase: stopping | down | starting | back | failed, ...}
    machines.on('change', () => this.look());
    this.timer = setInterval(() => this.look(), 1000);
  }

  close() { clearInterval(this.timer); }

  view(id) {
    const r = this.records.get(id);
    return r ? { phase: r.phase, startedAt: r.startedAt, endedAt: r.endedAt, message: r.message } : null;
  }

  isActive(id) { return ['stopping', 'down', 'starting'].includes(this.records.get(id)?.phase); }

  /** What to know before rebooting: who needs a sudo password, and who is in the middle of something. */
  async check() {
    const online = this.machines.list.filter((m) => this.machines.connections.get(m.id)?.state === 'online');
    return Promise.all(online.map(async (m) => {
      const conn = this.machines.connection(m.id);
      const out = await conn.exec(CHECK).then((r) => r.stdout, () => '');
      const running = this.runs.activeOn(m.id);
      if (/packages/.test(out) && !running.length) running.push('a package install');
      return { id: m.id, name: m.name, needsPassword: !/nopassword/.test(out), running };
    }));
  }

  async start({ machines, restoreSessions = true }) {
    if (!Array.isArray(machines) || !machines.length) throw new UserError('Tick at least one machine.');
    const todo = machines.filter((m) => !this.isActive(m.id));
    const results = await Promise.allSettled(todo.map((m) => this.startOne(m.id, String(m.password || ''), restoreSessions)));
    // Per machine, so that trying again after a wrong password doesn't restart the others twice.
    return { problems: todo.map((m, i) => ({ id: m.id, message: results[i].reason?.message })).filter((p) => p.message) };
  }

  async startOne(id, password, restoreSessions) {
    const { name } = this.machines.machine(id);
    const conn = this.machines.connection(id);
    if (conn?.state !== 'online') throw new UserError(`${name} is not connected.`);
    await conn.refresh();
    const record = {
      phase: 'stopping', startedAt: Date.now(), endedAt: null, message: '', dropped: false, bootId: conn.info?.bootId || '',
      sessions: restoreSessions ? (conn.info?.sessions || []).map((s) => s.name).filter((n) => !n.startsWith(RUN_PREFIX)) : [],
    };
    this.records.set(id, record);
    this.machines.patient.add(id);
    this.machines.emit('change');
    // The connection may drop before the answer arrives. That is what we want, so only a clear refusal is a failure.
    const r = await conn.exec(START, { input: `${password}\n`, timeout: 30000 }).catch(() => ({ code: null }));
    if (r.code) {
      this.records.delete(id);
      this.machines.patient.delete(id);
      this.machines.emit('change');
      throw new UserError(/password|sorry/i.test(r.stderr) ? `${name}: sudo did not accept the password.` : `${name}: ${r.stderr.trim().split('\n').pop() || 'the reboot command failed.'}`);
    }
  }

  look() {
    for (const [id, r] of this.records) {
      if (r.phase === 'back' || r.finishing) continue;
      const conn = this.machines.connections.get(id);
      if (!conn) { this.records.delete(id); this.machines.patient.delete(id); continue; }
      const waited = Date.now() - r.startedAt;
      if (conn.state !== 'online') {
        r.dropped = true;
        if (conn.state === 'login-failed' && !r.refused) { r.refused = true; this.fail(id, r, 'It is back, but it refuses the login. Choose Change login in its menu.'); continue; }
        if (r.phase === 'stopping' || r.phase === 'starting') this.set(r, 'down');
        else if (r.phase === 'down' && waited > this.timing.notBackMs) {
          this.fail(id, r, `Not back after ${Math.round(waited / 60000)} min. Check its power and network. pi-c2 keeps trying.`);
        }
      } else if (conn.info) {
        const changed = r.bootId ? !!conn.info.bootId && conn.info.bootId !== r.bootId : r.dropped;
        if (changed) this.finish(id, r, conn);
        else if (waited > this.timing.notStartedMs) {
          this.fail(id, r, 'It did not restart: it is still running since before the reboot. Try again, or run sudo reboot in a shell.');
        }
      } else if (r.phase === 'down') this.set(r, 'starting');
    }
  }

  fail(id, r, message) {
    this.machines.patient.delete(id);
    this.set(r, 'failed', message);
  }

  async finish(id, r, conn) {
    r.finishing = true;
    const script = r.sessions.map((s) => `tmux has-session -t ${session(s)} 2>/dev/null || tmux new-session -d -s ${q(s)}`).join('\n');
    if (script) await conn.exec(script).catch(() => {});
    await conn.refresh();
    r.finishing = false;
    r.endedAt = Date.now();
    this.machines.patient.delete(id);
    this.set(r, 'back', r.bootId ? '' : "This system has no boot id, so pi-c2 only knows that it went away and came back.");
  }

  set(r, phase, message = '') {
    if (r.phase === phase && r.message === message) return;
    Object.assign(r, { phase, message });
    if (phase === 'failed') r.endedAt ??= Date.now();
    this.machines.emit('change');
  }
}
