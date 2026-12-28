// @ in a group's room. A message is for the whole group; @ says who should
// answer: any member (the lead too), or everyone (@所有人 / @everyone).
// Typing "@" offers them, picking one writes "@Name ", and every @Name gets a
// soft background — in the box (a mirror drawn behind the textarea) and in
// the messages — so you can see who is being called. The engine reads the
// same mentions (crates/engine/src/group/mod.rs `addressed`). After the members
// come the notes, as in a conversation's box: a link to one, shown as a tag.

import { html, raw, setHtml, $ } from './util.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { faceHtml } from './faces.js';
import { modelLabel } from './picker.js';
import { noteMentions } from './docs/names.js';
import { tagBox } from './docs/chips.js';

/** Words after @ that call the whole group (the engine's `EVERYONE`). */
const EVERYONE = ['所有人', '全部人', '大家', '全體', 'everyone', 'all'];
const ALL_ID = '@all';
const isWord = (c) => !!c && /[A-Za-z0-9_]/.test(c);

/** Who you can call with @: the lead first, then the others. */
export function callable(g) {
  const ms = (g?.members || []).filter((m) => m.name);
  return [...ms.filter((m) => m.id === g.lead), ...ms.filter((m) => m.id !== g.lead)];
}

/**
 * Every @mention in `text`: [{ from, to, id }] (id ALL_ID for everyone).
 * The longest name wins; a name ending in a letter or digit must not run on
 * into one; an @ right after a letter (an e-mail) is no mention.
 */
export function mentionSpans(text, g) {
  const keys = [];
  for (const m of g?.members || []) for (const k of [m.name, m.id]) if (k) keys.push({ k: k.toLowerCase(), id: m.id });
  for (const k of EVERYONE) keys.push({ k, id: ALL_ID });
  keys.sort((a, b) => b.k.length - a.k.length);
  const lower = text.toLowerCase();
  const out = [];
  for (let i = lower.indexOf('@'); i >= 0; i = lower.indexOf('@', i + 1)) {
    if (isWord(text[i - 1])) continue;
    const hit = keys.find(({ k }) => lower.startsWith(k, i + 1) && !(isWord(k[k.length - 1]) && isWord(text[i + 1 + k.length])));
    if (hit) out.push({ from: i, to: i + 1 + hit.k.length, id: hit.id });
  }
  return out;
}

/** Text with each @mention wrapped: html`` parts for a sent bubble. */
export function mentionsHtml(text, g) {
  const out = [];
  let at = 0;
  for (const s of mentionSpans(text, g)) {
    if (s.from > at) out.push(text.slice(at, s.from));
    out.push(html`<span class="gp-at-chip" data-all="${s.id === ALL_ID}">${text.slice(s.from, s.to)}</span>`);
    at = s.to;
  }
  if (!out.length) return text;
  out.push(text.slice(at));
  return html`${out}`;
}

/** Marks the @mentions inside rendered Markdown (a member's reply). */
export function markMentions(root, g) {
  if (!root || !(g?.members || []).length) return;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeValue.includes('@') && !n.parentElement.closest('code, pre, a, .gp-at-chip') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const nodes = [];
  while (walk.nextNode()) nodes.push(walk.currentNode);
  for (const n of nodes) {
    const text = n.nodeValue;
    const spans = mentionSpans(text, g);
    if (!spans.length) continue;
    const frag = document.createDocumentFragment();
    let at = 0;
    for (const s of spans) {
      if (s.from > at) frag.append(text.slice(at, s.from));
      const chip = document.createElement('span');
      chip.className = 'gp-at-chip';
      chip.dataset.all = String(s.id === ALL_ID);
      chip.textContent = text.slice(s.from, s.to);
      frag.append(chip);
      at = s.to;
    }
    frag.append(text.slice(at));
    n.replaceWith(frag);
  }
}

/** Redraws the highlight layer behind the room's textarea. */
export function syncMirror(ta, g, scrolled = false) {
  const mirror = ta?.parentElement?.querySelector('.gp-mirror');
  if (!mirror) return;
  const text = ta.value;
  // Unchanged text and names: nothing to draw, and the scroll only moves
  // when the box scrolls (`scrolled`). A page render calls this too: reading
  // or rewriting the layer there forced a layout every frame.
  const key = `${text}\u0000${(g?.members || []).map((m) => m.name).join('\u0001')}`;
  if (mirror._key === key) {
    if (scrolled) mirror.scrollTop = ta.scrollTop;
    return;
  }
  mirror._key = key;
  const enc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let out = '';
  let at = 0;
  const cmd = /^\/(?:icon|圖示)(?=\s|$)/i.exec(text);
  for (const s of [...(cmd ? [{ from: 0, to: cmd[0].length }] : []), ...mentionSpans(text, g)]) {
    out += `${enc(text.slice(at, s.from))}<mark class="gp-at">${enc(text.slice(s.from, s.to))}</mark>`;
    at = s.to;
  }
  // A trailing newline needs a character after it to take up its line.
  out += `${enc(text.slice(at))}\u200b`;
  mirror.innerHTML = out;
  mirror.scrollTop = ta.scrollTop;
}

/** Paints the notes' tags over the room's textarea; `again`: other names or another text size. */
export function syncNotes(ta, again = false) {
  const layer = ta?.parentElement?.querySelector('.pr-note-mirror');
  if (!layer) return;
  if (!ta._paintNotes) ta._paintNotes = tagBox(ta, layer);
  else if (again || layer._text !== ta.value) ta._paintNotes();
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

/** Closes the menu: it leaves the way it came (groups.css), then goes. */
export function closeMenu() {
  const el = menu?.el;
  menu = null;
  if (!el?.isConnected || el.hasAttribute('data-leaving')) return;
  el.setAttribute('data-leaving', '');
  el.removeAttribute('data-testid'); // what leaves is no longer the menu
  setTimeout(() => el.remove(), 130);
}

export const menuOpen = () => !!menu;

// What "/" at the start of the box offers (written in full, Enter sends it). `keys`: what finds it.
const COMMANDS = [{ id: '/icon', cmd: true, icon: 'image', name: '/icon', title: 'grp.icon.cmd', keys: ['icon', '圖示', 'logo', 'avatar', '頭像'] }];

/** "/ico" being typed as the whole start of the box, else null. */
function commandAt(ta) {
  const m = /^\/(\S{0,20})$/.exec(ta.value.slice(0, ta.selectionStart));
  return m ? { from: 0, q: m[1].toLowerCase(), cmd: true } : null;
}

/** Opens, filters or closes the menu after the text or caret moved. */
export function updateMenu(ta, g) {
  const at = ta && g ? commandAt(ta) || queryAt(ta) : null;
  const all = { id: ALL_ID, name: t('grp.at.all'), title: t('grp.at.allSub'), all: true };
  const pool = callable(g).length > 1 ? [all, ...callable(g)] : callable(g);
  const fits = (m) => [m.name, m.title || '', ...(m.all ? EVERYONE : [])].some((k) => k.toLowerCase().includes(at.q));
  const items = !at ? [] : at.cmd ? COMMANDS.filter((c) => c.name !== `/${at.q}` && c.keys.some((k) => k.startsWith(at.q))) : [...pool.filter(fits), ...noteMentions(at.q)];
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
  const { el, items, idx, g } = menu;
  if (items[0].cmd) {
    setHtml(el, html`<div class="gp-atmenu-head">${t('ed.commands')}</div>${items.map((c, i) => html`<button type="button" class="gp-atmenu-item" role="option" aria-selected="${i === idx}" data-at="${c.id}" tabindex="-1">
      <span class="gp-atmenu-all" aria-hidden="true">${icon(c.icon, 16)}</span>
      <span class="gp-atmenu-text"><b>${c.name}</b><small>${t(c.title)}</small></span>
      ${i === idx ? raw('<kbd>↵</kbd>') : ''}
    </button>`)}`);
    return;
  }
  setHtml(el, html`<div class="gp-atmenu-head">${t(items[0].note ? 'dv.nav' : 'grp.mention')}</div>${items.map((m, i) => (m.note ? noteRow(m, i === idx, !items[i - 1]?.note && i > 0) : html`<button type="button" class="gp-atmenu-item" role="option" aria-selected="${i === idx}" data-at="${m.id}" data-all="${!!m.all}" tabindex="-1">
    ${m.all ? html`<span class="gp-atmenu-all" aria-hidden="true">${icon('agents', 16)}</span>` : faceHtml(m, { size: 22, lead: m.id === g.lead })}
    <span class="gp-atmenu-text"><b>${m.name}${m.id === g.lead ? html`<em>${t('grp.lead')}</em>` : ''}</b><small>${m.title || (m.kind === 'image' ? t('grp.kind.image') : m.permission ? t(`grp.perm.${m.permission}`) : '')}</small></span>
    ${m.all ? '' : html`<span class="gp-atmenu-model pr-mono">${modelLabel(m.provider, m.model)}</span>`}
    ${i === idx ? raw('<kbd>↵</kbd>') : ''}
  </button>`))}`);
}

const noteRow = (n, on, first) => html`${first ? html`<div class="gp-atmenu-head">${t('dv.nav')}</div>` : ''}<button type="button" class="gp-atmenu-item is-note" role="option" aria-selected="${on}" data-at="${n.id}" tabindex="-1">
    <span class="gp-atmenu-all" aria-hidden="true">${icon('book', 16)}</span>
    <span class="gp-atmenu-text"><b>${n.name}</b><small>${n.desc}</small></span>
    ${on ? raw('<kbd>↵</kbd>') : ''}
  </button>`;

/** Writes "@Name ", or the link to a note, in place of the "@que" being typed. */
function pick(id) {
  if (!menu) return;
  const { ta, g, from, items } = menu;
  const cmd = COMMANDS.find((c) => c.id === id);
  const note = items.find((x) => x.note && x.id === id);
  const m = cmd || note || (id === ALL_ID ? { name: t('grp.at.all') } : g.members.find((x) => x.id === id));
  closeMenu();
  if (!m) return;
  const end = ta.selectionStart;
  const ins = cmd ? `${cmd.name} ` : note ? `${note.id} ` : `@${m.name} `;
  ta.focus();
  ta.setSelectionRange(from, end);
  // As if typed, so that ⌘Z still knows its way; it says 'input' itself.
  if (document.execCommand('insertText', false, ins)) return;
  ta.setRangeText(ins, from, end, 'end');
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
