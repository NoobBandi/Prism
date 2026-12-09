// File changes made by tool calls: `+12 −3` line counts on a tool row, and the
// "Edited 4 files" card at the end of a turn (after Claude's desktop app).

import { html, raw } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';

/** `+12 −3` (either side omitted when zero; nothing when both are zero). */
export function statHtml(added, removed, cls = '') {
  if (!added && !removed) return '';
  return html`<span class="pr-stat ${cls}">${added ? html`<span class="pr-add">+${added}</span>` : ''}${removed ? html`<span class="pr-del">−${removed}</span>` : ''}</span>`;
}

/** Sum of a list of changes. */
export function totals(changes) {
  let added = 0;
  let removed = 0;
  for (const c of changes || []) {
    added += c.added || 0;
    removed += c.removed || 0;
  }
  return { added, removed };
}

/** Merge the changes of several tool calls into one entry per path, in first-touch order. */
export function aggregate(toolBlocks) {
  const byPath = new Map();
  for (const b of toolBlocks) {
    for (const c of b.changes || []) {
      const cur = byPath.get(c.path);
      if (!cur) {
        byPath.set(c.path, { ...c, diffs: c.diff ? [c.diff] : [] });
        continue;
      }
      if (c.diff) cur.diffs.push(c.diff);
      cur.added += c.added || 0;
      cur.removed += c.removed || 0;
      // Created earlier in the turn stays "created" unless it was deleted again.
      if (c.kind === 'deleted') cur.kind = cur.kind === 'created' ? 'gone' : 'deleted';
      else if (cur.kind === 'deleted' || cur.kind === 'gone') cur.kind = 'modified';
    }
  }
  return [...byPath.values()].filter((c) => c.kind !== 'gone');
}

function headline(files) {
  const kinds = new Set(files.map((f) => f.kind));
  const n = files.length;
  if (kinds.size === 1 && kinds.has('created')) return t('chg.created', { n });
  if (kinds.size === 1 && kinds.has('deleted')) return t('chg.deleted', { n });
  if (kinds.size === 1 && kinds.has('modified')) return t('chg.edited', { n });
  return t('chg.changed', { n });
}

const SHOWN = 3;

function baseName(p) {
  const i = p.replace(/\\/g, '/').lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}
function dirName(p) {
  const s = p.replace(/\\/g, '/');
  const i = s.lastIndexOf('/');
  return i < 0 ? '' : s.slice(0, i + 1);
}

/** The end-of-turn card. `open` shows every file instead of the first three. */
export function changesCardHtml(files, open) {
  if (!files.length) return '';
  const shown = open ? files : files.slice(0, SHOWN);
  const rest = files.length - SHOWN;
  const sum = totals(files);
  return html`<section class="pr-chg" data-open="${!!open}">
    <header class="pr-chg-head">${headline(files)}</header>
    <ul class="pr-chg-list">
      ${shown.map(
        (f) => html`<li>
          <button type="button" class="pr-chg-row" data-action="${f.diffs?.length ? 'open-diff' : 'open-file'}" data-path="${f.path}" title="${f.diffs?.length ? t('chg.openDiff', { p: f.path }) : t('chg.open', { p: f.path })}" ${f.kind === 'deleted' && !f.diffs?.length ? raw('disabled') : ''}>
            ${icon('code', 13, 'pr-chg-ico')}
            <span class="pr-chg-name"><span class="pr-chg-dir">${dirName(f.path)}</span><span class="pr-chg-base ${f.kind === 'deleted' ? 'is-gone' : ''}">${baseName(f.path)}</span></span>
            ${f.kind === 'created' ? html`<span class="pr-chg-tag">${t('chg.kind.created')}</span>` : f.kind === 'deleted' ? html`<span class="pr-chg-tag is-del">${t('chg.kind.deleted')}</span>` : ''}
            ${statHtml(f.added, f.removed, 'pr-chg-stat')}
          </button>
        </li>`,
      )}
    </ul>
    ${rest > 0 ? html`<button type="button" class="pr-chg-more" data-action="toggle-changes">${open ? t('chg.less') : t('chg.more', { n: rest })}</button>` : ''}
    ${files.length > 1 ? html`<footer class="pr-chg-total"><span>${t('chg.total')}</span>${statHtml(sum.added, sum.removed)}</footer>` : ''}
  </section>`;
}
