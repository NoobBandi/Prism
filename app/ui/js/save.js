// Saving text the person exports (a conversation or an answer as Markdown, a
// table as CSV). In the app a save dialog picks where (the `save_text_file`
// command); in the browser dev server the file downloads.

import { transport } from './transport.js';
import { state, emit } from './state.js';
import { t } from './i18n.js';

const pad = (n) => String(n).padStart(2, '0');

/** "2026-12-21". */
export const isoDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** "2026-12-21 14:03" ('' for a date that isn't one). */
export function isoMinute(v) {
  const d = v instanceof Date ? v : new Date(v ?? '');
  return Number.isNaN(+d) ? '' : `${isoDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A conversation's name for its files: the group's name in a group, else its title. */
export function convTitle(id = state.activeId) {
  const th = (state.threads || []).find((x) => x.id === id);
  const g = th?.group_id ? (state.groups || []).find((x) => x.id === th.group_id) : null;
  return g?.name || state.views.get(id)?.title || th?.title || t('sidebar.untitled');
}

/** "<title>-2026-12-21.<ext>", without characters a file name can't hold. */
export function fileName(base, ext, when = new Date()) {
  const safe = String(base || '')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 60)
    .trim();
  return `${safe || 'Prism'}-${isoDay(when)}.${ext}`;
}

/**
 * Save `text` as a file named `name`. `ext` / `label` name the dialog's file
 * type ("md" / "Markdown"). Resolves to the saved path (the app), the name
 * (a download), or null when the person cancelled.
 */
export async function saveText(name, text, { mime = 'text/plain', ext = '', label = '' } = {}) {
  try {
    if (transport.saveText) {
      const path = await transport.saveText(name, text, { ext, label });
      if (path) emit('toast', { level: 'success', text: t('exp.saved', { f: String(path).split(/[\\/]/).pop() }) });
      return path || null;
    }
    const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.hidden = true;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    emit('toast', { level: 'success', text: t('exp.downloaded', { f: name }) });
    return name;
  } catch (e) {
    emit('toast', { level: 'error', text: t('exp.failed', { e: e?.message || String(e) }) });
    return null;
  }
}
