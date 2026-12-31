// What kind of lines the selected ones are, and turning them into another kind:
// headings, lists, quotes, code (GPL-3.0-only). Only the marks before the words change.

import { ensureSyntaxTree, syntaxTree } from '../../vendor/codemirror/codemirror.js';
import { frontEnd } from './front.js';

/** The kinds, in the order of the menu; `null`: a line between them. */
export const KINDS = ['text', 'h1', 'h2', 'h3', null, 'ul', 'ol', 'todo', null, 'quote', 'callout', 'code'];
const MARK = { text: '', h1: '# ', h2: '## ', h3: '### ', ul: '- ', todo: '- [ ] ', quote: '> ' };
const LISTS = new Set(['ul', 'ol', 'todo']);

const LINE = /^(\s*)((?:>[ \t]?)*)(\s*)(?:(#{1,6})(?=\s|$)[ \t]*|([-*+])[ \t]+(?:\[([ xX])\][ \t]+)?|(\d{1,9})[.)][ \t]+)?/;
/** A line taken apart: `mark` is what stands before its words. */
function apart(text) {
  const [mark, , quote, indent, heading, bullet, box, number] = LINE.exec(text);
  let kind = 'text';
  if (heading) kind = `h${heading.length}`;
  else if (box !== undefined) kind = 'todo';
  else if (bullet) kind = 'ul';
  else if (number) kind = 'ol';
  const inner = LISTS.has(kind) ? indent || LINE.exec(text)[1] : '';
  return { mark, quote, kind, indent: inner, words: text.slice(mark.length) };
}
const CALLOUT = /^\s*>\s*\[!\w+\][+-]?[ \t]*/;

/** The block of code around `from`–`to`, or null. */
function codeAround(state, from, to) {
  const tree = ensureSyntaxTree(state, to, 200) || syntaxTree(state);
  for (const side of [1, -1]) {
    for (let n = tree.resolveInner(from, side); n; n = n.parent) if (n.name === 'FencedCode' && n.from <= from && n.to >= to) return n;
  }
  return null;
}

/** The lines of the selection, without those that are no text: the form at the top, tables, code among other lines. */
function lines(state) {
  const { from, to } = state.selection.main;
  const { doc } = state;
  const first = doc.lineAt(from);
  let last = doc.lineAt(to);
  // Selected up to the start of a line: that one isn't meant.
  if (last.number > first.number && last.from === to) last = doc.line(last.number - 1);
  const tree = ensureSyntaxTree(state, last.to, 300) || syntaxTree(state);
  const out = [];
  const top = frontEnd(state);
  for (let n = first.number; n <= last.number; n++) {
    const line = doc.line(n);
    if (line.to <= top && top) continue;
    let node = tree.resolveInner(line.from + line.text.search(/\S|$/), 1);
    while (node && !/^(Table|FencedCode|HTMLBlock|CommentBlock)$/.test(node.name)) node = node.parent;
    if (!node) out.push(line);
  }
  return out;
}

/** The callout a quote starts with, above `n` too. */
function inCallout(doc, n) {
  for (let i = n; i > 0 && /^\s*>/.test(doc.line(i).text); i--) if (CALLOUT.test(doc.line(i).text)) return true;
  return false;
}

/** The kind of the selected lines; '' when they differ, null when there are none to change. */
export function kindNow(state) {
  const { from, to } = state.selection.main;
  if (codeAround(state, from, to)) return 'code';
  const { doc } = state;
  const all = lines(state).filter((l) => l.text.trim());
  if (!all.length) return doc.lineAt(from).number === doc.lineAt(to).number && lines(state).length ? 'text' : null;
  const kinds = new Set(all.map((l) => {
    const { kind, quote } = apart(l.text);
    if (kind === 'text' && quote) return inCallout(doc, l.number) ? 'callout' : 'quote';
    return kind;
  }));
  return kinds.size === 1 ? [...kinds][0] : '';
}

const plain = (doc, n) => n >= 1 && n <= doc.lines && doc.line(n).text.trim() !== '' && !/^\s*(#{1,6}\s|```|~~~|\|)/.test(doc.line(n).text);

/** The transaction that makes the selected lines `kind`, or null. */
export function turnInto(state, kind) {
  const { from, to, anchor, head } = state.selection.main;
  const { doc } = state;
  const code = codeAround(state, from, to);
  if (code) return kind === 'code' ? null : outOfCode(state, code, kind);
  const all = lines(state);
  if (!all.length) return null;
  const first = all[0];
  const last = all[all.length - 1];
  const changes = [];

  if (kind === 'code') {
    if (last.number - first.number + 1 !== all.length) return null; // something in between is no text
    let fence = '```';
    while (all.some((l) => l.text.trimStart().startsWith(fence))) fence += '`';
    changes.push({ from: first.from, insert: `${fence}\n` }, { from: last.to, insert: `\n${fence}` });
  } else {
    const words = all.filter((l) => l.text.trim());
    const count = new Map(); // indent → the last number
    const single = !words.length;
    for (const line of single ? [first] : all) {
      const now = apart(line.text);
      let { mark } = now;
      const callout = CALLOUT.exec(line.text);
      if (callout) [mark] = callout;
      const quoted = kind === 'quote' || kind === 'callout';
      if (!line.text.trim() && !single) {
        // Between the lines of a quote it goes on; a list needs none.
        if (quoted) changes.push({ from: line.from, to: line.to, insert: '>' });
        continue;
      }
      let next = MARK[kind];
      if (kind === 'callout') next = line === (words[0] || first) ? '> [!tip] ' : '> ';
      if (LISTS.has(kind)) {
        const { indent } = now;
        if (kind === 'ol') {
          for (const deeper of [...count.keys()]) if (deeper > indent.length) count.delete(deeper);
          count.set(indent.length, (count.get(indent.length) || 0) + 1);
          next = `${count.get(indent.length)}. `;
        }
        next = indent + next;
        // What is ticked stays ticked.
        if (kind === 'todo' && now.kind === 'todo') continue;
      }
      // A quote takes lists in as they are; the title of a callout is no list.
      if (quoted && LISTS.has(now.kind) && !now.quote && !next.endsWith('] ')) mark = '';
      if (line.text.slice(0, mark.length) !== next) changes.push({ from: line.from, to: line.from + mark.length, insert: next });
    }
    // Text right under a list or a quote would be read as part of it.
    const loose = (k) => k === 'text' || LISTS.has(k) || k === 'quote' || k === 'callout';
    const kindOf = (n) => {
      const { kind: k, quote } = apart(doc.line(n).text);
      return quote && k === 'text' ? 'quote' : k;
    };
    const parts = (a, b) => loose(a) && loose(b) && (LISTS.has(a) ? !LISTS.has(b) : a === 'quote' || a === 'callout' ? b !== 'quote' : LISTS.has(b) && b === 'ol');
    if (plain(doc, first.number - 1) && parts(kindOf(first.number - 1), kind)) changes.unshift({ from: first.from, insert: '\n' });
    if (plain(doc, last.number + 1) && parts(kind, kindOf(last.number + 1))) changes.push({ from: last.to, insert: '\n' });
  }
  if (!changes.length) return null;
  // Two at one place: the empty line comes first.
  const set = state.changes(changes);
  const place = (pos, side) => set.mapPos(pos, side);
  const empty = anchor === head;
  return {
    changes: set,
    selection: empty ? { anchor: place(head, 1) } : { anchor: place(anchor, anchor < head ? 1 : -1), head: place(head, anchor < head ? -1 : 1) },
  };
}

function outOfCode(state, code, kind) {
  const { doc } = state;
  const open = doc.lineAt(code.from);
  const close = doc.lineAt(code.to);
  const closed = close.number > open.number && /^\s*(`{3,}|~{3,})\s*$/.test(close.text);
  const words = [];
  for (let n = open.number + 1; n < close.number + (closed ? 0 : 1); n++) words.push(doc.line(n).text);
  const { length } = words.join('\n');
  // First without the fences, then what was asked for.
  const bare = state.update({ changes: { from: open.from, to: close.to, insert: words.join('\n') }, selection: { anchor: open.from, head: open.from + length } });
  const then = kind === 'text' ? null : turnInto(bare.state, kind);
  const insert = then ? bare.state.update(then).state.sliceDoc(open.from, open.from + length + then.changes.newLength - then.changes.length) : words.join('\n');
  return { changes: { from: open.from, to: close.to, insert }, selection: { anchor: open.from, head: open.from + insert.length } };
}
