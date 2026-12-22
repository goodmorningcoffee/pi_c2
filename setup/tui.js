// The few terminal prompts that setup needs: choose one, choose several, type something, wait.
import readline from 'node:readline';

export class Cancelled extends Error {}

const plain = !!process.env.NO_COLOR || process.env.TERM === 'dumb';
const paint = (code) => (s) => (plain ? String(s) : `\x1b[${code}m${s}\x1b[0m`);
export const bold = paint(1);
export const dim = paint(2);
export const green = paint(32);
export const yellow = paint(33);
export const red = paint(31);

const width = () => Math.max(12, Math.min(process.stdout.columns || 80, 100));
const ESCAPES = /\x1b\[[0-9;]*m/g;

/** Break text into lines that fit, so that redrawing can count on one line being one row. */
export function wrap(text, indent = '', max = width() - 1) {
  const lines = [];
  for (const part of String(text).split('\n')) {
    let line = indent;
    let empty = true;
    for (const word of part.split(' ')) {
      if (!empty && (line + word).replace(ESCAPES, '').length > max) { lines.push(line.trimEnd()); line = indent; }
      line += `${word} `;
      empty = false;
    }
    lines.push(line.trimEnd());
  }
  return lines;
}
/** The same for text with colours in it. */
function clip(line, max) {
  let left = max;
  return line.replace(/(\x1b\[[0-9;]*m)|([^\x1b]+)/g, (_all, escape, text) => {
    if (escape) return escape;
    const part = text.slice(0, left);
    left -= part.length;
    return part;
  });
}
/** Which options to show, so that the one you are on is always in the window. */
function visible(count, at, rowsEach = 1) {
  const room = Math.max(1, Math.floor(((process.stdout.rows || 24) - 6) / rowsEach));
  const from = Math.max(0, Math.min(at - Math.floor(room / 2), count - room));
  return (_o, i) => i >= from && i < from + room;
}
const cut = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export const say = (text = '', indent = '  ') => console.log(wrap(text, indent).join('\n'));

/** Draw, let `onKey` change things, draw again, until it returns { done }. Leaves `summary(value)` on screen. */
function interact(draw, onKey, summary) {
  const { stdin, stdout } = process;
  return new Promise((resolve, reject) => {
    let painted = [];
    const paintAll = (all) => {
      const columns = stdout.columns || 80;
      // A window that became narrower has broken the old lines into several rows.
      const rows = painted.reduce((n, l) => n + Math.max(1, Math.ceil(l.replace(ESCAPES, '').length / columns)), 0);
      const lines = all.map((l) => clip(l, columns - 1));
      stdout.write(`${rows ? `\x1b[${rows}A` : ''}\x1b[J${lines.map((l) => `${l}\n`).join('')}`);
      painted = lines;
    };
    const resized = () => paintAll(draw());
    const end = () => { stdout.off('resize', resized); stdin.off('keypress', key); stdin.setRawMode(false); stdin.pause(); stdout.write('\x1b[?25h'); };
    const key = (char, k) => {
      if ((k.ctrl && (k.name === 'c' || k.name === 'd')) || k.name === 'escape') { end(); return reject(new Cancelled()); }
      const result = onKey(char, k);
      if (!result?.done) return paintAll(draw());
      paintAll(summary(result.value));
      end();
      return resolve(result.value);
    };
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('keypress', key);
    stdout.on('resize', resized);
    stdout.write('\x1b[?25l');
    paintAll(draw());
  });
}

const question = (text) => wrap(bold(text), `${green('?')} `);
const answered = (text, value) => [`${green('✓')} ${bold(cut(text, width() - 4))}`, ...wrap(dim(value), '  ')];

/** @param {{value: any, label: string, note?: string}[]} options */
export function select(text, options, start = 0) {
  let at = Math.max(0, start);
  return interact(
    () => [...question(text), ...options.flatMap((o, i) => [
      `${i === at ? green('›') : ' '} ${i === at ? bold(cut(o.label, width() - 4)) : cut(o.label, width() - 4)}`,
      ...(o.note ? wrap(o.note, '    ').map(dim) : []),
    ]), dim('  ↑ ↓ to move, Enter to choose, Esc to quit')],
    (_c, k) => {
      if (k.name === 'up' || k.name === 'k') at = (at + options.length - 1) % options.length;
      if (k.name === 'down' || k.name === 'j' || k.name === 'tab') at = (at + 1) % options.length;
      return k.name === 'return' || k.name === 'enter' ? { done: true, value: options[at].value } : null;
    },
    () => answered(text, options[at].label),
  );
}

/** Choose any number, also none. */
export function choose(text, options) {
  let at = 0;
  const on = new Set(options.filter((o) => o.on).map((o) => o.value));
  const names = () => options.filter((o) => on.has(o.value)).map((o) => o.label.trim()).join(', ') || 'none';
  return interact(
    () => [...question(text), ...options.map((o, i) => {
      if (!visible(options.length, at)(o, i)) return null;
      const line = `${on.has(o.value) ? '[x]' : '[ ]'} ${cut(o.label, width() - 8)}`;
      return `${i === at ? green('›') : ' '} ${i === at ? bold(line) : line}`;
    }).filter((l) => l !== null), dim('  Space to tick, Enter to continue, Esc to quit')],
    (_c, k) => {
      if (k.name === 'up' || k.name === 'k') at = (at + options.length - 1) % options.length;
      if (k.name === 'down' || k.name === 'j' || k.name === 'tab') at = (at + 1) % options.length;
      if (k.name === 'space') { const { value } = options[at]; if (!on.delete(value)) on.add(value); }
      return k.name === 'return' || k.name === 'enter' ? { done: true, value: options.map((o) => o.value).filter((v) => on.has(v)) } : null;
    },
    () => answered(text, names()),
  );
}

export function input(text, { value = '', secret = false, optional = false } = {}) {
  let typed = value;
  let hint = '';
  // A password shows no length, neither while typing nor afterwards.
  const shown = () => (secret ? (typed ? '(hidden)' : '') : typed.slice(-(width() - 6)));
  return interact(
    () => [...question(text), `  ${shown()}${plain ? '_' : '\x1b[7m \x1b[0m'}`, dim(`  ${hint || 'Enter to continue, Esc to quit'}`)],
    (char, k) => {
      hint = '';
      if (k.name === 'return' || k.name === 'enter') {
        const result = secret ? typed : typed.trim();
        if (result || optional) return { done: true, value: result };
        hint = 'Type something first.';
      } else if (k.name === 'backspace') typed = [...typed].slice(0, -1).join('');
      else if (k.ctrl && k.name === 'u') typed = '';
      else if (char && !k.ctrl && !k.meta && !/[\x00-\x1f\x7f]/.test(char)) typed += char;
      return null;
    },
    (v) => answered(text, secret ? (v ? '(hidden)' : 'none') : v || 'none'),
  );
}

/** Show that something is going on until `work` settles. */
export async function wait(text, work) {
  const { stdout } = process;
  const line = cut(text, width() - 6);
  let n = 0;
  const draw = () => stdout.write(`\r\x1b[K${dim(`  ${'·'.repeat((n++ % 3) + 1).padEnd(3)} ${line}`)}`);
  draw();
  const timer = setInterval(draw, 300);
  try { return await work; } finally { clearInterval(timer); stdout.write('\r\x1b[K'); }
}
