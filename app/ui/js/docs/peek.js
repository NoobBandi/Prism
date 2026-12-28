// A look at a note without opening it (GPL-3.0-only): the pointer rests on a
// link, and a card shows what it leads to. It goes when the pointer leaves
// both, on a key, a click elsewhere or a scroll. Nothing runs until then.

import { transport } from '../transport.js';
import { html, setHtml } from '../util.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { openUrl } from '../providers/chatgpt.js';
import { sectionOf } from './parts.js';
import { dirOf, isNote, isPicture, titleOf } from './tree.js';
import { webPage } from './web.js';

const REST = 420; // the pointer stays this long before it shows
const NEXT = 160; // … with another card just open
const LEAVE = 220; // time to get from the link into the card
const TALLEST = 340;
const MODIFIERS = /^(Shift|Control|Alt|Meta|CapsLock)$/;

const call = (cmd, args) => transport.call(cmd, args);
const decoded = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

let now = null; // { key, el, link, x, y, open, card?, top?, editor? }: the link the pointer is on, or whose card is open
let resting = 0;
let leaving = 0;

/** Where a link leads: `{ path, part }`, or null. `from` is the note it stands in. */
async function lead({ path, target = '', address, from = '' }) {
  if (path) return { path, part: '' };
  if (address && (webPage(address) || /^[a-z][a-z0-9+.-]*:/i.test(address))) return null;
  const [name, ...rest] = (address ?? target).split('#').map(address ? decoded : (s) => s.trim());
  const to = name ? await call('docs_resolve', { from, target: name, markdown: !!address }) : from;
  return to ? { path: to, part: rest.join('#') } : null;
}

async function load(link) {
  const to = await lead(link);
  if (!to || !isNote(to.path)) return null;
  const [text, notes, { folder }] = await Promise.all([
    (to.path === link.from && link.text?.()) || call('docs_read', { path: to.path }).then((n) => n.text),
    call('docs_names'),
    call('docs_state'),
  ]);
  const section = to.part ? sectionOf(text, to.part) : null;
  return { path: to.path, part: section === null ? '' : to.part, text: section ?? text, notes, folder };
}

/**
 * The pointer came over a link at `x`, `y` in `el`. `link`: `{ path }`, or as
 * the editor reads it, `{ target }` or `{ address }` with `from`, the note it
 * stands in, and `text()`, what that note says now. `open(path, { part, newTab })`.
 */
export function peek(el, { clientX: x, clientY: y }, link, open) {
  clearTimeout(leaving);
  const key = [link.path, link.target, link.address, link.from].join('\n');
  // The editor may have drawn the same link anew under the pointer.
  if (now?.key === key && (now.el === el || !now.el.isConnected)) {
    now.el = el;
    return;
  }
  const quick = !!now?.card;
  closePeek();
  now = { key, el, link, x, y, open };
  for (const [name, fn] of listeners) window.addEventListener(name, fn, true);
  resting = setTimeout(show, quick ? NEXT : REST, now);
}

export function closePeek() {
  clearTimeout(resting);
  clearTimeout(leaving);
  if (!now) return;
  for (const [name, fn] of listeners) window.removeEventListener(name, fn, true);
  now.editor?.destroy();
  now.card?.remove();
  now = null;
}

const inside = (e) => !!now?.card && e.target instanceof Node && now.card.contains(e.target);
const leave = () => {
  clearTimeout(leaving);
  leaving = setTimeout(closePeek, LEAVE);
};
// On the way down, so that a link that is still the same one can say so afterwards.
const listeners = [
  ['mouseover', (e) => (inside(e) || now.el.contains(e.target) ? clearTimeout(leaving) : leave())],
  ['mouseout', (e) => !e.relatedTarget && leave()], // out of the window
  ['mousedown', (e) => !inside(e) && closePeek()],
  ['scroll', (e) => !inside(e) && now.card && Math.abs(now.el.getBoundingClientRect().top - now.top) > 4 && closePeek()],
  ['blur', (e) => e.target === window && closePeek()],
  ['keydown', (e) => {
    if (MODIFIERS.test(e.key)) return;
    if (e.key === 'Escape' && now.card) {
      e.preventDefault();
      e.stopPropagation();
    }
    closePeek();
  }],
];

async function show(it) {
  const [note, mod] = await Promise.all([load(it.link), import('./editor.js')]).catch(() => []);
  if (now !== it) return;
  if (!note || !it.el.isConnected) {
    closePeek();
    return;
  }
  const { path, part, text } = note;
  const go = (to, how) => {
    closePeek();
    it.open(to.path, { part: to.part, ...how });
  };
  const follow = (link, how) => lead({ ...link, from: path }).then((to) => to && go(to, how)).catch(() => {});

  const card = document.createElement('div');
  card.className = 'pk-card';
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', titleOf(path));
  setHtml(card, html`<button type="button" class="pk-head" tabindex="-1">${icon('book', 16)}<b>${titleOf(path)}</b><small>${dirOf(path)}</small></button><div class="pk-body"></div>`);
  card.querySelector('.pk-head').onclick = (e) => go({ path, part }, { newTab: e.metaKey || e.ctrlKey });
  (document.getElementById('stage') || document.body).append(card);
  it.card = card;

  const body = card.querySelector('.pk-body');
  it.editor = mod.createDocEditor({
    parent: body,
    text,
    readOnly: true,
    notes: () => note.notes,
    onFollow: (target, how) => follow({ target }, how),
    onOpen: (address, how) => (webPage(address) ? openUrl(webPage(address)) : follow({ address }, how)),
    async resolveImage(src) {
      const picture = await call('docs_resolve', { from: path, target: decoded(src) });
      return picture && isPicture(picture) ? (await call('file_read', { path: `${note.folder}/${picture}` })).data_url || null : null;
    },
    loadImage: (url) => call('docs_web_picture', { url }),
  });
  if (!text.slice(it.editor.front()?.end ?? 0).trim()) setHtml(body, html`<p>${t('pk.empty')}</p>`);
  place(it);
}

/** Under the line of the link the pointer is on, or over it when there is more room. */
function place({ el, x, y, card }) {
  const rects = [...el.getClientRects()];
  const r = rects.find((b) => y >= b.top - 1 && y <= b.bottom + 1) || rects[0] || el.getBoundingClientRect();
  const below = window.innerHeight - r.bottom - 16;
  const over = r.top - 16;
  now.top = el.getBoundingClientRect().top;
  const under = below >= TALLEST || below >= over;
  card.style.maxHeight = `${Math.min(TALLEST, under ? below : over)}px`;
  card.style.left = `${Math.round(Math.max(8, Math.min(x - 40, window.innerWidth - card.offsetWidth - 8)))}px`;
  // Pictures arrive later: the edge at the link stays where it is.
  if (under) card.style.top = `${Math.round(r.bottom + 6)}px`;
  else card.style.bottom = `${Math.round(window.innerHeight - r.top + 6)}px`;
}
