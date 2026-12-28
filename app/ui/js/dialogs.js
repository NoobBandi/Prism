// Confirm / prompt dialogs and toasts (styled, no native window.confirm).

import { html, setHtml, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { on } from './state.js';
import { surface, hasPart } from './parts.js';

function layer() {
  const el = document.createElement('div');
  el.className = 'pr-modal-layer';
  document.getElementById('stage').appendChild(el);
  return el;
}

/**
 * A question, drawn by the theme's `dialog` part or by Prism (`native` writes
 * into `el` and binds what belongs to the field). Clicks on [data-ok],
 * [data-close] and [data-choice] answer, in either.
 */
function ask(el, props, act, native) {
  let open = true;
  const shown = surface(el, 'dialog', {
    props: () => ({ body: '', note: '', danger: false, level: '', confirm: '', choices: [], value: '', placeholder: '', open, ...props, cancel: t('common.cancel'), closeText: t('common.close') }),
    act,
    native,
  });
  return () => {
    open = false;
    shown.update();
    el.dataset.closing = '1';
    setTimeout(() => {
      shown.end();
      el.remove();
    }, 150);
  };
}

/** `level: 'warning'`: something to think about first, though nothing is lost. (A theme shows it.) */
export function confirmDialog({ title, body, confirm, danger = false, level = '' }) {
  return new Promise((resolve) => {
    const el = layer();
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      close();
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
    const close = ask(el, { kind: 'confirm', title, body, danger, level: danger ? 'danger' : level, confirm: confirm || t('common.confirm') }, { ok: () => done(true), cancel: () => done(false) }, () => {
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
      requestAnimationFrame(() => $('[data-ok]', el)?.focus());
    });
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
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      close();
      resolve(v);
    };
    const primary = choices.find((c) => c.primary) || choices[choices.length - 1];
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      // (The button that has the focus may be in the theme's shadow root.)
      if (e.key === 'Enter' && !e.composedPath()[0].closest?.('[data-choice], [data-close]')) { e.preventDefault(); e.stopPropagation(); done(primary.id); }
    };
    document.addEventListener('keydown', onKey, true);
    el.addEventListener('click', (e) => {
      const c = e.target.closest('[data-choice]');
      if (c) done(c.dataset.choice);
      else if (e.target.closest('[data-close]')) done(null);
    });
    const props = { kind: 'choice', title, body, note, choices: choices.map((c) => ({ id: c.id, label: c.label, primary: !!c.primary, focus: c === primary })) };
    const close = ask(el, props, { choose: done, cancel: () => done(null) }, () => {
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
      requestAnimationFrame(() => $(`[data-choice="${primary.id}"]`, el)?.focus());
    });
  });
}

export function promptDialog({ title, body, value = '', placeholder = '', confirm }) {
  return new Promise((resolve) => {
    const el = layer();
    const done = (v) => {
      close();
      resolve(v);
    };
    const ok = (v) => done(v.trim() || null);
    el.addEventListener('click', (e) => {
      const input = $('input', el);
      if (input && e.target.closest('[data-ok]')) ok(input.value);
      else if (input && e.target.closest('[data-close]')) done(null);
    });
    const props = { kind: 'prompt', title, body: body || '', value, placeholder, confirm: confirm || t('common.confirm') };
    const close = ask(el, props, { ok, cancel: () => done(null) }, () => {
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
      input.addEventListener('keydown', (e) => {
        // 229: the Enter that ends a composed word in WebKit, after isComposing is over.
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') ok(input.value);
        if (e.key === 'Escape') done(null);
      });
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    });
  });
}

// ── Toasts ──────────────────────────────────────────────────────────────────

// Every toast that is up. Prism keeps their time; the theme's `toasts` part
// draws them when it has one, else each gets an element of Prism's own.
const up = [];
let toastRoot;
let parted = null; // the part's surface, while it draws them
let serial = 0;
let held = false; // the pointer is on the part's toasts

function toasts() {
  if (!toastRoot) {
    toastRoot = document.createElement('div');
    toastRoot.className = 'pr-toasts';
    document.getElementById('stage').appendChild(toastRoot);
    on('parts', drawToasts);
  }
  return toastRoot;
}

const toastProps = () => ({
  items: up.map(({ id, level, text, open, testid }) => ({ id, level, text, open: open || '', testid })),
});

const toastActs = {
  open(id) {
    const x = up.find((y) => y.id === id);
    if (!x) return;
    x.close();
    x.onOpen?.();
  },
  hold(v) {
    held = v;
    for (const x of up) x.sync?.();
  },
};

function drawToasts() {
  const root = toasts();
  if (hasPart('toasts') && (up.length || parted)) {
    for (const x of up) {
      x.el?.remove();
      x.el = null;
    }
    // The part's toasts are placed in this box (browser.js measures it).
    root.classList.add('is-part');
    root.style.width = up.length ? 'min(420px, calc(100vw - 32px))' : '0';
    root.style.height = `${up.length * 72}px`;
    if (parted) parted.update();
    else parted = surface(root, 'toasts', { props: toastProps, act: toastActs, native: () => {} });
    if (parted.parted) return;
  }
  if (parted) {
    parted.end();
    parted = null;
    held = false;
    root.replaceChildren();
  }
  root.classList.remove('is-part');
  root.style.width = root.style.height = '';
  for (const x of up) {
    if (!x.el) root.appendChild((x.el = x.native()));
    x.sync?.();
  }
}

/** Takes `x` off the screen, `now` or with its leaving animation. */
function remove(x, now = false) {
  const i = up.indexOf(x);
  if (i < 0) return;
  up.splice(i, 1);
  x.clear?.();
  const el = x.el;
  if (el && !now) {
    el.dataset.closing = '1';
    setTimeout(() => el.remove(), 220);
  } else el?.remove();
  if (parted) drawToasts();
}

/** `action`: { label, run }, a button at its end. */
export function toast({ level = 'info', text, action = null }) {
  const life = level === 'error' || action ? 6000 : 2600;
  const x = { id: ++serial, level, text, open: action?.label, onOpen: action?.run, close: () => remove(x) };
  x.native = () => {
    const el = document.createElement('div');
    el.className = 'pr-toast';
    el.dataset.level = level;
    el.style.setProperty('--toast-life', `${life}ms`);
    setHtml(el, html`${icon(level === 'error' ? 'x-circle' : level === 'success' ? 'check-circle' : 'info', 14)}<span>${text}</span>${action ? html`<button type="button" class="pr-toast-act">${action.label}</button>` : ''}`);
    el.querySelector('.pr-toast-act')?.addEventListener('click', () => {
      x.close();
      action.run();
    });
    return el;
  };
  up.push(x);
  drawToasts();
  setTimeout(() => remove(x), life);
}

/** Takes away the work toast of conversation `key` (you opened it another way). */
export function dropWorkToast(key) {
  for (const x of up.filter((y) => y.key === key)) remove(x, true);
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
  dropWorkToast(key);
  const level = kind === 'done' ? 'success' : kind === 'failed' ? 'error' : 'attention';
  const x = { id: ++serial, key, level, text, open, onOpen, testid: 'work-toast' };
  let left = WORK_LIFE;
  let since = 0;
  let timer = 0;
  let hover = false;
  x.close = () => remove(x);
  x.clear = () => {
    clearTimeout(timer);
    removeEventListener('focus', sync);
    removeEventListener('blur', sync);
    document.removeEventListener('visibilitychange', sync);
  };
  // Running only while it can be read.
  function sync() {
    const run = !document.hidden && document.hasFocus() && !hover && !(parted && held);
    if (x.el) x.el.dataset.paused = String(!run);
    if (run && !timer) {
      since = performance.now();
      timer = setTimeout(x.close, left);
    } else if (!run && timer) {
      clearTimeout(timer);
      timer = 0;
      left = Math.max(800, left - (performance.now() - since));
    }
  }
  x.sync = sync;
  x.native = () => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'pr-toast is-work';
    el.dataset.key = key;
    el.dataset.kind = kind;
    el.dataset.testid = 'work-toast';
    el.dataset.level = level;
    el.setAttribute('role', 'status');
    el.style.setProperty('--toast-life', `${WORK_LIFE}ms`);
    setHtml(el, html`${icon(WORK_GLYPH[kind] || 'info', 14)}<span class="pr-toast-text">${text}</span><span class="pr-toast-open">${open}${icon('chevron-right', 12)}</span>`);
    el.addEventListener('pointerenter', () => {
      hover = true;
      sync();
    });
    el.addEventListener('pointerleave', () => {
      hover = false;
      sync();
    });
    el.addEventListener('click', () => {
      x.close();
      onOpen?.();
    });
    return el;
  };
  addEventListener('focus', sync);
  addEventListener('blur', sync);
  document.addEventListener('visibilitychange', sync);
  up.push(x);
  drawToasts();
  sync();
}
