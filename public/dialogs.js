// Every form in the app: logging in, credentials, macros, settings.
import { act, h, post, toast } from './dom.js';

let dialogs = 0;
function dialog(title, build, { wide = false } = {}) {
  const el = h('dialog', { class: wide ? 'wide' : '' });
  const close = () => el.close();
  const id = `dialog-${++dialogs}`;
  el.setAttribute('aria-labelledby', id);
  el.append(h('div', { class: 'dialog-head' }, h('h2', { id }, title), h('button', { class: 'icon', 'aria-label': 'Close', onclick: close }, '×')), build(close, el));
  el.addEventListener('close', () => el.remove());
  document.body.append(el);
  el.showModal();
  // Start in the first field that still needs an answer. Without a field, focus stays on Close, so a stray Enter confirms nothing.
  const fields = [...el.querySelectorAll('input:not([type=checkbox]), textarea, select')].filter((f) => f.offsetParent && !f.readOnly);
  (fields.find((f) => f.required && !f.value) || fields[0])?.focus();
  return el;
}

const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);

/** A form whose submit button waits for `onSubmit` and shows its error next to the button. */
function form({ submit, busy, onSubmit, extra = [] }, ...fields) {
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const button = h('button', { class: 'primary' }, submit);
  return h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      button.disabled = true;
      button.textContent = busy || submit;
      error.hidden = true;
      try { await onSubmit(); } catch (err) { error.textContent = err.message; error.hidden = false; }
      button.disabled = false;
      button.textContent = submit;
    },
  }, fields, error, h('div', { class: 'actions' }, extra, button));
}

const noFill = { autocomplete: 'off', autocapitalize: 'off', spellcheck: false };

/** The fields that describe how to log in; shared by the login and credential forms. */
function loginFields(start = {}, { kinds, passwordHint } = {}) {
  const username = h('input', { value: start.username || '', required: true, ...noFill });
  const secret = h('input', { type: 'password', autocomplete: 'new-password' });
  const keyPath = h('input', { value: start.keyPath || '~/.ssh/id_ed25519', ...noFill });
  const passphrase = h('input', { type: 'password', autocomplete: 'new-password' });
  const kind = h('select', { onchange: () => show() }, kinds.map(([v, t]) => h('option', { value: v, selected: v === start.kind }, t)));
  const parts = {
    password: h('div', {}, field('Password', secret, passwordHint)),
    key: h('div', {}, field('Key file on this computer', keyPath), field('Key passphrase', passphrase, start.id ? 'Leave empty to keep the saved one.' : 'Leave empty if the key has none.')),
    agent: h('p', { class: 'note' }, 'Uses the keys already loaded in your SSH agent (ssh-add -l lists them).'),
    appkey: h('p', { class: 'note' }, "Uses pi-c2's own key, which must already be on the machine. Logging in with a password once puts it there."),
  };
  const listeners = [];
  const show = () => {
    for (const [k, el] of Object.entries(parts)) el.hidden = k !== kind.value;
    for (const fn of listeners) fn(kind.value);
  };
  const el = h('div', {}, field('Username', username), field('Log in with', kind), Object.values(parts));
  show();
  return {
    el, username, secret,
    onKind(fn) { listeners.push(fn); fn(kind.value); },
    values: () => ({ username: username.value, kind: kind.value, keyPath: keyPath.value, secret: kind.value === 'key' ? passphrase.value : kind.value === 'password' ? secret.value : '' }),
  };
}

// In Docker, key files and the SSH agent of the computer are out of reach.
const usable = (kinds, inDocker) => (inDocker ? kinds.filter(([k]) => k !== 'key' && k !== 'agent') : kinds);
const LOGIN_KINDS = [['password', 'Password'], ['key', 'SSH key file'], ['agent', 'SSH agent']];
const ALL_KINDS = [...LOGIN_KINDS, ['appkey', "pi-c2's own key"]];

export function loginDialog(state, { machine, device, onDone }) {
  const name = machine?.name || device?.name || '';
  dialog(name ? `Log in to ${name}` : 'Add a machine', (close) => {
    const host = h('input', { value: machine?.host || device?.host || '', required: true, placeholder: '192.168.1.20 or mypi.local', ...noFill });
    const port = h('input', { type: 'number', value: machine?.port || device?.port || 22, min: 1, max: 65535 });
    const label = h('input', { value: machine?.name || '', placeholder: name || 'Same as its hostname', ...noFill });
    const saved = h('select', { onchange: () => { login.el.hidden = !!saved.value; login.username.required = !saved.value; syncKey(); } },
      h('option', { value: '' }, 'A new login'), state.credentials.map((c) => h('option', { value: c.id }, `Saved: ${c.label}`)));
    const login = loginFields({ username: machine?.username || '' }, { kinds: usable(LOGIN_KINDS, state.inDocker) });
    const install = h('input', { type: 'checkbox', checked: true });
    const installRow = h('label', { class: 'check' }, install, h('span', {}, "Add pi-c2's SSH key to this machine",
      h('small', {}, `Your password is then used once and not saved. Without this it is saved in: ${state.secretsIn}.`)));
    let kind = 'password';
    const syncKey = () => { installRow.hidden = !!saved.value || kind !== 'password'; };
    login.onKind((k) => { kind = k; syncKey(); });
    const newKey = machine?.state === 'hostkey-changed' ? h('input', { type: 'checkbox' }) : null;

    return form({
      submit: 'Log in', busy: 'Logging in…',
      onSubmit: async () => {
        const { id } = await post('login', {
          machineId: machine?.id, host: host.value, port: port.value, name: label.value,
          ...(saved.value ? { credentialId: saved.value } : login.values()),
          expectedHostKey: newKey?.checked ? machine.newHostKey : !machine && host.value.trim() === device?.host ? device.hostKey : null,
          installKey: !installRow.hidden && install.checked, acceptNewHostKey: !!newKey?.checked,
        }).catch((err) => { throw newKey && !newKey.checked && /different host key|Another machine answers/.test(err.message) ? new Error('Tick the box if this is what you expect.') : err; });
        close();
        onDone?.(id);
      },
    },
    newKey ? h('div', { class: 'warning' }, h('p', {}, machine.message), h('label', { class: 'check' }, newKey, h('span', {}, 'I expect this. Use this machine from now on.'))) : null,
    device?.hostKey && !machine ? h('p', { class: 'note' }, 'Host key ', h('code', {}, device.hostKey)) : null,
    h('div', { class: 'row' }, field('Address', host), h('div', { class: 'narrow' }, field('Port', port))),
    field('Name', label),
    state.credentials.length ? field('Login', saved) : null,
    login.el, installRow);
  });
}

export function credentialsDialog(getState) {
  dialog('Credentials', (_close, el) => {
    const body = h('div');
    const draw = () => {
      const s = getState();
      body.replaceChildren(
        h('p', { class: 'note' }, `Passwords are saved in: ${s.secretsIn}. This page never shows a saved password.`),
        s.credentials.length ? h('ul', { class: 'rows' }, s.credentials.map((c) => {
          const users = s.machines.filter((m) => m.credentialId === c.id);
          const status = h('small', {});
          const test = async (e) => {
            e.target.disabled = true;
            status.className = '';
            status.textContent = 'Trying…';
            const results = await Promise.all(users.map((m) => post('credential/test', { id: c.id, machineId: m.id }).then(() => `${m.name}: works`, (err) => { status.className = 'error'; return `${m.name}: ${err.message}`; })));
            status.textContent = results.join('  ');
            e.target.disabled = false;
          };
          return h('li', {},
            h('div', { class: 'grow' }, h('strong', {}, c.label),
              h('small', {}, `${c.username}, ${ALL_KINDS.find(([k]) => k === c.kind)[1].toLowerCase()}${c.kind === 'key' ? ` ${c.keyPath}` : ''}. ${users.length ? `Used by ${users.map((m) => m.name).join(', ')}` : 'Not used'}.`), status),
            users.length ? h('button', { onclick: test }, 'Test') : null,
            h('button', { onclick: () => edit(c) }, 'Change'),
            h('button', { class: 'danger', disabled: users.length > 0, title: users.length ? 'A machine still uses this login' : '', onclick: async () => {
              try { await post('credential/delete', { id: c.id }); setTimeout(draw, 120); } catch (err) { toast(err.message, 'error'); }
            } }, 'Delete'));
        })) : h('p', {}, 'No logins yet. Logging in to a machine saves one, or add one here to share it between machines.'),
        h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => edit(null) }, 'Add a login')));
    };
    const edit = (c) => {
      const fields = loginFields(c || { kind: 'password' }, { kinds: usable(ALL_KINDS, getState().inDocker), passwordHint: c?.kind === 'password' ? 'Leave empty to keep the saved one.' : '' });
      const label = h('input', { value: c?.label || '', placeholder: 'For example: garage Pis', ...noFill });
      body.replaceChildren(form({
        submit: 'Save', busy: 'Saving…', extra: [h('button', { type: 'button', onclick: draw }, 'Back')],
        onSubmit: async () => { await post('credential/save', { id: c?.id, label: label.value, ...fields.values() }); setTimeout(draw, 120); },
      }, field('Name', label), fields.el));
    };
    draw();
    el.addEventListener('close', () => body.replaceChildren());
    return body;
  }, { wide: true });
}

export async function startRun(run) {
  const { skipped } = await post('run/start', run);
  if (skipped.length) toast(`Still running on ${skipped.join(', ')}, so it was not started again there.`);
}

/** Choose machines, then run. Used by saved macros and by one-off commands. */
export function runDialog(state, macro, onlyMachine) {
  dialog(macro ? macro.name : 'Run a command', (close) => {
    const command = h('textarea', { value: macro?.command || '', rows: 3, required: true, readOnly: !!macro, ...noFill });
    const boxes = state.machines.map((m) => ({ m, box: h('input', { type: 'checkbox', checked: m.state === 'online' && (!onlyMachine || m.id === onlyMachine), disabled: m.state !== 'online' }) }));
    return form({
      submit: 'Run', busy: 'Starting…',
      onSubmit: async () => {
        await startRun({ name: macro?.name, command: command.value, machineIds: boxes.filter((b) => b.box.checked).map((b) => b.m.id) });
        close();
      },
    },
    field('Command', command),
    h('fieldset', {}, h('legend', {}, 'Machines'), boxes.length ? boxes.map(({ m, box }) => h('label', { class: 'check' }, box, h('span', {}, m.name, m.state === 'online' ? null : h('small', {}, 'Not connected')))) : 'Log in to a machine first.'),
    macro?.confirm ? h('p', { class: 'warning' }, 'This macro is marked "ask first". Check the command and the machines before you run it.') : null);
  });
}

let asking = false;
export async function rebootDialog(only) {
  if (asking) return; // a double click
  asking = true;
  const all = (await post('reboot/check').finally(() => { asking = false; })).machines.filter((m) => !only || m.id === only);
  if (!all.length) throw new Error('No machine is connected.');
  dialog(only ? `Reboot ${all[0].name}?` : 'Reboot machines', (close) => {
    const rows = all.map((m) => {
      const box = h('input', { type: 'checkbox', checked: !m.running.length, onchange: () => { password.required = box.checked && m.needsPassword; } });
      const password = h('input', { type: 'password', autocomplete: 'off', placeholder: `sudo password for ${m.name}`, required: box.checked && m.needsPassword });
      return { m, box, password };
    });
    const restore = h('input', { type: 'checkbox', checked: true });
    return form({
      submit: 'Reboot', busy: 'Sending…',
      onSubmit: async () => {
        const { problems } = await post('reboot/start', { restoreSessions: restore.checked, machines: rows.filter((r) => r.box.checked).map((r) => ({ id: r.m.id, password: r.password.value })) });
        // Whatever was accepted is on its way: take it off the form, so a second try can't restart it again.
        for (const r of rows) if (r.box.checked && !problems.some((p) => p.id === r.m.id)) { r.box.checked = false; r.box.disabled = true; r.password.required = false; r.password.hidden = true; }
        if (problems.length) throw new Error(problems.map((p) => p.message).join(' '));
        close();
      },
    },
    h('p', { class: 'note' }, 'Everything running on these machines stops, including programs inside tmux. pi-c2 logs in again when they are back.'),
    h('fieldset', {}, h('legend', {}, 'Machines'), rows.map(({ m, box, password }) => h('div', {},
      h('label', { class: 'check' }, box, h('span', {}, m.name, m.running.length ? h('small', { class: 'error' }, `Still running: ${m.running.join(', ')}. Rebooting now can break it.`) : null)),
      m.needsPassword ? password : null))),
    h('label', { class: 'check' }, restore, h('span', {}, 'Open their tmux sessions again', h('small', {}, 'With the same names, but empty: start your programs again yourself.'))));
  });
}

export function macroDialog(macro) {
  dialog(macro ? 'Change macro' : 'New macro', (close) => {
    const name = h('input', { value: macro?.name || '', required: true, maxLength: 60, ...noFill });
    const command = h('textarea', { value: macro?.command || '', rows: 4, required: true, ...noFill });
    const confirm = h('input', { type: 'checkbox', checked: macro?.confirm });
    return form({
      submit: 'Save', extra: macro ? [h('button', { type: 'button', class: 'danger', onclick: act(async () => { await post('macro/delete', { id: macro.id }); close(); }) }, 'Delete')] : [],
      onSubmit: async () => { await post('macro/save', { id: macro?.id, name: name.value, command: command.value, confirm: confirm.checked }); close(); },
    }, field('Name', name), field('Command', command, 'Runs with your login shell. If it asks something, open its terminal from the run list.'),
    h('label', { class: 'check' }, confirm, h('span', {}, 'Ask first', h('small', {}, 'Otherwise one click runs it on every connected machine.'))));
  });
}

export function settingsDialog(state) {
  const s = state.settings;
  dialog('Settings', (close) => {
    const fontSize = h('input', { type: 'number', value: s.fontSize, min: 8, max: 28, required: true });
    const minCols = h('input', { type: 'number', value: s.minCols, min: 40, max: 240, required: true });
    const peerchatPort = h('input', { type: 'number', value: s.peerchatPort, min: 1, max: 65535, required: true });
    const subnets = h('input', { value: s.extraSubnets.join(', '), placeholder: '192.168.2.0/24', ...noFill });
    const scanAtStart = h('input', { type: 'checkbox', checked: s.scanAtStart });
    const links = h('textarea', { rows: 3, value: s.links.map((l) => `${l.name} ${l.url}`.trim()).join('\n'), placeholder: 'Router http://192.168.1.1', ...noFill });
    return form({
      submit: 'Save',
      onSubmit: async () => {
        await post('settings/save', {
          fontSize: fontSize.value, minCols: minCols.value, peerchatPort: peerchatPort.value, scanAtStart: scanAtStart.checked, extraSubnets: subnets.value.split(/[\s,]+/),
          links: links.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const at = l.lastIndexOf(' '); return { name: at < 0 ? '' : l.slice(0, at), url: l.slice(at + 1) }; }),
        });
        close();
      },
    },
    h('div', { class: 'row' }, field('Text size', fontSize), field('Smallest width, in columns', minCols)),
    h('p', { class: 'note' }, 'A panel narrower than this shrinks its text instead of re-wrapping what is on screen.'),
    h('label', { class: 'check' }, scanAtStart, h('span', {}, 'Scan the network each time pi-c2 starts', h('small', {}, 'This also finds saved machines that have a new address.'))),
    field('Other networks to scan', subnets, 'Your own network is always scanned.'),
    field('peerChat port', peerchatPort, 'Where to look for peerChat on your machines. It normally uses 8090.'),
    field('Links in the sidebar', links, 'One per line: a name, a space, then the address.'));
  });
}

export function askName(title, label, value, onSave) {
  dialog(title, (close) => {
    const input = h('input', { value, required: true, maxLength: 60, ...noFill });
    return form({ submit: 'Save', onSubmit: async () => { await onSave(input.value); close(); } }, field(label, input));
  });
}

export function confirmDialog(title, text, button, run) {
  dialog(title, (close) => form({ submit: button, onSubmit: async () => { await run(); close(); } }, h('p', {}, text)));
}
