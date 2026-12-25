// The editor of a note. For now plain Markdown with quiet colours; the live
// preview takes its place behind the same functions.

let cmMod = null;
const loadCM = () => (cmMod ??= import('../../vendor/codemirror/codemirror.js'));

const quiet = (cm) => {
  const k = cm.tags;
  return cm.HighlightStyle.define([
    { tag: k.heading, fontWeight: '600' },
    { tag: k.strong, fontWeight: '600' },
    { tag: k.emphasis, fontStyle: 'italic' },
    { tag: [k.link, k.url], color: 'var(--link)' },
    { tag: k.monospace, fontFamily: 'var(--ag-v2-font-mono)', fontSize: '.9em' },
    { tag: [k.processingInstruction, k.meta, k.contentSeparator], color: 'var(--placeholder)' },
  ]);
};

/**
 * `onChange()` is told about what the person types, never about setText().
 * Resolves to { view, text, setText, setReadOnly, focus, destroy }.
 */
export async function createDocEditor({ parent, text, readOnly = false, label = '', onChange, onSave }) {
  const cm = await loadCM();
  const { EditorState, EditorView } = cm;
  const lock = new cm.Compartment();
  const locked = (on) => [EditorState.readOnly.of(on), EditorView.editable.of(!on)];
  let outside = false;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [
        cm.highlightSpecialChars(),
        cm.history(),
        cm.drawSelection(),
        cm.dropCursor(),
        EditorView.lineWrapping,
        cm.syntaxHighlighting(quiet(cm)),
        cm.keymap.of([{ key: 'Mod-s', run: () => (onSave(), true), preventDefault: true }, ...cm.defaultKeymap, ...cm.historyKeymap, cm.indentWithTab]),
        cm.LANGS.markdown(),
        lock.of(locked(readOnly)),
        EditorView.contentAttributes.of({ 'aria-label': label }),
        EditorView.updateListener.of((u) => u.docChanged && !outside && onChange()),
      ],
    }),
  });
  const now = () => view.state.doc.toString();
  return {
    view,
    text: now,
    /** Another text from outside: only the part that differs is replaced, so the caret stays. */
    setText(next) {
      const old = now();
      if (old === next) return;
      let from = 0;
      const most = Math.min(old.length, next.length);
      while (from < most && old[from] === next[from]) from++;
      let end = 0;
      while (end < most - from && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
      outside = true;
      view.dispatch({ changes: { from, to: old.length - end, insert: next.slice(from, next.length - end) } });
      outside = false;
    },
    setReadOnly: (on) => view.dispatch({ effects: lock.reconfigure(locked(on)) }),
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
