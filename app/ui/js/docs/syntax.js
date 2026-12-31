// What the notes know beyond plain Markdown (GPL-3.0-only): links between
// notes, addresses in the text, ==highlights==, underlined and coloured words. The editor,
// the drawn table cells and marks.js all read a note with this.
//
// Colours are written the way Obsidian shows them, too: `==words==` and
// `==🟢words==` for the background, `<span style="color:#…">` for the letters.

import { markdownLanguage } from '../../vendor/codemirror/codemirror.js';
import { addressAt } from './web.js';

// ── [[Note]], [[Note#Part]], [[Note|shown words]] ───────────────────────────

const BANG = 33;
const OPEN_BRACKET = 91;

/** The Markdown parser's extension for links between notes, and `![[picture.png]]`. */
export const WikiLink = {
  defineNodes: ['WikiLink', 'WikiMark', 'WikiEmbed'],
  parseInline: [{
    name: 'WikiLink',
    before: 'Link',
    parse(cx, next, pos) {
      if (next !== OPEN_BRACKET || cx.char(pos + 1) !== OPEN_BRACKET) return -1;
      const m = /^\[\[([^\[\]\n|]+)(\|[^\[\]\n]+)?\]\]/.exec(cx.slice(pos, Math.min(cx.end, pos + 400)));
      if (!m) return -1;
      const end = pos + m[0].length;
      return cx.addElement(cx.elt('WikiLink', pos, end, [cx.elt('WikiMark', pos, pos + 2), cx.elt('WikiMark', end - 2, end)]));
    },
  }, {
    name: 'WikiEmbed',
    before: 'Image',
    parse(cx, next, pos) {
      if (next !== BANG || cx.char(pos + 1) !== OPEN_BRACKET) return -1;
      const m = /^!\[\[[^\[\]\n]+\]\]/.exec(cx.slice(pos, Math.min(cx.end, pos + 400)));
      return m ? cx.addElement(cx.elt('WikiEmbed', pos, pos + m[0].length)) : -1;
    },
  }],
};

/** An address of a web page written in the text, also one without https://. */
export const WebLink = {
  defineNodes: ['WebLink'],
  parseInline: [{
    name: 'WebLink',
    before: 'Link',
    parse(cx, next, pos) {
      if (!(next >= 48 && next <= 57) && !(next >= 65 && next <= 90) && !(next >= 97 && next <= 122)) return -1;
      const address = addressAt(cx.slice(pos, Math.min(cx.end, pos + 2000)), pos > cx.offset ? cx.slice(pos - 1, pos) : '');
      return address ? cx.addElement(cx.elt('WebLink', pos, pos + address.length)) : -1;
    },
  }],
};

// ── ==Highlights==, ~~struck out~~ and coloured words ─────────────────────

/** The colours there are to pick from; `sign`: how a highlight says it, `hex`: how letters do. */
export const COLOURS = [
  { name: 'red', sign: '🔴', hex: '#e03e3e' },
  { name: 'orange', sign: '🟠', hex: '#d0650a' },
  { name: 'yellow', sign: '🟡', hex: '#a88400' },
  { name: 'green', sign: '🟢', hex: '#2a9455' },
  { name: 'blue', sign: '🔵', hex: '#3b7fe0' },
  { name: 'purple', sign: '🟣', hex: '#9065e0' },
];
const SIGN = new RegExp(`^(?:${COLOURS.map((c) => c.sign).join('|')})`);

/**
 * Two signs around words. Unlike `**` they also work beside punctuation in the
 * middle of a sentence without spaces, as Obsidian has it. Four in a row end
 * one and start the next.
 */
function pair(name, before, code, type) {
  return {
    name,
    ...before,
    parse(cx, next, pos) {
      if (next !== code || cx.char(pos + 1) !== code) return -1;
      let n = 2;
      while (cx.char(pos + n) === code) n++;
      const back = pos > cx.offset ? cx.slice(Math.max(cx.offset, pos - 2), pos) : '';
      const second = back.length === 2 && back.charCodeAt(0) === code && back.charCodeAt(1) === code;
      if (n !== 2 && (n !== 4 || second)) return pos + n;
      const open = !second && n === 4 ? false : /\S/.test(cx.slice(pos + 2, pos + 3));
      const close = !second && /\S/.test(back.slice(-1));
      return cx.addDelimiter(type, pos, pos + 2, open, close);
    },
  };
}

const TAG = /^<(\/?)(span|font|mark|u)((?:\s[^<>]*)?)>/i;
const tagTypes = Object.fromEntries(['span', 'font', 'mark', 'u'].map((tag) => [tag, { resolve: 'Tagged', mark: 'TagMark' }]));

const Marks = {
  defineNodes: ['Highlight', 'HighlightMark', 'Tagged', 'TagMark'],
  parseInline: [
    pair('Highlight', { after: 'Emphasis' }, 61, { resolve: 'Highlight', mark: 'HighlightMark' }),
    pair('Strikethrough', {}, 126, { resolve: 'Strikethrough', mark: 'StrikethroughMark' }),
    {
      name: 'Tagged',
      before: 'HTMLTag',
      parse(cx, next, pos) {
        if (next !== 60) return -1;
        const m = TAG.exec(cx.slice(pos, Math.min(cx.end, pos + 200)));
        return m ? cx.addDelimiter(tagTypes[m[2].toLowerCase()], pos, pos + m[0].length, !m[1], !!m[1]) : -1;
      },
    },
  ],
};

/** For markdown(): everything above. */
export const noteSyntax = [WikiLink, WebLink, Marks];
/** The same for a text without an editor. */
export const noteParser = markdownLanguage.parser.configure(noteSyntax);

// ── Reading a mark ──────────────────────────────────────────────────────────

/** A colour as CSS takes it, and nothing else. */
const CSS_COLOUR = '#[0-9a-f]{3,8}|[a-z]{3,20}|(?:rgb|hsl)a?\\([\\d.,%\\s/]{1,40}\\)';
const LETTERS = new RegExp(`^<(?:span\\s+style\\s*=\\s*"\\s*color\\s*:|font\\s+color\\s*=\\s*")\\s*(${CSS_COLOUR})\\s*;?\\s*"\\s*>$`, 'i');
const BEHIND = new RegExp(`^<mark(?:\\s+style\\s*=\\s*"\\s*background(?:-color)?\\s*:\\s*(${CSS_COLOUR})\\s*;?\\s*"|\\s+class\\s*=\\s*"hltr-([a-z]+)")?\\s*>$`, 'i');
const named = (name) => COLOURS.find((c) => c.name === name);

/** What a tag gives the words after it: `['color' | 'hl' | 'u', value]`, or null. */
function tagSays(text) {
  if (/^<u\s*>$/i.test(text)) return ['u', true];
  let m = LETTERS.exec(text);
  if (m) {
    const css = m[1].toLowerCase();
    return ['color', COLOURS.find((c) => c.hex === css)?.name || css];
  }
  m = BEHIND.exec(text);
  return m && ['hl', m[1]?.toLowerCase() || named(m[2]?.toLowerCase())?.name || 'yellow'];
}

const KINDS = { StrongEmphasis: 'b', Emphasis: 'i', Strikethrough: 's', InlineCode: 'code' };

/**
 * The formatting a node of the tree stands for: `{ k, v, from, to }`. `k` is b, i, s, u, code,
 * hl or color, `v` its colour (a name of COLOURS or CSS) or true, `from` and `to` are the
 * words between its marks. Null: it is none, or a tag that says something else.
 */
export function formatOf(node, slice) {
  if (KINDS[node.name] || node.name === 'Highlight' || node.name === 'Tagged') {
    const first = node.firstChild;
    const last = node.lastChild;
    if (!first || first.from === last.from) return null;
    const words = { from: first.to, to: last.from };
    if (KINDS[node.name]) return { k: KINDS[node.name], v: true, ...words };
    if (node.name === 'Tagged') {
      const says = tagSays(slice(first.from, first.to));
      return says && { k: says[0], v: says[1], ...words };
    }
    const sign = SIGN.exec(slice(words.from, Math.min(words.to, words.from + 2)))?.[0];
    // Only the sign between them: then it is what is highlighted.
    if (!sign || words.from + sign.length >= words.to) return { k: 'hl', v: 'yellow', ...words };
    return { k: 'hl', v: COLOURS.find((c) => c.sign === sign).name, from: words.from + sign.length, to: words.to };
  }
  return null;
}

/** The marks before and after words. Yellow is what a highlight without a colour is. */
export function marksFor(k, v) {
  if (k === 'hl') {
    if (v === 'yellow') return ['==', '=='];
    return named(v) ? [`==${named(v).sign}`, '=='] : [`<mark style="background:${v}">`, '</mark>'];
  }
  if (k === 'color') return [`<span style="color:${named(v)?.hex || v}">`, '</span>'];
  if (k === 'u') return ['<u>', '</u>'];
  const mark = { b: '**', i: '*', s: '~~' }[k];
  return [mark, mark];
}

/** How a colour is drawn: `{ class, style }`. */
export function lookOf(k, v) {
  if (k === 'u') return { class: 'lv-u' };
  const base = k === 'hl' ? 'lv-hl' : 'lv-c';
  if (named(v)) return { class: `${base} ${base}-${v}` };
  // One of another app: brought closer to the letters of the theme, so it can be read on both.
  return { class: base, style: k === 'hl' ? `background:color-mix(in srgb, ${v} 40%, transparent)` : `color:color-mix(in srgb, ${v} 70%, var(--foreground))` };
}
