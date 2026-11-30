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
      if (e.isComposing) return;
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
export function toast({ level = 'info', text }) {
  if (!toastRoot) {
    toastRoot = document.createElement('div');
    toastRoot.className = 'pr-toasts';
    document.getElementById('stage').appendChild(toastRoot);
  }
  const el = document.createElement('div');
  el.className = 'pr-toast';
  el.dataset.level = level;
  const life = level === 'error' ? 6000 : 2600;
  el.style.setProperty('--toast-life', `${life}ms`);
  setHtml(el, html`${icon(level === 'error' ? 'x-circle' : level === 'success' ? 'check-circle' : 'info', 14)}<span>${text}</span>`);
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.dataset.closing = '1';
    setTimeout(() => el.remove(), 220);
  }, life);
}
