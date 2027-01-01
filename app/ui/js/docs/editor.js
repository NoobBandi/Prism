// The note editor of the Documents page (GPL-3.0-only): Markdown that looks
// formatted while it is written. live.js draws the text, table.js the tables;
// here is what the page talks to: createDocEditor().
//
// - The text is LF only; the caller turns CRLF into it and back.
// - A tab that is put away is a snapshot (text, selection, undo history, place
//   on the page). A snapshot can come back in another editor than it was
//   taken in, so everything a state needs from its editor is read from the
//   docHost facet, which restore() points at the new one.
// - Text and settings from outside wait while a word is being composed.

import {
  Annotation, ChangeSet, Compartment, EditorState, EditorView, Transaction, autocompletion, completionKeymap, completionStatus,
  defaultKeymap, drawSelection, highlightSpecialChars, history, historyKeymap, indentUnit, indentWithTab, keymap, markdown, markdownLanguage, redo,
  startCompletion, undo,
} from '../../vendor/codemirror/codemirror.js';
import { t } from '../i18n.js';
import { icon } from '../icons.js';
import { setHtml } from '../util.js';
import { difference } from './difference.js';
import { asText, byForm, front, frontEnd, underFront } from './front.js';
import { choosePictures, dropAt, intake, showDrop } from './intake.js';
import { isComposing, livePreview, onPicture, openLink } from './live.js';
import { headingsOf, lineOfPart, nameFor, newName, partsOf } from './parts.js';
import { headingWatch } from './renamed.js';
import { noteSyntax } from './syntax.js';
import { glowing, light, unlight } from './glow.js';
import { over, passageAt, placeIn, under } from './passage.js';
import { docHost, drawnTables, inTable, insertTable, pickSize, rebuild } from './table.js';

const fromOutside = Annotation.define(); // not the user's edit
const hostSlot = new Compartment();
const lockSlot = new Compartment();
const fetched = new Map(); // pictures from the web that were asked for: address → data
const lock = (on) => [EditorState.readOnly.of(on), EditorView.editable.of(!on)];

/** CodeMirror's own words. Another object makes it draw everything anew, which
 *  closes an open cell, so it stays the same one until the language changes. */
let said = {};
function phrases() {
  const now = { Completions: t('de.list'), 'Control character': t('de.control') };
  if (now.Completions !== said.Completions) said = now;
  return said;
}

// ── The notes a link can lead to ────────────────────────────────────────────

const fold = (s) => s.normalize('NFC').toLowerCase();
const withoutEnding = (path) => path.replace(/\.(md|markdown)$/i, '');
const folderOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** Names → does such a note exist? A note answers to its title, its aliases and its path (or the end of it). */
function indexNotes(notes) {
  const names = new Set();
  const titles = new Map(); // title → how many notes have it
  const list = notes.map(({ path, title, aliases = [] }) => ({ path, title, key: fold(title), aliases: aliases.map((text) => ({ text, key: fold(text) })) }));
  for (const { path, key, aliases } of list) {
    names.add(fold(path)).add(fold(withoutEnding(path))).add(key);
    for (const alias of aliases) names.add(alias.key);
    titles.set(key, (titles.get(key) || 0) + 1);
  }
  // Of two notes with the same title, a link has to say which: by its path.
  for (const note of list) {
    const alone = titles.get(note.key) === 1;
    note.target = alone ? note.title : withoutEnding(note.path);
    note.folder = alone ? undefined : folderOf(note.path) || '/';
  }
  const seen = new Map();
  const has = (name) => {
    const key = fold(name);
    if (names.has(key)) return true;
    if (!key.includes('/')) return false;
    if (!seen.has(key)) seen.set(key, list.some(({ path }) => fold(withoutEnding(path)).endsWith(`/${withoutEnding(key)}`)));
    return seen.get(key);
  };
  return { list, has };
}

// ── Its parts ───────────────────────────────────────────────────────────────

const clampLine = (n, doc) => Math.min(Math.max(1, n), doc.lines);

// ── What is offered while typing ────────────────────────────────────────────

/** Where the `#Part` starts in what stands after `[[`; -1: it has none. A full-width ＃ counts after the name of a note. */
function partStart(text, index) {
  const at = text.indexOf('#');
  if (at >= 0) return at;
  const wide = text.indexOf('＃');
  return wide >= 0 && index.has(text.slice(0, wide).trim()) ? wide : -1;
}

/** After `[[`: the notes whose title or alias has the typed words, and a new one of that name. */
function noteList(cx) {
  if (cx.view?.composing) return null;
  const typed = cx.matchBefore(/\[\[[^\[\]\n|#]*/);
  if (!typed) return null;
  const index = cx.state.facet(docHost).index();
  if (partStart(typed.text.slice(2), index) >= 0) return null;
  const words = typed.text.slice(2).trim();
  const key = fold(words);
  const apply = (link) => (view, _option, from, to) => {
    const end = view.state.sliceDoc(to, to + 2) === ']]' ? to + 2 : to;
    view.dispatch({
      changes: { from, to: end, insert: `${link}]]` },
      selection: { anchor: from + link.length + 2 },
      effects: rebuild.of(null),
      userEvent: 'input.complete',
    });
  };
  const options = [];
  for (const { title, key: name, aliases, target, folder } of index.list) {
    if (name.includes(key)) options.push({ label: title, detail: folder, apply: apply(target) });
    else {
      const alias = aliases.find((a) => a.key.includes(key));
      if (alias) options.push({ label: alias.text, detail: title, apply: apply(`${target}|${alias.text}`) });
    }
  }
  if (words && !index.has(words)) options.push({ label: t('de.create', { name: words }), apply: apply(words) });
  return { from: typed.from + 2, filter: false, options };
}

/** The change that names a block of `lines`, which is `doc` or was it a moment ago; null: the block is not there any more. */
function nameAt(doc, block, lines, id) {
  const { line, insert } = nameFor(block, id);
  if (line > doc.lines || doc.line(line).text !== lines[line - 1]) return null;
  return { from: doc.line(line).to, insert };
}

/** After `[[Note#`: its headings; after `[[Note#^`: its blocks. One without a name gets one when it is picked. */
async function partList(cx) {
  if (cx.view?.composing) return null;
  const typed = cx.matchBefore(/\[\[[^\[\]\n|]+/);
  if (!typed) return null;
  const host = cx.state.facet(docHost);
  const written = typed.text.slice(2);
  const at = partStart(written, host.index());
  const name = written.slice(0, at).trim();
  if (at < 0 || (name && !host.index().has(name))) return null;
  const lines = await host.lines(name);
  if (!lines) return null;
  const parts = partsOf(lines);
  const { headings } = parts;
  // The paragraph the link is written in is not one to lead to.
  const here = !name && host.isMain(cx.view) ? cx.state.doc.lineAt(cx.pos).number : 0;
  const blocks = parts.blocks.filter((b) => here < b.from || here > b.to);
  const apply = (link, unnamed) => (view, _option, from, to) => {
    const closed = view.state.sliceDoc(to, to + 2) === ']]';
    const id = unnamed && newName(lines);
    const part = id ? `^${id}` : link;
    const changes = [{ from, to, insert: `#${part}` }];
    // In this note both are one step for ⌘Z.
    const own = id && !name && host.isMain(view) && nameAt(view.state.doc, unnamed, lines, id);
    if (own) changes.push(own);
    view.dispatch({
      changes,
      selection: { anchor: from + 1 + part.length + (closed ? 2 : 0) + (own && own.from < from ? own.insert.length : 0) },
      effects: rebuild.of(null),
      userEvent: 'input.complete',
    });
    if (id && !own) host.nameBlock(name, unnamed, lines, id);
  };
  const offered = (from, text) => {
    const words = text.slice(1).split('#').pop().trim();
    const key = fold(words.replace(/^\^/, ''));
    const options = words.startsWith('^')
      ? blocks.filter((b) => fold(b.text).includes(key) || fold(b.id).includes(key)).map((b) => ({ label: b.text, detail: b.link || undefined, apply: apply(b.link, b.id ? null : b) }))
      : headings.filter((h) => fold(h.text).includes(key)).map((h) => ({ label: h.text, detail: h.under || undefined, depth: key ? 0 : h.depth, apply: apply(h.link) }));
    return {
      from,
      filter: false,
      options,
      update(_now, start, end, { state }) {
        const now = state.sliceDoc(start, end);
        return /^[#＃][^\[\]\n|]*$/.test(now) ? offered(start, now) : null;
      },
    };
  };
  return offered(typed.from + 2 + at, written.slice(at));
}

/** "#" while the list of notes is open takes the note that is picked there, and goes on to its headings. */
const acceptPicked = completionKeymap.find((k) => k.key === 'Enter').run;
const onToHeadings = EditorView.inputHandler.of((view, from, to, text) => {
  if (!/^[#＃]$/.test(text) || from !== to || view.composing || completionStatus(view.state) !== 'active') return false;
  const { state } = view;
  const name = /\[\[([^\[\]\n|#＃]+)$/.exec(state.sliceDoc(state.doc.lineAt(from).from, from))?.[1];
  if (!name || state.facet(docHost).index().has(name.trim()) || !acceptPicked(view)) return false;
  // Now `Note]]` or `Note|alias]]` stands there.
  const start = from - name.length;
  const link = view.state.sliceDoc(start, view.state.selection.main.head - 2);
  const at = start + link.split('|')[0].length;
  view.dispatch({ changes: { from: at, insert: '#' }, selection: { anchor: at + 1 }, userEvent: 'input.type' });
  startCompletion(view);
  return true;
});

// "/" at the start of a line: what can be put here.
const BLOCKS = [
  ['de.b.table', insertTable, 'table'],
  ['de.k.h1', '# ', 'H1'],
  ['de.k.h2', '## ', 'H2'],
  ['de.k.h3', '### ', 'H3'],
  ['de.k.ul', '- ', 'list'],
  ['de.k.ol', '1. ', 'list-numbered'],
  ['de.k.todo', '- [ ] ', 'check-square'],
  ['de.k.quote', '> ', 'quote'],
  ['de.k.callout', '> [!tip] ', 'bulb'],
  ['de.k.code', '```\n‸\n```', 'code'], // the caret goes to ‸
  ['de.b.picture', choosePictures, 'image'],
  ['de.b.link', (view) => openLink(view, view.state.selection.main.head, view.state.selection.main.head), 'link'],
  ['de.b.rule', '---\n', 'rule'],
];
function blockList(cx) {
  if (cx.view?.composing) return null;
  const typed = cx.matchBefore(/^\/[^\s\/]*/);
  if (!typed) return null;
  const key = fold(typed.text.slice(1));
  const options = BLOCKS.map(([name, insert, ico]) => ({
    label: t(name),
    ico,
    apply(view, _option, from, to) {
      const text = typeof insert === 'string' ? insert : '';
      const caret = text.includes('‸') ? text.indexOf('‸') : text.length;
      view.dispatch({ changes: { from, to, insert: text.replace('‸', '') }, selection: { anchor: from + caret }, userEvent: 'input.complete' });
      if (!text) insert(view);
    },
  }));
  return { from: typed.from, filter: false, options: options.filter((o) => fold(o.label).includes(key)) };
}

// ── The state of a note, and of a cell in it ────────────────────────────────

const markdownText = (addKeymap) => markdown({ base: markdownLanguage, extensions: noteSyntax, addKeymap, completeHTMLTags: false });
/** Before what is offered: the picture of what "/" can put here, the place of a deeper heading. */
const optionIcon = {
  position: 20,
  render({ ico, depth }) {
    if (depth) {
      const el = document.createElement('span');
      el.className = 'de-in';
      el.style.width = `${depth * 14}px`;
      return el;
    }
    if (!ico) return null;
    const el = document.createElement('span');
    el.className = 'de-ico';
    if (/^H\d$/.test(ico)) el.append(Object.assign(document.createElement('b'), { textContent: ico }));
    else setHtml(el, icon(ico, 16));
    return el;
  },
};
const offer = (...sources) => [
  autocompletion({ override: sources, icons: false, addToOptions: [optionIcon], activateOnTypingDelay: 40, tooltipClass: () => 'de-list' }),
  keymap.of(completionKeymap),
  onToHeadings,
];
/** No spell checking or automatic capitals: they rewrite Markdown and names. */
const field = (label) => EditorView.contentAttributes.of(() => ({ spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off', 'aria-label': t(label) }));
const saveKey = keymap.of([{
  key: 'Mod-s',
  preventDefault: true,
  stopPropagation: true,
  run(view) {
    view.state.facet(docHost).save();
    return true;
  },
}]);

const askKey = keymap.of([{
  key: 'Mod-j',
  preventDefault: true,
  stopPropagation: true,
  run(view) {
    view.state.facet(docHost).ask();
    return true;
  },
}]);
/** `inCell`: in a cell of a table. */
const picking = (inCell) => EditorView.updateListener.of((u) => {
  if (u.selectionSet && u.view.hasFocus) u.state.facet(docHost).selected(inCell);
});

const cellSetup = (host) => [docHost.of(host), askKey, picking(true), markdownText(false), offer(noteList, partList), drawSelection(), field('de.cell'), livePreview({ inCell: true }), intake, saveKey];

const setup = [
  highlightSpecialChars(),
  history(),
  drawSelection(),
  EditorView.lineWrapping,
  indentUnit.of('    '),
  EditorState.allowMultipleSelections.of(true),
  markdownText(true),
  livePreview(),
  intake,
  offer(noteList, partList, blockList),
  saveKey,
  askKey,
  glowing,
  picking(false),
  keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
  EditorView.editorAttributes.of({ class: 'de-editor' }),
  field('de.body'),
  EditorView.updateListener.of((u) => u.state.facet(docHost).updated(u)),
];

// ── Text that changed outside ───────────────────────────────────────────────

const linesOf = (text) => text.match(/[^\n]*\n|[^\n]+/g) || [];

/**
 * What has to change in `old` to make it `next`, as editor changes. Lines that
 * are in both stay untouched, also between two changes, so a caret there does
 * not move. (Lines that occur once in both texts are the fixed points.)
 */
export function changesBetween(old, next) {
  const a = linesOf(old);
  const b = linesOf(next);
  const starts = [0];
  for (const line of a) starts.push(starts[starts.length - 1] + line.length);
  const changes = [];
  const replace = (from, before, after) => {
    const d = difference(before, after);
    if (d.from !== d.to || d.insert) changes.push({ from: from + d.from, to: from + d.to, insert: d.insert });
  };

  // Lines a0–a1 become b0–b1.
  const compare = (a0, a1, b0, b1) => {
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
      a0++;
      b0++;
    }
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
      a1--;
      b1--;
    }
    if (a0 === a1 && b0 === b1) return;
    const fixed = a0 < a1 && b0 < b1 ? commonLines(a, a0, a1, b, b0, b1) : [];
    if (fixed.length) {
      for (const [i, j] of fixed) {
        compare(a0, i, b0, j);
        [a0, b0] = [i + 1, j + 1];
      }
      compare(a0, a1, b0, b1);
    } else if (a1 - a0 === b1 - b0) {
      for (let i = 0; i < a1 - a0; i++) replace(starts[a0 + i], a[a0 + i], b[b0 + i]);
    } else replace(starts[a0], a.slice(a0, a1).join(''), b.slice(b0, b1).join(''));
  };
  compare(0, a.length, 0, b.length);
  return changes;
}

/** Pairs `[i, j]` of lines that occur exactly once on both sides, in the same order on both. */
function commonLines(a, a0, a1, b, b0, b1) {
  const once = (lines, from, to) => {
    const at = new Map();
    for (let i = from; i < to; i++) at.set(lines[i], at.has(lines[i]) ? -1 : i);
    return at;
  };
  const inB = once(b, b0, b1);
  const pairs = [...once(a, a0, a1)].filter(([line, i]) => i >= 0 && (inB.get(line) ?? -1) >= 0).map(([line, i]) => [i, inB.get(line)]);
  // The longest run that also rises in b: `ends[k]` is the last pair of the best run of length k + 1.
  const ends = [];
  for (const pair of pairs) {
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid].pair[1] < pair[1]) lo = mid + 1;
      else hi = mid;
    }
    ends[lo] = { pair, before: ends[lo - 1] };
  }
  const run = [];
  for (let end = ends[ends.length - 1]; end; end = end.before) run.unshift(end.pair);
  return run;
}

// ── The place on the page ───────────────────────────────────────────────────

/** What scrolls the text: the editor grows with it, so mostly something around it. */
function scrollerOf(view) {
  for (let el = view.scrollDOM; el; el = el.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return document.scrollingElement;
}

/** The line at the top edge and how far it is scrolled past; above the text, only the distance. */
function placeOf(view) {
  const scroller = scrollerOf(view);
  const { scrollTop } = scroller;
  const past = scroller.getBoundingClientRect().top - view.documentTop;
  if (past <= 0) return { scrollTop };
  const line = view.lineBlockAtHeight(past);
  return { scrollTop, pos: line.from, past: past - line.top };
}

function goTo(view, { scrollTop, pos, past }) {
  const scroller = scrollerOf(view);
  if (pos === undefined) {
    scroller.scrollTop = scrollTop;
    return;
  }
  // Lines that were not on screen yet have a guessed height. Each round
  // measures what is there now and gets closer; it takes two or three.
  for (let i = 0; i < 8; i++) {
    view.requestMeasure();
    const line = view.lineBlockAt(Math.min(pos, view.state.doc.length));
    const off = view.documentTop + line.top + past - scroller.getBoundingClientRect().top;
    if (Math.abs(off) < 1) break;
    scroller.scrollTop += off;
    view.coordsAtPos(line.from); // measures at once instead of on the next frame
  }
}

// ── The editor ──────────────────────────────────────────────────────────────

/**
 * An editor for one note in `parent`.
 *
 * - `notes()` gives `[{ path, title, aliases }]`: what `[[` offers and which
 *   links lead somewhere. It is read once; call `refresh()` after it changed.
 * - `onChange()` is called for the user's edits.
 * - `onFollow(target, { newTab })`: a link was clicked; `target` is what it says
 *   before a `|`, with its `#Part`.
 * - `onOpen(address, { newTab })`: the same for a web page, or what a
 *   `[words](address)` leads to.
 * - `onHover(link, e)`: the pointer came over a link, `{ target }` or `{ address }` as above.
 * - `readNote(name)` gives the text of the note a link of that name means, for
 *   the headings `[[Name#` offers.
 * - `onNameBlock(name, { line, insert, was })`: a link to a block of that note was
 *   written which had no name: `insert` goes to the end of that line, which said `was`.
 * - `onHeading({ was, now, i, j })`: a heading got other words, see renamed.js.
 * - `resolveImage(src)` gives an address to show an image from, or null.
 *   Without it images stay source.
 * - `loadImage(src)` does the same for one from the web, when its place was clicked.
 * - `onPictures(items)`: pictures were pasted or dropped, `[{ file } | { path }]`;
 *   it keeps them and gives what to write between `![[` and `]]` for each.
 * - `onPick()`: other words are selected, see passage(); `onEdit(changes)`: the text changed, also from outside.
 * - `onAsk()`: ⌘J, to ask an AI about them.
 * - `onMenu(e, items)`: the menu of what was right-clicked, as openMenuAtPoint() takes it.
 */
export function createDocEditor({ parent, text = '', readOnly = false, notes = () => [], onChange, onFollow, onOpen, onHover, readNote, onNameBlock, onHeading, onSave, onFront, resolveImage, loadImage, onPictures, onMenu, onPick, onEdit, onAsk }) {
  let index = null;
  const pictures = new Map(); // src → see pictureEl()
  const coming = new Set(); // pictures on their way into the note

  const host = {
    index: () => (index ??= indexNotes(notes())),
    known(target) {
      const name = target.split('#')[0].trim();
      return !name || host.index().has(name); // [[#Part]] is this note
    },
    follow: ({ target, address }, how) => (address ? onOpen?.(address, how) : onFollow?.(target, how)),
    hover: onHover,
    menu: onMenu,
    onPicture,
    /** The lines of the note of that name; without a name, of this one. */
    async lines(name) {
      const text = name ? await Promise.resolve(readNote?.(name)).catch(() => null) : view.state.doc.toString();
      return text == null ? null : text.split('\n');
    },
    isMain: (v) => v === view,
    /** Gives a block its name, in this note or in the one of that name. */
    nameBlock(name, block, lines, id) {
      if (name) {
        onNameBlock?.(name, { ...nameFor(block, id), was: lines[block.to - 1] });
        return;
      }
      const change = nameAt(view.state.doc, block, lines, id);
      if (change) view.dispatch({ changes: change, userEvent: 'input.complete' });
    },
    save: () => onSave?.(),
    /** Words were selected by hand, in the text or in a cell. A cell closes when the focus leaves, so they are kept. */
    selected(inCell) {
      touched = true;
      inOpenCell = inCell ? openCell()?.passage() || null : null;
      onPick?.();
    },
    ask: () => onAsk?.(),
    cell: () => cellSetup(host),
    /** Has the pictures kept, then calls `write(names)` when no word is being composed. */
    async takeIn(items, there, write) {
      const work = (async () => {
        const names = (await Promise.resolve(onPictures?.(items)).catch(() => null)) || [];
        while (there() && busy()) await new Promise((done) => setTimeout(done, 40));
        if (there()) write(names);
      })();
      coming.add(work);
      await work.finally(() => coming.delete(work));
    },
    picture: resolveImage && ((src) => {
      if (!pictures.has(src) && loadImage && /^https?:/i.test(src)) askFirst(src);
      if (!pictures.has(src)) {
        const picture = { url: undefined };
        picture.ready = Promise.resolve().then(() => resolveImage(src)).catch(() => null).then((url) => {
          picture.url = url || null;
        });
        pictures.set(src, picture);
      }
      return pictures.get(src);
    }),
    updated,
  };
  /** A picture from the web: it is loaded when its place is clicked, once for the time Prism runs. */
  function askFirst(src) {
    const be = (picture) => {
      pictures.set(src, picture);
      api.refresh();
    };
    const load = async () => {
      be({ web: 'loading' });
      const url = await Promise.resolve(loadImage(src)).catch(() => null);
      if (url) fetched.set(src, url);
      if (fetched.size > 60) fetched.delete(fetched.keys().next().value);
      if (view.dom.isConnected) be(url ? { url } : { web: 'failed', load });
    };
    pictures.set(src, fetched.has(src) ? { url: fetched.get(src) } : { web: 'ask', load });
  }
  const provide = () => [docHost.of(host), EditorState.phrases.of(phrases())];

  const view = new EditorView({
    parent,
    state: underFront(EditorState.create({ doc: text, extensions: [setup, hostSlot.of(provide()), lockSlot.of(lock(readOnly))] })),
  });

  // ── Waiting for a composition ──
  const waiting = { text: null, refresh: false, readOnly: null };
  let timer = 0;
  let composedAt = -Infinity;
  // While a word is composed: the texts the page may know (from before the word,
  // and as text() gave them since), each with what was typed after it. A change
  // from outside is worked out against the one it is closest to, so the word
  // stays, and is not doubled when a half-written one was saved and comes back.
  let given = [];

  let touched = false; // the caret was put somewhere
  let inOpenCell = null; // see host.selected()
  let freshFor = 0;
  /** The cell at `pos` was written by an AI. */
  function freshCell(pos) {
    for (const table of drawnTables(view)) {
      table.read()?.rows.forEach((row, r) => row.cells.forEach((cell, c) => {
        const td = cell.from <= pos && pos <= cell.to && table.td(r, c);
        if (!td) return;
        td.classList.add('is-fresh');
        td.addEventListener('animationend', () => td.classList.remove('is-fresh'), { once: true });
      }));
    }
  }
  const openCell = () => drawnTables(view).find((table) => table.at);
  const composing = () => {
    const cell = openCell();
    return isComposing(view) || (!!cell && isComposing(cell.at.view));
  };
  // Its last changes arrive a moment after a composition says it is over.
  const busy = () => composing() || performance.now() - composedAt < 60;

  const heads = headingWatch((h) => queueMicrotask(() => onHeading?.(h)));

  function updated(u) {
    if (u.docChanged) {
      // What came from outside is no writing: the links to it are somebody else's.
      if (u.transactions.some((tr) => tr.annotation(fromOutside))) heads.forget();
      else heads.changed(u);
    }
    if (!composing()) heads.settle(u.state, !u.view.hasFocus && u.focusChanged);
    if (u.state.field(front) !== u.startState.field(front)) onFront?.();
    if (!u.docChanged) return;
    if (inOpenCell) inOpenCell = { ...inOpenCell, from: u.changes.mapPos(inOpenCell.from, 1), to: u.changes.mapPos(inOpenCell.to, -1) };
    onEdit?.(u.changes);
    if (!busy() && waiting.text === null) given = [];
    if (given.length) given = given.map(({ doc, typed }) => ({ doc, typed: typed.compose(u.changes) }));
    else if (composing()) given = [{ doc: u.startState.doc, typed: u.changes }];
    if (u.transactions.some((tr) => tr.docChanged && !tr.annotation(fromOutside))) onChange?.();
  }
  const composeStart = () => {
    if (waiting.text === null && !composing()) given = []; // WebKit says "start" again within one word
  };
  const composeEnd = () => {
    composedAt = performance.now();
  };
  // On the way down: a table keeps the events of its cells to itself.
  view.dom.addEventListener('compositionstart', composeStart, true);
  view.dom.addEventListener('compositionend', composeEnd, true);

  /** Also while something older is still waiting: what comes later must win. */
  const mustWait = () => busy() || timer !== 0;
  function later() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (busy()) {
        later();
        return;
      }
      const { text: next, refresh, readOnly: on } = waiting;
      forget();
      if (next !== null) {
        const versions = given;
        given = [];
        replaceText(next, versions);
        // The word just composed is in the note but not in the text from outside.
        if (view.state.doc.toString() !== next) onChange?.();
      }
      if (refresh) redraw();
      if (on !== null) setLock(on);
    }, composing() ? 120 : 40);
  }
  function forget() {
    clearTimeout(timer);
    timer = 0;
    Object.assign(waiting, { text: null, refresh: false, readOnly: null });
  }

  /** The transaction that makes the text `next`, keeping what was typed since the closest of `versions`. */
  function outsideEdit(state, next, versions = []) {
    const nothing = ChangeSet.empty(state.doc.length);
    const [closest] = (versions.length ? versions : [{ doc: state.doc, typed: nothing }]).map(({ doc, typed }) => {
      const parts = changesBetween(doc.toString(), next);
      const size = parts.reduce((sum, { from, to, insert }) => sum + to - from + insert.length, 0);
      return { size, changes: ChangeSet.of(parts, doc.length).map(typed) };
    }).sort((a, b) => a.size - b.size);
    return { changes: closest.changes, annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)] };
  }
  function replaceText(next, versions) {
    const edit = outsideEdit(view.state, next, versions);
    if (edit.changes.empty) return;
    const table = openCell();
    const shape = table && [table.rows, table.cols].join();
    view.dispatch(edit);
    // Rows came or went: the open cell may be another one now.
    if (table?.at && [table.rows, table.cols].join() !== shape) table.close(view.dom.contains(document.activeElement));
  }

  function redraw() {
    index = null;
    for (const [src, picture] of pictures) if (picture.url === null) pictures.delete(src); // it may exist now
    view.dispatch({ effects: [hostSlot.reconfigure(provide()), rebuild.of(null)] });
    for (const table of drawnTables(view)) table.redraw();
    openCell()?.at.view.dispatch({ effects: rebuild.of(null) });
  }

  function setLock(on) {
    if (view.state.readOnly === on) return;
    if (on) openCell()?.close(false);
    view.dispatch({ effects: lockSlot.reconfigure(lock(on)) });
  }

  const api = {
    view,
    /** The note as it is written, with LF. */
    text() {
      const { doc } = view.state;
      if (given.length) given.push({ doc, typed: ChangeSet.empty(doc.length) });
      return doc.toString();
    },
    /** The note changed outside: only what differs is replaced. Waits for a composition to end. */
    setText(next) {
      if (mustWait()) {
        waiting.text = next;
        later();
      } else replaceText(next);
    },
    /** Everything to bring a tab back later. Take it while the editor is still on screen. */
    snapshot() {
      const place = placeOf(view);
      const { state } = view;
      return { state: waiting.text === null ? state : state.update(outsideEdit(state, waiting.text, given)).state, place };
    },
    restore({ state, place }) {
      forget();
      given = [];
      heads.forget();
      view.setState(state.update({ effects: [hostSlot.reconfigure(provide()), unlight('asked'), unlight('fresh'), unlight('edit'), unlight('edit-on')] }).state);
      goTo(view, place);
    },
    /** Puts changes worked out for `text` in; false: it says something else now, or a word is being composed. */
    change(text, changes) {
      if (busy() || view.state.readOnly || view.state.doc.toString() !== text) return false;
      view.dispatch({ changes, userEvent: 'input.links' });
      return true;
    },
    /** The caret goes elsewhere: a heading it stands in has its words now. */
    settle: () => heads.settle(view.state, true),
    setReadOnly(on) {
      if (mustWait()) {
        waiting.readOnly = on;
        later();
      } else setLock(on);
    },
    /** The front matter as front.js reads it, and how it is changed: with what its functions give. */
    front: () => view.state.field(front),
    changeFront(changes) {
      if (!view.state.readOnly) view.dispatch({ changes, annotations: byForm.of(true), userEvent: 'input.props' });
    },
    /** The front matter as text in the note, or hidden again. */
    frontAsText(on) {
      view.dispatch({ effects: asText.of(on), ...(on ? { selection: { anchor: 0 }, scrollIntoView: true } : {}) });
      if (on) view.focus();
    },
    /** What an AI is asked about: the selected words `{ from, to, text, cell?, before, after }`, or null. */
    passage() {
      const { state } = view;
      const { doc } = state;
      const cell = inOpenCell && state.sliceDoc(inOpenCell.from, inOpenCell.to) === inOpenCell.text;
      const at = cell ? inOpenCell : passageAt(state);
      if (!at) return null;
      const { from, to } = at;
      return { from, to, text: state.sliceDoc(from, to), cell, before: state.sliceDoc(Math.max(0, from - 1200), from), after: state.sliceDoc(to, Math.min(doc.length, to + 1200)) };
    },
    /** Do its words still stand in the note? */
    holds: (passage) => placeIn(view.state.doc.toString(), passage) >= 0,
    /** Writes `text` in the place of a passage ('over'), under it ('under'), or under the block of the caret ('caret'). */
    put(passage, text, how) {
      if (view.state.readOnly) return false;
      const from = how === 'caret' ? -1 : placeIn(view.state.doc.toString(), passage);
      if (how === 'over' && from < 0) return false;
      const to = from < 0 ? (how === 'caret' && touched ? view.state.selection.main.head : view.state.doc.length) : from + passage.text.length;
      const { selection, ...spec } = how === 'over' ? over({ from, to }, passage.cell ? inTable(text.trim()) : text) : under(view.state, { to }, text);
      openCell()?.close(false);
      view.dispatch({ ...spec, ...(how === 'over' && passage.cell ? {} : { selection }), userEvent: 'input.ai' });
      const at = spec.changes.from;
      if (how === 'over' && passage.cell) freshCell(at);
      else {
        view.dispatch({ effects: light('fresh', at, at + spec.changes.insert.length) });
        clearTimeout(freshFor);
        freshFor = setTimeout(() => view.dispatch({ effects: unlight('fresh') }), 1600);
      }
      view.focus();
      return true;
    },
    /** Where the text begins, after its properties. */
    start: () => frontEnd(view.state),
    /** Makes changes `{ at, from, to }` in one step; the words have to stand there. */
    change(list) {
      if (view.state.readOnly || !list.length || list.some(({ at, from }) => view.state.sliceDoc(at, at + from.length) !== from)) return false;
      openCell()?.close(false);
      const changes = view.state.changes(list.map(({ at, from, to }) => ({ from: at, to: at + from.length, insert: to })));
      view.dispatch({ changes, userEvent: 'input.ai' });
      view.dispatch({ effects: list.filter((x) => x.to).map(({ at, to }) => light('fresh', changes.mapPos(at, -1), changes.mapPos(at, -1) + to.length)) });
      clearTimeout(freshFor);
      freshFor = setTimeout(() => view.dispatch({ effects: unlight('fresh') }), 1600);
      return true;
    },
    /** Marks the words of changes that are proposed, `{ at, from, id }`; `on`: the id of the one that is looked at. */
    propose(list, on = 0) {
      const marks = (kind, some) => some.map(({ at, from, id }) => light(kind, at, at + from.length, id));
      view.dispatch({ effects: [unlight('edit'), unlight('edit-on'), ...marks('edit', list), ...marks('edit-on', list.filter((x) => x.id === on))] });
    },
    /** Brings a place of the text into sight. */
    reveal(at) {
      view.dispatch({ effects: EditorView.scrollIntoView(Math.min(at, view.state.doc.length), { y: 'nearest', yMargin: 120 }) });
    },
    /** Marks the words an AI is working on; null: none any more. */
    working(passage) {
      const from = passage && !passage.cell ? placeIn(view.state.doc.toString(), passage) : -1;
      view.dispatch({ effects: [unlight('asked'), ...(from < 0 ? [] : [light('asked', from, from + passage.text.length)])] });
    },
    /** As setText(), for an answer that is being written: what is new fades in. */
    grow(next) {
      const { changes } = outsideEdit(view.state, next);
      if (changes.empty) return;
      const parts = [];
      changes.iterChanges((a, b, from, to) => parts.push(light('new', from, to)));
      view.dispatch({ changes, annotations: fromOutside.of(true), effects: [unlight('new', 8), ...parts] });
    },
    known: host.known,
    undo: () => undo(view),
    redo: () => redo(view),
    /** The headings, in the order of the text: { level, text, line }. */
    headings: () => headingsOf(view.state.doc.iterLines()),
    /** The line of a part of the note, see parts.js; 0: there is none. */
    lineOf: (part) => lineOfPart([...view.state.doc.iterLines()], part),
    /** The line that stands `down` pixels under the top of `page`. */
    lineAt(page, down) {
      const y = page.getBoundingClientRect().top + down - view.documentTop;
      return y < 0 ? 0 : view.state.doc.lineAt(view.lineBlockAtHeight(y).from).number;
    },
    /** Scrolls a line to the top. The caret stays where it is. */
    scrollTo(n) {
      const { doc } = view.state;
      view.dispatch({ effects: EditorView.scrollIntoView(doc.line(clampLine(n, doc)).from, { y: 'start', yMargin: 24 }) });
    },
    focus() {
      (openCell()?.at.view || view).focus();
    },
    /** The grid to choose the size of a new table from, under `button`. */
    openTableSize(button) {
      if (!view.state.readOnly) pickSize(view, button);
    },
    /** Files dragged over the page or let go there (the app gets paths, not files); without a point they left it. */
    dragged(x, y) {
      showDrop(view, x, y);
    },
    dropPaths(paths, x, y) {
      dropAt(view, paths.map((path) => ({ path })), x, y);
    },
    /** Resolves when pictures that were just pasted stand in the text. */
    arrived: () => Promise.all(coming),
    /** The list of notes, the files of images or the language changed. */
    refresh() {
      if (mustWait()) {
        waiting.refresh = true;
        later();
      } else redraw();
    },
    destroy() {
      forget();
      document.querySelector('.tb-menu')?.remove();
      showDrop(view);
      view.destroy();
    },
  };
  return api;
}
