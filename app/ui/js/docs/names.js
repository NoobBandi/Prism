// The notes by name, for the places outside the Documents page: a `[[Note]]`
// in a conversation is a link when there is such a note, and "@" in the
// composer offers them. Empty while the page is switched off.

import { emit } from '../state.js';
import { transport } from '../transport.js';
import { html } from '../util.js';
import { icon } from '../icons.js';
import { featureOn } from '../features.js';
import { noteTarget } from '../tools.js';
import { titleOf, dirOf } from './tree.js';

const LINK = /\[\[([^[\]\n|]+)(?:\|([^[\]\n]*))?\]\]/g;
const OFFERED = 6;
const STALE = 5000;

let names = []; // docs_names: { path, title, aliases }
let ai = false; // conversations may use them
let byName = new Map();
let asked = 0;

const fold = (s) => s.normalize('NFC').toLowerCase();
const bare = (path) => path.replace(/\.(md|markdown)$/i, '');

/** Asks for the names again; says 'notes' when they are others now. */
export async function refreshNames() {
  asked = performance.now();
  let next = [];
  let may = false;
  if (featureOn('docs')) {
    try {
      const s = await transport.call('docs_state');
      if (s.exists) next = await transport.call('docs_names');
      may = !!s.exists && s.ai !== false;
    } catch {}
  }
  const same = may === ai && JSON.stringify(next) === JSON.stringify(names);
  if (same) return;
  names = next;
  ai = may;
  byName = new Map();
  const add = (k, path) => byName.has(fold(k)) || byName.set(fold(k), path);
  for (const n of names) add(bare(n.path), n.path);
  for (const n of names) add(titleOf(n.path), n.path);
  for (const n of names) for (const a of n.aliases || []) add(a, n.path);
  emit('notes');
}

/** The note a link's target means, null when there is none of that name. */
function noteOf(target) {
  const name = target.split('#')[0].trim().replace(/^\/+/, '');
  return (name && (byName.get(fold(name)) || byName.get(fold(bare(name))))) || null;
}

/** The links in `text` that lead to a note, by place: { from, to, dir, name }
 *  (those with words of their own, `[[Note|words]]`, are left out). */
export function noteRanges(text) {
  if (!byName.size || !text.includes('[[')) return [];
  const out = [];
  for (const m of text.matchAll(LINK)) {
    if (m[2] !== undefined || !noteOf(m[1])) continue;
    const cut = m[1].split('#')[0].lastIndexOf('/') + 1;
    out.push({ from: m.index, to: m.index + m[0].length, dir: m[1].slice(0, cut), name: m[1].slice(cut) });
  }
  return out;
}

/** `text` with the names of notes in place of the links to them. */
export const plainLinks = (text) => text.replace(LINK, (all, note, words) => (noteOf(note) ? (words || note).trim() : all));

/** `text` in pieces: what stands between the links as `plain` gives it, and the links. */
export function noteText(text, plain = (s) => s) {
  if (!byName.size || !text.includes('[[')) return plain(text);
  const out = [];
  let at = 0;
  for (const m of text.matchAll(LINK)) {
    const path = noteOf(m[1]);
    if (!path) continue;
    if (m.index > at) out.push(plain(text.slice(at, m.index)));
    out.push(html`<a href="#" class="pr-note-link" data-note="${path}">${icon('book', 13)}${(m[2] || m[1]).trim()}</a>`);
    at = m.index + m[0].length;
  }
  if (!out.length) return plain(text);
  if (at < text.length) out.push(plain(text.slice(at)));
  return html`${out}`;
}

/** The notes a conversation is about: named in its messages, read or changed in it. */
function notesIn(view) {
  const out = new Set();
  for (const b of view.blocks) {
    if (b.kind === 'user' && b.text?.includes('[[')) for (const m of b.text.matchAll(LINK)) out.add(noteOf(m[1]));
    else if (b.kind === 'tool') out.add(noteTarget(b));
  }
  return [...out].filter((p) => p && names.some((n) => n.path === p));
}

/** Where `name` stands in `title` as a word of its own, -1 when it doesn't. */
function wordAt(title, name) {
  const word = (c) => /[\p{Script=Latin}\p{N}_]/u.test(c || '');
  const [all, w] = [title.toLowerCase(), name.toLowerCase()];
  for (let i = all.indexOf(w); i >= 0; i = all.indexOf(w, i + 1)) {
    if (!(word(w[0]) && word(all[i - 1])) && !(word(w.at(-1)) && word(all[i + w.length]))) return i;
  }
  return -1;
}

/** A conversation's title, with a link where it names a note the conversation is about. */
export function noteTitle(title, view) {
  if (!byName.size || !view) return title;
  // The longest name first: "Menu 2027" is not the note "Menu".
  for (const path of notesIn(view).sort((a, b) => titleOf(b).length - titleOf(a).length)) {
    const name = titleOf(path);
    const i = wordAt(title, name);
    if (i >= 0) return html`${title.slice(0, i)}<a href="#" class="pr-note-link" data-note="${path}">${icon('book', 12)}${title.slice(i, i + name.length)}</a>${title.slice(i + name.length)}`;
  }
  return title;
}

/** Makes links of the `[[Note]]`s in rendered Markdown. */
export function markNotes(root) {
  if (!byName.size) return;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeValue.includes('[[') && !n.parentElement?.closest('code, pre, a, .pr-math') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const found = [];
  while (walk.nextNode()) found.push(walk.currentNode);
  for (const n of found) {
    const frag = document.createDocumentFragment();
    let at = 0;
    for (const m of n.nodeValue.matchAll(LINK)) {
      const path = noteOf(m[1]);
      if (!path) continue;
      const a = document.createElement('a');
      a.href = '#';
      a.className = 'pr-note-link';
      a.dataset.note = path;
      a.textContent = (m[2] || m[1]).trim();
      frag.append(n.nodeValue.slice(at, m.index), a);
      at = m.index + m[0].length;
    }
    if (!at) continue;
    frag.append(n.nodeValue.slice(at));
    n.replaceWith(frag);
  }
}

/** The link that leads to the note `path`: its title, its place too when the title is not enough. */
export const linkTo = (path) => `[[${byName.get(fold(titleOf(path))) === path ? titleOf(path) : bare(path)}]]`;

/** Notes to offer after "@": those whose title starts with it, then those that have it. */
export function noteMentions(q) {
  if (!featureOn('docs')) return [];
  if (performance.now() - asked > STALE) refreshNames();
  if (!ai) return [];
  const w = fold(q);
  const rank = (n) => {
    const t = fold(titleOf(n.path));
    return t.startsWith(w) ? 0 : t.includes(w) ? 1 : (n.aliases || []).some((a) => fold(a).includes(w)) ? 2 : 3;
  };
  return names
    .map((n) => ({ n, r: rank(n) }))
    .filter((x) => x.r < 3)
    .sort((a, b) => a.r - b.r)
    .slice(0, OFFERED)
    .map(({ n }) => ({ id: linkTo(n.path), name: titleOf(n.path), desc: dirOf(n.path), note: true }));
}
