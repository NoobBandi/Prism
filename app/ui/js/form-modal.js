// The form dialog of the Settings pages that add something (SSH hosts, MCP
// servers, skills), and its parts: labelled fields and name / value rows.

import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { secretName } from './mcp-target.js';
import { describe } from './theme-hooks.js';
import { formData } from './form-data.js';

// A theme may draw the dialog from its data (form-data.js).
const models = new WeakMap(); // layer → () => ({ props, act })
describe('form-layer', (el) => models.get(el)?.());

/**
 * `onSubmit(form, submitter)` returns an error text to show, '' to close, or
 * null to stay open.
 */
export function formModal(inner, { onSubmit, testid, wide = false }) {
  const layer = document.createElement('div');
  layer.className = 'pr-modal-layer pv-layer pr-form-data';
  layer.dataset.testid = testid;
  setHtml(layer, html`<div class="pr-modal-scrim" data-close></div><form class="pv-pal pr-mcp-form pr-host-form ${wide ? 'is-wide' : ''}" data-step="form" role="dialog" aria-modal="true" tabindex="-1" novalidate>${inner}</form>`);
  document.getElementById('stage').appendChild(layer);
  models.set(layer, formData(layer));
  const close = () => {
    layer.dataset.closing = '1';
    setTimeout(() => layer.remove(), 150);
  };
  layer.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) close();
  });
  layer.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing) {
      if (e.composedPath().some((n) => ['listbox', 'menu'].includes(n.getAttribute?.('role')))) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  // (tabindex: WebKit gives a clicked button no focus; the form takes it, so
  // Escape still arrives here.)
  let busy = false;
  layer.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    try {
      const err = await onSubmit(layer.querySelector('form'), e.submitter);
      const box = layer.querySelector('.pr-mcp-formerr');
      if (err) {
        box.textContent = err;
        box.hidden = false;
        box.scrollIntoView({ block: 'nearest' });
      } else if (err !== null) close();
    } finally {
      busy = false;
    }
  });
  return { layer, close };
}

export const formHead = (title) =>
  html`<div class="pv-form-head"><div class="pv-form-titles"><h2 class="pv-serif">${title}</h2></div><button type="button" class="pv-x" data-close aria-label="${t('common.cancel')}">${icon('x', 14)}</button></div>`;

export const field = (label, ctrl, hint = '') =>
  html`<label class="pv-field"><span class="pv-field-label">${label}</span><span class="pv-field-ctrl">${ctrl}${hint ? html`<span class="pr-mcp-hint">${hint}</span>` : ''}</span></label>`;

/** A secret: hidden, with an eye to look at it. */
export const secretInput = (attrs, hidden = true) => html`<span class="pr-secret" data-secret="${hidden}"><input class="pv-input pr-mono" type="${hidden ? 'password' : 'text'}" autocomplete="off" autocapitalize="off" spellcheck="false" ${attrs} /><button type="button" class="pr-secret-eye" data-eye aria-pressed="false" aria-label="${t('form.reveal')}" title="${t('form.reveal')}">${icon('eye', 14)}</button></span>`;

/** The eye buttons in `root`. */
export function onEyes(root) {
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-eye]');
    if (!b) return;
    const input = b.parentElement.querySelector('input');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    b.setAttribute('aria-pressed', String(show));
    setHtml(b, icon(show ? 'eye-off' : 'eye', 14));
  });
}

const pairRow = (k, v, { keyPh, valuePh }) => html`<div class="pr-kv-row">
  <input class="pv-input pr-mono" data-k value="${k}" placeholder="${keyPh}" aria-label="${t('form.key')}" autocomplete="off" autocapitalize="off" spellcheck="false" />
  ${secretInput(html`data-v value="${v}" placeholder="${valuePh}" aria-label="${t('form.value')}"`, secretName(k))}
  <button type="button" class="pr-kv-x" data-kv-remove aria-label="${t('form.removeRow')}" title="${t('form.removeRow')}">${icon('x', 13)}</button>
</div>`;

/**
 * Name / value rows in `el` (environment variables, headers). `KEY=value`
 * lines pasted into a name spread over rows.
 */
export function pairs(el, { sep = '=', keyPh = '', valuePh = '', add }) {
  const o = { keyPh, valuePh };
  setHtml(el, html`<div class="pr-kv-rows"></div><button type="button" class="pr-kv-add" data-kv-add>${icon('plus', 12)}<span>${add}</span></button>`);
  const rows = el.querySelector('.pr-kv-rows');
  const append = (k = '', v = '') => {
    const box = document.createElement('div');
    setHtml(box, pairRow(k, v, o));
    return rows.appendChild(box.firstElementChild);
  };
  const read = (line) => {
    const m = line.trim().replace(/^export\s+/, '');
    const i = m.indexOf(sep);
    return i > 0 ? [m.slice(0, i).trim(), m.slice(i + 1).trim().replace(/^(["'])(.*)\1$/, '$2')] : null;
  };
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-kv-add]')) append().querySelector('[data-k]').focus();
    const x = e.target.closest('[data-kv-remove]');
    if (x) {
      x.closest('.pr-kv-row').remove();
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  // A value whose name says it is a secret is covered.
  el.addEventListener('input', (e) => {
    if (!e.target.matches?.('[data-k]')) return;
    const box = e.target.closest('.pr-kv-row').querySelector('.pr-secret');
    const hide = secretName(e.target.value);
    if (box.dataset.secret === String(hide)) return;
    box.dataset.secret = String(hide);
    box.querySelector('input').type = hide ? 'password' : 'text';
  });
  el.addEventListener('paste', (e) => {
    if (!e.target.matches('[data-k]')) return;
    const found = (e.clipboardData?.getData('text') || '').split(/\r?\n/).map(read).filter(Boolean);
    if (!found.length) return;
    e.preventDefault();
    const at = e.target.closest('.pr-kv-row');
    if (!at.querySelector('[data-k]').value && !at.querySelector('[data-v]').value) at.remove();
    for (const [k, v] of found) append(k, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return {
    set(map) {
      setHtml(rows, '');
      for (const [k, v] of Object.entries(map || {})) append(k, v);
    },
    get() {
      const out = {};
      for (const r of rows.children) {
        const k = r.querySelector('[data-k]').value.trim();
        if (k) out[k] = r.querySelector('[data-v]').value.trim();
      }
      return out;
    },
    /** The names of rows without a value. */
    blank: () => [...rows.children].filter((r) => r.querySelector('[data-k]').value.trim() && !r.querySelector('[data-v]').value.trim()).map((r) => r.querySelector('[data-k]').value.trim()),
    focusBlank: () => [...rows.children].find((r) => !r.querySelector('[data-v]').value)?.querySelector('[data-v]').focus(),
  };
}

/** Puts the caret somewhere once the form shows, unless it is in it already. */
export function focusOnOpen(layer, fn) {
  requestAnimationFrame(() => {
    if (!layer.contains(document.activeElement)) fn();
  });
}

/** Enter in a one-line field saves. */
export function saveOnEnter(form, button) {
  form.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.defaultPrevented || !e.target.matches('input')) return;
    e.preventDefault();
    form.requestSubmit(button);
  });
}
