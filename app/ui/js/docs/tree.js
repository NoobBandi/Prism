// The list on the left: folders and the notes in them, or what a search finds.

import { html } from '../util.js';
import { icon } from '../icons.js';
import { t, getLang } from '../i18n.js';

/** Rows of one folder before "Show more": thousands in one folder stay quick. */
const ROWS = 400;
/** Notes a search lists. */
const FOUND = 100;

export const isNote = (path) => /[^/]\.(md|markdown)$/i.test(path);
export const isPicture = (path) => /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(path);
export const nameOf = (path) => path.split('/').pop();
export const dirOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const titleOf = (path) => (isNote(path) ? nameOf(path).replace(/\.[^.]+$/, '') : nameOf(path));

let sorter = { lang: '', by: null };
function byName(a, b) {
  if (sorter.lang !== getLang()) sorter = { lang: getLang(), by: new Intl.Collator(getLang(), { numeric: true }) };
  return sorter.by.compare(nameOf(a.path), nameOf(b.path));
}

/**
 * Entries by the folder they are in, folders first; `order`: folders arranged by hand
 * (docs_tree); `notes`: how many are in and under each.
 */
export function group(entries, order = {}) {
  const kids = new Map([['', []]]);
  const notes = new Map();
  for (const e of entries) {
    if (e.dir && !kids.has(e.path)) kids.set(e.path, []);
    const d = dirOf(e.path);
    if (!kids.has(d)) kids.set(d, []);
    kids.get(d).push(e);
    if (e.dir || !isNote(e.path)) continue;
    for (let up = d; ; up = dirOf(up)) {
      notes.set(up, (notes.get(up) || 0) + 1);
      if (!up) break;
    }
  }
  for (const [dir, list] of kids) {
    const at = new Map(order[dir]?.map((name, i) => [name, i]));
    const place = (e) => at.get(nameOf(e.path)) ?? Infinity;
    list.sort((a, b) => !!b.dir - !!a.dir || (at.size && place(a) !== place(b) ? place(a) - place(b) : byName(a, b)));
  }
  return { kids, notes };
}

/** A row as data, for a theme that draws it (docs-view.js, `docs-rows`). */
export const rowData = (e, { depth = 0, open = null, current = '', sub = '', count = 0, key = 'f' } = {}) => ({
  key: `${key}-${e.path}`,
  path: e.path,
  kind: e.dir ? 'dir' : isNote(e.path) ? 'note' : 'other',
  icon: icon(e.dir ? 'folder' : isNote(e.path) ? 'file' : isPicture(e.path) ? 'image' : 'file-code', 16).s,
  title: titleOf(e.path),
  tip: sub ? e.path : titleOf(e.path),
  addLabel: e.dir ? t('dv.addIn', { name: nameOf(e.path) }) : '',
  current: e.path === current,
  depth, open, sub, count,
});

const moreBtn = (path) => html`<button type="button" class="pr-icon-btn dv-row-more" data-dv="menu" data-path="${path}" tabindex="-1" aria-haspopup="menu" aria-expanded="false" aria-label="${t('dv.more')}" title="${t('dv.more')}">${icon('more', 14)}</button>`;

/** On a folder: a new note or folder in it. */
const addBtn = (path) => html`<button type="button" class="pr-icon-btn dv-row-more dv-row-add" data-dv="add" data-path="${path}" tabindex="-1" aria-haspopup="menu" aria-expanded="false" aria-label="${t('dv.addIn', { name: nameOf(path) })}" title="${t('dv.addIn', { name: nameOf(path) })}">${icon('plus', 14)}</button>`;

function rowHtml(e, { depth = 0, open = null, current = '', sub = '', count = 0, key = 'f' }) {
  const ico = e.dir ? 'folder' : isNote(e.path) ? 'file' : isPicture(e.path) ? 'image' : 'file-code';
  return html`<div class="dv-row" data-key="${key}-${e.path}" data-path="${e.path}" data-kind="${e.dir ? 'dir' : isNote(e.path) ? 'note' : 'other'}" data-current="${e.path === current}" style="--in:${depth}">
    <button type="button" class="dv-row-hit" data-dv="${e.dir ? 'toggle' : 'open'}" data-path="${e.path}" ${open == null ? '' : html`aria-expanded="${open}"`} ${e.path === current ? html`aria-current="page"` : ''} title="${sub ? e.path : titleOf(e.path)}">
      ${e.dir ? html`<span class="dv-turn">${icon('chevron-right', 12)}</span>` : ''}<span class="dv-row-ico">${icon(ico, 16)}</span><span class="dv-row-name">${titleOf(e.path)}</span>${sub ? html`<span class="dv-row-sub">${sub}</span>` : ''}${count ? html`<span class="dv-row-n">${count}</span>` : ''}
    </button>${e.dir ? addBtn(e.path) : ''}${moreBtn(e.path)}
  </div>`;
}

/** The folder tree: only what stands open is drawn. */
export const treeHtml = (tree, how) => walk(tree, how, rowHtml, (dir, depth, n) => html`<button type="button" class="dv-morerows" data-key="more-${dir}" data-dv="more-rows" data-path="${dir}" style="--in:${depth}">${t('proj.showAll', { n })}</button>`);
export const treeData = (tree, how) => walk(tree, how, rowData, (dir, depth, n) => ({ key: `more-${dir}`, path: dir, kind: 'more', title: t('proj.showAll', { n }), depth }));

function walk({ kids, notes }, { opened, current, more }, row, rest) {
  const out = [];
  const add = (dir, depth) => {
    const list = kids.get(dir) || [];
    const shown = more.has(dir) ? list : list.slice(0, ROWS);
    for (const e of shown) {
      const open = e.dir ? opened.has(e.path) : null;
      out.push(row(e, { depth, open, current, count: e.dir ? notes.get(e.path) || 0 : 0 }));
      if (open) add(e.path, depth + 1);
    }
    if (shown.length < list.length) out.push(rest(dir, depth, list.length));
  };
  add('', 0);
  return out;
}

export const recentHtml = (paths, current) => paths.map((path) => rowHtml({ path }, { current, key: 'r' }));

/** A text with the places in `ranges` (in characters) marked. */
export function marked(text, ranges) {
  const c = [...text];
  const out = [];
  let at = 0;
  for (const [a, b] of ranges) {
    if (a < at) continue;
    out.push(c.slice(at, a).join(''), html`<mark>${c.slice(a, b).join('')}</mark>`);
    at = b;
  }
  out.push(c.slice(at).join(''));
  return out;
}

/** The same in pieces: `{ text, on }`. */
const pieces = (text, ranges) => {
  const c = [...text];
  const out = [];
  let at = 0;
  for (const [a, b] of ranges) {
    if (a < at) continue;
    out.push({ text: c.slice(at, a).join(''), on: false }, { text: c.slice(a, b).join(''), on: true });
    at = b;
  }
  out.push({ text: c.slice(at).join(''), on: false });
  return out.filter((x) => x.text);
};
export const hitsData = (hits, current) => hits.map((h) => ({ ...rowData({ path: h.path }, { current, sub: dirOf(h.path), key: 's' }), line: h.ranges.length ? h.line : 0, titleParts: pieces(h.title, h.title_ranges), snippet: h.snippet ? pieces(h.snippet, h.ranges) : null }));

/** The notes that lead to one, as data (`docs-links`). */
export const linksData = ({ backlinks, unlinked }, openNames) => {
  const rows = (list) => list.flatMap((n) => n.mentions.map((m, i) => ({ path: n.path, line: m.line, title: i ? '' : n.title, snippet: pieces(m.snippet, [m.range]) })));
  return {
    back: backlinks.length ? { label: t(backlinks.length === 1 ? 'dv.back1' : 'dv.back', { n: backlinks.length }), rows: rows(backlinks) } : null,
    named: unlinked.length ? { label: t(unlinked.length === 1 ? 'dv.named1' : 'dv.named', { n: unlinked.length }), open: openNames, rows: openNames ? rows(unlinked) : [] } : null,
  };
};

/** What the search in the notes themselves found: the title, and the line with the words. */
export const hitsHtml = (hits, current) => hits.map((h) => html`<div class="dv-row is-hit" data-key="s-${h.path}" data-path="${h.path}" data-kind="note" data-current="${h.path === current}">
    <button type="button" class="dv-row-hit" data-dv="open" data-path="${h.path}" ${h.ranges.length ? html`data-line="${h.line}"` : ''} title="${h.path}">
      <span class="dv-hit-top"><span class="dv-row-name">${marked(h.title, h.title_ranges)}</span><span class="dv-row-sub">${dirOf(h.path)}</span></span>${h.snippet ? html`<span class="dv-hit-line">${marked(h.snippet, h.ranges)}</span>` : ''}
    </button>${moreBtn(h.path)}
  </div>`);

/** Under the note: who links to it, and who has its name without a link. */
export function linksHtml({ backlinks, unlinked }, openNames) {
  const rows = (list) => list.map((n) => html`<li>${n.mentions.map((m, i) => html`<button type="button" class="dv-back" data-dv="open" data-path="${n.path}" data-line="${m.line}" title="${n.path}"><b>${i ? '' : n.title}</b><span>${marked(m.snippet, [m.range])}</span></button>`)}</li>`);
  if (!backlinks.length && !unlinked.length) return '';
  return html`<div class="dv-links-in">
    ${backlinks.length ? html`<h2>${t(backlinks.length === 1 ? 'dv.back1' : 'dv.back', { n: backlinks.length })}</h2><ul>${rows(backlinks)}</ul>` : ''}
    ${unlinked.length ? html`<button type="button" class="dv-named" data-dv="named" aria-expanded="${openNames}"><span class="dv-turn">${icon('chevron-right', 12)}</span>${t(unlinked.length === 1 ? 'dv.named1' : 'dv.named', { n: unlinked.length })}</button>${openNames ? html`<ul>${rows(unlinked)}</ul>` : ''}` : ''}
  </div>`;
}

/** Notes whose title, else whose folder, has every word of `q`. */
export const foundHtml = (entries, q, current, not, row = rowHtml) => found(entries, q, not).map((e) => row(e, { current, sub: dirOf(e.path), key: 's' }));
export const foundData = (entries, q, current, not) => foundHtml(entries, q, current, not, rowData);
function found(entries, q, not = new Set()) {
  const words = q.normalize('NFC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const has = (s) => { const low = s.normalize('NFC').toLocaleLowerCase(); return words.every((w) => low.includes(w)); };
  const hits = entries.filter((e) => !e.dir && isNote(e.path) && !not.has(e.path) && has(e.path.replace(/\.[^.]+$/, '')));
  hits.sort((a, b) => has(titleOf(b.path)) - has(titleOf(a.path)) || b.mtime_ms - a.mtime_ms);
  return hits.slice(0, FOUND);
}
