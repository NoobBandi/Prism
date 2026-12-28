// Headings that get other words while one writes (GPL-3.0-only), so that the
// links to them can follow. A heading counts as renamed when the caret leaves
// it, not with every key; one that is new, cut or joined to a line does not.

import { headingsOf } from './parts.js';

const HEAD = /^ {0,3}#{1,6}[ \t]/;
const UNDERLINE = /^ {0,3}(=+|-{2,})\s*$/;
/** Whether line `n` may be a heading: looked at with every key, so without reading the note. */
const maybe = (doc, n) => HEAD.test(doc.line(n).text) || (n < doc.lines && UNDERLINE.test(doc.line(n + 1).text));
const read = (doc) => headingsOf(doc.iterLines());

/** `renamed({ was, now, i, j })`: heading `i` of the headings `was` is now heading `j` of `now`. */
export function headingWatch(renamed) {
  let touched = []; // { at, was, i }: where its line starts now, the headings before the change and which it was; -1: it is new

  function changed(u) {
    const old = u.startState.doc;
    const next = [];
    const over = (from, to, line) => from < line.from && to >= line.from; // the end of the line before it, too
    const whole = (from, to, insert, line) => from <= line.from && to >= line.to && line.length && !insert.length;
    const parts = [];
    u.changes.iterChanges((from, to, _a, _b, insert) => parts.push([from, to, insert]), true);
    for (const h of touched) {
      const line = old.lineAt(h.at);
      if (parts.some(([from, to, insert]) => over(from, to, line) || whole(from, to, insert, line))) continue;
      next.push({ ...h, at: u.changes.mapPos(h.at, 1), from: line.from });
    }
    let was = null;
    for (const [from, to, insert] of parts) {
      const line = old.lineAt(from);
      if (to > line.to || whole(from, to, insert, line) || next.some((h) => h.from === line.from)) continue;
      const at = u.changes.mapPos(line.from, from === line.from && !line.length ? -1 : 1);
      const { doc } = u.state;
      const before = maybe(old, line.number);
      if (!before && !maybe(doc, doc.lineAt(at).number)) continue;
      if (before) was ??= read(old);
      const i = before ? was.findIndex((h) => h.line === line.number && h.text) : -1;
      next.push({ at, was, i, from: line.from });
    }
    touched = next.map(({ at, was, i }) => ({ at, was, i }));
  }

  /** Says which ones have other words now; with `all`, also the one the caret is in. */
  function settle(state, all) {
    const { doc } = state;
    const here = doc.lineAt(state.selection.main.head).number;
    let now = null;
    for (const h of [...touched]) {
      const { number } = doc.lineAt(Math.min(h.at, doc.length));
      if (number === here && !all) continue;
      now ??= read(doc);
      const j = now.findIndex((x) => x.line === number);
      // Emptied: it may get its new words later.
      if (h.i >= 0 && j >= 0 && !now[j].text && !all) continue;
      touched = touched.filter((x) => x !== h);
      if (h.i >= 0 && j >= 0 && now[j].text && now[j].text !== h.was[h.i].text) renamed({ was: h.was, now, i: h.i, j });
    }
  }

  return {
    changed,
    settle: (state, all = false) => touched.length && settle(state, all),
    forget: () => (touched = []),
  };
}
