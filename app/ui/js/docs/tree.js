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

/** Entries by the folder they are in, folders first; `notes`: how many are in and under each. */
export function group(entries) {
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
  for (const list of kids.values()) list.sort((a, b) => !!b.dir - !!a.dir || byName(a, b));
  return { kids, notes };
}

const moreBtn = (path) => html`<button type="button" class="pr-icon-btn dv-row-more" data-dv="menu" data-path="${path}" tabindex="-1" aria-haspopup="menu" aria-expanded="false" aria-label="${t('dv.more')}" title="${t('dv.more')}">${icon('more', 14)}</button>`;

function rowHtml(e, { depth = 0, open = null, current = '', sub = '', count = 0, key = 'f' }) {
  const ico = e.dir ? 'folder' : isNote(e.path) ? 'file' : isPicture(e.path) ? 'image' : 'file-code';
  return html`<div class="dv-row" data-key="${key}-${e.path}" data-path="${e.path}" data-kind="${e.dir ? 'dir' : isNote(e.path) ? 'note' : 'other'}" data-current="${e.path === current}" style="--in:${depth}">
    <button type="button" class="dv-row-hit" data-dv="${e.dir ? 'toggle' : 'open'}" data-path="${e.path}" ${open == null ? '' : html`aria-expanded="${open}"`} ${e.path === current ? html`aria-current="page"` : ''} title="${sub ? e.path : titleOf(e.path)}">
      ${e.dir ? html`<span class="dv-turn">${icon('chevron-right', 12)}</span>` : ''}<span class="dv-row-ico">${icon(ico, 16)}</span><span class="dv-row-name">${titleOf(e.path)}</span>${sub ? html`<span class="dv-row-sub">${sub}</span>` : ''}${count ? html`<span class="dv-row-n">${count}</span>` : ''}
    </button>${moreBtn(e.path)}
  </div>`;
}

/** The folder tree: only what stands open is drawn. */
export function treeHtml({ kids, notes }, { opened, current, more }) {
  const out = [];
  const add = (dir, depth) => {
    const list = kids.get(dir) || [];
    const shown = more.has(dir) ? list : list.slice(0, ROWS);
    for (const e of shown) {
      const open = e.dir ? opened.has(e.path) : null;
      out.push(rowHtml(e, { depth, open, current, count: e.dir ? notes.get(e.path) || 0 : 0 }));
      if (open) add(e.path, depth + 1);
    }
    if (shown.length < list.length) out.push(html`<button type="button" class="dv-morerows" data-key="more-${dir}" data-dv="more-rows" data-path="${dir}" style="--in:${depth}">${t('proj.showAll', { n: list.length })}</button>`);
  };
  add('', 0);
  return out;
}

export const recentHtml = (paths, current) => paths.map((path) => rowHtml({ path }, { current, key: 'r' }));

/** Notes whose title, else whose folder, has every word of `q`. */
export function foundHtml(entries, q, current) {
  const words = q.normalize('NFC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const has = (s) => { const low = s.normalize('NFC').toLocaleLowerCase(); return words.every((w) => low.includes(w)); };
  const hits = entries.filter((e) => !e.dir && isNote(e.path) && has(e.path.replace(/\.[^.]+$/, '')));
  hits.sort((a, b) => has(titleOf(b.path)) - has(titleOf(a.path)) || b.mtime_ms - a.mtime_ms);
  return hits.slice(0, FOUND).map((e) => rowHtml(e, { current, sub: dirOf(e.path), key: 's' }));
}
