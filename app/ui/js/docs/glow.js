// Marks on words of a note (GPL-3.0-only): the ones an AI is working on or
// would change, the ones it has just put there, and the end of an answer while
// it is written. They are drawn (docs-editor.css), never part of the text.

import { Decoration, EditorView, StateEffect, StateField } from '../../vendor/codemirror/codemirror.js';

/** `{ kind, from, to }`: 'asked' | 'fresh' | 'new' | 'edit' | 'edit-on'; `id`: whose it is. */
const glow = StateEffect.define({ map: ({ from, to, ...rest }, m) => ({ ...rest, from: m.mapPos(from, 1), to: m.mapPos(to, -1) }) });
/** Takes the marks of a kind away; `keep`: all but the last few. */
const dim = StateEffect.define();
let count = 0;

export const glowing = StateField.define({
  create: () => Decoration.none,
  update(set, tr) {
    let now = set.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(dim)) now = now.update({ filter: (from, to, { spec }) => spec.kind !== e.value.kind || (e.value.keep && spec.n > count - e.value.keep) });
      else if (e.is(glow)) {
        const { kind, id } = e.value;
        const from = Math.max(0, e.value.from);
        const to = Math.min(e.value.to, tr.newDoc.length);
        // The number keeps neighbours apart: joined, they would begin anew.
        if (from < to) now = now.update({ add: [Decoration.mark({ class: `lv-${kind}`, attributes: { 'data-n': String(++count), ...(id && { 'data-edit': String(id) }) }, kind, n: count }).range(from, to)], sort: true });
      }
    }
    return now;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const light = (kind, from, to, id = 0) => glow.of({ kind, from, to, id });
export const unlight = (kind, keep = 0) => dim.of({ kind, keep });
