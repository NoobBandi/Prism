// Prism's own right-click menu. The WebView's native menu offers things that
// make no sense in this app (Inspect Element, Services, Share, Download Linked
// File…), so it is always suppressed and replaced by a short, context-aware
// menu — or by nothing when there is nothing useful to do.

import { featureOn } from './features.js';
import { selectedReply } from './quote.js';
import { quoteInComposer } from './composer.js';
import { html, setHtml, deepActive } from './util.js';
import { surface, hasPart } from './parts.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { state, emit, activeView } from './state.js';
import { tableMenuItems } from './tables.js';
import { zhMarkdown } from './zh.js';

let menu = null;
let actions = [];
// A menu opened from a button (openMenuAt): the button, told when it closes,
// and the button whose press just closed its menu (that click toggles it shut).
let anchor = null;
let closed = { anchor: null, at: 0 };
/** What the open menu belongs to, and where that was. */
let origin = null;
const originOf = (el) => {
  const r = el.getBoundingClientRect();
  return { el, top: r.top, left: r.left };
};

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const key = (k) => (isMac ? `⌘${k}` : `Ctrl+${k}`);

export async function writeClipboard(text, done = t('ctx.copied')) {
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
  emit('toast', { level: 'success', text: done });
}

function editableOf(el) {
  const f = el?.closest?.('textarea, input:not([type]), input[type="text"], input[type="search"], [contenteditable="true"]');
  return f && !f.disabled && !f.readOnly ? f : null;
}

/** `inner`: where it happened inside a theme's part (`target` is then the part). */
function buildItems(target, inner = target) {
  const items = [];
  // A conversation in the sidebar: open, copy its session id / transcript path, delete.
  const row = target.closest?.('[data-testid="conversation-row-sidebar"]');
  if (row?.dataset.id && row.dataset.selecting !== 'true') {
    const id = row.dataset.id;
    const go = (act) => () => emit('thread-action', { act, id });
    const pinned = (state.pins || []).includes(id);
    items.push({ id: 'thopen', label: t('sidebar.open'), icon: 'message', run: go('open') });
    items.push({ id: pinned ? 'thunpin' : 'thpin', label: t(pinned ? 'pin.unpin' : 'pin.pin'), icon: 'pin', run: go(pinned ? 'unpin' : 'pin') });
    items.push({ id: 'threname', label: t('title.rename'), icon: 'pencil', run: go('rename') });
    items.push('sep');
    items.push({ id: 'thcopyid', label: t('sidebar.copyId'), icon: 'copy', run: go('copy-id') });
    items.push({ id: 'thcopypath', label: t('sidebar.copyPath'), icon: 'file', run: go('copy-path') });
    if (featureOn('docs')) items.push({ id: 'thnote', label: t('nt.saveChat'), icon: 'book', run: go('save-note') });
    items.push({ id: 'thexport', label: t('exp.conversation'), icon: 'download', run: go('export-md') });
    items.push({ id: 'thexportjson', label: t('exp.json'), icon: 'code', run: go('export-json') });
    items.push('sep');
    items.push({ id: 'thselect', label: t('sel.start'), icon: 'check', run: go('select') });
    items.push({ id: 'thdelete', label: t('sidebar.delete'), icon: 'trash', run: () => row.querySelector('[data-action="delete"]')?.click() });
    return items;
  }
  // Select mode: the row is a checkbox; no menu.
  if (row) return items;
  const sel = window.getSelection();
  const selected = sel && !sel.isCollapsed ? sel.toString() : '';
  const field = editableOf(inner) || editableOf(target);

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
    items.push({ id: 'imgzoom', label: t('ig.zoom'), icon: 'search', run: () => imgCard.click() });
    const film = imgCard.classList.contains('ig-film');
    if (!film) items.push({ id: 'imgref', label: t('ig.useRef'), icon: 'palette', run: () => act('[data-ig="reference"]') });
    items.push('sep');
    items.push({ id: 'imgdownload', label: t('ig.download'), icon: 'download', run: () => act('[data-ig="download"]') });
    if (!film) items.push({ id: 'imgcopy', label: t('ig.copy'), icon: 'copy', run: () => act('[data-ig="copy"]') });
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
    const stream = target.closest?.('#conversation');
    const words = stream && selectedReply(stream);
    if (words) items.push({ id: 'quote', label: t('chat.quote'), icon: 'message', run: () => quoteInComposer(words) });
  }
  // A table: copy it (TSV + HTML), as Markdown or CSV, or save a CSV.
  const tableItems = selected ? [] : tableMenuItems(target);
  if (tableItems.length) {
    if (items.length) items.push('sep');
    items.push(...tableItems);
  }
  const codeCard = target.closest?.('.pr-code');
  if (codeCard) {
    if (items.length && !selected) items.push('sep');
    items.push({ id: 'copycode', label: t('ctx.copyCode'), icon: 'code', run: () => (codeCard._code ? writeClipboard(codeCard._code.src) : codeCard.querySelector('.pr-code-copy')?.click()) });
  }
  // A message under the pointer — or, in the conversation's empty margins left
  // and right of the column, the message on the same line.
  const inChat = target.closest?.('#conversation');
  const band = inChat && !codeCard && !link ? messageAt(target) : null;
  const userMsg = band?.matches(USER_SEL) ? band : null;
  if (userMsg && !userMsg.classList.contains('pr-user-editing')) {
    // (A theme's message keeps its buttons in the part.)
    const find = (s) => userMsg.querySelector(s) || userMsg.firstElementChild?.shadowRoot?.querySelector(s);
    if (!selected) items.push({ id: 'copymsg', label: t('ctx.copyMessage'), icon: 'copy', run: () => find('[data-action="copy-text"]')?.click() });
    const visible = (el) => el && getComputedStyle(el).display !== 'none';
    const edit = find('[data-action="edit-user"]');
    const rewind = find('[data-action="rewind-user"]');
    if (visible(edit) || visible(rewind)) items.push('sep');
    if (visible(edit)) items.push({ id: 'edit', label: t('ctx.editMessage'), icon: 'pencil', run: () => edit.click() });
    if (visible(rewind)) items.push({ id: 'rewind', label: t('ctx.rewindHere'), icon: 'undo', run: () => rewind.click() });
  }
  const answer = band && !userMsg ? band : null;
  if (answer && !selected) {
    const raw = rawTextOf(answer);
    // Shown in 台灣繁體: copies give what is shown; 「複製原文」 gives what the model wrote.
    const zh = answer.dataset.zh === 'true';
    const md = zh ? zhMarkdown(raw) : raw;
    items.push({ id: 'copyanswer', label: t('ctx.copyAnswer'), icon: 'copy', run: () => writeClipboard(answer.innerText.trim()) });
    if (md && md.trim() !== answer.innerText.trim()) items.push({ id: 'copymd', label: t('ctx.copyMarkdown'), icon: 'code', run: () => writeClipboard(md.trim()) });
    if (zh && raw) items.push({ id: 'copyorig', label: t('zh.copyOriginal'), icon: 'languages', run: () => writeClipboard(raw.trim(), t('zh.copiedOriginal')) });
  }
  // Anywhere in a conversation or a group's room: save all of it as Markdown.
  const conv = inChat && !tableItems.length ? activeView() : null;
  const room = !conv && !tableItems.length ? target.closest?.('.gp-feed') && document.querySelector('[data-gp="export"]') : null;
  if (conv?.blocks.length || room) {
    if (items.length) items.push('sep');
    items.push({ id: 'exportconv', label: t('exp.conversation'), icon: 'download', run: () => (room ? room.click() : emit('export-conversation', { id: conv.id })) });
    if (conv && !conv.group) items.push({ id: 'exportjson', label: t('exp.json'), icon: 'code', run: () => emit('export-conversation-json', { id: conv.id }) });
  }
  return items;
}

const USER_SEL = '.ag-v2-turn-user, [data-part="message"]';
const MSG_SEL = `${USER_SEL}, [data-testid="planner-response-text"]`;

/** The message element at the pointer, else the one spanning the pointer's
 *  height (clicks in the margins beside the reading column). */
function messageAt(target) {
  const direct = target.closest?.(MSG_SEL);
  if (direct) return direct;
  const y = lastPoint.y;
  for (const el of document.querySelectorAll(`#stream ${MSG_SEL.split(', ').join(', #stream ')}`)) {
    const r = el.getBoundingClientRect();
    if (y >= r.top - 4 && y <= r.bottom + 4) return el;
  }
  return null;
}

/** Markdown source of an answer element (its block's text), if known. */
function rawTextOf(el) {
  const id = +el.closest('[data-block]')?.dataset.block;
  const v = activeView();
  const b = v && Number.isFinite(id) ? v.blocks.find((x) => x.id === id) : null;
  return b?.text || '';
}

let lastPoint = { x: 0, y: 0 };

/** The button whose menu is open, or null. */
export const menuButton = () => anchor;

export function closeContextMenu() {
  if (!menu) return;
  if (menu.shown) return closeParted();
  const m = menu;
  menu = null;
  actions = [];
  if (anchor) {
    const a = anchor;
    anchor = null;
    a.setAttribute('aria-expanded', 'false');
    // Keys were in the menu: they go back to its button.
    if (m.contains(document.activeElement)) a.focus({ preventScroll: true });
  }
  m.setAttribute('data-leaving', '');
  setTimeout(() => m.remove(), 140);
}

/**
 * A menu under a button (`items` as for the right-click menu), right-aligned
 * to it. `focus`: the first item takes focus (opened from the keyboard). A
 * second click on the button closes it. An item may have a second line
 * (`desc`), a check (`checked`) and a warning colour (`danger`).
 */
export function openMenuAt(btn, items, { focus = false } = {}) {
  if (closed.anchor === btn && performance.now() - closed.at < 600) return;
  const r = btn.getBoundingClientRect();
  open(r.left, r.bottom + 4, items, { box: { x: r.left, y: r.top, width: r.width, height: r.height }, align: 'end', focus });
  anchor = btn;
  origin = originOf(btn);
  btn.setAttribute('aria-expanded', 'true');
  if (menu.shown) return;
  const w = menu.offsetWidth;
  const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
  menu.style.left = `${left}px`;
  menu.style.transformOrigin = `right ${parseFloat(menu.style.top) < r.top ? 'bottom' : 'top'}`;
  if (focus) menu.querySelector('.pr-ctx-item:not([disabled])')?.focus();
}

/** The menu at a point, for what is drawn and has no element of its own. */
export function openMenuAtPoint(x, y, items) {
  open(x, y, items);
}

// ── The theme's menu (the `menu` part) ──────────────────────────────────────

/** Where the focus and the selection were: what an item works on. */
function keepPlace() {
  const el = deepActive();
  const sel = window.getSelection();
  const range = sel?.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
  return () => {
    if (el && el !== document.body && el.isConnected) el.focus({ preventScroll: true });
    // (A field keeps its own selection.)
    if (range && !/^(INPUT|TEXTAREA)$/.test(el?.nodeName) && range.startContainer.isConnected) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
  };
}

/** `box`: what the menu hangs from, { x, y, width, height }. */
function openParted(box, items, { align = 'start', focus = false } = {}) {
  const el = document.createElement('div');
  el.className = 'pr-ctx-part';
  (document.getElementById('stage') || document.body).appendChild(el);
  const restore = keepPlace();
  let isOpen = true;
  const shown = surface(el, 'menu', {
    props: () => ({
      open: isOpen,
      box,
      align,
      focus,
      items: items.map((it) => (it === 'sep' ? it : { id: it.id, label: it.label, desc: it.desc || '', hint: it.hint || '', tone: it.tone || '', danger: !!it.danger, disabled: !!it.disabled, checked: it.checked ?? null, icon: icon(it.icon, 15).s })),
    }),
    act: {
      close: () => closeContextMenu(),
      pick: async (id) => {
        const it = actions.find((a) => a.id === id);
        closeContextMenu();
        restore();
        await it?.run();
      },
    },
    // The theme lost its menu (changed, or failed): the menu just goes.
    native: () => queueMicrotask(() => closeContextMenu()),
  });
  if (!shown.parted) {
    shown.end();
    el.remove();
    return false;
  }
  menu = el;
  menu.shown = shown;
  menu.done = () => {
    isOpen = false;
    shown.update();
  };
  return true;
}

function closeParted() {
  const m = menu;
  menu = null;
  actions = [];
  m.done();
  if (anchor) {
    const a = anchor;
    anchor = null;
    a.setAttribute('aria-expanded', 'false');
    // Keys were in the menu (a shadow root's host, or nothing): back to its button.
    if (document.activeElement === document.body || document.activeElement?.shadowRoot) a.focus({ preventScroll: true });
  }
  m.setAttribute('data-leaving', '');
  setTimeout(() => {
    m.shown.end();
    m.remove();
  }, 160);
}

function open(x, y, items, opts) {
  closeContextMenu();
  actions = items.filter((i) => i !== 'sep');
  if (hasPart('menu') && openParted(opts?.box || { x, y, width: 0, height: 0 }, items, opts)) return;
  menu = document.createElement('div');
  menu.className = 'pr-ctx';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('data-glide-host', '');
  setHtml(
    menu,
    html`${items.map((it) =>
      it === 'sep'
        ? html`<div class="pr-ctx-sep" role="separator"></div>`
        : html`<button type="button" class="pr-ctx-item" role="menuitem" data-glide-row data-ctx="${it.id}" data-danger="${!!it.danger}" data-two="${!!it.desc}" ${it.checked == null ? '' : html`aria-current="${it.checked}"`} ${it.disabled ? 'disabled' : ''}>
            <span class="pr-ctx-ico">${icon(it.icon, 14)}</span>
            ${it.desc ? html`<span class="pr-ctx-text"><span class="pr-ctx-label">${it.label}</span><span class="pr-ctx-desc">${it.desc}</span></span>` : html`<span class="pr-ctx-label">${it.label}</span>`}
            ${it.checked ? html`<span class="pr-ctx-check">${icon('check', 14)}</span>` : ''}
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
  // (Its own size: what is seen of it starts smaller and grows.)
  const [width, height] = [menu.offsetWidth, menu.offsetHeight];
  // Under a button; over it when there is no room.
  const over = opts?.box ? opts.box.y - 4 : y;
  const left = Math.min(x, window.innerWidth - width - 8);
  const top = y + height > window.innerHeight - 8 ? Math.max(8, over - height) : y;
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${top}px`;
  menu.style.transformOrigin = `${x <= left + 4 ? 'left' : 'right'} ${top < y ? 'bottom' : 'top'}`;
}

export function initContextMenu() {
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    lastPoint = { x: e.clientX, y: e.clientY };
    const inner = e.composedPath()[0];
    const items = buildItems(e.target, inner);
    if (!items.filter((i) => i !== 'sep').length) {
      closeContextMenu();
      return;
    }
    open(e.clientX, e.clientY, items);
    origin = originOf(e.target);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!menu || menu.contains(e.target)) return;
    // A press on the menu's own button closes it; the click that follows must not reopen it.
    if (anchor?.contains(e.target)) closed = { anchor, at: performance.now() };
    // (A theme's menu says itself when the pointer went down outside of it.)
    else if (menu.shown) return;
    closeContextMenu();
  }, true);
  // Tab out of a button's menu closes it.
  document.addEventListener('focusin', (e) => {
    if (menu && !menu.shown && anchor && !menu.contains(e.target) && e.target !== anchor) closeContextMenu();
  });
  document.addEventListener('keydown', (e) => {
    // (A theme's menu handles its own keys.)
    if (!menu || menu.shown) return;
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
  // Scrolled away from what it belongs to. (Anything else may scroll under an
  // open menu: a conversation follows its answer as it arrives.)
  document.addEventListener('scroll', (e) => {
    if (!menu || !origin || !e.target.contains?.(origin.el)) return;
    const r = origin.el.getBoundingClientRect();
    if (Math.abs(r.top - origin.top) > 1 || Math.abs(r.left - origin.left) > 1) closeContextMenu();
  }, true);
}
