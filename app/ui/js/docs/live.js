// Live preview for the note editor (editor.js, GPL-3.0-only): the document
// stays plain Markdown, its formatting is only drawn. The marks (**, [[, ##)
// are hidden until the caret touches what they belong to. A picture stays one:
// a click picks it, its text shows when that is asked for (pictureMenu) or
// while the caret is inside of it.
//
// The rule for input methods (注音, 拼音, かな…): while text is being composed
// nothing is redrawn, what is drawn is only moved along. Redrawing would
// replace the text node the input method is writing into, and the word comes
// out twice or not at all. Everything is drawn again once the word is confirmed.

import {
  Decoration, EditorSelection, EditorState, EditorView, Prec, StateEffect, StateField, ViewPlugin, WidgetType, completionStatus, keymap, startCompletion, syntaxTree,
} from '../../vendor/codemirror/codemirror.js';
import { t } from '../i18n.js';
import { become, lastColour, onSelection, selectionBar, toggleFormat } from './bar.js';
import { PICTURE_FILE, pictureEl, sizeIn, widthChange } from './picture.js';
import { frontEnd, frontMatter } from './front.js';
import { formatOf, lookOf } from './syntax.js';
import { besideTable, docHost, modKey, rebuild, tableEditing } from './table.js';

/** What a `[words](address)` or `<address>` leads to. */
const addressOf = (state, { from, to }) => state.sliceDoc(from, to).replace(/^<(.*)>$/, '$1').replace(/\\([!-/:-@[-`{-~])/g, '$1');

/** The link at `pos`: `{ from, to }` and the `target` of a link to a note (with its `#Part`) or the `address` of another. */
function linkAt(state, pos) {
  let node = syntaxTree(state).resolveInner(pos, 1);
  while (node && !/^(WikiLink|WebLink|Link|Autolink)$/.test(node.name)) node = node.parent;
  if (!node) return null;
  const { name, from, to } = node;
  if (name === 'WikiLink') return { from, to, target: state.sliceDoc(from + 2, to - 2).split('|')[0].trim() };
  if (name === 'WebLink') return { from, to, address: state.sliceDoc(from, to) };
  const url = node.getChild('URL');
  return url && { from, to, address: addressOf(state, url) };
}

// ── What is drawn in place of marks ─────────────────────────────────────────

class Mark extends WidgetType {
  constructor(cls, text = '', svg = '') {
    super();
    Object.assign(this, { cls, text, svg });
  }
  eq(other) {
    return other.cls === this.cls;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = this.cls;
    el.textContent = this.text;
    if (this.svg) el.innerHTML = this.svg;
    return el;
  }
  ignoreEvent() {
    return false;
  }
}
const BULB = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5a4 4 0 0 1 2 7.5v1.500H6V10a4 4 0 0 1 2-7.500zM6.500 13.500h3"/></svg>';
const bullet = new Mark('lv-bullet', '•');
const rule = new Mark('lv-hr');
const calloutIcon = new Mark('lv-co-ic', '', BULB);

class Checkbox extends WidgetType {
  constructor(on) {
    super();
    this.on = on;
  }
  eq(other) {
    return other.on === this.on;
  }
  toDOM(view) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'lv-check';
    box.checked = this.on;
    box.tabIndex = -1;
    box.setAttribute('aria-label', t('de.task'));
    box.onmousedown = (e) => e.preventDefault();
    box.onclick = (e) => {
      e.preventDefault(); // the document decides what is shown
      if (view.state.readOnly) return;
      const line = view.state.doc.lineAt(view.posAtDOM(box));
      const m = /\[([ xX])\]/.exec(line.text);
      if (!m) return;
      const at = line.from + m.index + 1;
      view.dispatch({ changes: { from: at, to: at + 1, insert: m[1] === ' ' ? 'x' : ' ' }, userEvent: 'input.check' });
    };
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

const shownIn = new WeakMap(); // the element of a picture → what it shows

/** Where the picture that was clicked starts, -1: none. The caret stands behind it, so that typing goes on there. */
const pick = StateEffect.define();
const picked = StateField.define({
  create: () => -1,
  update(at, tr) {
    for (const e of tr.effects) if (e.is(pick)) return e.value;
    if (at < 0 || tr.selection) return -1;
    if (!tr.docChanged) return at;
    return tr.isUserEvent('input.resize') ? tr.changes.mapPos(at, -1) : -1;
  },
});

/** The source of the picture at `pos`: `{ from, to }`, or null. */
function pictureAt(state, pos) {
  let node = syntaxTree(state).resolveInner(pos, 1);
  while (node && !/^(Image|WikiEmbed)$/.test(node.name)) node = node.parent;
  return node && { from: node.from, to: node.to };
}
const pickedPicture = (state) => (state.field(picked) < 0 ? null : pictureAt(state, state.field(picked)));

/** Shows the text of a picture, the caret in it. */
function writePicture(view, { to }) {
  const wiki = view.state.sliceDoc(to - 2, to) === ']]';
  view.dispatch({ selection: { anchor: to - (wiki ? 2 : 1) }, scrollIntoView: true });
  view.focus();
}
function removePicture(view, { from, to }) {
  view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: 'delete' });
  view.focus();
}
function resizePicture(view, pos, width) {
  const change = widthChange(view.state.doc, pos, width);
  if (change) view.dispatch({ changes: change, userEvent: 'input.resize' });
}

/** The picture under an event of the text: its element and place. */
function pictureUnder(e, view) {
  const el = !view.state.readOnly && e.target.closest?.('.lv-img');
  const at = el && view.contentDOM.contains(el) && pictureAt(view.state, view.posAtDOM(el));
  return at ? { ...at, el } : null;
}
function pickPicture(view, { from, to }) {
  view.dispatch({ selection: { anchor: to }, effects: pick.of(from) });
  view.focus();
}

/** The menu of the picture `at` in the text of `view`. */
function pictureMenu(view, at, e) {
  pickPicture(view, at);
  const shows = shownIn.get(at.el);
  view.state.facet(docHost).menu?.(e, [
    { id: 'write', icon: 'file-edit', label: t('de.pictureText'), run: () => writePicture(view, at) },
    ...(shows?.size.width ? [{ id: 'own-size', icon: 'image', label: t('de.pictureSize'), run: () => resizePicture(view, at.from, 0) }] : []),
    'sep',
    { id: 'remove', icon: 'trash', label: t('de.pictureDelete'), danger: true, run: () => removePicture(view, at) },
  ]);
}

/** A press on a picture, or a right click. True when it was one; `n`: the picture of that place in the text, for a cell that just opened. */
export function onPicture(view, e, n = -1) {
  const own = e.target.closest?.('button, .lv-grip');
  const menu = e.type === 'contextmenu';
  if (!menu && (own || e.button || e.shiftKey || modKey(e))) return false;
  const at = pictureUnder(n < 0 ? e : { target: view.contentDOM.querySelectorAll('.lv-img')[n] || view.dom }, view);
  if (!at || (menu && !view.state.facet(docHost).menu)) return false;
  if (menu) {
    e.stopPropagation(); // not the menu of the table around it, or of the page, too
    pictureMenu(view, at, e);
    // WebKit selects what is under a right click, and says so a moment later.
    setTimeout(() => view.dom.isConnected && view.state.field(picked) < 0 && pictureAt(view.state, at.from)?.to === at.to && pickPicture(view, at), 30);
  } else if ('missing' in at.el.dataset) writePicture(view, at); // nothing to look at: the name has to be put right
  else pickPicture(view, at);
  return true;
}

const withPicked = (run) => (view) => {
  const at = !view.state.readOnly && pickedPicture(view.state);
  if (at) run(view, at);
  return !!at;
};
const pictures = [
  picked,
  EditorView.editorAttributes.compute([picked], (state) => (state.field(picked) < 0 ? {} : { class: 'de-picked' })),
  Prec.high(keymap.of([
    { key: 'Backspace', run: withPicked(removePicture) },
    { key: 'Delete', run: withPicked(removePicture) },
  ])),
  Prec.high(EditorView.domEventHandlers({
    mousedown: (e, view) => onPicture(view, e),
    contextmenu: (e, view) => onPicture(view, e),
    copy: takePicked,
    cut: takePicked,
  })),
];
function takePicked(e, view) {
  const at = pickedPicture(view.state);
  if (!at || !e.clipboardData) return false;
  e.clipboardData.setData('text/plain', view.state.sliceDoc(at.from, at.to));
  if (e.type === 'cut' && !view.state.readOnly) removePicture(view, at);
  return true;
}

class Picture extends WidgetType {
  constructor(src, size, picture, fixed, on) {
    super();
    Object.assign(this, { src, size, picture, fixed, on });
  }
  eq({ picture, fixed, size, on }) {
    return picture === this.picture && fixed === this.fixed && on === this.on && ['alt', 'width', 'height'].every((k) => size[k] === this.size[k]);
  }
  toDOM(view) {
    const el = pictureEl(this.src, this.size.alt, this.picture, () => view.requestMeasure(), this.size, this.fixed ? null : (width) => resizePicture(view, view.posAtDOM(el), width)); // the line has another height now
    el.classList.toggle('lv-picked', this.on);
    shownIn.set(el, this);
    return el;
  }
  /** Another size, or picked: the picture stays, so nothing flickers. */
  updateDOM(el, view) {
    const img = el.querySelector('img');
    const was = shownIn.get(el);
    if (!img || was?.picture !== this.picture || was.fixed !== this.fixed) return false;
    shownIn.set(el, this);
    el.classList.toggle('lv-picked', this.on);
    img.style.width = this.size.width ? `${this.size.width}px` : '';
    img.style.height = this.size.height ? `${this.size.height}px` : '';
    img.alt = this.size.alt;
    view.requestMeasure();
    return true;
  }
  ignoreEvent(e) {
    return !!e.target.closest?.('button, .lv-grip');
  }
}

// ── Drawing ─────────────────────────────────────────────────────────────────

const conceal = Decoration.replace({});
const styled = (cls) => Decoration.mark({ class: cls });
const lineStyle = (cls) => Decoration.line({ class: cls });
const TEXT = { StrongEmphasis: styled('lv-b'), Emphasis: styled('lv-i'), Strikethrough: styled('lv-s'), InlineCode: styled('lv-code') };
const dim = styled('lv-mark');
const sign = styled('lv-mark lv-sign');
const number = styled('lv-num');
const link = styled('lv-link');
const missingLink = styled('lv-link lv-missing');
const webLink = styled('lv-link lv-web');
// A table cell only has text styles: its text is not lines of a document.
const BLOCK = /^(ATXHeading\d|HeaderMark|ListMark|TaskMarker|Blockquote|QuoteMark|HorizontalRule|FencedCode|Table)$/;

/** Draws what is on screen. `sel`: the selection that decides which marks show. */
function draw(view, sel, inCell) {
  const { state } = view;
  const { doc } = state;
  const host = state.facet(docHost);
  const deco = [];
  const hidden = []; // the caret steps over these
  const styledLines = new Set();
  const top = frontEnd(state);

  // A note that cannot be edited never shows its marks.
  const touched = (from, to) => !state.readOnly && sel.ranges.some((r) => r.from <= to && r.to >= from);
  const lineTouched = (pos) => {
    const line = doc.lineAt(pos);
    return touched(line.from, line.to);
  };
  // Marks around words show at the caret, not while words are selected: a button would move the text away.
  const written = (from, to) => !state.readOnly && sel.ranges.some((r) => r.empty && r.from <= to && r.to >= from);
  const add = (what, from, to) => {
    if (to > from) deco.push(what.range(from, to));
  };
  const hide = (from, to, what = conceal) => {
    if (to <= from) return;
    deco.push(what.range(from, to));
    hidden.push(what.range(from, to));
  };
  const put = (widget, from, to) => add(Decoration.replace({ widget }), from, to);
  const styleLine = (pos, cls) => {
    const { from } = doc.lineAt(pos);
    const key = `${from} ${cls}`;
    if (styledLines.has(key)) return;
    styledLines.add(key);
    deco.push(lineStyle(cls).range(from));
  };
  const styleLines = (from, to, cls) => {
    for (let pos = from; pos <= to; pos = doc.lineAt(pos).to + 1) styleLine(pos, cls);
  };
  /** The end of a mark together with the space after it. */
  const withSpace = (to) => (doc.sliceString(to, to + 1) === ' ' ? to + 1 : to);

  function wikiLink(from, to) {
    const text = state.sliceDoc(from, to);
    const bar = text.indexOf('|');
    const target = text.slice(2, bar > 0 ? bar : -2).trim();
    const open = touched(from, to);
    const words = from + (bar > 0 ? bar + 1 : 2);
    add(host.known(target) ? link : missingLink, open ? from + 2 : words, to - 2);
    if (open) {
      add(dim, from, from + 2);
      add(dim, to - 2, to);
    } else {
      hide(from, words);
      hide(to - 2, to);
    }
  }
  // The caret beside a picture leaves it a picture. In front of its last bracket it is being written.
  const within = (from, to) => !state.readOnly && sel.ranges.some((r) => [r.anchor, r.head].some((at) => at > from && at < to));
  /** An image, unless its source is being written or the page shows none. False when it was drawn. */
  function image(from, to, src, size) {
    if (!host.picture || !src || within(from, to)) return undefined;
    const on = state.field(picked) === from || (!state.readOnly && sel.ranges.some((r) => !r.empty && r.from <= from && r.to >= to));
    hide(from, to, Decoration.replace({ widget: new Picture(src, size, host.picture(src), state.readOnly || inCell, on) }));
    return false;
  }

  function listMark(from, to) {
    const line = doc.lineAt(from);
    styleLine(from, 'lv-li');
    if (/\d/.test(state.sliceDoc(from, to))) add(number, from, to);
    else if (touched(from, to)) add(dim, from, to);
    else if (!/^\s*[-*+] \[[ xX]\] /.test(line.text)) put(bullet, from, to);
    // A task: its checkbox stands for the dash too.
    else if (!touched(from, line.from + line.text.indexOf(']') + 1)) hide(from, to + 1);
  }

  function taskMarker(from, to) {
    const done = /x/i.test(state.sliceDoc(from, to));
    const line = doc.lineAt(from);
    if (done) styleLine(from, 'lv-done');
    if (!touched(line.from + line.text.search(/\S/), to)) hide(from, to, Decoration.replace({ widget: new Checkbox(done) }));
  }

  function quote(from, to) {
    const first = doc.lineAt(from);
    const callout = /^>\s*\[!(\w+)\][+-]?/.test(first.text);
    styleLines(from, to, callout ? 'lv-co' : 'lv-q');
    if (!callout) return;
    styleLine(from, 'lv-co-first');
    styleLine(to, 'lv-co-last');
    if (touched(first.from, first.to)) return;
    hide(first.from + first.text.indexOf('['), first.from + first.text.indexOf(']') + 1, Decoration.replace({ widget: calloutIcon }));
  }

  /** Returns false when nothing inside the node is to be drawn. */
  function enter(node) {
    const { name, from, to } = node;
    if (inCell && BLOCK.test(name)) return undefined;
    if (to <= top) return false;
    if (TEXT[name]) add(TEXT[name], from, to);
    else if (name.startsWith('ATXHeading')) styleLine(from, `lv-h${name.slice(-1)}`);
    else if (name === 'HeaderMark') {
      if (lineTouched(from)) add(dim, from, to);
      else hide(from, Math.min(doc.lineAt(from).to, withSpace(to)));
    } else if (name === 'EmphasisMark' || name === 'StrikethroughMark' || (name === 'CodeMark' && node.node.parent.name === 'InlineCode')) {
      const { parent } = node.node;
      if (written(parent.from, parent.to)) add(dim, from, to);
      else hide(from, to);
    } else if (name === 'Highlight' || name === 'Tagged') {
      const format = formatOf(node.node, (a, b) => state.sliceDoc(a, b));
      if (!format) return undefined;
      const { class: cls, style } = lookOf(format.k, format.v);
      add(Decoration.mark({ class: cls, attributes: style ? { style } : undefined }), format.from, format.to);
      // A tag is long and says nothing one could type: it never shows, see besideTag().
      const show = name === 'Highlight' ? written(from, to) : format.from === format.to;
      for (const [a, b] of [[from, format.from], [format.to, to]]) {
        if (!show) hide(a, b);
        else if (name === 'Highlight' && b - a > 2) {
          add(dim, a, a + 2);
          add(sign, a + 2, b); // 🟢
        } else add(dim, a, b);
      }
    } else if (name === 'WikiLink') {
      wikiLink(from, to);
      return false;
    } else if (name === 'Link') {
      if (!node.node.getChild('URL')) return undefined;
      const wordsEnd = node.node.getChildren('LinkMark')[1].from;
      add(webLink, from + 1, wordsEnd);
      if (touched(from, to)) add(dim, wordsEnd, to);
      else {
        hide(from, from + 1);
        hide(wordsEnd, to);
      }
      return false;
    } else if (name === 'WebLink') {
      add(webLink, from, to);
    } else if (name === 'Autolink') {
      add(webLink, from + 1, to - 1);
      for (const at of [from, to - 1]) {
        if (touched(from, to)) add(dim, at, at + 1);
        else hide(at, at + 1);
      }
      return false;
    } else if (name === 'Image') {
      const url = node.node.getChild('URL');
      if (!url) return undefined;
      const words = state.sliceDoc(from + 2, node.node.getChildren('LinkMark')[1].from);
      return image(from, to, addressOf(state, url), sizeIn(words, false));
    } else if (name === 'WikiEmbed') {
      const [src, ...words] = state.sliceDoc(from + 3, to - 2).split('|');
      if (PICTURE_FILE.test(src.trim())) image(from, to, src.trim(), sizeIn(words.join('|'), true));
    } else if (name === 'ListMark') listMark(from, to);
    else if (name === 'TaskMarker') taskMarker(from, to);
    else if (name === 'Blockquote') quote(from, to);
    else if (name === 'QuoteMark') {
      if (lineTouched(from)) add(dim, from, to);
      else hide(from, withSpace(to));
    } else if (name === 'HorizontalRule') {
      if (!lineTouched(from)) put(rule, from, to);
    } else if (name === 'FencedCode') styleLines(from, to, 'lv-pre');
    else if (name === 'Table') {
      // One that starts a line is drawn by table.js; in a list or a quote it stays source.
      if (doc.lineAt(from).from !== from) styleLines(from, to, 'lv-tsrc');
      return false;
    }
    return undefined;
  }

  for (const { from, to } of view.visibleRanges) syntaxTree(state).iterate({ from, to, enter });
  return { deco: Decoration.set(deco, true), hidden: Decoration.set(hidden, true) };
}

const textBeforeCaret = (view) => {
  const { head } = view.state.selection.main;
  return view.state.sliceDoc(view.state.doc.lineAt(head).from, head);
};

class LivePreview {
  constructor(view, inCell) {
    this.view = view;
    this.inCell = inCell;
    this.pressed = false; // the mouse button is down in the text
    this.stale = false; // changed while composing, not drawn yet
    this.left = false; // the word being composed was left by a click or for another field
    this.under = -1; // the empty line under a table a composition started on
    this.sel = view.state.selection;
    this.draw();
    this.release = () => {
      if (!this.pressed) return;
      this.pressed = false;
      view.dispatch({ effects: rebuild.of(null) });
    };
    window.addEventListener('mouseup', this.release);
  }
  destroy() {
    window.removeEventListener('mouseup', this.release);
  }
  draw() {
    Object.assign(this, draw(this.view, this.sel, this.inCell));
  }

  /** WebKit does not always say that a composition is over when it is left. */
  get composing() {
    return this.view.composing && !this.left;
  }

  update(u) {
    const asked = u.transactions.some((tr) => tr.effects.some((e) => e.is(rebuild)));
    if (u.transactions.some((tr) => tr.isUserEvent('input.type.compose'))) this.left = false;
    if (this.composing && !asked) {
      this.deco = this.deco.map(u.changes);
      this.hidden = this.hidden.map(u.changes);
      this.stale = true;
      return;
    }
    // Marks appear when the button is let go, so the text does not move under the pointer.
    if (this.pressed && !u.docChanged && !asked) {
      if (u.viewportChanged) this.draw();
      return;
    }
    const other = syntaxTree(u.state) !== syntaxTree(u.startState) || u.state.readOnly !== u.startState.readOnly;
    if (u.docChanged || u.selectionSet || u.viewportChanged || asked || this.stale || other) {
      this.stale = false;
      this.sel = u.state.selection;
      this.draw();
    }
  }

  composeStart() {
    const { state } = this.view;
    const line = state.doc.lineAt(state.selection.main.head);
    this.under = !this.inCell && !line.length && besideTable(state, line.from) === 'under' ? line.from : -1;
  }

  /** A composition is over: draw, and do for the confirmed text what typing does for letters. */
  composeEnd() {
    const { view } = this;
    if (view.composing) {
      setTimeout(() => this.composeEnd(), 20);
      return;
    }
    const { state } = view;
    const { head } = state.selection.main;
    if (state.sliceDoc(head - 2, head) === '【【') {
      openLink(view, head - 2, head);
      return;
    }
    const line = state.doc.lineAt(head);
    const joined = !this.inCell && line.length && this.under === line.from && !line.text.startsWith('|');
    this.under = -1;
    view.dispatch({
      ...(joined ? { changes: { from: line.from, insert: '\n' }, userEvent: 'input.type' } : {}), // keeps it out of the table above
      effects: rebuild.of(null),
    });
    if (/\[\[[^\]\n]*$/.test(textBeforeCaret(view))) startCompletion(view);
  }
}

const previewOf = (inCell) => ViewPlugin.define((view) => new LivePreview(view, inCell), {
  decorations: (plugin) => plugin.deco,
  provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.hidden || Decoration.none),
  eventHandlers: {
    mousedown(e) {
      if (e.button === 0) this.pressed = this.left = true;
    },
    blur() {
      if (document.activeElement !== this.view.contentDOM) this.left = true; // not when only the window lost the focus
    },
    compositionstart() {
      this.left = false;
      this.composeStart();
    },
    compositionend() {
      setTimeout(() => this.view.dom.isConnected && this.composeEnd(), 0);
    },
  },
});

const textPreview = previewOf(false);
const cellPreview = previewOf(true);

/** Is a word being composed in this editor (of a note or of a cell)? */
export const isComposing = (view) => !!(view.plugin(textPreview) || view.plugin(cellPreview))?.composing;

// ── Typing helpers ──────────────────────────────────────────────────────────

/** Puts `[[` over `from`–`to`, closes it, and offers the notes. */
export function openLink(view, from, to) {
  const closed = view.state.sliceDoc(to, to + 2) === ']]';
  view.dispatch({ changes: { from, to, insert: closed ? '[[' : '[[]]' }, selection: { anchor: from + 2 }, userEvent: 'input.type' });
  startCompletion(view);
}

const typing = [
  EditorView.inputHandler.of((view, from, to, text) => {
    if (view.composing || view.state.readOnly || from !== to) return false;
    const { state } = view;
    // A second "[" makes a link.
    if (text === '[' && state.sliceDoc(from - 1, from) === '[' && state.sliceDoc(from - 2, from) !== '[[') {
      openLink(view, from - 1, to);
      return true;
    }
    // Full-width ＃ from a Chinese keyboard and a space make a heading.
    const line = state.doc.lineAt(from);
    const marks = text === ' ' && /^＃{1,6}$/.exec(state.sliceDoc(line.from, from));
    if (!marks) return false;
    const n = marks[0].length;
    view.dispatch({ changes: { from: line.from, to: from, insert: `${'#'.repeat(n)} ` }, selection: { anchor: line.from + n + 1 }, userEvent: 'input.type' });
    return true;
  }),
  // 【【 from a Chinese keyboard means [[ too.
  EditorView.updateListener.of((u) => {
    if (!u.docChanged || u.view.composing || !u.transactions.some((tr) => tr.isUserEvent('input'))) return;
    const { head } = u.state.selection.main;
    const typed = () => u.view.state.sliceDoc(head - 2, head) === '【【';
    if (!typed()) return;
    setTimeout(() => {
      if (!u.view.composing && typed()) openLink(u.view, head - 2, head);
    }, 0);
  }),
];

/** Bold or italic on or off; without a selection the marks to write between. */
const toggleMark = (k, mark) => (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  if (!state.selection.main.empty) {
    toggleFormat(view, k);
    return true;
  }
  const n = mark.length;
  view.dispatch(state.changeByRange((r) => {
    const marked = state.sliceDoc(r.from - n, r.from) === mark && state.sliceDoc(r.to, r.to + n) === mark;
    const by = marked ? -n : n;
    return {
      range: EditorSelection.range(r.anchor + by, r.head + by),
      changes: marked
        ? [{ from: r.from - n, to: r.from }, { from: r.to, to: r.to + n }]
        : [{ from: r.from, insert: mark }, { from: r.to, insert: mark }],
    };
  }), { userEvent: 'input' });
  return true;
};

/** The formatting around the caret, the innermost first: `{ k, from, to, outer }`. Code is text as it stands. */
function around(state, pos) {
  const out = [];
  for (const side of [-1, 1]) {
    for (let node = syntaxTree(state).resolveInner(pos, side); node; node = node.parent) {
      const format = node.name !== 'InlineCode' && formatOf(node, (a, b) => state.sliceDoc(a, b));
      if (format && !out.some((x) => x.outer.from === node.from && x.outer.to === node.to)) out.push({ ...format, tag: node.name === 'Tagged', outer: { from: node.from, to: node.to } });
    }
  }
  return out.sort((a, b) => a.to - a.from - (b.to - b.from));
}

/** Backspace and Delete beside a tag that does not show go on to the letter behind it. */
const besideTag = (forward) => (view) => {
  const { state } = view;
  const { empty, head } = state.selection.main;
  if (!empty || state.readOnly) return false;
  let pos = head;
  for (let more = true; more;) {
    more = false;
    for (const { tag, from, to, outer } of around(state, pos)) {
      if (!tag) continue;
      const next = forward ? { [outer.from]: from, [to]: outer.to }[pos] : { [outer.to]: to, [from]: outer.from }[pos];
      if (next === undefined || next === pos) continue;
      pos = next;
      more = true;
      break;
    }
  }
  if (pos !== head) view.dispatch({ selection: { anchor: pos } });
  return false; // now the usual one
};

/** Nothing is left between the marks of a colour: they go, too. */
const emptied = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('delete')) return tr;
  const { head } = tr.newSelection.main;
  const before = /(?:<(?:span|font|mark|u)[^<>]*>|==[\p{S}]?)$/iu.exec(tr.newDoc.sliceString(Math.max(0, head - 120), head));
  const after = before && /^(?:<\/(?:span|font|mark|u)>|==)/i.exec(tr.newDoc.sliceString(head, head + 8));
  if (!after || (before[0][0] === '=') !== (after[0] === '==')) return tr;
  // Of one that had words until now.
  const was = tr.changes.invertedDesc.mapPos(head, -1);
  if (!around(tr.startState, was).some((x) => ['hl', 'color', 'u'].includes(x.k) && x.from < x.to)) return tr;
  return [tr, { changes: { from: head - before[0].length, to: head + after[0].length }, sequential: true }];
});

/** Enter in the middle of bold or coloured words: both lines keep it. */
function splitLine(view) {
  const { state } = view;
  const { empty, head } = state.selection.main;
  if (!empty || state.readOnly || completionStatus(state) === 'active') return false;
  let pos = head;
  const split = [];
  for (const x of around(state, head)) {
    if (!split.length && pos === x.to) pos = x.outer.to;
    else if (!split.length && pos === x.from) pos = x.outer.from;
    else if (pos > x.from && pos < x.to) split.push(x);
  }
  if (!split.length) {
    if (pos !== head) view.dispatch({ selection: { anchor: pos } });
    return false;
  }
  const line = state.doc.lineAt(pos);
  const spaces = (text) => text.length - text.trim().length;
  const before = state.sliceDoc(line.from, pos);
  const from = pos - spaces(before.slice(before.trimEnd().length));
  const after = state.sliceDoc(pos, line.to);
  const to = pos + after.length - after.trimStart().length;
  const close = split.map((x) => state.sliceDoc(x.to, x.outer.to)).join('');
  const open = split.reverse().map((x) => state.sliceDoc(x.outer.from, x.from)).join('');
  view.dispatch({ changes: { from, to, insert: close + open }, selection: { anchor: from + close.length }, userEvent: 'input' });
  queueMicrotask(() => {
    const at = view.state.selection.main.head;
    if (view.state.sliceDoc(at, at + open.length) === open) view.dispatch({ selection: { anchor: at + open.length } });
  });
  return false; // the usual one makes the line
}

/** One Backspace removes an empty `[[]]`. */
function removeEmptyLink(view) {
  const { empty, head } = view.state.selection.main;
  if (!empty || view.state.readOnly || view.state.sliceDoc(head - 2, head + 2) !== '[[]]') return false;
  view.dispatch({ changes: { from: head - 2, to: head + 2 }, userEvent: 'delete.backward' });
  return true;
}

// Prism has its own ⌘I: a key used here goes no further.
const formatKeys = Prec.high(keymap.of([
  { key: 'Backspace', run: (view) => removeEmptyLink(view) || besideTag(false)(view) },
  { key: 'Delete', run: besideTag(true) },
  { key: 'Mod-b', run: toggleMark('b', '**'), stopPropagation: true },
  { key: 'Mod-i', run: toggleMark('i', '*'), stopPropagation: true },
  { key: 'Mod-u', run: onSelection((view) => toggleFormat(view, 'u')), stopPropagation: true },
  { key: 'Mod-e', run: onSelection((view) => toggleFormat(view, 'code')), stopPropagation: true },
  { key: 'Mod-Shift-x', run: onSelection((view) => toggleFormat(view, 's')), stopPropagation: true },
  { key: 'Mod-Shift-h', run: onSelection(lastColour), stopPropagation: true },
]));

// ⌥⌘ and a number, as in Notion.
const blockKeys = ['text', 'h1', 'h2', 'h3', 'todo', 'ul', 'ol'].map((kind, n) => ({ key: `Mod-Alt-${n}`, preventDefault: true, stopPropagation: true, run: (view) => become(view, kind) }));

// ── Following links ─────────────────────────────────────────────────────────

function linkUnder(e, view) {
  if (!e.target.closest?.('.lv-link')) return null;
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  return pos == null ? null : linkAt(view.state, pos);
}

/** The caret is in the link: it is being written. In front of it does not count: there it stands when a note is opened. */
function beingWritten(view, link) {
  const caret = view.state.selection.main;
  return !view.state.readOnly && caret.from <= link.to && caret.to > link.from;
}

// The link under the button when it went down: `{ link, editing, x, y }`.
// Letting go shows the link's marks, so the text may have moved by the click.
let pressed = null;
function follow(e, view, newTab) {
  const at = pressed;
  pressed = null;
  if (!at || Math.hypot(e.clientX - at.x, e.clientY - at.y) > 4) return false; // dragged: a selection
  if (at.editing && !newTab) return false;
  view.state.facet(docHost).follow(at.link, { newTab });
  return true;
}

// A click follows a link, unless the caret was already in it. ⌘ or the middle
// button always follow, a note into a new tab.
const following = EditorView.domEventHandlers({
  mousedown(e, view) {
    const link = linkUnder(e, view);
    pressed = link && { link, editing: beingWritten(view, link), x: e.clientX, y: e.clientY };
    return !!link && (e.button === 1 || modKey(e)); // no second caret, no autoscroll
  },
  mouseover(e, view) {
    const { hover } = view.state.facet(docHost);
    const link = hover && !e.buttons && !isComposing(view) && linkUnder(e, view);
    if (link && !beingWritten(view, link)) hover(link, e);
  },
  click: (e, view) => follow(e, view, modKey(e)),
  auxclick: (e, view) => e.button === 1 && follow(e, view, true),
});

/** Everything for the text of a note, or for the text of one table cell. */
export const livePreview = ({ inCell = false } = {}) => [
  pictures, inCell ? cellPreview : textPreview, typing, formatKeys, emptied, following, selectionBar(isComposing, inCell),
  inCell ? [] : [Prec.highest(keymap.of([{ key: 'Enter', run: splitLine }, ...blockKeys])), frontMatter, tableEditing],
];
