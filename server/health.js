// Is a run stuck, and what should you do about it? Judged from its output, its processes and how long it has been quiet.
import { pane } from './shell.js';

/** Prints one line for every process started by the run: p|pid|state|cpu ticks|name */
export const processScript = (session) => `
root=$(tmux display-message -p -t ${pane(session)} '#{pane_pid}') || exit 1
ps -eo pid=,ppid= | awk -v r="$root" 'function walk(p,  a, n, i) { print p; n = split(kids[p], a, " "); for (i = 1; i <= n; i++) walk(a[i]) } { kids[$2] = kids[$2] " " $1 } END { walk(r) }' | while read -r p; do
  s=$(cat "/proc/$p/stat" 2>/dev/null) || continue
  name=\${s#*(}; name=\${name%)*}
  set -- \${s##*) }
  echo "p|$p|$1|$((\${12} + \${13}))|$name"
done`;

export function parseProcesses(text) {
  return text.split('\n').filter((l) => l.startsWith('p|')).map((l) => {
    const [, pid, stat, ticks, ...name] = l.split('|');
    return { pid: Number(pid), stat, ticks: Number(ticks), name: name.join('|') };
  });
}

/** The process that did some work between two looks, or null when nothing moved. */
export function busiest(before, now) {
  const old = new Map(before.map((p) => [p.pid, p.ticks]));
  const worked = now.map((p) => ({ ...p, used: old.has(p.pid) ? p.ticks - old.get(p.pid) : 5 })).sort((a, b) => b.used - a.used)[0];
  if (worked?.used >= 5) return worked.name;
  return now.find((p) => p.stat === 'D' || p.stat === 'R')?.name || null; // reading a disk, or running right now
}

const REPAIR = 'sudo dpkg --configure -a && sudo apt-get install -f -y';
export const usesApt = (command) => /\b(apt|apt-get|dpkg|aptitude)\b/.test(command);
const tail = (output) => output.split('\n').slice(-6).join(' ');

/** Waiting for another package tool is clear from the output, without waiting for silence. */
export function lockProblem(output) {
  const m = /Waiting for cache lock.*?held\s+by process (\d+) \((.+?)\)/.exec(tail(output).replace(/hel d/, 'held'));
  return m && {
    level: 'alert', kind: 'lock',
    text: `Waiting for another update on this machine to finish (${m[2]}, process ${m[1]}).`,
    advice: 'Usually just wait: it continues by itself. If the other update never ends, stop this one and restart the machine.',
  };
}

export const ignoredStop = {
  level: 'alert', kind: 'ignored-stop',
  text: 'It did not react to Ctrl-C.',
  advice: 'Some programs take a few seconds to clean up. If nothing changes, use Force stop.',
};

export function unreachable(name) {
  return {
    level: 'alert', kind: 'offline',
    text: `${name} can't be reached. The command keeps running there if the machine is on.`,
    advice: 'Check its power and network. The result shows up here when it is back.',
  };
}

export function unresponsive(name) {
  return {
    level: 'alert', kind: 'unresponsive',
    text: `${name} is connected, but commands on it hang.`,
    advice: 'It may be overloaded or have a failing SD card or disk. Give it a few minutes, then reboot it.',
  };
}

export function quietProblem(busyWith) {
  return busyWith
    ? { level: 'info', kind: 'busy', text: `No new output, but it is still working (${busyWith}).`, advice: 'Keep waiting.' }
    : { level: 'alert', kind: 'stuck', text: 'No new output, and it is not doing any work. It may be stuck.', advice: 'Open it to see whether it wants an answer. If not, try Stop, then Force stop.' };
}

/** After a failure: the likely reason, and a repair command when there is a safe one. */
export function explainFailure({ command, output, code, forced }) {
  const say = (text, advice, fix) => ({ level: 'alert', kind: 'failed', text, advice, fix });
  if (/dpkg was interrupted|dpkg --configure -a/.test(output)) return say('An earlier package install was cut off.', 'Run the repair, then try again.', REPAIR);
  if (forced) {
    return usesApt(command) ? say('Force stopped.', 'A package may be half installed. Run the repair before the next update.', REPAIR)
      : { level: 'info', kind: 'failed', text: 'Force stopped.', advice: '' };
  }
  if (/No space left on device|not enough free space/i.test(output)) return say('The disk is full.', 'Free some space. Clearing downloaded packages is a safe start.', 'sudo apt-get clean && df -h /');
  if (/Could not get lock|Unable to acquire the dpkg/.test(output)) return say('Another update is already running on this machine.', 'Wait for it to finish, then try again.');
  if (/Temporary failure resolving|Could not resolve/.test(output)) return say("The machine can't look up internet addresses.", 'Check its internet connection and DNS, then try again.');
  if (/unmet dependencies|--fix-broken/.test(output)) return say('Some packages depend on others that are missing.', 'Run the repair, then try again.', REPAIR);
  if (/incorrect password attempt|a password is required/.test(output)) return say('sudo did not get the right password.', 'Run it again, choose Open to answer, and type the password.');
  if (code === 130) return { level: 'info', kind: 'failed', text: 'Stopped with Ctrl-C.', advice: usesApt(command) ? 'If the next update complains, run the repair.' : '', fix: usesApt(command) ? REPAIR : undefined };
  if (code === 127 && /not found/.test(output)) return say("A command in this macro isn't installed on this machine.", 'Install it, or change the macro.');
  return null;
}

/**
 * Kill everything the run started: hang up, ask, then freeze and kill. Prints what survived.
 *
 * A script that ignores signals starts a new child when its old one dies, so just killing a list of processes can leave
 * one behind. That is why everything is frozen first, why children go before parents (when sudo dies, Linux wakes up what
 * it was running), and why the family is found by terminal session too: an orphan loses its parent but not its session.
 * A daemon leaves both behind and is not found. Its cgroup is no help: it can be the one of the whole tmux server.
 */
export const forceStopScript = (session) => `
family() { ps -eo pid=,ppid=,sid=,stat= | awk -v roots="$pids" -v sessions="$sids" 'function walk(p,  a, n, i) { if (seen[p]++) return; n = split(kids[p], a, " "); for (i = 1; i <= n; i++) walk(a[i]); if (p in sid && stat[p] !~ /^Z/) print p, sid[p] } BEGIN { n = split(sessions, a, " "); for (i = 1; i <= n; i++) ours[a[i]] = 1 } { kids[$2] = kids[$2] " " $1; sid[$1] = $3; stat[$1] = $4 } END { n = split(roots, a, " "); for (i = 1; i <= n; i++) walk(a[i]); for (p in sid) if (sid[p] in ours) walk(p) }'; }
look() { found=$(family); pids=$(echo "$found" | awk '{ print $1 }' | tr '\\n' ' '); sids=$(echo "$sids $(echo "$found" | awk '$2 > 1 { print $2 }' | sort -u | tr '\\n' ' ')"); [ -n "\${pids% }" ]; }
send() { sudo -n kill -s "$1" $pids 2>/dev/null || kill -s "$1" $pids 2>/dev/null; }
pids=$(tmux display-message -p -t ${pane(session)} '#{pane_pid}')
[ -n "$pids" ] || exit 0
sids=
look
tmux kill-session -t ${pane(session)} 2>/dev/null
sleep 1
look || exit 0
send TERM
sleep 1
for round in 1 2 3; do
  look || exit 0
  send STOP; look; send STOP
  send KILL
  sleep 0.5
done
look && echo $pids
exit 0`;
