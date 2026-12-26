// Notes in conversations: a click on one opens it, a change by the AI can be
// taken back, an answer can be kept as a note.

import { on, emit } from '../state.js';
import { transport } from '../transport.js';
import { t } from '../i18n.js';
import { confirmDialog } from '../dialogs.js';
import { featureOn } from '../features.js';
import { restoredBackups, noteKey } from '../changes.js';
import { refreshNames } from './names.js';
import { peek } from './peek.js';
import { titleOf } from './tree.js';

export function initNotes() {
  // The engine gives conversations the notes only while the page is on.
  const tell = () => transport.call('docs_use', { on: featureOn('docs') }).catch(() => {}).then(refreshNames);
  tell();
  on('features', (id) => id === 'docs' && tell());
  on('notes-changed', refreshNames);
  window.addEventListener('focus', () => featureOn('docs') && refreshNames());
  const click = (e) => {
    const a = (e.type === 'click' || e.button === 1) && e.target.closest?.('a[data-note]');
    if (!a) return;
    e.preventDefault();
    openNote(a.dataset.note);
  };
  document.addEventListener('click', click);
  document.addEventListener('auxclick', click);
  document.addEventListener('mouseover', (e) => {
    const a = !e.buttons && e.target.closest?.('a[data-note]');
    if (a) peek(a, e, { path: a.dataset.note }, (path, { part }) => openNote(path, part));
  });
}

export const openNote = (path, part = '') => emit('open-docs', { path, part });

const words = (e) => {
  const c = String(e?.message || e).replace(/^Error:\s*/, '');
  const k = `dv.err.${c.split(':')[0]}`;
  return t(k) === k ? t('err.generic', { e: c }) : t(k);
};
const fail = (e) => emit('toast', { level: 'error', text: words(e) });

/** Takes the change `f` (a row of the changes card) back. True when it was. */
export async function undoNote(f) {
  const name = titleOf(f.path);
  const undo = (force) => transport.call('docs_undo', { path: f.path, undo: f.note, force });
  try {
    try {
      await undo(false);
    } catch (e) {
      if (!/changed_since/.test(e?.message || e)) throw e;
      const sure = await confirmDialog({ title: t('nt.since', { f: name }), body: t('nt.sinceBody'), confirm: t('chg.restore') });
      if (!sure) return false;
      await undo(true);
    }
  } catch (e) {
    fail(e);
    return false;
  }
  restoredBackups.add(noteKey(f));
  emit('notes-changed');
  emit('toast', { level: 'success', text: t(f.kind === 'created' ? 'nt.trashed' : 'chg.restored', { f: name }) });
  return true;
}

/** Keeps `text` as a new note, and offers to open it. */
export async function saveNote(title, text) {
  try {
    const s = await transport.call('docs_state');
    // No folder yet: the page asks for one.
    if (!s.exists) return emit('open-docs');
    const e = await transport.call('docs_new', { title, text: `${text.trim()}\n` });
    emit('notes-changed');
    return emit('toast', { level: 'success', text: t('nt.saved', { f: titleOf(e.path) }), action: { label: t('nt.open'), run: () => openNote(e.path) } });
  } catch (e) {
    return fail(e);
  }
}
