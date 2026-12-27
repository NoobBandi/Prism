// The front matter of a note, the lines between two `---` at its very top
// (GPL-3.0-only). It stays in the text as it is written; the editor only hides
// it, and props.js shows it as a form. Every change rewrites the smallest part
// that says something else, so what somebody typed there keeps its shape.
//
// This reads the plain part of YAML that notes use, as crates/notes does:
// `key: value`, `[a, b]` and lists of `- a`. A value it does not understand is
// shown as it is and not touched; when a line is no property at all, the whole
// of it stays plain text in the note.

import { Annotation, Decoration, EditorSelection, EditorState, EditorView, StateEffect, StateField } from '../../vendor/codemirror/codemirror.js';
import { rebuild } from './table.js';

const MOST_LINES = 1000;
const TAGS = /^tags?$/;
const ALIASES = /^alias(es)?$/;

export const isTags = (p) => TAGS.test(p.name);
export const isAliases = (p) => ALIASES.test(p.name);

// ── Values ──────────────────────────────────────────────────────────────────

/** Where the quote that starts `s` closes; -1: it does not. */
function closing(s) {
  for (let i = 1; i < s.length; i++) {
    if (s[0] === '"' && s[i] === '\\') i++;
    else if (s[i] === s[0]) {
      if (s[0] === '"' || s[i + 1] !== s[0]) return i;
      i++;
    }
  }
  return -1;
}
const comment = /^\s*(#.*)?$/;

/** One value at the start of `s`: `{ value, length, quoted }`, the rest is a comment; null: not a simple one. */
function readScalar(s) {
  if (/^["']/.test(s)) {
    const end = closing(s);
    if (end < 0 || !comment.test(s.slice(end + 1)) || (s[0] === '"' && /\\[^\\"/]/.test(s.slice(1, end)))) return null;
    const inner = s.slice(1, end);
    return { value: s[0] === '"' ? inner.replace(/\\(.)/g, '$1') : inner.replaceAll("''", "'"), length: end + 1, quoted: true };
  }
  if (/^([[\]{}|>&*!%@`]|[?-](\s|$))/.test(s)) return null;
  const at = s[0] === '#' ? 0 : s.search(/\s#/);
  const plain = (at < 0 ? s : s.slice(0, at)).trimEnd();
  if (/:(\s|$)/.test(plain)) return null;
  return { value: plain === 'null' || plain === '~' ? '' : plain, length: plain.length, quoted: false };
}

/** `[a, "b, c"]` at the start of `s`: `{ items: [{ value, raw }], length }`; null: not a list of simple values. */
function readFlow(s) {
  const items = [];
  let from = 1;
  let i = 1;
  const add = () => {
    const raw = s.slice(from, i).trim();
    if (!raw) return true;
    // A tag may stand here with its #.
    const one = raw[0] === '#' ? { value: raw, length: raw.length } : readScalar(raw);
    if (!one || one.length !== raw.length) return false;
    if (one.value) items.push({ value: one.value, raw });
    return true;
  };
  for (; i < s.length; i++) {
    if (/["']/.test(s[i]) && !s.slice(from, i).trim()) {
      const end = closing(s.slice(i));
      if (end < 0) return null;
      i += end;
    } else if (s[i] === ',') {
      if (!add()) return null;
      from = i + 1;
    } else if (s[i] === '[' || s[i] === '{') return null;
    else if (s[i] === ']') return add() ? { items, length: i + 1 } : null;
  }
  return null;
}

const PLAIN = /^(?:[\p{L}\p{N}_/.$(+]|-(?=\S)|[^\x00-\x7f])/u;
/** `value` as it is written: in quotes only where it would mean something else without them. */
function write(value, { flow = false, word = false } = {}) {
  const s = value.replace(/\s+/g, ' ').trim();
  const plain = PLAIN.test(s) && !/:( |$)| #/.test(s) && !(flow && /[,[\]{}]/.test(s)) && !/^(null|~)$/i.test(s) && !(word && /^(true|false|yes|no|on|off)$/i.test(s));
  return plain ? s : `"${s.replace(/[\\"]/g, '\\$&')}"`;
}

// ── Reading ─────────────────────────────────────────────────────────────────

/**
 * What stands at the top of `doc` (CodeMirror's Text), null when there is no
 * front matter: `{ text, close, end, body, ok, props }`. `close`: where its last
 * line starts; `body`: where the note goes on, null when nothing follows;
 * `ok`: all of it is properties. A property is `{ key, name, kind, from, to, … }`:
 * `kind` 'text' and 'check' have `value`, 'list' has `items`, 'raw' has `source`.
 */
export function readFront(doc) {
  if (doc.line(1).text.trimEnd() !== '---') return null;
  const props = [];
  let ok = true;
  let last = null;
  let n = 2;
  for (; n <= Math.min(doc.lines, MOST_LINES); n++) {
    const line = doc.line(n);
    const { text } = line;
    if (text.trimEnd() === '---') break;
    const m = /^[\s\-#\]]/.test(text) ? null : /^([^:]+):(?=\s|$)/.exec(text);
    if (m) {
      const key = m[1].trim().replace(/^(["'])(.*)\1$/, '$2');
      last = { key, name: key.toLowerCase(), at: line.from + m[0].length, from: line.from, to: line.to, lines: [line] };
      props.push(last);
    } else if (/^\s*(#.*)?$/.test(text)) {
      last?.lines.push(line); // counts only when something of the property follows
    } else if (last && /^[\s\-\]]/.test(text)) {
      last.lines.push(line);
      last.to = line.to;
    } else ok = false;
  }
  if (n > doc.lines || n > MOST_LINES) return null;
  const { from: close, to: end } = doc.line(n);
  for (const p of props) understand(p, doc);
  return { text: doc.sliceString(0, end), close, end, body: end < doc.length ? end + 1 : null, ok, props };
}

function understand(p, doc) {
  const [first, ...rest] = p.lines.filter((l) => l.to <= p.to && (l.from === p.from || !comment.test(l.text)));
  delete p.lines;
  const after = doc.sliceString(p.at, first.to);
  const lead = after.length - after.trimStart().length;
  const start = p.at + lead;
  const v = after.slice(lead);
  const many = isTags(p) || isAliases(p);
  p.first = first.to;
  const asIs = () => Object.assign(p, { kind: 'raw', source: doc.sliceString(start, p.to).trim() });

  if (v[0] === '[') {
    const s = doc.sliceString(start, p.to);
    const list = readFlow(s);
    if (!list || !comment.test(s.slice(list.length))) return asIs();
    return Object.assign(p, { kind: 'list', style: 'flow', items: list.items, valueTo: start + list.length });
  }
  if (rest.length) {
    if (!comment.test(v)) return asIs();
    const items = [];
    for (const l of rest) {
      const m = /^(\s*)-(?:\s+(.*))?$/.exec(l.text);
      const s = m?.[2]?.trimEnd() || '';
      const one = m && (many && s[0] === '#' ? { value: s.split(/\s/)[0] } : readScalar(s));
      if (!one) return asIs();
      items.push({ value: one.value, from: l.from, to: l.to, indent: m[1] });
    }
    return Object.assign(p, { kind: 'list', style: 'lines', items });
  }
  const one = readScalar(v);
  if (!one) return asIs();
  p.valueTo = one.length ? start + one.length : p.at;
  if (many) {
    const parts = one.quoted ? [one.value] : one.value.split(isTags(p) ? /[,\s]+/ : ',');
    return Object.assign(p, { kind: 'list', style: 'bare', items: parts.map((s) => s.trim()).filter(Boolean).map((value) => ({ value, raw: write(value, { flow: true, word: true }) })) });
  }
  if (!one.quoted && /^(true|false)$/i.test(one.value)) return Object.assign(p, { kind: 'check', value: /^true$/i.test(one.value) });
  return Object.assign(p, { kind: 'text', value: one.value });
}

// ── Changing: each gives the changes for the text ───────────────────────────

const flowOf = (raws) => ` [${raws.join(', ')}]`;

export function addItem(p, value) {
  if (p.style === 'lines') {
    const last = p.items[p.items.length - 1];
    return { from: last.to, insert: `\n${last.indent}- ${write(value, { word: true })}` };
  }
  if (p.style === 'bare' && !p.items.length && p.valueTo === p.at) return { from: p.first, insert: `\n  - ${write(value, { word: true })}` };
  return { from: p.at, to: p.valueTo, insert: flowOf([...p.items.map((x) => x.raw), write(value, { flow: true, word: true })]) };
}

export function removeItem(p, i) {
  // An empty list has to say that it is one; tags and aliases always are.
  if (p.items.length === 1 && !isTags(p) && !isAliases(p)) return { from: p.at, to: p.to, insert: ' []' };
  if (p.style === 'lines') return { from: p.items[i].from - 1, to: p.items[i].to };
  const raws = p.items.filter((_, k) => k !== i).map((x) => x.raw);
  return { from: p.at, to: p.valueTo, insert: raws.length ? flowOf(raws) : '' };
}

export const setText = (p, value) => ({ from: p.at, to: p.valueTo, insert: value.trim() ? ` ${write(value)}` : '' });
export const setCheck = (p, on) => ({ from: p.at, to: p.valueTo, insert: ` ${on}` });

/** Takes a property away; with the last one all of the front matter goes, unless somebody left a remark in it. */
export function removeProp(front, p) {
  if (front.props.length === 1 && !/^\s*#/m.test(front.text.slice(0, p.from) + front.text.slice(p.to))) return { from: 0, to: front.body ?? front.end };
  return { from: p.from, to: p.to + 1 };
}

export const renameProp = (p, key) => ({ from: p.from, to: p.at - 1, insert: key });

const asWritten = (kind, values) => {
  if (kind === 'check') return ` ${/^true$/i.test(values[0] || '')}`;
  if (kind === 'list') return values.map((v) => `\n  - ${write(v, { word: true })}`).join('');
  return values.length ? ` ${write(values.join(', '))}` : '';
};
/** The same property as a text, a list or a box to check. An empty list has to say that it is one. */
export function turnInto(p, kind) {
  const values = p.kind === 'list' ? p.items.map((x) => x.value) : p.value === '' ? [] : [String(p.value)];
  return { from: p.at, to: p.to, insert: kind === 'list' && !values.length ? ' []' : asWritten(kind, values) };
}

/** A new property at the end; a note without front matter gets one. */
export function addProp(front, key, kind = 'text', values = []) {
  const text = `${key}:${kind === 'list' && !values.length ? ' []' : asWritten(kind, values)}\n`;
  return front ? { from: front.close, insert: text } : { from: 0, insert: `---\n${text}---\n` };
}

/** A key as it can be written without quotes. */
export const cleanKey = (s) => s.replace(/[:\n]/g, ' ').replace(/^[\s\-#\][{}"'&*!|>%@`?,]+/, '').replace(/ #.*$/, '').replace(/\s+/g, ' ').trim();

/** A tag as notes can have it, '' when nothing is left. The same letters as `tag_char` in crates/notes. */
const NOT_IN_TAG = /[\x00-,.:-@[-^`{-\u00a9\u00ab-\u00b4\u00b6-\u00b9\u00bb-\u00bf\u00d7\u00f7\u2000-\u200c\u200e-\u206f\u2e00-\u2e7f\u3000-\u3003\u3008-\u3011\u3014-\u301f\u3030\ufe10-\ufe1f\ufe30-\ufe6f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/g;
export const cleanTag = (s) => s.replace(NOT_IN_TAG, '').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
export const isNumber = (tag) => /^[\d/]+$/.test(tag);

// ── In the editor ───────────────────────────────────────────────────────────

/** `true`: the front matter is edited as text, `false`: it is hidden again. */
export const asText = StateEffect.define();
/** A change made in the form. */
export const byForm = Annotation.define();

const sourceLine = Decoration.line({ class: 'lv-front' });

/** The field's value: what readFront() found, and `hidden`, `source`, `deco`. `body` is 0 without front matter. */
function look(doc, source, old) {
  const found = readFront(doc);
  if (old && old.source === source && old.text === (found?.text ?? '') && (old.body ?? -1) === (found ? found.body ?? -1 : 0)) return old;
  if (!found) return { found: null, text: '', body: 0, props: [], source, hidden: false, deco: Decoration.none };
  const hidden = !source && found.ok && found.props.length > 0 && found.body !== null;
  const lines = [];
  if (!hidden) for (let pos = 0; pos <= found.end; pos = doc.lineAt(pos).to + 1) lines.push(sourceLine.range(pos));
  return { found, text: found.text, body: found.body, end: found.end, props: found.props, source, hidden, deco: hidden ? Decoration.set(Decoration.replace({ block: true }).range(0, found.end)) : Decoration.set(lines) };
}

export const front = StateField.define({
  create: (state) => look(state.doc, false, null),
  update(value, tr) {
    let { source } = value;
    let asked = false;
    for (const e of tr.effects) {
      if (e.is(asText)) source = e.value;
      if (e.is(rebuild)) asked = true;
    }
    // See the rule in live.js: while a word is composed, nothing is drawn anew.
    if (tr.isUserEvent('input.type.compose')) return value.hidden || value.deco === Decoration.none ? value : { ...value, deco: value.deco.map(tr.changes) };
    return tr.docChanged || asked || source !== value.source ? look(tr.newDoc, source, value) : value;
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.deco),
    EditorView.atomicRanges.of((view) => (view.state.field(field).hidden ? view.state.field(field).deco : Decoration.none)),
  ],
});

/** What is hidden is not changed by typing: Backspace at the first letter, moving the first line up. */
const untouched = EditorState.transactionFilter.of((tr) => {
  const now = tr.startState.field(front);
  if (!now.hidden || !tr.docChanged || tr.annotation(byForm) || !['input', 'delete', 'move'].some((e) => tr.isUserEvent(e))) return tr;
  let touched = false;
  tr.changes.iterChangedRanges((from) => {
    if (from < now.body) touched = true;
  });
  if (!touched) return tr;
  if (!tr.isUserEvent('delete')) return [];
  const changes = [];
  tr.changes.iterChanges((from, to) => {
    if (to > now.body) changes.push({ from: Math.max(from, now.body), to });
  });
  return changes.length ? { changes, userEvent: 'delete' } : [];
});

/** The caret and the selection stay in what is shown; ⌘A takes the text of the note. */
const inBody = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged && !tr.selection && !tr.effects.length) return tr;
  if (tr.isUserEvent('input.type.compose')) return tr;
  const now = tr.startState.field(front);
  let { source } = now;
  for (const e of tr.effects) if (e.is(asText)) source = e.value;
  const next = tr.docChanged || tr.effects.length ? look(tr.newDoc, source, now) : now;
  if (!next.hidden || tr.newSelection.ranges.every((r) => r.from >= next.body)) return tr;
  const down = (pos) => Math.max(pos, next.body);
  return [tr, { selection: EditorSelection.create(tr.newSelection.ranges.map((r) => EditorSelection.range(down(r.anchor), down(r.head))), tr.newSelection.mainIndex), sequential: true }];
});

export const frontMatter = [front, untouched, inBody];

/** A new state has its caret at the very top, which may be hidden. */
export function underFront(state) {
  const { hidden, body } = state.field(front);
  return hidden ? state.update({ selection: { anchor: body } }).state : state;
}

/** Up to where a text is front matter: nothing in there is Markdown. */
export const frontEnd = (state) => state.field(front, false)?.end ?? 0;
