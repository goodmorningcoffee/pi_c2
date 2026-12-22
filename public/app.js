import { act, ago, authorized, h, menu, post, redraw, socket, toast } from './dom.js';
import { askName, confirmDialog, credentialsDialog, loginDialog, macroDialog, rebootDialog, runDialog, settingsDialog, startRun } from './dialogs.js';
import { TerminalPanel, rebooting } from './terminal.js';

const { createDockview, themeAbyss } = window['dockview-core'];
const $ = (id) => document.getElementById(id);

let state = null;
const getState = () => state;
const terminals = new Set();
const machineOf = (id) => state.machines.find((m) => m.id === id);

// --- panels ---

const login = (machine) => loginDialog(state, { machine });
const connect = act((m) => post('machine/connect', { id: m.id }));
function freeName(m) {
  const taken = new Set(m.sessions.map((s) => s.name));
  let name = 'main';
  for (let n = 2; taken.has(name); n++) name = `main${n}`;
  return name;
}
const newSession = (m, then) => askName(`New tmux session on ${m.name}`, 'Session name', freeName(m), async (name) => { await post('machine/new-session', { id: m.id, name }); then(name); });

const startSession = act((m, name) => post('machine/new-session', { id: m.id, name }));
const dotState = (m) => (!m ? 'offline' : rebooting(m) ? 'rebooting' : m.state);

function tabComponent() {
  const dot = h('span', { class: 'dot' });
  const text = h('span', { class: 'tab-title' });
  let api;
  const close = h('button', { class: 'icon', title: 'Close panel (the session keeps running)', 'aria-label': 'Close panel', onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); api.close(); } }, '×');
  return {
    element: h('div', { class: 'tab' }, dot, text, close),
    init(p) {
      api = p.api;
      const { machineId } = p.params;
      text.textContent = p.title;
      dot.dataset.machine = machineId;
      dot.dataset.state = dotState(machineOf(machineId));
      this.sub = api.onDidTitleChange((e) => { text.textContent = e.title; });
    },
    dispose() { this.sub?.dispose(); },
  };
}

/** What can be opened on a machine; new panels go next to `beside` when it is given. */
function openItems(m, beside) {
  if (m?.state !== 'online') return [];
  const open = (session) => openPanel(m.id, session, beside).api.setActive();
  return [
    { label: 'Plain shell', run: () => open(null) },
    m.hasTmux && { label: 'New tmux session…', run: () => newSession(m, open) },
    ...m.sessions.map((s) => ({ label: `tmux ${s.name}${s.command ? ` (${s.command})` : ''}`, run: () => open(s.name) })),
  ];
}

function openMenu(terminal, anchor) {
  const m = terminal.machine();
  const items = openItems(m, terminal.api);
  if (items.length) menu(anchor, items);
  else toast(`${m?.name || 'This machine'} is not connected.`);
}

function groupActions() {
  let group;
  const add = h('button', { class: 'icon', title: 'Open another panel on this machine (or double-click an empty spot)', 'aria-label': 'Open another panel on this machine', onclick: (e) => {
    const terminal = [...terminals].find((t) => t.api.id === group.activePanel?.id);
    if (terminal) openMenu(terminal, e.currentTarget);
  } }, '+');
  const button = h('button', { class: 'icon', title: 'Full size and back (or double-click the title)', 'aria-label': 'Full size and back', onclick: () => toggleFull(group) }, '⤢');
  return { element: h('div', { class: 'group-actions' }, add, button), init(p) { group = p.group; }, dispose() {} };
}

const dock = createDockview($('workspace'), {
  theme: { ...themeAbyss, name: 'pi-c2', className: `${themeAbyss.className} dockview-theme-pi-c2` },
  defaultRenderer: 'always', // a hidden terminal must keep its screen
  disableFloatingGroups: true,
  createComponent: () => {
    const t = new TerminalPanel({
      getState, login, connect, newSession, startSession, openMenu,
      onParams: (panel) => { panel.api.updateParameters({ ...panel.params }); saveLayoutSoon(); },
      onDispose: (panel) => terminals.delete(panel),
    });
    terminals.add(t);
    return t;
  },
  createTabComponent: tabComponent,
  defaultTabComponent: 'tab',
  createRightHeaderActionComponent: groupActions,
  createWatermarkComponent: () => ({ element: h('div', { class: 'empty' }, h('p', {}, 'No panels open.'), h('p', {}, 'Click a machine on the left, or log in to one that was found on your network.')), init() {} }),
});

function toggleFull(group) {
  if (dock.hasMaximizedGroup()) dock.exitMaximizedGroup();
  else if (group.activePanel) dock.maximizeGroup(group.activePanel);
}
$('workspace').addEventListener('dblclick', (e) => {
  if (!e.target.closest('.dv-tabs-and-actions-container') || e.target.closest('button')) return;
  const group = dock.groups.find((g) => g.element.contains(e.target));
  if (group) toggleFull(group);
});

// A click on a tab is meant for its terminal: put the keyboard there. dockview shows the terminal
// in the next frame, and something hidden can't take the keyboard, so wait for that.
$('workspace').addEventListener('click', (e) => {
  if (e.target.closest('.dv-tab') && !e.target.closest('button')) requestAnimationFrame(() => requestAnimationFrame(() => [...terminals].find((t) => t.api.id === dock.activePanel?.id)?.focus()));
});

let panelCount = 0;
const newPanelId = () => `p${Date.now().toString(36)}${panelCount++}`;

function openPanel(machineId, session, beside) {
  // Split the longer side of the panel, so new ones stay readable.
  if (dock.hasMaximizedGroup()) dock.exitMaximizedGroup();
  const active = (beside && dock.getPanel(beside.id)) || dock.activePanel;
  const side = active && active.group.width > active.group.height * 1.6 ? 'right' : 'below';
  const panel = dock.addPanel({
    id: newPanelId(), component: 'terminal', title: machineOf(machineId)?.name || '', params: { machineId, session },
    position: active ? { referencePanel: active.id, direction: side } : undefined,
  });
  const terminal = [...terminals].find((t) => t.api?.id === panel.id);
  if (terminal && !restoring) terminal.wantFocus = true;
  return panel;
}

function showMachine(m) {
  const mine = [...terminals].filter((t) => t.params?.machineId === m.id);
  if (!mine.length) return openPanel(m.id);
  // Clicking again moves on to the machine's next panel.
  const next = mine[(mine.findIndex((t) => t.api.isActive) + 1) % mine.length];
  next.api.setActive();
  next.focus();
  return next;
}

/** Lay the open panels out evenly, in the order they are on screen. Tabs that share a place stay together. The terminals stay connected. */
function arrange(shape) {
  if (!dock.panels.length) return;
  if (dock.hasMaximizedGroup()) dock.exitMaximizedGroup();
  const active = dock.activePanel?.id;
  const place = (g) => { const r = g.element.getBoundingClientRect(); return [Math.round(r.top / 40), r.left]; };
  const ids = dock.groups.filter((g) => g.panels.length).map((g) => ({ views: g.panels.map((p) => p.id), activeView: g.activePanel?.id || g.panels[0].id, at: place(g) }))
    .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]);
  const perRow = shape === 'columns' ? ids.length : shape === 'rows' ? 1 : Math.ceil(Math.sqrt(ids.length));
  const rows = [];
  for (let i = 0; i < ids.length; i += perRow) rows.push(ids.slice(i, i + perRow));
  const { width, height } = dock;
  let n = 0;
  const leaf = ({ views, activeView }, size) => ({ type: 'leaf', size, data: { views, activeView, id: String(++n) } });
  const grid = rows.length === 1
    ? { orientation: 'HORIZONTAL', root: { type: 'branch', size: height, data: rows[0].map((id) => leaf(id, width / rows[0].length)) } }
    : { orientation: 'VERTICAL', root: { type: 'branch', size: width, data: rows.map((r) => (r.length === 1 ? leaf(r[0], height / rows.length)
      : { type: 'branch', size: height / rows.length, data: r.map((id) => leaf(id, width / r.length)) })) } };
  dock.fromJSON({ grid: { ...grid, width, height }, panels: dock.toJSON().panels }, { reuseExistingPanels: true });
  dock.getPanel(active)?.api.setActive();
}

let saveTimer = null;
let unsaved = false;
let restoring = true;
function saveLayoutSoon() {
  if (restoring) return;
  unsaved = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveLayout, 400);
}
function saveLayout() {
  if (!unsaved || restoring) return;
  unsaved = false;
  // keepalive lets the last change arrive while the page is closing; a failed save is repeated when the server is back.
  fetch('/api/layout/current', { method: 'POST', keepalive: true, headers: authorized(), body: JSON.stringify({ layout: dock.panels.length ? dock.toJSON() : null }) })
    .then((r) => { if (!r.ok) unsaved = true; }, () => { unsaved = true; });
}
addEventListener('pagehide', saveLayout);
dock.onDidLayoutChange(saveLayoutSoon);

function restore(layout) {
  try { dock.fromJSON(layout); return true; } catch (err) {
    console.error(err);
    dock.clear();
    toast('The saved layout could not be opened.', 'error');
    return false;
  }
}

async function firstLayout() {
  const { layout } = await fetch('/api/layout', { headers: authorized() }).then((r) => r.json());
  if (!layout || !restore(layout)) {
    state.machines.forEach((m) => openPanel(m.id));
    // Side by side only where each panel still gets readable text.
    if (state.machines.length > 1) arrange(dock.width / state.machines.length > 560 ? 'columns' : 'grid');
  }
  const live = new Set(state.runs.flatMap((r) => r.targets.filter(active).map((t) => t.session)));
  for (const p of [...dock.panels]) if (p.params?.session?.startsWith('c2-run-') && !live.has(p.params.session)) p.api.close(); // that run is over
  restoring = false;
}

// --- sidebar ---

const STATE_TEXT = { online: 'Connected', connecting: 'Connecting…', offline: 'Disconnected', 'login-failed': 'Login failed', 'hostkey-changed': 'Host key changed' };

function machineMenu(m, anchor) {
  const online = m.state === 'online';
  menu(anchor, [
    ...openItems(m),
    online && '-',
    online && { label: 'Reboot…', run: () => rebootDialog(m.id) },
    online ? { label: 'Disconnect', run: () => post('machine/disconnect', { id: m.id }) } : { label: 'Connect', run: () => post('machine/connect', { id: m.id }) },
    { label: 'Change login…', run: () => login(m) },
    { label: 'Rename…', run: () => askName('Rename machine', 'Name', m.name, (name) => post('machine/rename', { id: m.id, name })) },
    { label: 'Remove…', danger: true, run: () => confirmDialog(`Remove ${m.name}?`, 'pi-c2 forgets this machine and its login. Nothing on the machine changes.', 'Remove', async () => {
      await post('machine/remove', { id: m.id });
      for (const t of [...terminals]) if (t.params.machineId === m.id) t.api.close();
    }) },
  ]);
}

function machineStatus(m) {
  const { reboot } = m;
  if (rebooting(m)) return ['Rebooting… ', h('span', { 'data-since': reboot.startedAt }, ago(reboot.startedAt))];
  if (reboot?.phase === 'failed') return h('span', { class: 'error' }, `Reboot problem: ${reboot.message}`);
  if (reboot?.phase === 'back' && Date.now() - reboot.endedAt < 600000) return h('span', { class: 'good' }, `Rebooted in ${Math.round((reboot.endedAt - reboot.startedAt) / 1000)} s ✓`);
  return m.state === 'online' ? m.host : STATE_TEXT[m.state];
}

function machineRow(m) {
  return h('li', { class: 'machine', 'data-key': m.id },
    h('button', { class: 'machine-open', title: m.message || `${STATE_TEXT[m.state]}: ${m.username}@${m.host}${m.model ? `, ${m.model}` : ''}`, onclick: () => (m.state === 'login-failed' || m.state === 'hostkey-changed' ? login(m) : showMachine(m)) },
      h('span', { class: 'dot', 'data-state': dotState(m) }),
      h('span', { class: 'grow' }, h('strong', {}, m.name), h('small', {}, machineStatus(m))),
      m.rebootNeeded ? h('span', { class: 'badge', title: 'An update needs a reboot to finish. pi-c2 never reboots by itself.' }, 'reboot') : null),
    h('button', { class: 'icon', 'aria-label': `Options for ${m.name}`, onclick: (e) => machineMenu(m, e.currentTarget) }, '⋯'));
}

function foundRow(d) {
  return h('li', { class: 'machine', 'data-key': d.host }, h('button', { class: 'machine-open', onclick: () => loginDialog(state, { device: d, onDone: (id) => { waitingForPanel = id; openWaiting(); } }) },
    h('span', { class: 'grow' }, h('strong', {}, d.name || d.host), h('small', {}, `${d.name ? `${d.host}, ` : ''}${d.isPi ? 'Raspberry Pi' : 'SSH'}`)), h('span', { class: 'badge go' }, 'Log in')));
}

let waitingForPanel = null;
function openWaiting() {
  if (!waitingForPanel || !machineOf(waitingForPanel)) return;
  const id = waitingForPanel;
  waitingForPanel = null;
  if (![...terminals].some((t) => t.params?.machineId === id)) openPanel(id);
}

function drawSidebar() {
  const { scan } = state;
  const fresh = state.found.filter((d) => !d.machineId);
  const rank = (d) => (d.isPi ? 0 : 1);
  const ssh = fresh.filter((d) => d.ssh).sort((a, b) => rank(a) - rank(b));
  const others = fresh.filter((d) => !d.ssh);
  const wasOpen = $('sidebar').querySelector('details')?.open;
  const scanNote = scan.running ? 'Looking for machines…'
    : scan.error ? scan.error
    : !scan.finishedAt || ssh.length ? ''
    : state.found.length ? 'No other machines with SSH.'
    : 'Nothing found. On a Mac, allow your terminal app in System Settings › Privacy & Security › Local Network.';
  redraw($('sidebar'),
    h('h1', {}, 'pi-c2'),
    h('nav', {},
      h('h2', {}, 'Machines', state.machines.length ? h('button', { class: 'text', onclick: act(() => rebootDialog()) }, 'Reboot all…') : null),
      state.machines.length ? h('ul', {}, state.machines.map(machineRow)) : h('p', { class: 'note' }, 'None saved yet.'),
      h('h2', {}, 'On your network', h('button', { class: 'text', disabled: scan.running, onclick: act(() => post('scan')) }, scan.running ? 'Scanning…' : 'Scan')),
      ssh.length ? h('ul', {}, ssh.map(foundRow)) : null,
      scanNote ? h('p', { class: 'note' }, scanNote) : null,
      others.length ? h('details', { open: wasOpen }, h('summary', {}, `${others.length} without SSH`), h('ul', { class: 'plain' }, others.map((d) => h('li', {}, d.name || d.host, h('small', {}, `${d.name ? `${d.host}, ` : ''}${d.isPi ? 'Raspberry Pi, SSH is off' : d.mac}`))))) : null,
      h('button', { class: 'text', onclick: () => loginDialog(state, { onDone: (id) => { waitingForPanel = id; openWaiting(); } }) }, 'Add by address'),
      h('h2', {}, 'Macros', h('button', { class: 'text', onclick: () => macroDialog(null) }, 'New')),
      h('ul', {}, state.macros.map((x) => h('li', { class: 'machine', 'data-key': x.id },
        h('button', { class: 'macro', title: x.command, onclick: () => runMacro(x) }, x.name),
        h('button', { class: 'icon', 'aria-label': `Options for ${x.name}`, onclick: (e) => menu(e.currentTarget, [{ label: 'Choose machines…', run: () => runDialog(state, x) }, { label: 'Change…', run: () => macroDialog(x) }]) }, '⋯')))),
      h('button', { class: 'text', onclick: () => runDialog(state, null) }, 'Run a command…')),
    h('footer', {},
      state.settings.links.map((l) => h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, l.name || l.url)),
      h('button', { class: 'text', onclick: () => credentialsDialog(getState) }, 'Credentials'),
      h('button', { class: 'text', onclick: () => settingsDialog(state) }, 'Settings')));
}

const runMacro = act(async (x) => {
  if (x.confirm) return runDialog(state, x);
  const online = state.machines.filter((m) => m.state === 'online');
  if (!online.length) throw new Error('No machine is connected.');
  return startRun({ name: x.name, command: x.command, machineIds: online.map((m) => m.id) });
});

// --- top bar ---

/** Opens peerChat in its own tab, or starts it first. Nothing is shown when there is none. */
function peerchatButton() {
  const { running, installed } = state.peerchat;
  if (running.length) {
    const [first, ...others] = running;
    const moved = first.movedFrom ? ` Its usual address, 127.0.0.1:${first.movedFrom}, is taken by another program on this computer. Don't enter a password there.` : '';
    const more = [
      ...others.map((r) => ({ label: `Use peerChat on ${r.name} instead`, run: () => { window.open(r.url, '_blank', 'noopener,noreferrer'); post('peerchat/use', { id: r.id }).catch((err) => toast(err.message, 'error')); } })),
      ...running.filter((r) => r.direct && r.direct !== r.url).map((r) => ({ label: `Without SSH: ${r.direct}`, run: () => window.open(r.direct, '_blank', 'noopener,noreferrer') })),
    ];
    return [
      h('a', { class: 'button', 'data-key': 'peerchat', href: first.url, target: '_blank', rel: 'noopener noreferrer', onclick: () => { if (moved) toast(moved.trim(), 'error'); }, title: `peerChat on ${first.name}, at ${first.url}. Opens in a new tab and works as long as pi-c2 runs.${moved}` }, first.usual ? 'peerChat ↗' : `peerChat on ${first.name} ↗`),
      more.length > 0 && h('button', { class: 'icon', 'data-key': 'peerchat-more', 'aria-haspopup': 'menu', 'aria-label': 'Other addresses of peerChat', onclick: (e) => menu(e.currentTarget, more) }, '▾'),
    ];
  }
  return installed && h('button', { 'data-key': 'peerchat-start', title: `peerChat is installed on ${installed.name}, but not running.`, onclick: async (e) => {
    const button = e.currentTarget;
    // The tab has to be opened by the click itself; browsers block one that opens later.
    const tab = window.open('about:blank', '_blank');
    button.disabled = true;
    try {
      const { url } = await post('peerchat/start');
      if (tab) { tab.opener = null; tab.location = url; }
    } catch (err) { tab?.close(); toast(err.message, 'error'); }
    button.disabled = false;
  } }, 'Start peerChat');
}

function drawTopbar() {
  const names = Object.keys(state.layouts);
  redraw($('topbar'),
    h('span', { class: 'label' }, 'Arrange'),
    h('button', { onclick: () => arrange('grid') }, 'Grid'),
    h('button', { onclick: () => arrange('columns') }, 'Side by side'),
    h('button', { onclick: () => arrange('rows') }, 'Stacked'),
    h('span', { class: 'grow' }),
    peerchatButton(),
    h('button', { 'aria-haspopup': 'menu', onclick: (e) => menu(e.currentTarget, [
      ...names.map((n) => ({ label: n, run: () => { restore(state.layouts[n]); saveLayoutSoon(); } })),
      names.length && '-',
      { label: 'Save this layout…', run: () => askName('Save layout', 'Name', '', (name) => post('layout/save', { name, layout: dock.toJSON() })) },
      ...names.map((n) => ({ label: `Delete ${n}`, danger: true, run: () => post('layout/delete', { name: n }) })),
    ]) }, 'Layouts ▾'));
}

// --- macro runs ---

const RUN_TEXT = { starting: 'starting', running: 'running', waiting: 'asks something', done: 'done', failed: 'failed', error: 'could not run' };
const ENDED = ['done', 'failed', 'error'];
const expanded = new Set(); // which machines' output is open
const asked = new Set(); // questions already opened once, so closing one keeps it closed
let firstRuns = true;
let runsOpen = localStorage.getItem('runs') !== 'closed';

const isAlert = (t) => t.state === 'waiting' || t.health?.level === 'alert';
const active = (t) => !ENDED.includes(t.state);
const forceStopDialog = (r, where, run) => confirmDialog(`Force stop ${r.name}?`,
  `This kills the command and everything it started on ${where}, without letting it clean up. In the middle of an upgrade that can leave packages half installed; pi-c2 then offers the repair command. Services it started in the background keep running.`, 'Force stop', run);

function healthBox(t) {
  if (!t.health) return null;
  const { level, text, advice, fix } = t.health;
  return h('div', { class: `health ${level}` },
    h('div', { class: 'grow' }, h('strong', {}, text), advice ? h('p', {}, `Recommended: ${advice}`) : null, fix ? h('code', {}, fix) : null),
    fix ? h('button', { onclick: () => runDialog(state, { name: 'Repair packages', command: fix }, t.machineId) }, 'Run this…') : null);
}

function closeRun(r, anchor) {
  const names = r.targets.filter(active).map((t) => t.machineName);
  if (!names.length) return act(() => post('run/close', { id: r.id }))();
  return menu(anchor, [
    { label: 'Hide it, keep it running', run: () => post('run/close', { id: r.id }) },
    { label: 'Stop it…', danger: true, run: () => confirmDialog(`Stop ${r.name}?`, `This sends Ctrl-C on ${names.join(', ')}. Stopping an upgrade halfway can leave packages half installed.`, 'Stop it', () => post('run/close', { id: r.id, stop: true })) },
    { label: 'Force stop it…', danger: true, run: () => forceStopDialog(r, names.join(', '), () => post('run/close', { id: r.id, force: true })) },
  ]);
}

function runRow(r) {
  const outputs = r.targets.filter((t) => expanded.has(t.session));
  return h('div', { class: 'run', 'data-key': r.id },
    h('div', { class: 'run-head' },
      h('strong', { title: r.command }, r.name),
      h('div', { class: 'chips' }, r.targets.map((t) => h('button', {
        'data-key': t.machineId,
        class: `chip ${t.state}${isAlert(t) && active(t) ? ' alert' : ''}`, 'aria-expanded': String(expanded.has(t.session)), title: expanded.has(t.session) ? 'Hide output' : 'Show output',
        onclick: () => { if (!expanded.delete(t.session)) expanded.add(t.session); drawRuns(); },
      }, `${t.machineName}: ${t.health?.level === 'alert' && active(t) ? 'needs a look' : RUN_TEXT[t.state]}${t.state === 'failed' && t.code !== null ? ` (${t.code})` : ''}`))),
      h('button', { class: 'icon', title: 'Close', 'aria-label': `Close ${r.name}`, onclick: (e) => closeRun(r, e.currentTarget) }, '×')),
    outputs.map((t) => h('div', { class: 'run-output', 'data-key': t.session },
      h('div', { class: 'run-tools' }, h('span', { class: 'grow' }, t.machineName, h('small', {}, active(t) ? `Running for ${ago(t.startedAt)}, last output ${ago(t.lastOutputAt)} ago` : `Ended ${ago(t.endedAt)} ago`), t.message ? h('small', {}, t.message) : null),
        ENDED.includes(t.state) ? null : [
          h('button', { onclick: () => openPanel(t.machineId, t.session) }, t.state === 'waiting' ? 'Open to answer' : 'Open'),
          h('button', { class: 'danger', onclick: act(() => post('run/cancel', { id: r.id, machineId: t.machineId })) }, 'Stop'),
          h('button', { class: 'danger', onclick: () => forceStopDialog(r, t.machineName, () => post('run/force-stop', { id: r.id, machineId: t.machineId })) }, 'Force stop')]),
      healthBox(t),
      h('pre', { 'data-session': t.session, tabIndex: 0 }, t.output || t.message || 'No output yet.'))));
}

function drawRuns() {
  const el = $('runs');
  const all = state.runs.flatMap((r) => r.targets);
  for (const r of state.runs) {
    for (const t of r.targets.filter(isAlert)) {
      const key = `${t.session} ${t.health?.kind || 'asks'}`;
      if (asked.has(key)) continue;
      asked.add(key);
      if (firstRuns && !active(t)) continue; // old news after a reload
      expanded.add(t.session);
      // With the list open, the alert is already in view.
      if (!runsOpen) toast(`${r.name} on ${t.machineName}: ${t.health?.text || 'It asks something.'}`, active(t) ? 'warn' : 'error');
    }
  }
  const alerts = all.filter((t) => active(t) && isAlert(t)).length;
  document.title = alerts ? `(${alerts}) pi-c2` : 'pi-c2';
  el.hidden = !state.runs.length;
  const count = (states, text) => { const n = all.filter((t) => states.includes(t.state)).length; return n ? h('span', { class: `count ${states[0]}` }, `${n} ${text}`) : null; };
  const scrolled = new Map([...el.querySelectorAll('pre')].map((p) => [p.dataset.session, p.scrollHeight - p.scrollTop - p.clientHeight < 20]));
  redraw(el,
    h('div', { class: 'runs-bar' },
      h('button', { class: 'runs-toggle', 'aria-expanded': String(runsOpen), onclick: () => { runsOpen = !runsOpen; localStorage.setItem('runs', runsOpen ? 'open' : 'closed'); drawRuns(); } },
        h('span', { class: 'arrow' }, runsOpen ? '▾' : '▸'), 'Macro runs',
        count(['running', 'starting', 'waiting'], 'running'), alerts ? h('span', { class: 'count alert' }, `${alerts} ${alerts === 1 ? 'needs' : 'need'} a look`) : null, count(['failed', 'error'], 'failed'), count(['done'], 'done')),
      state.runs.some((r) => r.targets.every((t) => ENDED.includes(t.state))) ? h('button', { class: 'text', onclick: act(() => post('run/clear')) }, 'Clear finished') : null),
    runsOpen ? h('div', { class: 'run-list' }, state.runs.map(runRow)) : '');
  // Follow the output, unless the person scrolled up to read.
  for (const p of el.querySelectorAll('pre')) if (scrolled.get(p.dataset.session) ?? true) p.scrollTop = p.scrollHeight;
  firstRuns = false;
}

setInterval(() => { if (runsOpen && expanded.size && state?.runs.some((r) => r.targets.some(active))) drawRuns(); }, 5000);

// --- live state ---

const parts = { sidebar: '', topbar: '', runs: '', settings: '' };
function changed(part, value) {
  const text = JSON.stringify(value);
  if (parts[part] === text) return false;
  parts[part] = text;
  return true;
}

async function onState(next) {
  if (state && state.build !== next.build) return location.reload();
  const first = !state;
  for (const m of first ? [] : next.machines) {
    const was = machineOf(m.id)?.reboot?.phase;
    if (!was || was === m.reboot?.phase) continue;
    if (m.reboot?.phase === 'back') toast(`${m.name} rebooted and is connected again.`);
    if (m.reboot?.phase === 'failed') toast(`${m.name}: ${m.reboot.message}`, 'error');
  }
  state = next;
  // Redraw only what changed, so a menu or a button doesn't vanish under the pointer.
  if (changed('sidebar', [state.machines, state.found, state.scan, state.macros, state.settings.links])) drawSidebar();
  if (changed('topbar', [state.layouts, state.peerchat])) drawTopbar();
  if (changed('runs', state.runs)) drawRuns();
  for (const dot of document.querySelectorAll('.tab .dot')) dot.dataset.state = dotState(machineOf(dot.dataset.machine));
  if (first) await firstLayout();
  else if (restoring) return undefined;
  const refit = changed('settings', [state.settings.fontSize, state.settings.minCols]);
  for (const t of terminals) { t.update(); if (refit) t.refit(); }
  openWaiting();
  return undefined;
}

function watch() {
  const ws = socket('/ws/state');
  ws.onopen = () => {
    document.body.classList.remove('server-gone');
    saveLayout();
    for (const t of terminals) t.retryNow();
  };
  ws.onmessage = (e) => onState(JSON.parse(e.data));
  ws.onclose = async () => {
    document.body.classList.add('server-gone');
    const answer = await fetch('/api/layout', { headers: authorized() }).then((r) => r.status, () => 0);
    if (answer === 403) return needLink('This page is no longer logged in.');
    setTimeout(watch, 1500);
    return undefined;
  };
}

function needLink(why) {
  document.body.classList.remove('server-gone');
  document.body.replaceChildren(h('div', { class: 'need-link' }, h('h1', {}, 'pi-c2'), h('p', {}, why), h('p', {}, 'Start pi-c2 again the way you did before. It opens a new link; the one that is running keeps running.')));
}

async function begin() {
  const code = new URLSearchParams(location.hash.slice(1)).get('code');
  if (code) {
    history.replaceState(null, '', '/');
    try { localStorage.setItem('session', (await post('session', { code })).token); } catch (err) {
      if (!localStorage.getItem('session')) return needLink(err.message);
    }
  }
  if (!localStorage.getItem('session')) return needLink('This page is not logged in.');
  return watch();
}
begin();
// A new link opened in this same tab only changes the part after the #, which doesn't load the page again.
addEventListener('logged-out', () => needLink('This page is no longer logged in.'));
addEventListener('hashchange', () => { if (location.hash.startsWith('#code=')) location.reload(); });
