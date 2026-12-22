// One panel: an xterm.js terminal, its WebSocket, and the message shown when there is nothing to type into.
import { Terminal } from '/vendor/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit.mjs';
import { WebLinksAddon } from '/vendor/addon-web-links.mjs';
import { ClipboardAddon } from '/vendor/addon-clipboard.mjs';
import { ago, h, socket } from './dom.js';

const FONT = 'ui-monospace, "SF Mono", Menlo, "Cascadia Mono", "DejaVu Sans Mono", Consolas, monospace';
const THEME = {
  background: '#101513', foreground: '#dbe4df', cursor: '#6fd6a0', cursorAccent: '#101513', selectionBackground: '#2f5644',
  black: '#1c2421', red: '#f07f78', green: '#7fd49b', yellow: '#e6c372', blue: '#7fb2ee', magenta: '#cf9be6', cyan: '#73cfd0', white: '#c9d4ce',
  brightBlack: '#6b7a73', brightRed: '#ff9d96', brightGreen: '#9fe8b8', brightYellow: '#f6d88f', brightBlue: '#a3cbff', brightMagenta: '#e2b9f5', brightCyan: '#97e6e6', brightWhite: '#f3f8f5',
};
const MIN_FONT = 5;

export const REBOOT_TEXT = { stopping: 'shutting down…', down: 'rebooting, waiting for it to come back…', starting: 'it is back, checking…' };
export const rebooting = (m) => !!m.reboot && m.reboot.phase in REBOOT_TEXT;

export class TerminalPanel {
  /** `params` is {machineId, session}: a tmux session name, null for a plain shell, or undefined for "not chosen yet". */
  constructor(ctx) {
    this.ctx = ctx; // { getState, onParams, onDispose, login, connect, newSession, startSession, openMenu }
    this.cover = h('div', { class: 'cover', hidden: true });
    this.screen = h('div', { class: 'screen' });
    this.element = h('div', { class: 'terminal-panel' }, this.screen, this.cover);
    this.phase = 'waiting'; // waiting | opening | open | ended | no-session | error
    this.retry = 0;
  }

  init({ params, api }) {
    this.api = api;
    this.params = { machineId: params.machineId, session: params.session };
    const { settings } = this.ctx.getState();
    this.term = new Terminal({
      fontFamily: FONT, fontSize: settings.fontSize, theme: THEME, scrollback: 5000, cursorBlink: true, allowProposedApi: true,
      macOptionClickForcesSelection: true, minimumContrastRatio: 1,
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new WebLinksAddon((_e, url) => { if (/^https?:/i.test(url)) window.open(url, '_blank', 'noopener,noreferrer'); }));
    // Programs may put text on the clipboard (Claude Code and tmux do), but never read it.
    this.term.loadAddon(new ClipboardAddon(undefined, { readText: async () => '', writeText: async (_s, text) => navigator.clipboard.writeText(text).catch(() => {}) }));
    this.term.open(this.screen);
    this.term.onData((d) => this.send(new TextEncoder().encode(d)));
    this.term.onBinary((d) => this.send(Uint8Array.from(d, (c) => c.charCodeAt(0))));
    this.term.onResize(({ cols, rows }) => this.control({ type: 'resize', cols, rows }));
    this.term.attachCustomKeyEventHandler((e) => this.onKey(e));
    this.term.attachCustomWheelEventHandler((e) => this.onWheel(e));
    // Double-clicking a word selects it, as in any terminal. Double-clicking nothing offers something to open.
    this.screen.addEventListener('dblclick', (e) => {
      if (this.term.modes.mouseTrackingMode !== 'none' || this.term.getSelection().trim()) return;
      this.term.clearSelection();
      this.ctx.openMenu(this, { x: e.clientX, y: e.clientY, focus: () => this.focus() });
    });
    this.observer = new ResizeObserver(() => { clearTimeout(this.fitTimer); this.fitTimer = setTimeout(() => this.refit(), 60); });
    this.observer.observe(this.element);
    this.update();
  }

  machine() { return this.ctx.getState().machines.find((m) => m.id === this.params.machineId); }

  title() {
    const m = this.machine();
    const { session } = this.params;
    const run = this.ctx.getState().runs.find((r) => r.targets.some((t) => t.session === session));
    return `${m?.name || 'removed machine'}${run ? ` · ${run.name}` : session === null ? ' · shell' : session ? ` · ${session}` : ''}`;
  }

  setSession(session) {
    this.params.session = session;
    this.phase = 'waiting';
    this.ctx.onParams(this);
    this.update();
  }

  /** Called on every state change from the server. */
  update() {
    const m = this.machine();
    if (this.api.title !== this.title()) this.api.setTitle(this.title());
    if (!m) return this.show('This machine is no longer saved.', [['Close panel', () => this.api.close()]]);
    if (rebooting(m)) {
      if (m.state !== 'online' && this.phase !== 'open' && this.phase !== 'opening') this.phase = 'waiting';
      return this.show(`${m.name}: ${REBOOT_TEXT[m.reboot.phase]}`, [], m.reboot.startedAt);
    }
    if (this.phase === 'open') this.setCover(false);
    if (m.state !== 'online' || !m.ready) {
      if (!['open', 'opening', 'error'].includes(this.phase)) this.phase = 'waiting';
      const text = m.state === 'online' || m.state === 'connecting' ? `Connecting to ${m.name}…` : m.message || `${m.name} is disconnected.`;
      const buttons = m.state === 'login-failed' || m.state === 'hostkey-changed' ? [['Log in', () => this.ctx.login(m)]]
        : m.state === 'offline' ? [['Try now', () => this.ctx.connect(m)]] : [];
      return this.show(text, buttons);
    }
    if (this.phase === 'open' || this.phase === 'opening') return undefined;
    if (this.params.session?.startsWith('c2-run-') && (this.phase === 'ended' || this.phase === 'no-session')) {
      return this.show('This run has finished. Its output is in the list below.', [['Close panel', () => this.api.close()]]);
    }
    if (this.phase === 'error') {
      return this.show(this.problem, [['Try again', () => this.reopen()], ['Choose another session', () => this.setSession(undefined)], ['Close panel', () => this.api.close()]]);
    }
    if (this.phase === 'ended' && this.params.session === null) return this.show('The shell has ended.', [['New shell', () => this.reopen()], ['Close panel', () => this.api.close()]]);
    if (this.phase === 'ended') return this.show('Detached. The tmux session may still be running.', [['Reattach', () => this.reopen()], ['Close panel', () => this.api.close()]]);
    if (this.params.session === undefined) {
      if (m.sessions.length === 1) return this.setSession(m.sessions[0].name);
      return this.choose(m, m.sessions.length ? 'Which tmux session?' : m.hasTmux ? 'No tmux session is running.' : 'tmux is not installed on this machine.');
    }
    if (this.phase === 'no-session') {
      // It may come back by itself, for example after a reboot.
      if (!m.sessions.some((s) => s.name === this.params.session)) return this.choose(m, `There is no tmux session called "${this.params.session}" right now.`);
      this.phase = 'waiting';
    }
    // Connect at the final size; before the first layout pass there is none.
    if (!this.reopenTimer && this.sized) this.open();
    return undefined;
  }

  choose(m, text) {
    const { session } = this.params;
    const again = session && m.hasTmux && !session.startsWith('c2-run-') && !m.sessions.some((s) => s.name === session);
    this.show(text, [
      again ? [`Start "${session}" again`, () => this.ctx.startSession(m, session)] : null,
      ...m.sessions.map((s) => [`Open ${s.name}${s.command ? ` (${s.command})` : ''}`, () => this.setSession(s.name)]),
      m.hasTmux ? ['Start a new session', () => this.ctx.newSession(m, (name) => this.setSession(name))] : null,
      ['Plain shell', () => this.setSession(null)],
    ].filter(Boolean));
  }

  show(text, buttons = [], since = null) {
    const key = JSON.stringify([text, since, buttons.map((b) => b[0])]);
    if (this.cover.hidden || this.coverKey !== key) {
      this.coverKey = key;
      this.cover.replaceChildren(h('div', {}, h('p', {}, text), since ? h('p', { class: 'elapsed', 'data-since': since }, ago(since)) : null, h('div', { class: 'cover-actions' }, buttons.map(([label, run]) => h('button', { onclick: run }, label)))));
    }
    this.setCover(true);
  }

  setCover(visible) {
    this.cover.hidden = !visible;
    this.screen.inert = visible; // so Tab reaches the buttons, not the terminal behind them
  }

  /** The server is back: don't sit out a long wait. */
  retryNow() {
    clearTimeout(this.reopenTimer);
    this.reopenTimer = null;
    this.retry = 0;
    this.update();
  }

  reopen() { this.phase = 'waiting'; this.update(); }

  open() {
    this.phase = 'opening';
    this.refit();
    const query = new URLSearchParams({ machine: this.params.machineId, cols: this.term.cols, rows: this.term.rows });
    if (this.params.session !== null) query.set('session', this.params.session);
    const ws = socket(`/ws/terminal?${query}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onmessage = ({ data }) => {
      if (this.ws !== ws) return;
      if (typeof data !== 'string') return void this.term.write(new Uint8Array(data));
      const msg = JSON.parse(data);
      if (msg.type === 'open') {
        this.phase = 'open';
        this.retry = 0;
        this.setCover(false);
        this.term.reset();
        this.refit();
        this.control({ type: 'resize', cols: this.term.cols, rows: this.term.rows });
        // Take the focus when this panel was just opened by hand, or when nobody else has it. Never from another panel the
        // person moved to meanwhile: what they type would go to the wrong machine.
        const free = document.activeElement === document.body || this.element.contains(document.activeElement);
        if (!document.querySelector('dialog[open], .menu') && this.api.isActive && (this.wantFocus || free)) this.term.focus();
        this.wantFocus = false;
      } else {
        this.problem = msg.message;
        this.phase = { ended: 'ended', 'no-session': 'no-session', error: 'error' }[msg.type] || 'waiting';
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.phase === 'open' || this.phase === 'opening') this.phase = 'waiting';
      if (this.phase !== 'waiting') return void this.update();
      const wait = Math.min(1000 * 2 ** this.retry++, 15000);
      this.reopenTimer = setTimeout(() => { this.reopenTimer = null; this.update(); }, wait);
      this.show('Reconnecting…');
    };
  }

  send(bytes) { if (this.ws?.readyState === 1 && this.phase === 'open') this.ws.send(bytes); }
  control(msg) { if (this.ws?.readyState === 1 && this.phase === 'open') this.ws.send(JSON.stringify(msg)); }

  onKey(e) {
    // A terminal needs the Tab key for itself, so there has to be another way out.
    if (e.key === 'F6' && e.ctrlKey) { if (e.type === 'keydown') document.querySelector('#sidebar button').focus(); return false; }
    // Terminals send the same byte for Enter and Shift+Enter. Escape+Enter is what Claude Code reads as "new line".
    if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.type === 'keydown') { e.preventDefault(); this.send(new TextEncoder().encode('\x1b\r')); }
      return false;
    }
    return true;
  }

  onWheel(e) {
    // Without tmux, or when tmux handles the mouse itself, xterm.js already does the right thing.
    if (this.params.session === null || this.term.modes.mouseTrackingMode !== 'none') return true;
    if (e.ctrlKey) return false; // page zoom, also a trackpad pinch
    e.preventDefault();
    const box = this.screen.querySelector('.xterm-screen').getBoundingClientRect();
    const cell = { w: box.width / this.term.cols, h: box.height / this.term.rows };
    const lines = e.deltaMode === 1 ? e.deltaY : e.deltaMode === 2 ? e.deltaY * this.term.rows : e.deltaY / cell.h;
    if (Math.sign(lines) !== Math.sign(this.wheel || 0)) this.wheel = 0;
    this.wheel = (this.wheel || 0) + lines;
    this.wheelAt = { col: Math.floor((e.clientX - box.left) / cell.w) + 1, row: Math.floor((e.clientY - box.top) / cell.h) + 1 };
    this.wheelTimer ??= setTimeout(() => {
      this.wheelTimer = null;
      if (Math.abs(this.wheel) < 1) return;
      this.control({ type: 'scroll', up: this.wheel < 0, lines: Math.abs(this.wheel), ...this.wheelAt });
      this.wheel = 0;
    }, 40);
    return false;
  }

  /** Fill the panel at the normal text size; if that gives too few columns, make the text smaller until it fits. */
  refit() {
    // Hidden behind another tab or a full-size panel: keep the size, or tmux would squeeze the session.
    if (this.element.offsetWidth < 90 || this.element.offsetHeight < 45) return;
    const { fontSize, minCols } = this.ctx.getState().settings;
    const at = (size) => { this.term.options.fontSize = size; return this.fit.proposeDimensions(); };
    let size = fontSize;
    let dims = at(size);
    if (!dims || !Number.isFinite(dims.cols)) return;
    if (dims.cols < minCols) {
      size = Math.max(MIN_FONT, Math.ceil((size * dims.cols * 2) / minCols) / 2 + 0.5);
      dims = at(size);
      while (dims.cols < minCols && size > MIN_FONT) { size -= 0.5; dims = at(size); }
    }
    if (dims.cols !== this.term.cols || dims.rows !== this.term.rows) this.term.resize(dims.cols, dims.rows);
    if (!this.sized) { this.sized = true; this.update(); }
  }

  focus() { this.term.focus(); }

  dispose() {
    this.observer?.disconnect();
    clearTimeout(this.fitTimer);
    clearTimeout(this.reopenTimer);
    const { ws } = this;
    this.ws = null;
    ws?.close();
    this.term?.dispose();
    this.ctx.onDispose(this);
  }
}

