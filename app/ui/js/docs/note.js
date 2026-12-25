// The note that is open: read, saved while it is written, and kept safe when
// its file changes behind our back. One note at a time; the page draws it.

import { transport } from '../transport.js';

/** Saved this long after the last key … */
const PAUSE = 800;
/** … and at the latest this long after the first one. */
const LATEST = 5000;
const RETRY = 15_000;

const code = (e) => String(e?.message || e).replace(/^Error:\s*/, '');

/**
 * `text()`: what stands in the editor (null: it is in the middle of a
 * composition; saving waits). `changed()`: the note's `status` or `problem`
 * is another one. `theirs(text)`: the file's text takes the editor's place.
 */
export function noteKeeper({ text, changed, theirs, saved }) {
  let note = null; // { path, eol, mtime_ms, readonly, status, problem, error }
  let first = 0;
  let timer = 0;
  let running = null; // the save on its way

  const set = (n, patch) => {
    if (Object.keys(patch).every((k) => n[k] === patch[k])) return;
    Object.assign(n, patch);
    if (n === note) changed();
  };

  function plan() {
    clearTimeout(timer);
    first ||= Date.now();
    timer = setTimeout(save, Math.max(0, Math.min(PAUSE, first + LATEST - Date.now())));
  }

  /** Saves what is not saved. Resolves to whether everything is on the disk. */
  async function save({ over = false } = {}) {
    clearTimeout(timer);
    while (running) await running;
    const n = note;
    if (!n || n.readonly || (n.status !== 'unsaved' && !over)) return !n || n.status !== 'unsaved';
    if (n.problem && !over) return false;
    const body = text();
    if (body == null) {
      timer = setTimeout(save, PAUSE);
      return false;
    }
    first = 0;
    set(n, { status: 'saving', error: '' });
    running = transport
      .call('docs_save', { path: n.path, text: body, eol: n.eol, expected_mtime_ms: over ? null : n.mtime_ms, keep: over })
      .then(
        (e) => {
          n.mtime_ms = e.mtime_ms;
          set(n, { problem: '', status: n === note && text() !== body ? 'unsaved' : 'saved' });
          saved(e);
        },
        (e) => {
          const c = code(e);
          set(n, { status: 'unsaved', problem: c === 'changed_on_disk' ? 'changed' : c === 'not_found' ? 'removed' : n.problem, error: c });
        },
      )
      .finally(() => (running = null));
    await running;
    if (n === note && n.status === 'unsaved' && !n.problem) {
      // Written on while it was saved: again. A failure (a full disk) is tried again later.
      if (n.error) timer = setTimeout(save, RETRY);
      else plan();
    }
    return n.status === 'saved';
  }

  return {
    get note() {
      return note;
    },
    /** Reads a note. The one before it is saved first; one that can't be stays open. */
    async open(path) {
      let n;
      // What is written while the next one is read is saved as well.
      do {
        if (!(await save())) throw new Error('unsaved');
        n = await transport.call('docs_read', { path });
      } while (note?.status === 'unsaved' && !note.readonly);
      note = { path: n.path, eol: n.eol, mtime_ms: n.mtime_ms, readonly: n.readonly, status: 'saved', problem: '', error: '' };
      return n;
    },
    close() {
      clearTimeout(timer);
      first = 0;
      note = null;
    },
    typed() {
      if (!note) return;
      set(note, { status: 'unsaved' });
      if (!note.problem) plan();
    },
    save,
    /** Its file has another name now. */
    moved(path, mtime_ms) {
      if (note) Object.assign(note, { path, mtime_ms: mtime_ms || note.mtime_ms });
    },
    /** What the folder says about the file now (undefined: it is not there). */
    async seen(entry) {
      const n = note;
      if (!n || running || (entry && entry.mtime_ms === n.mtime_ms)) return;
      if (!entry) return set(n, { problem: 'removed' });
      if (n.status !== 'saved') return set(n, { problem: 'changed' });
      const now = await transport.call('docs_read', { path: n.path }).catch(() => null);
      if (!now || n !== note) return;
      // Written on in the meantime: then both sides have something to lose.
      if (n.status !== 'saved') return set(n, { problem: 'changed' });
      Object.assign(n, { eol: now.eol, mtime_ms: now.mtime_ms, readonly: now.readonly });
      set(n, { problem: '' });
      theirs(now);
    },
    /** After a conflict: my text goes in the file, the file's is kept as an old version. */
    keepMine: () => save({ over: true }),
    /** After a conflict: the file's text comes in, mine is kept as an old version. */
    async takeTheirs() {
      const n = note;
      await transport.call('docs_keep', { path: n.path, text: text() ?? '' });
      const now = await transport.call('docs_read', { path: n.path });
      if (n !== note) return;
      Object.assign(n, { eol: now.eol, mtime_ms: now.mtime_ms, readonly: now.readonly });
      theirs(now);
      set(n, { status: 'saved', problem: '', error: '' });
    },
  };
}
