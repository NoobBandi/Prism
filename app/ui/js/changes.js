// File changes made by tool calls: `+12 −3` line counts on a tool row, and the
// "Edited 4 files" card at the end of a turn (after Claude's desktop app).

import { html, raw, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { labelOf } from './hosts.js';
import { titleOf } from './docs/tree.js';

const KEPT = 500;
const restored = new Set(lsGet('restored', []));
/** Changes already taken back: notes, and backups of remote files (their Restore button
 *  turns into "restored"). The latest ones are remembered when the app is started again. */
export const restoredBackups = {
  has: (id) => restored.has(id),
  add(id) {
    restored.delete(id);
    restored.add(id);
    while (restored.size > KEPT) restored.delete(restored.values().next().value);
    lsSet('restored', [...restored]);
  },
};

/** The name of a change to a note in `restoredBackups`. */
export const noteKey = (f) => `note:${f.path}:${f.note.mtime_ms}`;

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

/** Merge the changes of several tool calls into one entry per path (per
 *  host and path for files on SSH hosts), in first-touch order. A remote
 *  file keeps its first backup: the content before this turn changed it.
 *  Notes (`note`) are not in the workspace; one row takes back all of it. */
export function aggregate(toolBlocks) {
  const byPath = new Map();
  for (const b of toolBlocks) {
    for (const c of b.changes || []) {
      const key = c.note ? `\u0000${c.path}` : c.host ? `${c.host}\u0000${c.path}` : c.path;
      // A note that was moved: what was done to it before belongs to it still.
      const was = c.note?.from && byPath.get(`\u0000${c.note.from}`);
      if (was) {
        byPath.delete(`\u0000${c.note.from}`);
        was.path = c.path;
        byPath.set(key, was);
      }
      const cur = byPath.get(key);
      if (!cur) {
        byPath.set(key, { ...c, diffs: c.diff ? [c.diff] : [] });
        continue;
      }
      if (c.diff) cur.diffs.push(c.diff);
      if (c.note) {
        // The oldest text and place, the newest time. Made new: only that.
        const fresh = cur.kind === 'created';
        const from = cur.note.from || c.note.from;
        cur.note = { mtime_ms: c.note.mtime_ms, ...(fresh ? {} : { version: cur.note.version ?? c.note.version, ...(from && from !== c.path ? { from } : {}) }) };
      }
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
  if (files.every((f) => f.note)) {
    const what = kinds.size > 1 || files.every((f) => f.note.from) ? 'changed' : kinds.has('created') ? 'created' : 'edited';
    return t(`nt.${what}${n === 1 ? '1' : ''}`, { n });
  }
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
        (f) => html`<li class="${f.host || f.note ? 'is-remote' : ''}">
          <button type="button" class="pr-chg-row" data-action="${f.note ? 'open-note' : f.diffs?.length ? 'open-diff' : f.host ? '' : 'open-file'}" data-path="${f.path}" data-host="${f.host || ''}" title="${f.diffs?.length && !f.note ? t('chg.openDiff', { p: f.path }) : t('chg.open', { p: f.path })}" ${(f.kind === 'deleted' || f.host) && !f.diffs?.length ? raw('disabled') : ''}>
            ${icon(f.host ? 'server' : f.note ? 'file' : 'code', 13, 'pr-chg-ico')}
            <span class="pr-chg-name"><span class="pr-chg-dir">${dirName(f.path)}</span><span class="pr-chg-base ${f.kind === 'deleted' ? 'is-gone' : ''}">${f.note ? titleOf(f.path) : baseName(f.path)}</span></span>
            ${f.host ? html`<span class="pr-host-badge is-sm">${labelOf(f.host)}</span>` : ''}
            ${f.kind === 'created' ? html`<span class="pr-chg-tag">${t(f.note ? 'nt.new' : 'chg.kind.created')}</span>` : f.note?.from ? html`<span class="pr-chg-tag" title="${f.note.from}">${t('nt.moved')}</span>` : f.kind === 'deleted' ? html`<span class="pr-chg-tag is-del">${t('chg.kind.deleted')}</span>` : ''}
            ${statHtml(f.added, f.removed, 'pr-chg-stat')}
          </button>
          ${f.note
            ? restoredBackups.has(noteKey(f))
              ? html`<span class="pr-chg-restored">${icon('check', 12)}<span>${t('chg.restored', { f: '' }).trim()}</span></span>`
              : html`<button type="button" class="pr-chg-restore" data-action="undo-note" data-path="${f.path}" data-testid="undo-note">${icon('undo', 12)}<span>${t('chg.restore')}</span></button>`
            : ''}
          ${f.host && f.backup
            ? restoredBackups.has(f.backup)
              ? html`<span class="pr-chg-restored">${icon('check', 12)}<span>${t('chg.restored', { f: '' }).trim()}</span></span>`
              : html`<button type="button" class="pr-chg-restore" data-action="restore-remote" data-backup="${f.backup}" data-host="${f.host}" data-path="${f.path}" data-testid="restore-remote">${icon('undo', 12)}<span>${t('chg.restore')}</span></button>`
            : ''}
        </li>`,
      )}
    </ul>
    ${rest > 0 ? html`<button type="button" class="pr-chg-more" data-action="toggle-changes">${open ? t('chg.less') : t('chg.more', { n: rest })}</button>` : ''}
    ${files.length > 1 ? html`<footer class="pr-chg-total"><span>${t('chg.total')}</span>${statHtml(sum.added, sum.removed)}</footer>` : ''}
  </section>`;
}
