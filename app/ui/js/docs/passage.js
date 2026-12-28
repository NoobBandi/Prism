// Which part of a note selected words stand for when an AI works on them, and
// where its answer goes (GPL-3.0-only). ask.js shows it.

import { ensureSyntaxTree, syntaxTree } from '../../vendor/codemirror/codemirror.js';
import { frontEnd } from './front.js';
import { formatOf } from './syntax.js';

const LINK = /^(Link|Image|WikiLink|WikiEmbed|WebLink|Autolink)$/;
const BEFORE_WORDS = /^\s*(?:>\s*)*(?:(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?|#{1,6}\s+)?$/;

/** The selection without space around it and without half of a link or of a formatting; null: no words. */
export function passageAt(state) {
  const { doc } = state;
  let { from, to } = state.selection.main;
  from = Math.max(from, Math.min(to, frontEnd(state)));
  const said = state.sliceDoc(from, to);
  if (!said.trim()) return null;
  from += said.length - said.trimStart().length;
  to -= said.length - said.trimEnd().length;
  const tree = ensureSyntaxTree(state, to, 300) || syntaxTree(state);
  const slice = (a, b) => state.sliceDoc(a, b);
  for (let more = true; more;) {
    more = false;
    tree.iterate({
      from,
      to,
      enter(n) {
        const link = LINK.test(n.name);
        if ((!link && !formatOf(n.node, slice)) || n.to <= from || n.from >= to || (n.from >= from && n.to <= to)) return;
        if (!link && n.from <= from && n.to >= to) {
          // Within it: fine, unless one of its own marks is selected.
          const words = formatOf(n.node, slice);
          if (from >= words.from && to <= words.to) return;
        }
        from = Math.min(from, n.from);
        to = Math.max(to, n.to);
        more = true;
      },
    });
  }
  // Several lines: the first one with its "- ", as the others have theirs.
  const line = doc.lineAt(from);
  if (to > line.to && BEFORE_WORDS.test(state.sliceDoc(line.from, from))) from = line.from + /^\s*/.exec(line.text)[0].length;
  return { from, to };
}

/** The transaction that writes `text` over a passage; it is selected then. */
export const over = ({ from, to }, text) => ({ changes: { from, to, insert: text }, selection: { anchor: from, head: from + text.length }, scrollIntoView: true });

/** The transaction that writes `text` under the block a passage ends in: a list or a table stays in one piece. */
export function under(state, { to }, text) {
  const { doc } = state;
  let node = (ensureSyntaxTree(state, to, 300) || syntaxTree(state)).resolveInner(to, -1);
  while (node.parent?.parent) node = node.parent;
  const end = node.parent ? doc.lineAt(Math.max(to, node.to)) : doc.lineAt(to);
  // The tree may end a block after the empty lines behind it.
  let last = end;
  while (last.number > doc.lineAt(to).number && !last.text.trim()) last = doc.line(last.number - 1);
  const next = last.number < doc.lines ? doc.line(last.number + 1) : null;
  const start = last.to + 2;
  return { changes: { from: last.to, insert: `\n\n${text}${next?.text.trim() ? '\n' : ''}` }, selection: { anchor: start, head: start + text.length }, scrollIntoView: true };
}

/** Where the words of a passage stand in `text` now: the place closest to where they were; -1: nowhere. */
export function placeIn(text, { from, text: words }) {
  if (text.startsWith(words, from)) return from;
  let best = -1;
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1)) {
    if (best < 0 || Math.abs(at - from) < Math.abs(best - from)) best = at;
    else break;
  }
  return best;
}
