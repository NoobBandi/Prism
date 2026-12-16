// @ in a group's room: typing "@" offers the group's members (the lead
// answers anyway), picking one writes "@Name ", and every @Name of a member
// gets a soft background — in the box (a mirror drawn behind the textarea)
// and in the sent message — so you can see who you are calling.
// A message that starts with @Name goes straight to that member.

import { html, raw, setHtml, $ } from './util.js';
import { t } from './i18n.js';
import { faceHtml } from './faces.js';
import { modelLabel } from './picker.js';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Members you can call with @ (everyone but the lead). */
export function callable(g) {
  return (g?.members || []).filter((m) => m.id !== g.lead && m.name);
}

/** /@(Name|Other)/ for the group, longest names first; null without members. */
function mentionRe(g) {
  const names = callable(g).map((m) => m.name).sort((a, b) => b.length - a.length);
  if (!names.length) return null;
  return new RegExp(`@(${names.map(esc).join('|')})(?=$|[\\s,.:;!?，。：；！？、)）])`, 'gi');
}

/** Text with each @Member wrapped: html`` parts for the sent bubble. */
export function mentionsHtml(text, g) {
  const re = mentionRe(g);
  if (!re) return text;
  const out = [];
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push(html`<span class="gp-at-chip">${m[0]}</span>`);
    at = m.index + m[0].length;
  }
  out.push(text.slice(at));
  return html`${out}`;
}

/** Redraws the highlight layer behind the room's textarea. */
export function syncMirror(ta, g) {
  const mirror = ta?.parentElement?.querySelector('.gp-mirror');
  if (!mirror) return;
  const text = ta.value;
  const re = mentionRe(g);
  let out = '';
  let at = 0;
  const enc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (re) {
    for (const m of text.matchAll(re)) {
      out += enc(text.slice(at, m.index)) + `<mark class="gp-at">${enc(m[0])}</mark>`;
      at = m.index + m[0].length;
    }
  }
  // A trailing newline needs a character after it to take up its line.
  out += `${enc(text.slice(at))}​`;
  mirror.innerHTML = out;
  mirror.scrollTop = ta.scrollTop;
}

// ── the @ menu ──────────────────────────────────────────────────────────────

let menu = null; // { ta, g, from, items, idx, el }

/** "@que" right before the caret: { from, q } (from = index of "@"), else null. */
function queryAt(ta) {
  const before = ta.value.slice(0, ta.selectionStart);
  const m = /(^|[\s(（])@([^\s@]{0,24})$/.exec(before);
  if (!m) return null;
  return { from: before.length - m[2].length - 1, q: m[2].toLowerCase() };
}

export function closeMenu() {
  menu?.el.remove();
  menu = null;
}

export const menuOpen = () => !!menu;

/** Opens, filters or closes the menu after the text or caret moved. */
export function updateMenu(ta, g) {
  const at = ta && g ? queryAt(ta) : null;
  const items = at ? callable(g).filter((m) => m.name.toLowerCase().includes(at.q) || (m.title || '').toLowerCase().includes(at.q)) : [];
  if (!at || !items.length) return closeMenu();
  const form = ta.closest('form');
  let el = menu?.el;
  if (!el || !el.isConnected) {
    el = document.createElement('div');
    el.className = 'gp-atmenu';
    el.setAttribute('role', 'listbox');
    el.dataset.persist = '';
    el.dataset.testid = 'group-at-menu';
    el.addEventListener('pointerdown', (e) => {
      const it = e.target.closest('[data-at]');
      if (!it) return;
      e.preventDefault();
      pick(it.dataset.at);
    });
    form.appendChild(el);
  }
  const keep = menu?.items[menu.idx]?.id;
  const idx = Math.max(0, items.findIndex((m) => m.id === keep));
  menu = { ta, g, from: at.from, items, idx, el };
  draw();
}

function draw() {
  const { el, items, idx } = menu;
  setHtml(el, html`<div class="gp-atmenu-head">${t('grp.mention')}</div>${items.map((m, i) => html`<button type="button" class="gp-atmenu-item" role="option" aria-selected="${i === idx}" data-at="${m.id}" tabindex="-1">
    ${faceHtml(m, { size: 22 })}
    <span class="gp-atmenu-text"><b>${m.name}</b><small>${m.title || (m.kind === 'image' ? t('grp.kind.image') : t(`grp.perm.${m.permission}`))}</small></span>
    <span class="gp-atmenu-model pr-mono">${modelLabel(m.provider, m.model)}</span>
    ${i === idx ? raw('<kbd>↵</kbd>') : ''}
  </button>`)}`);
}

/** Writes "@Name " in place of the "@que" being typed. */
function pick(id) {
  if (!menu) return;
  const { ta, g, from } = menu;
  const m = g.members.find((x) => x.id === id);
  closeMenu();
  if (!m) return;
  const end = ta.selectionStart;
  const ins = `@${m.name} `;
  ta.value = ta.value.slice(0, from) + ins + ta.value.slice(end);
  const caret = from + ins.length;
  ta.setSelectionRange(caret, caret);
  ta.focus();
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Arrow keys, Enter / Tab and Escape while the menu is open; true when handled. */
export function menuKey(e) {
  if (!menu) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    menu.idx = (menu.idx + (e.key === 'ArrowDown' ? 1 : -1) + menu.items.length) % menu.items.length;
    draw();
    $('[aria-selected="true"]', menu.el)?.scrollIntoView({ block: 'nearest' });
  } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
    pick(menu.items[menu.idx].id);
  } else if (e.key === 'Escape') {
    closeMenu();
  } else return false;
  e.preventDefault();
  e.stopPropagation();
  return true;
}
