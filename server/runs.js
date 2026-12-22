// Macros: one command on many machines at once. Each run lives in its own tmux session, so losing the connection in the
// middle of an upgrade doesn't stop it, and you can open it to answer a question.
import { EventEmitter } from 'node:events';
import { UserError } from './machines.js';
import { busiest, explainFailure, forceStopScript, ignoredStop, lockProblem, parseProcesses, processScript, quietProblem, unreachable, unresponsive } from './health.js';
import { RUN_PREFIX, looksLikePrompt, packRun, pane, q, session } from './shell.js';
import { newId } from './store.js';

const POLL_MS = 1000;
const KEEP_RUNS = 10;
const KEEP_CHARS = 12000;
const FINAL = new Set(['done', 'failed', 'error']);
const going = (run) => run.targets.some((t) => !FINAL.has(t.state));

export class Runs extends EventEmitter {
  constructor(machines, { quietMs = 60000, checkMs = 10000, ignoredStopMs = 6000, offlineMs = 30000, hangMs = 30000, graceMs = 10000 } = {}) {
    super();
    this.timing = { quietMs, checkMs, ignoredStopMs, offlineMs, hangMs, graceMs };
    this.known = new Set(); // every run session we have handled, so a late report can't bring one back
    this.machines = machines;
    this.runs = [];
    machines.on('runs-seen', (id, seen) => this.adopt(id, seen));
  }

  /**
   * Run a command on some machines. The same command keeps one entry in the list: running it again replaces each
   * machine's old result. A machine still busy with it is skipped, because two upgrades at once only block each other.
   */
  start({ name, command, machineIds }) {
    command = String(command || '').trim();
    if (!command) throw new UserError('Enter a command.');
    if (!Array.isArray(machineIds) || !machineIds.length) throw new UserError('Tick at least one machine.');
    name ||= command;
    const chosen = [...new Set(machineIds)].map((id) => this.machines.machine(id));
    const run = this.runs.find((r) => r.name === name && r.command === command) || { id: newId(), name, command, targets: [] };
    const busy = chosen.filter((m) => run.targets.some((t) => t.machineId === m.id && !FINAL.has(t.state)));
    const free = chosen.filter((m) => !busy.includes(m));
    run.hidden = false;
    run.hideWhenDone = false;
    if (!free.length) {
      this.emit('change');
      throw new UserError(`${name} is still running on ${busy.map((m) => m.name).join(', ')}.`);
    }
    for (const m of free) {
      const t = this.target(run, m, RUN_PREFIX + newId(), Date.now());
      this.drive(run, t);
    }
    this.runs = [run, ...this.runs.filter((r) => r !== run)];
    // Forget old finished runs, never one that is still going.
    this.runs = this.runs.filter((r, i) => i < KEEP_RUNS || going(r));
    this.emit('change');
    return { id: run.id, skipped: busy.map((m) => m.name) };
  }

  /** Give a machine a fresh place in a run, replacing its old result. */
  target(run, machine, sessionName, startedAt) {
    const t = {
      machineId: machine.id, machineName: machine.name, session: sessionName, state: 'starting', code: null, output: '',
      message: '', health: null, startedAt, lastOutputAt: Date.now(), endedAt: null,
    };
    this.known.add(sessionName);
    const at = run.targets.findIndex((x) => x.machineId === machine.id);
    if (at < 0) run.targets.push(t); else run.targets[at] = t;
    return t;
  }

  // --- surviving a restart ---
  // The list is saved here, and tmux on each machine holds the truth: a command that finishes while pi-c2 is off keeps
  // its screen and exit code there until we read them.

  /** Call once, after the machines have started connecting. */
  resume() {
    let saved = [];
    try { saved = JSON.parse(this.machines.store.readPrivate('runs.json') || '[]'); } catch { /* damaged: the machines still know what is running */ }
    if (!Array.isArray(saved)) saved = [];
    for (const run of saved.filter((r) => Array.isArray(r?.targets))) {
      run.targets = run.targets.filter((t) => this.machines.list.some((m) => m.id === t.machineId));
      if (!run.targets.length) continue;
      this.runs.push(run);
      for (const t of run.targets) {
        this.known.add(t.session);
        if (FINAL.has(t.state)) continue;
        Object.assign(t, { state: 'running', health: null, forced: false, stopAt: null, lastOutputAt: Date.now() });
        this.watch(run, t);
      }
    }
    this.on('change', () => { if (!this.closed) this.saveTimer ??= setTimeout(() => this.save(), 1000); });
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    // Losing the history is a pity; it must not stop the runs, or the shutdown.
    try { this.machines.store.writePrivate('runs.json', JSON.stringify(this.runs)); } catch (err) { console.error(`Couldn't save the macro runs: ${err.message}`); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.save();
  }

  /** Runs that a machine reports and we have no record of: follow them again, so a hung one can't go unnoticed. */
  adopt(machineId, seen) {
    for (const s of seen) {
      if (this.known.has(s.session)) { this.tidy(machineId, s); continue; }
      this.known.add(s.session);
      let run = this.runs.find((r) => r.name === s.name && r.command === s.command);
      if (!run || run.targets.some((t) => t.machineId === machineId && !FINAL.has(t.state))) {
        run = { id: newId(), name: s.name, command: s.command, targets: [] };
        this.runs.push(run);
      }
      const t = this.target(run, this.machines.machine(machineId), s.session, s.startedAt);
      this.set(t, { state: 'running' });
      this.watch(run, t);
    }
  }

  /**
   * Remove a finished run's tmux session once its result has been read. Not at once: another pi-c2, on another computer,
   * may be following the same run.
   */
  tidy(machineId, { session: name, dead }) {
    const t = this.runs.flatMap((r) => r.targets).find((x) => x.session === name);
    if (!dead || (t && (!FINAL.has(t.state) || Date.now() - t.endedAt < this.timing.graceMs))) return;
    this.machines.connections.get(machineId)?.exec(`tmux kill-session -t ${session(name)}`).catch(() => {});
  }

  set(t, values) {
    if (Object.entries(values).every(([k, v]) => t[k] === v)) return;
    if (values.output !== undefined && values.output !== t.output) t.lastOutputAt = Date.now();
    Object.assign(t, values);
    if (FINAL.has(t.state)) { t.endedAt ??= Date.now(); this.forgetHidden(); }
    this.emit('change');
  }

  async drive(run, t) {
    const s = t.session;
    try {
      const conn = this.machines.connection(t.machineId);
      if (conn?.state !== 'online') throw new Error('Not connected.');
      if (conn.info && !conn.info.hasTmux) throw new Error('tmux is not installed on this machine. Open a plain shell and run: sudo apt install tmux');
      // remain-on-exit keeps the finished screen and its exit code until we have read them.
      const r = await conn.exec(`tmux new-session -d -s ${q(s)} -x 120 -y 40 ${q(`${run.command}\n`)} \\; set-option -w -t ${pane(s)} remain-on-exit on \\; set-option -t ${session(s)}: @pi_c2_run ${packRun(run.name, run.command)}`);
      if (r.code !== 0) throw new Error(r.stderr.trim() || 'tmux could not start the command.');
    } catch (err) {
      // If it did start before the connection was cut, the next look at the machine finds it again.
      this.known.delete(s);
      return this.set(t, { state: 'error', message: err.message });
    }
    this.set(t, { state: 'running' });
    this.watch(run, t);
  }

  async watch(run, t) {
    const s = t.session;
    const memo = {}; // what the last health check saw
    while (!FINAL.has(t.state) && !this.closed) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (FINAL.has(t.state)) return;
      const conn = this.machines.connections.get(t.machineId);
      if (!conn) return this.set(t, { state: 'error', message: 'The machine was removed.' });
      if (conn.state !== 'online') {
        memo.offlineSince ??= Date.now();
        if (Date.now() - memo.offlineSince > this.timing.offlineMs && t.health?.kind !== 'offline') this.set(t, { health: unreachable(t.machineName) });
        continue;
      }
      memo.offlineSince = null;
      memo.askedAt ??= Date.now();
      try {
        const r = await conn.exec(`tmux display-message -p -t ${pane(s)} '#{pane_dead}|#{pane_dead_status}|#{alternate_on}' && tmux capture-pane -p -J -S -300 -t ${pane(s)}`);
        memo.askedAt = null;
        if (FINAL.has(t.state) || t.forced) continue;
        if (r.code !== 0) return this.set(t, { state: 'error', health: null, message: 'It ended without a result: the machine restarted, or the tmux session was closed.' });
        const cut = r.stdout.indexOf('\n');
        const [dead, status, alternate] = r.stdout.slice(0, cut).split('|');
        // tmux draws "Pane is dead" itself; it isn't the command's output.
        const output = r.stdout.slice(cut + 1).trimEnd().replace(/\n*Pane is dead \([^\n]*\)$/, '').trimEnd().slice(-KEEP_CHARS);
        if (dead === '1') {
          const code = status === '' ? null : Number(status);
          this.set(t, { state: code === 0 ? 'done' : 'failed', code, output, message: '', health: code === 0 ? null : explainFailure({ command: run.command, output, code }) });
          setTimeout(() => conn.refresh(), this.timing.graceMs + 500).unref();
          return undefined;
        }
        const asks = alternate === '1' || looksLikePrompt(output);
        this.set(t, { state: asks ? 'waiting' : 'running', output, message: '' });
        const health = await this.check(conn, t, memo, asks);
        if (!FINAL.has(t.state) && JSON.stringify(health) !== JSON.stringify(t.health)) this.set(t, { health });
      } catch (err) {
        // Dropped or slow. Connected and no answer in time, again and again, means the machine itself is in trouble.
        if (!err.timedOut) memo.askedAt = null;
        else if (conn.state === 'online' && memo.askedAt && Date.now() - memo.askedAt > this.timing.hangMs) this.set(t, { health: unresponsive(t.machineName) });
      }
    }
    return undefined;
  }

  async check(conn, t, memo, asks) {
    const { quietMs, checkMs, ignoredStopMs } = this.timing;
    if (t.stopAt && Date.now() - t.stopAt > ignoredStopMs) return ignoredStop;
    if (asks) return null;
    const lock = lockProblem(t.output);
    if (lock) return lock;
    if (Date.now() - t.lastOutputAt < quietMs) { memo.processes = null; return null; }
    if (memo.processes && Date.now() - memo.at < checkMs) return t.health;
    const now = parseProcesses((await conn.exec(processScript(t.session))).stdout);
    const before = memo.processes;
    Object.assign(memo, { processes: now, at: Date.now() });
    // One look can't tell work from waiting: compare two.
    return before && now.length ? quietProblem(busiest(before, now)) : t.health;
  }

  /** Ctrl-C in the run, the same as pressing it yourself. */
  async cancel(runId, machineId) {
    const t = this.find(runId).targets.find((x) => x.machineId === machineId);
    if (!t || FINAL.has(t.state)) throw new UserError('This run has already ended.');
    const r = await this.machines.connection(machineId).exec(`tmux send-keys -t ${pane(t.session)} C-c`);
    if (r.code !== 0) throw new UserError('This run has already ended.');
    t.stopAt ??= Date.now();
  }

  /** Kill the command and everything it started. */
  async forceStop(runId, machineId) {
    const run = this.find(runId);
    const t = run.targets.find((x) => x.machineId === machineId);
    if (!t || FINAL.has(t.state)) throw new UserError('This run has already ended.');
    t.forced = true;
    try {
      const r = await this.machines.connection(machineId).exec(forceStopScript(t.session));
      const left = r.stdout.trim().split(/\s+/).filter((x) => /^\d+$/.test(x));
      const message = left.length ? `Still alive after a kill: process ${left.join(', ')}. It belongs to root and sudo needs a password there. Open a plain shell and run: sudo kill -9 ${left.join(' ')}` : '';
      this.set(t, { state: 'failed', code: null, message, health: explainFailure({ command: run.command, output: t.output, code: null, forced: true }) });
      this.machines.connection(machineId).refresh();
    } catch (err) {
      t.forced = false;
      throw new UserError(`Couldn't force stop it on ${t.machineName}: ${err.message}`);
    }
  }

  /** Names of the runs that are still going on a machine. */
  activeOn(machineId) {
    return this.runs.filter((r) => r.targets.some((t) => t.machineId === machineId && !FINAL.has(t.state))).map((r) => r.name);
  }

  find(id) {
    const run = this.runs.find((r) => r.id === id);
    if (!run) throw new UserError('This run is no longer listed.');
    return run;
  }

  /** Take a run off the list. One that is still going carries on unless `stop` or `force` is set. */
  async dismiss(id, { stop = false, force = false } = {}) {
    const run = this.find(id);
    if (stop || force) {
      const active = run.targets.filter((t) => !FINAL.has(t.state));
      const results = await Promise.allSettled(active.map((t) => (force ? this.forceStop(id, t.machineId) : this.cancel(id, t.machineId))));
      const missed = active.filter((t, i) => results[i].status === 'rejected' && !FINAL.has(t.state)).map((t) => t.machineName);
      if (missed.length) throw new UserError(`Couldn't stop it on ${missed.join(', ')}. Is it connected?`);
    }
    if (stop) run.hideWhenDone = true; // a program may ignore Ctrl-C, so it stays in view until it has really ended
    else run.hidden = true; // still known while it runs, so it can't be started twice by accident
    this.forgetHidden();
    this.emit('change');
  }

  clearFinished() {
    for (const r of this.runs) if (!going(r)) r.hidden = true;
    this.forgetHidden();
    this.emit('change');
  }

  forgetHidden() { this.runs = this.runs.filter((r) => !(r.hidden || r.hideWhenDone) || going(r)); }

  view() { return this.runs.filter((r) => !r.hidden); }
}
