// Changing how words look: bold, highlighted, coloured, a link (GPL-3.0-only).
//
// Markdown says it with marks around words, and marks may not cross. So a
// change does not touch the marks: the text around it is read as characters
// that each know their formatting, the change is made there, and the marks are
// written anew. What comes out is read again to be sure it says the same.

import { EditorSelection, ensureSyntaxTree, syntaxTree } from '../../vendor/codemirror/codemirror.js';
import { difference } from './difference.js';
import { frontEnd } from './front.js';
import { formatOf, marksFor } from './syntax.js';

// Not words: nothing in them is formatted, and marks do not go across.
const APART = /^(FencedCode|CodeBlock|HTMLBlock|CommentBlock|ProcessingInstructionBlock|Table|HorizontalRule|LinkReference)$/;
const BEFORE_WORDS = /^(QuoteMark|ListMark|TaskMarker|HeaderMark)$/;
// Taken or left as a whole.
const LINK = /^(Link|WikiLink|WebLink|Autolink)$/;
const WHOLE = /^(Image|WikiEmbed|Escape|Entity|HTMLTag|Comment|ProcessingInstruction|HardBreak|TagMark)$/;

/**
 * The lines around `from`–`to` as units, each `{ src, from, to, f, apart, whole, link }`:
 * a character, or something that stays in one piece. `f` is its formatting, `{ b: true, hl: 'green', … }`.
 */
function read(state, from, to) {
  const { doc } = state;
  const slice = (a, b) => state.sliceDoc(a, b);
  let start = doc.lineAt(from).from;
  let end = doc.lineAt(to).to;
  const tree = ensureSyntaxTree(state, end, 300) || syntaxTree(state);
  // Bold may go on over the end of a line.
  for (let more = true; more;) {
    more = false;
    tree.iterate({
      from: start,
      to: end,
      enter(n) {
        if (APART.test(n.name) || (n.from >= start && n.to <= end) || !formatOf(n.node, slice)) return;
        start = Math.min(start, doc.lineAt(n.from).from);
        end = Math.max(end, doc.lineAt(n.to).to);
        more = true;
      },
    });
  }

  const formats = []; // with the place of their marks in `outer`
  const gone = []; // the marks
  const pieces = []; // what stays in one piece
  const top = frontEnd(state);
  if (top > start) pieces.push({ from: start, to: Math.min(top, end), apart: true });
  tree.iterate({
    from: start,
    to: end,
    enter(n) {
      const { name } = n;
      if (n.to <= top) return n.name === 'Document' ? undefined : false;
      if (APART.test(name)) {
        pieces.push({ from: Math.max(start, n.from), to: Math.min(end, n.to), apart: true });
        return false;
      }
      if (BEFORE_WORDS.test(name)) pieces.push({ from: n.from, to: n.to, apart: true });
      else if (LINK.test(name) && (name !== 'Link' || n.node.getChild('URL'))) {
        pieces.push({ from: n.from, to: n.to, link: name });
        return false;
      } else if (WHOLE.test(name)) {
        pieces.push({ from: n.from, to: n.to });
        return false;
      } else {
        const format = formatOf(n.node, slice);
        if (!format) return undefined;
        formats.push({ ...format, outer: { from: n.from, to: n.to } });
        gone.push({ from: n.from, to: format.from }, { from: format.to, to: n.to });
      }
      return undefined;
    },
  });
  for (let pos = start; pos <= end;) {
    const line = doc.lineAt(pos);
    // `^name` of a block, `[!tip]` of a callout.
    const name = /\s\^[\w-]+\s*$/.exec(line.text);
    if (name) pieces.push({ from: line.from + name.index, to: line.to, apart: true });
    const callout = /^(\s*>\s*)\[!\w+\][+-]?/.exec(line.text);
    if (callout) pieces.push({ from: line.from + callout[1].length, to: line.from + callout[0].length, apart: true });
    if (line.to < end) pieces.push({ from: line.to, to: line.to + 1, apart: true });
    pos = line.to + 1;
  }
  pieces.sort((a, b) => a.from - b.from || b.to - a.to);
  gone.sort((a, b) => a.from - b.from);
  formats.sort((a, b) => a.from - b.from);

  const text = slice(start, end);
  const units = [];
  let p = 0;
  let g = 0;
  let next = 0;
  let open = [];
  for (let pos = start; pos < end;) {
    while (gone[g] && gone[g].to <= pos) g++;
    if (gone[g] && gone[g].from <= pos) {
      pos = gone[g].to;
      continue;
    }
    while (pieces[p] && pieces[p].from < pos) p++;
    const piece = pieces[p]?.from === pos ? pieces[p] : null;
    const stop = piece ? piece.to : pos + String.fromCodePoint(text.codePointAt(pos - start)).length;
    while (formats[next] && formats[next].from <= pos) open.push(formats[next++]);
    open = open.filter((x) => x.to > pos);
    const f = {};
    for (const { k, v } of open) f[k] = v;
    units.push({ src: slice(pos, stop), from: pos, to: stop, f: piece?.apart ? {} : f, apart: !!piece?.apart, whole: !!piece, link: piece?.link });
    pos = stop;
  }
  return { units, formats };
}

// ── Writing the marks ───────────────────────────────────────────────────────

const ALL = ['hl', 'u', 'color', 's', 'b', 'i', 'code'];

const isSpace = (part) => part !== undefined && typeof part !== 'string' && /^\s+$/.test(part.src);

function wrap(k, v, words) {
  if (k !== 'code') {
    // Where another mark ends in the middle there can be a space at the edge.
    let a = 0;
    let z = words.length;
    while (a < z && isSpace(words[a])) a++;
    while (z > a && isSpace(words[z - 1])) z--;
    const [before, after] = marksFor(k, v);
    return a === z ? [words] : [words.slice(0, a), before, words.slice(a, z), after, words.slice(z)];
  }
  const inside = words.map((u) => u.src || '').join('');
  let fence = '`';
  while (inside.includes(fence)) fence += '`';
  const space = /^`|`$/.test(inside) ? ' ' : '';
  return [fence + space, words, space + fence];
}

/** Marks around each run of units, the kinds of `order` from the outside in. */
function strict(units, order) {
  if (!order.length) return units;
  const [k, ...rest] = order;
  const out = [];
  for (let i = 0; i < units.length;) {
    const v = units[i].f[k];
    let j = i + 1;
    while (j < units.length && units[j].f[k] === v) j++;
    const inner = strict(units.slice(i, j), rest);
    out.push(...(v ? wrap(k, v, inner).flat() : inner));
    i = j;
  }
  return out;
}

/** The fewest marks: what goes on for longest is outside. `last` are always inside. */
function shortest(units, kinds, last) {
  const out = [];
  for (let i = 0; i < units.length;) {
    let best = null;
    for (const group of [kinds, last]) {
      for (const k of group) {
        const v = units[i].f[k];
        if (!v) continue;
        let j = i + 1;
        while (j < units.length && units[j].f[k] === v) j++;
        if (!best || j > best.j) best = { k, v, j };
        if (group === last) break;
      }
      if (best) break;
    }
    if (!best) {
      out.push(units[i++]);
      continue;
    }
    const without = (group) => group.filter((k) => k !== best.k);
    out.push(...wrap(best.k, best.v, shortest(units.slice(i, best.j), without(kinds), without(last))).flat());
    i = best.j;
  }
  return out;
}

// In the order they are tried. Colour goes inside where that can be read:
// Obsidian does not format what is inside of a tag while a note is written.
// Beside letters `**` must touch the words, so there it goes outside.
const WAYS = [
  (units) => shortest(units, ['hl', 's', 'b', 'i'], ['u', 'color', 'code']),
  (units) => shortest(units, ['hl', 'u', 'color', 's', 'b', 'i'], ['code']),
  (units) => strict(units, ALL),
  (units) => strict(units, ['hl', 'u', 'color', 's', 'i', 'b', 'code']),
];

/** 'space', 'sign' or 'letter': what the rules of Markdown go by. */
function sort(unit, side) {
  if (!unit || unit.apart) return 'space';
  if (unit.f.code) return 'sign';
  const c = side === 'end' ? [...unit.src].pop() : String.fromCodePoint(unit.src.codePointAt(0));
  if (/\s/.test(c)) return 'space';
  return /[\p{P}\p{S}]/u.test(c) ? 'sign' : 'letter';
}

/**
 * Takes formatting off where its marks would not be read as marks: spaces at
 * the ends, and for `**` a sign that has a letter on its other side, as in
 * 說「好」的. The words between are formatted all the same.
 */
function trim(units) {
  for (const k of ALL) {
    for (let i = 0; i < units.length; i++) {
      const v = units[i].f[k];
      if (!v) continue;
      let j = i + 1;
      while (j < units.length && units[j].f[k] === v) j++;
      const bad = (at, side, beside) => {
        const kind = sort(units[at], side);
        if (k === 'code') return false;
        return kind === 'space' || (kind === 'sign' && 'bis'.includes(k) && sort(beside, side === 'end' ? 'start' : 'end') === 'letter');
      };
      let a = i;
      let z = j;
      while (a < z && bad(a, 'start', units[a - 1])) delete units[a++].f[k];
      while (z > a && bad(z - 1, 'end', units[z])) delete units[--z].f[k];
      i = j - 1;
    }
  }
  return units;
}

const same = (a, b) => a.length === b.length && a.every((u, i) => u.src === b[i].src && (isSpace(u) || ALL.every((k) => u.f[k] === b[i].f[k])));

/**
 * The transaction for a change to the units that are selected, or null when
 * there is nothing to change or no way to write it. `edit(units)` gets them
 * and gives them back as they should be; `loose`: they may be read otherwise.
 */
function change(state, edit, loose = false) {
  const { main } = state.selection;
  const { units, formats } = read(state, main.from, main.to);
  const picked = (u) => u.to > main.from && u.from < main.to;
  const first = units.findIndex(picked);
  if (first < 0) return null;
  let last = first;
  while (last + 1 < units.length && picked(units[last + 1])) last++;

  // Marks that touch the place belong to it.
  let from = units[first].from;
  let to = units[last].to;
  for (let more = true; more;) {
    more = false;
    for (const { outer } of formats) {
      if (outer.to < from || outer.from > to || (outer.from >= from && outer.to <= to)) continue;
      from = Math.min(from, outer.from);
      to = Math.max(to, outer.to);
      more = true;
    }
  }
  const copy = (u) => ({ ...u, f: { ...u.f } });
  const inside = (u) => u.from >= from && u.to <= to;
  const before = units.filter((u, i) => i < first && inside(u)).map(copy);
  const after = units.filter((u, i) => i > last && inside(u)).map(copy);
  const now = edit(units.slice(first, last + 1).map(copy));
  const outerBefore = units[first - before.length - 1];
  const outerAfter = units[last + after.length + 1];
  // What is beside the place is looked at, too, but has no formatting itself.
  const beside = [outerBefore, outerAfter].map((u) => (u ? [copy(u)] : []));
  const all = trim([...beside[0], ...before, ...now, ...after, ...beside[1]]).slice(beside[0].length, -beside[1].length || undefined);

  const old = state.sliceDoc(from, to);
  let plan = null;
  for (const way of WAYS) {
    let text = '';
    let start = 0;
    let end = 0;
    const [one, two] = [now[0], now[now.length - 1]];
    for (const part of way(all)) {
      if (part === one) start = text.length;
      text += typeof part === 'string' ? part : part.src;
      if (part === two) end = text.length;
    }
    const d = difference(old, text);
    if (d.from === d.to && !d.insert) return null;
    const spec = {
      changes: { from: from + d.from, to: from + d.to, insert: d.insert },
      selection: main.anchor <= main.head ? EditorSelection.single(from + start, from + end) : EditorSelection.single(from + end, from + start),
    };
    const next = state.update(spec).state;
    const seen = read(next, from, from + text.length).units.filter((u) => u.from >= from && u.to <= from + text.length);
    if (same(seen, all)) return spec;
    plan = spec;
  }
  return loose ? plan : null;
}

// ── What can be asked for ───────────────────────────────────────────────────

const takes = (u, k) => !u.apart && !(k === 'color' && u.link);

/** The transaction that gives the selected words `v` of kind `k`, or takes it from them (null). */
export function setFormat(state, k, v) {
  const set = (u) => {
    if (v && takes(u, k)) u.f[k] = v;
    else delete u.f[k];
    return u;
  };
  if (k !== 'code') return change(state, (units) => units.map(set));
  // In code a \ is a character like any other, and what was in code may be marks outside of it.
  const said = (u) => (v && u.whole && !u.apart && /^\\./.test(u.src) ? { ...u, src: u.src.slice(1), whole: false } : u);
  return change(state, (units) => units.map((u) => set(said(u))), !v);
}

/** The transaction that takes all formatting from the selected words; a link stays one. */
export const clearFormat = (state) => change(state, (units) => units.map((u) => ({ ...u, f: {} })), true);

/**
 * What the selected words are: `{ b, i, u, s, code }` true or false, `any` of it on some of them, `hl` and
 * `color` a value or null, `link` whether they are in one. Null: there are no words.
 */
export function formatsNow(state) {
  const { main } = state.selection;
  const { units } = read(state, main.from, main.to);
  const picked = units.filter((u) => u.to > main.from && u.from < main.to && !u.apart);
  if (!picked.some((u) => (!u.whole || u.link) && /\S/.test(u.src))) return null;
  // Spaces and signs at the ends cannot always have it, see trim().
  const words = picked.filter((u) => u.link || /[\p{L}\p{N}]/u.test(u.src));
  const count = words.length ? words : picked;
  const all = (k) => {
    const [{ f }] = count;
    return f[k] && count.every((u) => u.f[k] === f[k]) ? f[k] : null;
  };
  const only = picked.length === 1 && picked[0].link;
  return {
    b: !!all('b'),
    i: !!all('i'),
    u: !!all('u'),
    s: !!all('s'),
    code: !!all('code'),
    hl: all('hl'),
    color: all('color'),
    any: picked.some((u) => Object.keys(u.f).length > 0),
    link: !!only && only !== 'WebLink' && only !== 'Autolink',
    canLink: !!only || picked.every((u) => !u.link && !(u.whole && /^!?\[/.test(u.src))) && !/\n/.test(state.sliceDoc(main.from, main.to)),
  };
}

/** The transaction that makes the selected words a link: `{ address }` or `{ target }`, the name of a note. */
export function setLink(state, { address, target }) {
  return change(state, (units) => {
    const words = units.map((u) => u.src).join('').replace(/[[\]\n]/g, ' ').trim();
    const { color, code, ...f } = units[0].f; // a link has its own colour
    const to = address && (/[\s()<>]/.test(address) ? `<${address.replace(/[<>\s]/g, encodeURIComponent)}>` : address);
    const src = to ? `[${words}](${to})` : words === target || !words ? `[[${target}]]` : `[[${target}|${words.replace(/\|/g, ' ')}]]`;
    return [{ src, f, whole: true, link: to ? 'Link' : 'WikiLink' }];
  }, true);
}

/** The transaction that leaves only the words of the selected link. */
export function dropLink(state) {
  return change(state, ([{ src, f }]) => {
    const words = src.startsWith('[[') ? src.slice(2, -2).split('|').pop() : /^\[([\s\S]*?)\]\(/.exec(src)?.[1] ?? src;
    return [...words].map((c) => ({ src: c, f: { ...f } }));
  }, true);
}
