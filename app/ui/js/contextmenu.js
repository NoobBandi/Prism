// Prism's own right-click menu. The WebView's native menu offers things that
// make no sense in this app (Inspect Element, Services, Share, Download Linked
// File…), so it is always suppressed and replaced by a short, context-aware
// menu — or by nothing when there is nothing useful to do.

import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { emit } from './state.js';

let menu = null;
let actions = [];

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const key = (k) => (isMac ? `⌘${k}` : `Ctrl+${k}`);

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  emit('toast', { level: 'success', text: t('ctx.copied') });
}

function editableOf(el) {
  const f = el?.closest?.('textarea, input:not([type]), input[type="text"], input[type="search"], [contenteditable="true"]');
  return f && !f.disabled && !f.readOnly ? f : null;
}

function buildItems(target) {
  const items = [];
  const sel = window.getSelection();
  const selected = sel && !sel.isCollapsed ? sel.toString() : '';
  const field = editableOf(target);

  if (field) {
    const hasSel = field.selectionStart !== undefined ? field.selectionStart !== field.selectionEnd : !!selected;
    items.push({ id: 'cut', label: t('ctx.cut'), icon: 'scissors', hint: key('X'), disabled: !hasSel, run: () => document.execCommand('cut') });
    items.push({ id: 'copy', label: t('ctx.copy'), icon: 'copy', hint: key('C'), disabled: !hasSel, run: () => document.execCommand('copy') });
    items.push({
      id: 'paste', label: t('ctx.paste'), icon: 'clipboard', hint: key('V'),
      run: async () => {
        try {
          const text = await navigator.clipboard.readText();
          field.focus();
          document.execCommand('insertText', false, text);
        } catch {
          emit('toast', { level: 'info', text: t('ctx.pasteHint', { k: key('V') }) });
        }
      },
    });
    items.push('sep');
    items.push({ id: 'all', label: t('ctx.selectAll'), icon: 'select-all', hint: key('A'), run: () => { field.focus(); field.select?.(); } });
    return items;
  }

  let imgCard = target.closest?.('.ig-card[data-state="done"]');
  if (!imgCard && target.matches?.('.ig-lightbox img') && target.src) {
    imgCard = [...document.querySelectorAll('.ig-card[data-state="done"]')].find((c) => c.querySelector('img')?.src === target.src) || null;
  }
  if (imgCard) {
    const act = (sel) => imgCard.querySelector(sel)?.click();
    items.push({ id: 'imgzoom', label: t('ig.zoom'), icon: 'search', run: () => act('[data-ig="zoom"]') });
    items.push({ id: 'imgref', label: t('ig.useRef'), icon: 'palette', run: () => act('[data-ig="reference"]') });
    items.push('sep');
    items.push({ id: 'imgdownload', label: t('ig.download'), icon: 'download', run: () => act('[data-ig="download"]') });
    items.push({ id: 'imgcopy', label: t('ig.copy'), icon: 'copy', run: () => act('[data-ig="copy"]') });
    const cp = imgCard.closest('.ig-batch')?.querySelector('[data-ig="copy-prompt"]');
    if (cp) items.push({ id: 'imgprompt', label: t('ig.copyPrompt'), icon: 'clipboard', run: () => cp.click() });
    return items;
  }

  const link = target.closest?.('a[href]');
  const href = link?.getAttribute('href') || '';
  if (link && /^(https?:|mailto:)/i.test(href)) {
    items.push({ id: 'open', label: t('ctx.openLink'), icon: 'external', run: () => link.click() });
    items.push({ id: 'copylink', label: t('ctx.copyLink'), icon: 'link', run: () => writeClipboard(href.replace(/^mailto:/i, '')) });
  }
  if (selected) {
    if (items.length) items.push('sep');
    items.push({ id: 'copysel', label: t('ctx.copy'), icon: 'copy', hint: key('C'), run: () => writeClipboard(selected) });
  }
  const codeCard = target.closest?.('.pr-code');
  if (codeCard) {
    if (items.length && !selected) items.push('sep');
    items.push({ id: 'copycode', label: t('ctx.copyCode'), icon: 'code', run: () => codeCard.querySelector('.pr-code-copy')?.click() });
  }
  const userMsg = target.closest?.('.ag-v2-turn-user');
  if (userMsg && !userMsg.classList.contains('pr-user-editing')) {
    if (!selected) items.push({ id: 'copymsg', label: t('ctx.copy'), icon: 'copy', run: () => userMsg.querySelector('[data-action="copy-text"]')?.click() });
    const edit = userMsg.querySelector('[data-action="edit-user"]');
    if (edit && getComputedStyle(edit).display !== 'none') items.push({ id: 'edit', label: t('msg.edit'), icon: 'pencil', run: () => edit.click() });
  }
  const answer = !codeCard && !link && target.closest?.('[data-testid="planner-response-text"]');
  if (answer && !selected) {
    items.push({ id: 'copyanswer', label: t('ctx.copyAnswer'), icon: 'copy', run: () => writeClipboard(answer.innerText.trim()) });
  }
  return items;
}

export function closeContextMenu() {
  if (!menu) return;
  const m = menu;
  menu = null;
  actions = [];
  m.setAttribute('data-leaving', '');
  setTimeout(() => m.remove(), 140);
}

function open(x, y, items) {
  closeContextMenu();
  actions = items.filter((i) => i !== 'sep');
  menu = document.createElement('div');
  menu.className = 'pr-ctx';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('data-glide-host', '');
  setHtml(
    menu,
    html`${items.map((it) =>
      it === 'sep'
        ? html`<div class="pr-ctx-sep" role="separator"></div>`
        : html`<button type="button" class="pr-ctx-item" role="menuitem" data-glide-row data-ctx="${it.id}" ${it.disabled ? 'disabled' : ''}>
            <span class="pr-ctx-ico">${icon(it.icon, 14)}</span>
            <span class="pr-ctx-label">${it.label}</span>
            ${it.hint ? html`<span class="pr-ctx-hint">${it.hint}</span>` : ''}
          </button>`,
    )}`,
  );
  (document.getElementById('stage') || document.body).appendChild(menu);
  // Keep focus (and the selection) where it was while the menu is used.
  menu.addEventListener('mousedown', (e) => e.preventDefault());
  menu.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ctx]');
    if (!b || b.disabled) return;
    const it = actions.find((a) => a.id === b.dataset.ctx);
    closeContextMenu();
    await it?.run();
  });
  const r = menu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - r.width - 8);
  const top = y + r.height > window.innerHeight - 8 ? Math.max(8, y - r.height) : y;
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${top}px`;
  menu.style.transformOrigin = `${x <= left + 4 ? 'left' : 'right'} ${top < y ? 'bottom' : 'top'}`;
}

export function initContextMenu() {
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const items = buildItems(e.target);
    if (!items.filter((i) => i !== 'sep').length) {
      closeContextMenu();
      return;
    }
    open(e.clientX, e.clientY, items);
  });
  document.addEventListener('pointerdown', (e) => {
    if (menu && !menu.contains(e.target)) closeContextMenu();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!menu) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeContextMenu();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const btns = [...menu.querySelectorAll('.pr-ctx-item:not([disabled])')];
      const i = btns.indexOf(document.activeElement);
      const next = e.key === 'ArrowDown' ? btns[(i + 1) % btns.length] : btns[(i - 1 + btns.length) % btns.length];
      next?.focus();
    }
  }, true);
  window.addEventListener('blur', closeContextMenu);
  window.addEventListener('resize', closeContextMenu);
  document.addEventListener('scroll', closeContextMenu, true);
}
