// Building commands for the other end, and reading what tmux answers.

/** Quote one argument for sh. */
export const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

/** Run a script in plain sh whatever the login shell is (fish and zsh read some of it differently). */
export const sh = (script) => `sh -c ${q(script)}`;

/** Exact-match tmux target. Without "=", tmux also accepts prefixes, and "0" could mean a window. */
// The colon also keeps a name that ends in ";" from being read as tmux's command separator.
export const pane = (name) => q(`=${name}:`);
export const session = pane;

export const RUN_PREFIX = 'c2-run-';

export const attachCommand = (name) => sh(`exec tmux -u attach-session -t ${session(name)}`);

export function validSessionName(name) {
  return typeof name === 'string' && /^[^\s:.=\x00-\x1f\x7f][^:.;\x00-\x1f\x7f]{0,63}$/.test(name);
}

/** An existing session: tmux allows almost any name. */
export const isSessionName = (name) => typeof name === 'string' && name.length > 0 && name.length <= 256 && !/[\x00-\x1f\x7f]/.test(name);

/** A name to show: no control characters, and none that reverse the text around it. */
export const cleanName = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 60);

// One round trip that answers everything the sidebar shows.
export const INFO_SCRIPT = `
echo "host|$(hostname 2>/dev/null)"
echo "ip|$(hostname -I 2>/dev/null)"
for d in /sys/class/net/*; do [ -e "$d/device" ] && echo "mac|$(cat "$d/address")"; done
if [ -r /proc/device-tree/model ]; then echo "model|$(tr -d '\\000' < /proc/device-tree/model)"; fi
if [ -r /proc/sys/kernel/random/boot_id ]; then echo "boot|$(cat /proc/sys/kernel/random/boot_id)"; fi
if [ -e /run/reboot-required ] || [ -e /var/run/reboot-required ]; then echo "reboot|1"; fi
if command -v tmux >/dev/null 2>&1; then
  echo "tmux|1"
  tmux list-sessions -F 'session|#{session_attached}|#{session_windows}|#{session_name}' 2>/dev/null
  tmux list-panes -a -F 'pane|#{pane_current_command}|#{session_name}' 2>/dev/null
  tmux list-sessions -F 'run|#{session_name}|#{session_created}|#{pane_dead}|#{@pi_c2_run}' 2>/dev/null
fi
exit 0`;

// What a run is, stored with its tmux session so that a restarted pi-c2 can pick it up again.
export const packRun = (name, command) => Buffer.from(JSON.stringify([name, command])).toString('base64');
function unpackRun(text) {
  try {
    const [name, command] = JSON.parse(Buffer.from(text, 'base64').toString());
    return { name: String(name), command: String(command) };
  } catch { return { name: 'Earlier run', command: '' }; }
}

export function parseInfo(text) {
  const info = { hostname: '', ips: [], macs: [], model: '', bootId: '', rebootNeeded: false, hasTmux: false, sessions: [], runs: [] };
  const byName = new Map();
  for (const line of text.split('\n')) {
    const [kind, ...rest] = line.split('|');
    if (kind === 'host') info.hostname = cleanName(rest.join('|'));
    else if (kind === 'ip') info.ips = rest[0].trim().split(/\s+/).filter(Boolean);
    else if (kind === 'mac' && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(rest[0]) && rest[0] !== '00:00:00:00:00:00') info.macs.push(rest[0]);
    else if (kind === 'model') info.model = cleanName(rest.join('|'));
    else if (kind === 'boot') info.bootId = rest[0].trim();
    else if (kind === 'reboot') info.rebootNeeded = true;
    else if (kind === 'tmux') info.hasTmux = true;
    else if (kind === 'session') {
      const name = rest.slice(2).join('|');
      const s = { name, attached: Number(rest[0]), windows: Number(rest[1]), command: '' };
      byName.set(name, s);
      info.sessions.push(s);
    } else if (kind === 'pane') {
      const s = byName.get(rest.slice(1).join('|'));
      if (s && !s.command) s.command = rest[0];
    } else if (kind === 'run' && rest[0].startsWith(RUN_PREFIX)) {
      info.runs.push({ session: rest[0], startedAt: Number(rest[1]) * 1000, dead: rest[2] === '1', ...unpackRun(rest[3]) });
    }
  }
  return info;
}

/**
 * Turn a wheel movement into what the program on screen understands. tmux passes mouse input to a program that asked
 * for it even when tmux's own mouse mode is off, so full-screen apps (Claude Code, htop) scroll by themselves.
 */
export function scrollAction({ mouse, inMode, alternate }, { up, lines, col, row }) {
  const n = Math.max(1, Math.min(200, Math.round(lines)));
  if (inMode) return { mode: up ? 'scroll-up' : 'scroll-down', lines: n };
  if (mouse) return { write: `\x1b[<${up ? 64 : 65};${col};${row}M`.repeat(Math.max(1, Math.round(n / 3))) };
  if (alternate) return { write: (up ? '\x1b[A' : '\x1b[B').repeat(n) };
  return up ? { mode: 'scroll-up', lines: n, enter: true } : {};
}

const PROMPTS = [/password[^\n]*:\s*$/i, /passphrase[^\n]*:\s*$/i, /\[[yY]\/[nN]\]\s*$/, /\(yes\/no[^)]*\)\??\s*$/i, /\(y\/n\)\??:?\s*$/i, /\*\*\* .*\[default=\w\] \?\s*$/, /press (enter|any key)[^\n]*$/i];

/** Does the end of this output look like a question? */
export function looksLikePrompt(text) {
  const last = text.trimEnd().split('\n').pop() || '';
  return PROMPTS.some((re) => re.test(last));
}
