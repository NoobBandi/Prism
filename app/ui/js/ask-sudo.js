// The password sudo wants on an SSH host, asked where the command was
// approved: the same box above the composer (approval.js draws it), in the
// conversation the command belongs to, so what it is for stays readable.
//
// It waits in the view's `approvals` as `{ request_id, sudo }`, like any
// request there (the rows and rooms that say "waits for you" need nothing
// more). An approval that says a password comes next (`asks_password`) turns
// into it at once, before the host has asked: `sudo.id`, the engine's
// request, is null until then, and what was answered meanwhile is sent when
// it comes. If it never comes (sudo didn't want it after all) the box goes.
//
// A wrong password asks again under the same id, in place. What is typed goes
// to the host's sudo only and is cleared here before it is sent.

import { state, getView, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';

/** How long the box waits for the host to ask. */
const EARLY_MS = 8000;

let seq = 0;
/** Opened before the host asked: { view id, item }, also when closed since. */
const early = new Set();

const changed = (id) => emit('sudo', id);

function add(viewId, item) {
  const list = getView(viewId).approvals;
  // Never in place of a request being read; right after the one just allowed it is first.
  list.splice(item.sudo.id && list.length ? 1 : 0, 0, item);
  changed(viewId);
}

function drop(viewId, item) {
  const v = getView(viewId);
  if (!v.approvals.includes(item)) return;
  v.approvals = v.approvals.filter((x) => x !== item);
  changed(viewId);
}

function forget(e) {
  clearTimeout(e.timer);
  early.delete(e);
}

const itemOf = (from) => ({ request_id: `sudo-${++seq}`, sudo: { id: null, retry: false, busy: false, answer: undefined, ...from } });

/** `req` was allowed and its sudo is known to want a password: ask now. */
export function expectSudo(viewId, req) {
  const a = req.approval;
  const item = { ...itemOf({ host: a.host, host_label: a.host_label, target: a.target, text: a.command }), call_id: req.call_id, subagent: req.subagent };
  const e = { viewId, item };
  e.timer = setTimeout(() => {
    forget(e);
    drop(viewId, item);
  }, EARLY_MS);
  early.add(e);
  add(viewId, item);
}

/** The host asks (`ssh_prompt`, kind `sudo`), again with `retry`. */
export function onSudoPrompt(p) {
  if (!p.thread_id) return;
  const view = getView(p.thread_id);
  const known = view.approvals.find((x) => x.sudo?.id === p.request_id);
  if (known) {
    Object.assign(known.sudo, { retry: !!p.retry, busy: false });
    changed(view.id);
  } else {
    const e = [...early].find((x) => x.viewId === view.id && x.item.sudo.host === p.host && x.item.sudo.text.trim() === p.text);
    if (e) {
      forget(e);
      const s = e.item.sudo;
      s.id = p.request_id;
      if (s.answer !== undefined) send(s);
    } else {
      add(view.id, itemOf({ id: p.request_id, host: p.host, host_label: p.host_label, target: p.target, text: p.text }));
    }
  }
  emit('attention', { id: view.id, kind: 'approve' });
}

/** The host has its password, or nobody waits for it any more. False: not one of these. */
export function onSudoClosed(requestId) {
  for (const [id, v] of state.views) {
    const item = v.approvals.find((x) => x.sudo?.id === requestId);
    if (!item) continue;
    drop(id, item);
    return true;
  }
  return false;
}

async function send(s) {
  const answer = s.answer;
  s.answer = undefined;
  try {
    await transport.call('ssh_prompt_answer', { request_id: s.id, answer });
  } catch (e) {
    s.busy = false;
    emit('toast', { level: 'error', text: t('err.generic', { e: e?.message || e }) });
  }
}

/** Answer with what was typed, or `null` to call it off. */
function answer(viewId, item, value) {
  const s = item.sudo;
  if (s.busy) return;
  s.answer = value;
  s.busy = true;
  if (s.id) send(s);
  if (value === null) drop(viewId, item);
}

export const cancelSudo = (viewId, item) => answer(viewId, item, null);

// ── The field ────────────────────────────────────────────────────────────────

const say = (s) => t(s.busy ? 'prompt.checking' : s.retry ? 'prompt.wrong' : 'prompt.sudoNote');

export function sudoForm({ sudo: s }) {
  return html`<form class="pr-ap-secret" data-wrong="${s.retry && !s.busy}" data-busy="${s.busy}" autocomplete="off">
    <div class="pr-ap-field">
      <input name="secret" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${t('prompt.password')}" aria-label="${t('prompt.password')}" aria-describedby="pr-ap-say" data-testid="sudo-secret" />
      <button type="button" class="pr-ap-eye" data-sudo="eye" aria-pressed="false" title="${t('prompt.show')}" aria-label="${t('prompt.show')}">${icon('eye', 16)}</button>
    </div>
    <div class="pr-ap-foot">
      <p id="pr-ap-say" role="status" data-testid="sudo-say">${say(s)}</p>
      <button type="button" class="pr-btn" data-sudo="cancel" data-testid="sudo-cancel">${t('prompt.cancel')}<kbd>esc</kbd></button>
      <button type="submit" class="pr-btn is-primary" data-testid="sudo-run">${t('prompt.run')}<kbd>↵</kbd></button>
    </div>
  </form>`;
}

const fieldIn = (root) => $('.pr-ap-field input', root);

/** The box as it stands now: checking, or wrong and asked again. */
export function paintSudo(root, { sudo: s }) {
  const form = $('.pr-ap-secret', root);
  if (!form) return;
  form.dataset.wrong = String(s.retry && !s.busy);
  form.dataset.busy = String(s.busy);
  // Read-only, not disabled: the cursor stays for the next try.
  const field = fieldIn(form);
  field.readOnly = s.busy;
  if (s.retry && !s.busy) field.setAttribute('aria-invalid', 'true');
  else field.removeAttribute('aria-invalid');
  $('#pr-ap-say', form).textContent = say(s);
}

function show(root, on) {
  const field = fieldIn(root);
  const btn = $('.pr-ap-eye', root);
  field.type = on ? 'text' : 'password';
  btn.setAttribute('aria-pressed', String(on));
  btn.title = t(on ? 'prompt.hide' : 'prompt.show');
  btn.setAttribute('aria-label', btn.title);
  btn.innerHTML = icon(on ? 'eye-off' : 'eye', 16).s;
}

export function focusSudo(root) {
  fieldIn(root)?.focus({ preventScroll: true });
}

export function sudoSubmit(root, viewId, item) {
  const field = fieldIn(root);
  if (item.sudo.busy) return;
  if (!field.value) return focusSudo(root);
  const typed = field.value;
  field.value = '';
  show(root, false);
  answer(viewId, item, typed);
  paintSudo(root, item);
}

export function sudoClick(e, root, viewId, item) {
  const b = e.target.closest('[data-sudo]');
  if (b?.dataset.sudo === 'cancel') cancelSudo(viewId, item);
  else if (b) {
    show(root, fieldIn(root).type === 'password');
    focusSudo(root);
  }
}

// The command ended without asking (sudo let it through): its box goes.
on('blocks', (id) => {
  for (const e of [...early]) {
    if (e.viewId !== id || e.item.subagent) continue;
    const b = getView(id).blocks.find((x) => x.kind === 'tool' && x.call_id === e.item.call_id);
    if (!b || b.status === 'running' || b.status === 'awaiting') continue;
    forget(e);
    drop(id, e.item);
  }
});
