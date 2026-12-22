// Small helpers. Text always goes in as text, never as HTML: names on the network are chosen by strangers.
const dispatch = (e) => e.currentTarget.handlers[e.type]?.(e);
function listen(el, handlers) {
  for (const type of Object.keys(handlers)) if (!el.handlers?.[type]) el.addEventListener(type, dispatch);
  el.handlers = { ...handlers };
}

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  const handlers = {};
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) handlers[k.slice(2)] = v;
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list' && k !== 'form') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  listen(el, handlers);
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

/**
 * Make `el` contain `children`, changing only what differs. The elements stay, and with them the focus, the scroll
 * position, a text selection and a click that is halfway. Give list items a data-key so they are matched by identity.
 */
export function redraw(el, ...children) {
  const next = document.createElement('div');
  next.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
  mergeChildren(el, next);
}

const keyOf = (n) => n.dataset?.key;
function mergeChildren(el, next) {
  const wanted = [...next.childNodes];
  const keys = new Set(wanted.map(keyOf).filter(Boolean));
  for (const c of [...el.childNodes]) if (keyOf(c) && !keys.has(keyOf(c))) c.remove();
  let at = el.firstChild;
  for (const n of wanted) {
    let old = at;
    if (keyOf(n) && keyOf(n) !== (old && keyOf(old))) old = [...el.childNodes].find((c) => keyOf(c) === keyOf(n)) || null;
    if (old && old.nodeName === n.nodeName && keyOf(old) === keyOf(n)) {
      if (old !== at) el.insertBefore(old, at);
      else at = at.nextSibling;
      mergeNode(old, n);
    } else {
      el.insertBefore(n, at);
      if (at && !keyOf(at) && !keyOf(n)) { const gone = at; at = at.nextSibling; gone.remove(); }
    }
  }
  while (at) { const gone = at; at = at.nextSibling; gone.remove(); }
}
function mergeNode(old, n) {
  if (old.nodeType !== 1) { if (old.data !== n.data) old.data = n.data; return; }
  for (const a of [...old.attributes]) if (!n.hasAttribute(a.name)) old.removeAttribute(a.name);
  for (const a of n.attributes) if (old.getAttribute(a.name) !== a.value) old.setAttribute(a.name, a.value);
  listen(old, n.handlers || {});
  mergeChildren(old, n);
}

// The session token stays in this page's own storage; see server/sessions.js.
export const authorized = () => ({ authorization: `Bearer ${localStorage.getItem('session')}` });
export const socket = (path) => new WebSocket(`ws://${location.host}${path}`, ['pi-c2', localStorage.getItem('session') || 'none']);

export async function post(action, body = {}) {
  const res = await fetch(`/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...authorized() }, body: JSON.stringify(body) })
    .catch(() => { throw new Error('pi-c2 is not running. Start it again on this computer.'); });
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && action !== 'session') dispatchEvent(new Event('logged-out'));
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
  return data;
}

export function toast(text, kind = 'info') {
  const el = h('div', { class: `toast ${kind}` }, text);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 8000 : 3500);
}

/** Run an action from a button; a failure becomes a message instead of silence. */
export const act = (fn) => async (...args) => {
  try { await fn(...args); } catch (err) { toast(err.message, 'error'); }
};

/** A small menu under a button, or at a point given as {x, y}. Items: {label, run, danger} or '-' for a line. */
export function menu(anchor, items) {
  document.querySelector('.menu')?.remove();
  const close = () => { el.remove(); removeEventListener('pointerdown', outside, true); removeEventListener('keydown', onKey, true); };
  const outside = (e) => { if (!el.contains(e.target)) close(); };
  const onKey = (e) => {
    const buttons = [...el.querySelectorAll('button')];
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (e.key === 'Escape') { e.preventDefault(); close(); anchor.focus?.(); }
    else if (step) { e.preventDefault(); buttons[(buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length].focus(); }
  };
  const el = h('div', { class: 'menu', role: 'menu' }, items.filter(Boolean).map((it) => (it === '-' ? h('hr')
    : h('button', { role: 'menuitem', class: it.danger ? 'danger' : '', onclick: () => { close(); act(it.run)(); } }, it.label))));
  document.body.append(el);
  const r = anchor.getBoundingClientRect?.() || { left: anchor.x, top: anchor.y, bottom: anchor.y };
  el.style.left = `${Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8))}px`;
  el.style.top = `${r.bottom + el.offsetHeight + 8 > innerHeight ? Math.max(8, r.top - el.offsetHeight - 4) : r.bottom + 4}px`;
  addEventListener('pointerdown', outside, true);
  addEventListener('keydown', onKey, true);
  el.querySelector('button')?.focus();
}

/** How long ago, in words. Elements with data-since are kept up to date. */
export function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}
setInterval(() => { for (const el of document.querySelectorAll('[data-since]')) el.textContent = ago(Number(el.dataset.since)); }, 1000);
