// Confirm / prompt dialogs and toasts (styled, no native window.confirm).

import { html, setHtml, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';

function layer() {
  const el = document.createElement('div');
  el.className = 'pr-modal-layer';
  document.getElementById('stage').appendChild(el);
  return el;
}

export function confirmDialog({ title, body, confirm, danger = false }) {
  return new Promise((resolve) => {
    const el = layer();
    setHtml(
      el,
      html`<div class="pr-modal-scrim" data-close></div>
        <div class="pr-modal pr-confirm" role="dialog" aria-modal="true">
          <div class="pr-confirm-title">${danger ? icon('alert-triangle', 15) : icon('info', 15)}<span>${title}</span></div>
          <div class="pr-confirm-body">${body}</div>
          <div class="pr-confirm-actions">
            <button type="button" class="pr-btn" data-close>${t('common.cancel')}</button>
            <button type="button" class="pr-btn ${danger ? 'is-danger' : 'is-primary'}" data-ok>${confirm || t('common.confirm')}</button>
          </div>
        </div>`,
    );
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      el.dataset.closing = '1';
      setTimeout(() => el.remove(), 150);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(false); }
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(true); }
    };
    document.addEventListener('keydown', onKey, true);
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-ok]')) done(true);
      else if (e.target.closest('[data-close]')) done(false);
    });
    requestAnimationFrame(() => $('[data-ok]', el)?.focus());
  });
}

/**
 * A question with more than one way forward: `choices` = [{ id, label,
 * primary? }] (the primary one takes Enter). Resolves to the chosen id, or
 * null when cancelled (Cancel, Escape, the scrim).
 */
export function choiceDialog({ title, body, note = '', choices }) {
  return new Promise((resolve) => {
    const el = layer();
    setHtml(
      el,
      html`<div class="pr-modal-scrim" data-close></div>
        <div class="pr-modal pr-confirm" role="dialog" aria-modal="true" data-testid="choice-dialog">
          <div class="pr-confirm-title">${icon('info', 15)}<span>${title}</span></div>
          <div class="pr-confirm-body">${body}${note ? html`<div class="pr-confirm-note">${note}</div>` : ''}</div>
          <div class="pr-confirm-actions">
            <button type="button" class="pr-btn" data-close>${t('common.cancel')}</button>
            ${choices.map((c) => html`<button type="button" class="pr-btn ${c.primary ? 'is-primary' : ''}" data-choice="${c.id}">${c.label}</button>`)}
          </div>
        </div>`,
    );
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      el.dataset.closing = '1';
      setTimeout(() => el.remove(), 150);
      resolve(v);
    };
    const primary = choices.find((c) => c.primary) || choices[choices.length - 1];
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      if (e.key === 'Enter' && !e.target.closest?.('[data-choice], [data-close]')) { e.preventDefault(); e.stopPropagation(); done(primary.id); }
    };
    document.addEventListener('keydown', onKey, true);
    el.addEventListener('click', (e) => {
      const c = e.target.closest('[data-choice]');
      if (c) done(c.dataset.choice);
      else if (e.target.closest('[data-close]')) done(null);
    });
    requestAnimationFrame(() => $(`[data-choice="${primary.id}"]`, el)?.focus());
  });
}

export function promptDialog({ title, body, value = '', placeholder = '', confirm }) {
  return new Promise((resolve) => {
    const el = layer();
    setHtml(
      el,
      html`<div class="pr-modal-scrim" data-close></div>
        <div class="pr-modal pr-confirm" role="dialog" aria-modal="true">
          <div class="pr-confirm-title">${icon('folder', 15)}<span>${title}</span></div>
          ${body ? html`<div class="pr-confirm-body">${body}</div>` : ''}
          <input class="pr-input-field pr-mono" type="text" value="${value}" placeholder="${placeholder}" spellcheck="false" />
          <div class="pr-confirm-actions">
            <button type="button" class="pr-btn" data-close>${t('common.cancel')}</button>
            <button type="button" class="pr-btn is-primary" data-ok>${confirm || t('common.confirm')}</button>
          </div>
        </div>`,
    );
    const input = $('input', el);
    const done = (v) => {
      el.dataset.closing = '1';
      setTimeout(() => el.remove(), 150);
      resolve(v);
    };
    input.addEventListener('keydown', (e) => {
      // 229: the Enter that ends a composed word in WebKit, after isComposing is over.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') done(input.value.trim() || null);
      if (e.key === 'Escape') done(null);
    });
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-ok]')) done(input.value.trim() || null);
      else if (e.target.closest('[data-close]')) done(null);
    });
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  });
}

let toastRoot;
function toasts() {
  if (!toastRoot) {
    toastRoot = document.createElement('div');
    toastRoot.className = 'pr-toasts';
    document.getElementById('stage').appendChild(toastRoot);
  }
  return toastRoot;
}

/** `action`: { label, run }, a button at its end. */
export function toast({ level = 'info', text, action = null }) {
  const toastRoot = toasts();
  const el = document.createElement('div');
  el.className = 'pr-toast';
  el.dataset.level = level;
  const life = level === 'error' || action ? 6000 : 2600;
  el.style.setProperty('--toast-life', `${life}ms`);
  setHtml(el, html`${icon(level === 'error' ? 'x-circle' : level === 'success' ? 'check-circle' : 'info', 14)}<span>${text}</span>${action ? html`<button type="button" class="pr-toast-act">${action.label}</button>` : ''}`);
  el.querySelector('.pr-toast-act')?.addEventListener('click', () => {
    el.remove();
    action.run();
  });
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.dataset.closing = '1';
    setTimeout(() => el.remove(), 220);
  }, life);
}

/** Takes away the work toast of conversation `key` (you opened it another way). */
export function dropWorkToast(key) {
  for (const el of toastRoot?.querySelectorAll('.pr-toast.is-work') || []) if (el.dataset.key === key) el.drop?.();
}

const WORK_GLYPH = { done: 'check-circle', failed: 'x-circle', answer: 'message', approve: 'shield-alert' };
const WORK_LIFE = 8000;

/**
 * Work that finished elsewhere (notify.js): one toast per conversation
 * (`key`), a click opens it. Its time runs only while the window is in front
 * and the pointer is not on it, so one that came while you were away is
 * still there when you are back.
 */
export function workToast({ key, kind, text, open, onOpen }) {
  const root = toasts();
  for (const old of root.querySelectorAll('.pr-toast.is-work')) if (old.dataset.key === key) old.drop?.();
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'pr-toast is-work';
  el.dataset.key = key;
  el.dataset.kind = kind;
  el.dataset.testid = 'work-toast';
  el.dataset.level = kind === 'done' ? 'success' : kind === 'failed' ? 'error' : 'attention';
  el.setAttribute('role', 'status');
  el.style.setProperty('--toast-life', `${WORK_LIFE}ms`);
  setHtml(el, html`${icon(WORK_GLYPH[kind] || 'info', 14)}<span class="pr-toast-text">${text}</span><span class="pr-toast-open">${open}${icon('chevron-right', 12)}</span>`);
  let left = WORK_LIFE;
  let since = 0;
  let timer = 0;
  let hover = false;
  const clear = () => {
    clearTimeout(timer);
    removeEventListener('focus', sync);
    removeEventListener('blur', sync);
    document.removeEventListener('visibilitychange', sync);
  };
  const close = () => {
    clear();
    el.dataset.closing = '1';
    setTimeout(() => el.remove(), 220);
  };
  el.drop = () => {
    clear();
    el.remove();
  };
  // Running only while it can be read.
  function sync() {
    const run = !document.hidden && document.hasFocus() && !hover;
    el.dataset.paused = String(!run);
    if (run && !timer) {
      since = performance.now();
      timer = setTimeout(close, left);
    } else if (!run && timer) {
      clearTimeout(timer);
      timer = 0;
      left = Math.max(800, left - (performance.now() - since));
    }
  }
  el.addEventListener('pointerenter', () => {
    hover = true;
    sync();
  });
  el.addEventListener('pointerleave', () => {
    hover = false;
    sync();
  });
  el.addEventListener('click', () => {
    close();
    onOpen?.();
  });
  addEventListener('focus', sync);
  addEventListener('blur', sync);
  document.addEventListener('visibilitychange', sync);
  root.appendChild(el);
  sync();
}
