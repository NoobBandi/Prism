// Tables of the note editor (editor.js), edited where they are drawn (GPL-3.0-only).
// The Markdown stays the only document. A cell being edited holds a small
// editor whose changes are written straight into that cell's text, so the rest
// of the table keeps its exact source. Only changing the shape of a table
// (columns, order, alignment) writes the whole table again, neatly.

import {
  Annotation, Decoration, EditorState, EditorView, Facet, Prec, StateEffect, StateField, Transaction, WidgetType,
  completionStatus, defaultKeymap, ensureSyntaxTree, keymap, redo, selectAll, syntaxTree, tooltips, undo,
} from '../../vendor/codemirror/codemirror.js';
import { getLang, t } from '../i18n.js';
import { difference } from './difference.js';
import { passageAt } from './passage.js';
import { PICTURE_FILE, pictureEl, sizeIn } from './picture.js';
import { formatOf, lookOf, noteParser } from './syntax.js';

/** What the page around the editor provides (editor.js fills it in). Read from
 *  the state, so an editor inside a cell and a restored tab find it too. */
export const docHost = Facet.define({
  combine: (values) => values[0] || { known: () => true, follow() {}, save() {}, cell: () => [] },
});

/** Asks everything drawn to be drawn again: a composition is over, the notes changed. */
export const rebuild = StateEffect.define();

/** ⌘ on a Mac, Ctrl elsewhere. */
export const modKey = (e) => (/Mac|iPhone|iPad/.test(navigator.platform) ? e.metaKey : e.ctrlKey);

/** Floating things go where Prism's colours are defined. */
export const layer = () => document.getElementById('stage') || document.body;

// Marks the update that brings an open cell up to date with the document.
const synced = Annotation.define();

// ── Reading and writing the Markdown ────────────────────────────────────────

/** A cell's source ↔ the text shown in it: `\|` is a pipe, `<br>` a line break. */
const decode = (s) => s.trim().replace(/\\\|/g, '|').replace(/<br\s*\/?>/gi, '\n');
/** Text as it stands in a cell of a table. */
export const inTable = (s) => s.replace(/\\?\|/g, '\\|').replace(/\n/g, '<br>');
const encode = (s) => inTable(s.trim());

/** The pieces between the pipes of one line, as `{ from, to }` counted from `base`. */
function splitRow(text, base = 0) {
  const cells = [];
  let i = text.search(/\S/);
  if (i < 0) return cells;
  if (text[i] === '|') i++;
  let start = i;
  for (; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '|') {
      cells.push({ from: base + start, to: base + i });
      start = i + 1;
    }
  }
  if (text.slice(start).trim()) cells.push({ from: base + start, to: base + text.length });
  return cells;
}
const cellTexts = (line) => splitRow(line).map((c) => line.slice(c.from, c.to));

const alignOf = (dashes) => {
  if (/^:-+:$/.test(dashes)) return 'center';
  if (/-:$/.test(dashes)) return 'right';
  return /^:-/.test(dashes) ? 'left' : '';
};
const DASHES = { center: ':---:', right: '---:', left: ':---', '': '---' };

/** The table that starts at `pos`: its rows (without the line of dashes), cells and alignment. */
export function readTable(state, pos) {
  const first = state.doc.lineAt(pos);
  const found = state.field(tables).iter(first.from);
  if (!found.value || found.from !== first.from) return null;
  const rows = [];
  for (let at = first.from; at <= found.to; ) {
    const line = state.doc.lineAt(at);
    rows.push({ line, cells: splitRow(line.text, line.from).map((c) => ({ ...c, raw: state.sliceDoc(c.from, c.to).trim() })) });
    at = line.to + 1;
  }
  const [head, dashes, ...body] = rows;
  const n = head.cells.length;
  return {
    from: first.from,
    to: found.to,
    n,
    rows: [head, ...body],
    align: Array.from({ length: n }, (_, k) => alignOf(dashes.cells[k]?.raw || '')),
  };
}

const blank = (n) => Array(n).fill('');
const rowText = (cells) => `| ${cells.map((c) => c || ' ').join(' | ')} |`.replace(/\|  {2}(?=\|)/g, '|   ');
/** A table as rows of cell sources, every row as long as the first. */
const gridOf = (table) => table.rows.map((r) => Array.from({ length: table.n }, (_, k) => r.cells[k]?.raw || ''));
const gridText = (grid, align) => [rowText(grid[0]), rowText(align.map((a) => DASHES[a])), ...grid.slice(1).map(rowText)].join('\n');

/** Pasted text as rows of cells: from a spreadsheet (tabs), or a Markdown table. */
function pastedCells(text) {
  const lines = text.split('\n');
  const markdown = lines.length > 1 && lines[0].includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[1]);
  if (!markdown) return lines.map((l) => l.split('\t'));
  return lines.filter((_, i) => i !== 1).map((l) => cellTexts(l).map(decode));
}
const clipboardText = (e) => (e.clipboardData?.getData('text/plain') || '').replace(/\r\n?/g, '\n').replace(/\n$/, '');

// ── Small DOM helpers ───────────────────────────────────────────────────────

function make(tag, cls = '', text = '') {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

/** Follows a press until the button is let go, wherever the pointer is. */
function track(move, done) {
  const up = (e) => {
    window.removeEventListener('mousemove', move, true);
    window.removeEventListener('mouseup', up, true);
    done(e);
  };
  window.addEventListener('mousemove', move, true);
  window.addEventListener('mouseup', up, true);
}

/** An empty floating panel; a press outside or Escape closes it. */
export function popup(cls, label, onEscape = () => {}) {
  document.querySelector('.tb-menu')?.remove();
  const el = make('div', `tb-menu ${cls}`);
  el.setAttribute('role', 'menu');
  el.setAttribute('aria-label', label);
  const away = (e) => {
    if (!el.contains(e.target)) close();
  };
  const esc = (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    e.preventDefault();
    close();
    onEscape();
  };
  const close = () => {
    el.remove();
    window.removeEventListener('mousedown', away, true);
    window.removeEventListener('keydown', esc, true);
  };
  window.addEventListener('mousedown', away, true);
  window.addEventListener('keydown', esc, true);
  const show = (x, y) => {
    layer().append(el);
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(x, window.innerWidth - r.width - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(y, window.innerHeight - r.height - 8))}px`;
  };
  return { el, show, close };
}

/** A button in a popup. It must not take the focus: the open cell would close. */
export function popupButton(cls, text, run) {
  const b = make('button', cls, text);
  b.type = 'button';
  b.onmousedown = (e) => e.preventDefault();
  b.onclick = (e) => {
    e.stopPropagation();
    run();
  };
  return b;
}

const PLUS = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>';
const GRIP = `<svg width="14" height="10" viewBox="0 0 14 10" fill="currentColor" aria-hidden="true">${[3, 7].map((y) => [3, 7, 11].map((x) => `<circle cx="${x}" cy="${y}" r="1.1"/>`).join('')).join('')}</svg>`;

/** A drawn link; linkUnder() reads where it leads. */
function linkEl(cls, words, to) {
  const el = make('span', `lv-link${cls}`, words);
  Object.assign(el.dataset, to);
  return el;
}
/** The link under the pointer: `{ target }`, `{ address }` or null. */
function linkUnder(e) {
  const { target, address } = e.target.closest('.lv-link')?.dataset || {};
  return target || address ? { target, address } : null;
}

const FORMATS = { b: 'lv-b', i: 'lv-i', s: 'lv-s', code: 'lv-code', u: 'lv-u' };

/** Draws a cell's text with its links and text styles, as live.js does while it is open. */
function drawText(el, text, host, sized) {
  if (!text) {
    el.append('\u200b'); // an empty cell keeps the height of a line
    return;
  }
  const slice = (from, to) => text.slice(from, to);
  const words = (into, from, to) => slice(from, to).split('\n').forEach((line, i) => into.append(...(i ? [make('br')] : []), line));
  const address = (node) => slice(node.from, node.to).replace(/^<(.*)>$/, '$1').replace(/\\([!-/:-@[-`{-~])/g, '$1');
  const picture = (src, about, wiki) => {
    const size = sizeIn(about, wiki);
    return pictureEl(src, size.alt, host.picture(src), sized, size);
  };
  /** What stands for a link or a picture; null: it is text. */
  function one(node) {
    const { name, from, to } = node;
    if (name === 'WikiLink' || name === 'WikiEmbed') {
      const wiki = name === 'WikiLink';
      const [target, ...rest] = slice(from + (wiki ? 2 : 3), to - 2).split('|');
      if (wiki) return linkEl(host.known(target) ? '' : ' lv-missing', rest.join('|') || target, { target });
      return host.picture && PICTURE_FILE.test(target.trim()) ? picture(target.trim(), rest.join('|'), true) : null;
    }
    if (name === 'WebLink') return linkEl(' lv-web', slice(from, to), { address: slice(from, to) });
    if (name === 'Autolink') return linkEl(' lv-web', slice(from + 1, to - 1), { address: slice(from + 1, to - 1) });
    const url = (name === 'Link' || name === 'Image') && node.getChild('URL');
    if (!url) return null;
    const end = node.getChildren('LinkMark')[1].from;
    if (name === 'Link') return linkEl(' lv-web', slice(from + 1, end), { address: address(url) });
    return host.picture ? picture(address(url), slice(from + 2, end), false) : null;
  }
  /** The part `from`–`to` of what is in `node`. */
  function inside(into, node, from, to) {
    let pos = from;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.from < from || child.to > to) continue;
      const drawn = one(child);
      const format = !drawn && formatOf(child, slice);
      if (drawn || format) {
        words(into, pos, child.from);
        pos = child.to;
      }
      if (drawn) into.append(drawn);
      else if (format) {
        const look = lookOfFormat(format);
        const box = make('span', look.class);
        if (look.style) box.style.cssText = look.style;
        inside(box, child, format.from, format.to);
        into.append(box);
      } else if (child.firstChild && !/^(Link|Image|WikiEmbed)$/.test(child.name)) {
        words(into, pos, child.from);
        inside(into, child, child.from, child.to);
        pos = child.to;
      }
    }
    words(into, pos, to);
  }
  inside(el, noteParser.parse(text).topNode, 0, text.length);
}
const lookOfFormat = ({ k, v }) => (FORMATS[k] ? { class: FORMATS[k] } : lookOf(k, v));

// ── One table on screen ─────────────────────────────────────────────────────

// Table source → the height it last had on screen (the newest 200). Without it
// a tall table that scrolls out of view is guessed again and the page jumps.
const heights = new Map();
function rememberHeight(src, height) {
  heights.delete(src);
  heights.set(src, height);
  if (heights.size > 200) heights.delete(heights.keys().next().value);
}

const ROW_H = 33;
const COL_W = 72;

class TableWidget extends WidgetType {
  constructor(src) {
    super();
    this.src = src;
  }
  eq(other) {
    return other.src === this.src;
  }
  get estimatedHeight() {
    return heights.get(this.src) ?? this.src.split('\n').length * ROW_H;
  }
  ignoreEvent() {
    return true;
  }
  toDOM(view) {
    const box = make('div', 'tb');
    box.ctl = new Table(view, box);
    box.ctl.draw(this.src);
    return box;
  }
  // The same elements are kept: replacing them would end a composition in a cell.
  updateDOM(box) {
    if (!box.ctl) return false;
    box.ctl.draw(this.src);
    return true;
  }
  destroy(box) {
    box.ctl?.destroy();
  }
}

class Table {
  constructor(view, box) {
    this.view = view;
    this.box = box;
    this.at = null; // the open cell: { td, r, c, view }
    this.want = null; // the cell to open once the next source is drawn: [r, c, side]
    this.range = null; // selected cells: { r0, r1, c0, c1, a, b }
    this.dragging = false;
    this.sized = () => view.requestMeasure(); // a picture in a cell has its height now

    this.scroll = make('div', 'tb-scroll');
    this.table = make('table');
    this.scroll.append(this.table);
    const button = (cls, svg) => {
      const b = make('button', cls);
      b.type = 'button';
      b.tabIndex = -1;
      b.innerHTML = svg;
      return b;
    };
    this.addC = button('tb-add tb-add-c', PLUS);
    this.addR = button('tb-add tb-add-r', PLUS);
    this.gripC = button('tb-grip tb-grip-c', GRIP);
    this.gripR = button('tb-grip tb-grip-r', GRIP);
    this.drop = make('div', 'tb-drop');
    this.drop.hidden = true;
    // Holds the focus while cells are selected, so keys, copy and paste reach them.
    this.trap = make('textarea', 'tb-trap');
    this.trap.tabIndex = -1;
    box.append(this.scroll, this.addC, this.addR, this.gripC, this.gripR, this.drop, this.trap);
    this.label();

    this.addC.onmousedown = (e) => this.pull(e, 'c');
    this.addR.onmousedown = (e) => this.pull(e, 'r');
    this.gripC.onpointerdown = (e) => this.grab(e, 'c');
    this.gripR.onpointerdown = (e) => this.grab(e, 'r');
    this.scroll.addEventListener('mousedown', (e) => this.press(e));
    this.scroll.addEventListener('auxclick', (e) => {
      const link = e.button === 1 && linkUnder(e);
      if (!link) return;
      e.preventDefault();
      this.host.follow(link, { newTab: true });
    });
    this.scroll.addEventListener('mouseover', (e) => {
      const link = !e.buttons && linkUnder(e); // in an open cell the editor there says it
      if (link) this.host.hover?.(link, e);
    });
    this.scroll.addEventListener('contextmenu', (e) => {
      const cell = this.cellOf(e.target);
      if (!cell || this.locked) return;
      e.preventDefault();
      e.stopPropagation(); // instead of the app's own right-click menu
      if (this.openPicture(e, cell)) return;
      this.menu(e.clientX, e.clientY, cell[0], cell[1], 'both');
    });
    this.scroll.addEventListener('scroll', () => this.hideGrips());
    box.addEventListener('mousemove', (e) => this.hover(e));
    this.listenToTrap();
    this.eye = new ResizeObserver(() => {
      rememberHeight(this.src, box.offsetHeight);
      view.requestMeasure();
    });
    this.eye.observe(box);
  }

  destroy() {
    this.close(false);
    this.eye.disconnect();
  }

  listenToTrap() {
    const { trap } = this;
    trap.addEventListener('keydown', (e) => this.rangeKey(e));
    trap.addEventListener('blur', () => {
      if (document.hasFocus()) this.select(null);
    });
    trap.addEventListener('input', () => {
      trap.value = ' ';
      trap.select();
    });
    for (const type of ['copy', 'cut']) {
      trap.addEventListener(type, (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.copy(e.clipboardData);
        if (type === 'cut') this.clear();
      });
    }
    trap.addEventListener('paste', (e) => {
      e.stopPropagation();
      if (this.range) this.paste(e, this.range.r0, this.range.c0);
    });
  }

  get host() {
    return this.view.state.facet(docHost);
  }
  get locked() {
    return this.view.state.readOnly;
  }
  get pos() {
    return this.view.posAtDOM(this.box);
  }
  read() {
    return readTable(this.view.state, this.pos);
  }
  td(r, c) {
    return this.table.rows[r]?.cells[c];
  }
  /** `[row, column]` of the cell an element is in. */
  cellOf(el) {
    const td = el.closest?.('td,th');
    return td && this.table.contains(td) ? [td.parentNode.rowIndex, td.cellIndex] : null;
  }

  // ── Drawing ──

  label() {
    const name = (el, text) => {
      el.dataset.tip = text;
      el.setAttribute('aria-label', text);
    };
    name(this.addC, t('de.addCol'));
    name(this.addR, t('de.addRow'));
    name(this.gripC, t('de.grip'));
    name(this.gripR, t('de.grip'));
    this.trap.setAttribute('aria-label', t('de.picked'));
  }

  /** The words and which links lead somewhere, again; the table itself is the same. */
  redraw() {
    this.label();
    for (const tr of this.table.rows) {
      for (const td of tr.cells) {
        if (td === this.at?.td) continue;
        td.textContent = '';
        drawText(td, td.shown || '', this.host, this.sized);
      }
    }
  }

  draw(src) {
    this.src = src;
    if (this.range) this.select(null);
    const lines = src.split('\n');
    const align = cellTexts(lines[1]).map((c) => alignOf(c.trim()));
    const rows = lines.filter((_, i) => i !== 1).map((l) => cellTexts(l).map(decode));
    this.rows = rows.length;
    this.cols = rows[0].length;
    while (this.table.rows.length > rows.length) this.table.deleteRow(-1);
    rows.forEach((texts, r) => {
      const tr = this.table.rows[r] || this.table.insertRow();
      while (tr.cells.length > this.cols) {
        if (this.at?.td === tr.lastChild) this.close(false);
        tr.lastChild.remove();
      }
      while (tr.cells.length < this.cols) tr.append(document.createElement(r ? 'td' : 'th'));
      for (let c = 0; c < this.cols; c++) {
        const td = tr.cells[c];
        const text = texts[c] || '';
        td.style.textAlign = align[c] === 'left' ? '' : align[c] || '';
        if (this.at?.td === td) this.syncCell(text);
        else if (td.shown !== text) {
          td.shown = text;
          td.textContent = '';
          drawText(td, text, this.host, this.sized);
        }
      }
    });
    if (this.at && !this.table.contains(this.at.td)) this.close(false);
    if (this.want) {
      const next = this.want;
      this.want = null;
      queueMicrotask(() => this.open(...next)); // not while the editor is updating
    }
  }

  /** The document changed under the open cell (undo): take its text over. */
  syncCell(text) {
    const { view } = this.at;
    const now = view.state.doc.toString();
    if (view.composing || now.trim() === text.trim()) return;
    view.dispatch({
      changes: { from: 0, to: now.length, insert: text },
      selection: { anchor: Math.min(text.length, view.state.selection.main.head) },
      annotations: synced.of(true),
    });
  }

  // ── The open cell ──

  /** Puts an editor into a cell. `side`: where the caret goes, or 'all' to select the text. */
  open(r, c, side = 'end') {
    const td = this.td(r, c);
    if (!td || this.locked) return;
    if (this.at?.td === td) {
      this.at.view.focus();
      return;
    }
    this.close(false);
    const text = decode(this.read()?.rows[r]?.cells[c]?.raw || '');
    const caret = { start: 0, end: text.length }[side] ?? Math.min(side, text.length);
    td.textContent = '';
    td.shown = null;
    td.classList.add('tb-on');
    const view = new EditorView({
      parent: td,
      state: EditorState.create({
        doc: text,
        selection: side === 'all' ? { anchor: 0, head: text.length } : { anchor: caret },
        extensions: [
          Prec.highest(keymap.of(this.keys())),
          this.host.cell(),
          EditorView.lineWrapping,
          tooltips({ parent: layer(), position: 'fixed' }), // the table's own scrolling must not cut the list off
          keymap.of(defaultKeymap),
          EditorView.domEventHandlers({
            paste: (e) => this.paste(e, this.at.r, this.at.c),
            blur: () => {
              setTimeout(() => {
                const left = this.at?.view === view && !view.hasFocus && document.hasFocus();
                if (left && !document.querySelector('.tb-menu')) this.close(false);
              }, 0);
            },
          }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged && !u.transactions.some((tr) => tr.annotation(synced))) this.store(u);
            if (u.transactions.some((tr) => tr.effects.some((e) => e.is(rebuild)))) this.view.dispatch({ effects: rebuild.of(null) });
          }),
        ],
      }),
    });
    this.at = { td, r, c, view };
    const { pos } = this;
    if (this.view.state.selection.main.head !== pos) this.view.dispatch({ selection: { anchor: pos } });
    view.focus();
    td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.box.dataset.edit = '1';
  }

  /** The words selected in the open cell, as the note has them: `{ from, to, text }`, or null. */
  passage() {
    if (!this.at) return null;
    const { r, c, view } = this.at;
    const at = passageAt(view.state);
    const cell = at && this.read()?.rows[r]?.cells[c];
    if (!cell) return null;
    const source = this.view.state.sliceDoc(cell.from, cell.to);
    const from = cell.from + source.length - source.trimStart().length + inTable(view.state.sliceDoc(0, at.from)).length;
    const text = inTable(view.state.sliceDoc(at.from, at.to));
    return this.view.state.sliceDoc(from, from + text.length) === text ? { from, to: from + text.length, text } : null;
  }

  close(focus = true) {
    if (!this.at) return;
    const { td, view } = this.at;
    this.at = null;
    const text = view.state.doc.toString().trim();
    view.destroy();
    td.classList.remove('tb-on');
    td.textContent = '';
    td.shown = text;
    drawText(td, text, this.host, this.sized);
    delete this.box.dataset.edit;
    if (focus) this.view.focus();
  }

  /** Writes the open cell's text into the document: only the characters that changed. */
  store(update) {
    const { r, c, view } = this.at;
    const row = this.read().rows[r];
    const next = encode(view.state.doc.toString());
    const cell = row.cells[c];
    let change;
    if (!cell) {
      // A short row: add the pipes that are missing.
      const tail = /\|\s*$/.test(row.line.text) ? '' : ' |';
      change = { from: row.line.to, insert: `${tail}${'  |'.repeat(c - row.cells.length)} ${next} |` };
    } else {
      const source = this.view.state.sliceDoc(cell.from, cell.to);
      if (!next) change = { from: cell.from, to: cell.to, insert: '  ' };
      else if (!source.trim()) change = { from: cell.from, to: cell.to, insert: ` ${next} ` };
      else {
        const diff = difference(cell.raw, next);
        if (diff.from === diff.to && !diff.insert) return;
        const at = cell.from + source.search(/\S/);
        change = { from: at + diff.from, to: at + diff.to, insert: diff.insert };
      }
    }
    const userEvent = update.transactions.map((tr) => tr.annotation(Transaction.userEvent)).find(Boolean) || 'input';
    this.view.dispatch({ changes: change, userEvent });
  }

  // ── Moving around ──

  go(r, c, side) {
    if (r >= 0 && r < this.rows && c >= 0 && c < this.cols) this.open(r, c, side);
    return true;
  }
  /** Reading order: past the end of a row comes the next row. False at the table's ends. */
  step(d, side) {
    const { r, c } = this.at;
    const next = r * this.cols + c + d;
    if (next < 0 || next >= this.rows * this.cols) return false;
    return this.go(Math.floor(next / this.cols), next % this.cols, side);
  }

  /** The caret leaves the table; at the very start or end of the note there is made room for it. */
  leave(dir) {
    const { from, to } = this.read();
    const { doc } = this.view.state;
    this.close(false);
    if (dir < 0 && from === 0) this.view.dispatch({ changes: { from: 0, insert: '\n\n' }, selection: { anchor: 0 }, userEvent: 'input' });
    else if (dir < 0) this.view.dispatch({ selection: { anchor: from - 1 }, scrollIntoView: true });
    else if (to === doc.length) this.view.dispatch({ changes: { from: to, insert: '\n\n' }, selection: { anchor: to + 2 }, userEvent: 'input', scrollIntoView: true });
    else this.view.dispatch({ selection: { anchor: to + 1 }, scrollIntoView: true });
    this.view.focus();
    return true;
  }

  keys() {
    // An open list of notes gets these keys first.
    const unlessListed = (run) => (view) => (completionStatus(view.state) === 'active' ? false : run(view));
    const upDown = (d) => unlessListed((view) => {
      const here = view.state.selection.main;
      const next = view.moveVertically(here, d > 0);
      const otherLine = view.lineBlockAt(here.head).from !== view.lineBlockAt(next.head).from;
      if (otherLine || (next.head !== here.head && next.head !== 0 && next.head !== view.state.doc.length)) return false; // more lines in this cell
      const { r, c } = this.at;
      return r + d < 0 || r + d >= this.rows ? this.leave(d) : this.go(r + d, c, 'end');
    });
    const leftRight = (d) => (view) => {
      const here = view.state.selection.main;
      if (!here.empty || here.head !== (d < 0 ? 0 : view.state.doc.length)) return false;
      return this.step(d, d < 0 ? 'end' : 'start') || this.leave(d);
    };
    const growRows = (d) => () => {
      const { r, c } = this.at;
      this.select([r, c], [Math.max(0, Math.min(this.rows - 1, r + d)), c]);
      return true;
    };
    const growCols = (d) => (view) => {
      const { r, c } = this.at;
      if (view.state.selection.main.head !== (d < 0 ? 0 : view.state.doc.length) || c + d < 0 || c + d >= this.cols) return false;
      this.select([r, c], [r, c + d]);
      return true;
    };
    return [
      { key: 'Tab', run: unlessListed(() => this.step(1, 'all') || this.addRow(this.rows, 0)), shift: () => this.step(-1, 'all') || true },
      {
        key: 'Enter',
        run: unlessListed(() => {
          const { r, c } = this.at;
          return r + 1 < this.rows ? this.go(r + 1, c, 'end') : this.addRow(this.rows, c);
        }),
        shift: (view) => {
          view.dispatch(view.state.replaceSelection('\n'), { userEvent: 'input' });
          return true;
        },
      },
      { key: 'Escape', run: unlessListed(() => this.leave(1)) },
      { key: 'Mod-Enter', run: () => this.leave(1) },
      { key: 'Shift-ArrowUp', run: growRows(-1) },
      { key: 'Shift-ArrowDown', run: growRows(1) },
      { key: 'Shift-ArrowLeft', run: growCols(-1) },
      { key: 'Shift-ArrowRight', run: growCols(1) },
      { key: 'ArrowUp', run: upDown(-1) },
      { key: 'ArrowDown', run: upDown(1) },
      { key: 'ArrowLeft', run: leftRight(-1) },
      { key: 'ArrowRight', run: leftRight(1) },
      {
        key: 'Backspace',
        run: (view) => {
          if (view.state.doc.length) return false;
          const { r, c } = this.at;
          // In a row with nothing in it: the row goes, the caret moves up.
          if (r && this.rows > 2 && gridOf(this.read())[r].every((x) => !x)) this.delRow(r, r - 1, c);
          return true;
        },
      },
      // The note has one history; the cell's own is not kept.
      { key: 'Mod-z', run: () => undo(this.view) || true, shift: () => redo(this.view) || true },
      { key: 'Mod-a', run: selectAll },
    ];
  }

  /** A press or a right click on a picture in a closed cell: the cell opens with it picked. */
  openPicture(e, cell) {
    const td = this.td(...cell);
    const n = [...td.querySelectorAll('.lv-img')].indexOf(e.target.closest('.lv-img'));
    if (n < 0 || this.at?.td === td) return false;
    this.open(...cell);
    return this.host.onPicture(this.at.view, e, n);
  }

  press(e) {
    if (e.button) return;
    const cell = this.cellOf(e.target);
    if (!cell) return;
    const link = linkUnder(e);
    const editing = this.at?.td === this.td(...cell);
    const before = this.range ? [this.range.r0, this.range.c0] : this.at && [this.at.r, this.at.c];
    if (e.shiftKey && before && !editing) {
      e.preventDefault();
      this.select(before, cell);
      return;
    }
    if (!editing) {
      e.preventDefault();
      this.select(null);
      if (!link && !this.locked) {
        if (this.openPicture(e, cell)) return;
        this.open(...cell);
        const { view } = this.at;
        view.dispatch({ selection: { anchor: view.posAtCoords({ x: e.clientX, y: e.clientY }, false) } });
      }
    }
    // Dragged over other cells: they are selected as a block.
    track(
      (m) => {
        const to = this.cellOf(document.elementFromPoint(m.clientX, m.clientY) || document.body);
        if (!to || (!this.range && to[0] === cell[0] && to[1] === cell[1])) return;
        m.preventDefault();
        this.select(cell, to);
      },
      () => {
        if (link && !editing && !this.range) this.host.follow(link, { newTab: modKey(e) });
      },
    );
  }

  // ── Selected cells ──

  /** Selects the block between two cells; `null` selects nothing. */
  select(a, b = a) {
    if (a) this.close(false);
    this.range = a && { r0: Math.min(a[0], b[0]), r1: Math.max(a[0], b[0]), c0: Math.min(a[1], b[1]), c1: Math.max(a[1], b[1]), a, b };
    for (const tr of this.table.rows) {
      for (const td of tr.cells) td.classList.toggle('tb-sel', this.inRange(tr.rowIndex, td.cellIndex));
    }
    if (!a) return;
    this.trap.value = ' '; // something to select, or there is no copy event
    this.trap.focus({ preventScroll: true });
    this.trap.select();
  }
  inRange(r, c) {
    const q = this.range;
    return !!q && r >= q.r0 && r <= q.r1 && c >= q.c0 && c <= q.c1;
  }

  rangeKey(e) {
    if (e.isComposing || e.keyCode === 229 || !this.range) return;
    const { a, b, r0, c0 } = this.range;
    const mod = e.metaKey || e.ctrlKey;
    const arrow = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    let run = null;
    if (arrow) {
      const to = [Math.max(0, Math.min(this.rows - 1, b[0] + arrow[0])), Math.max(0, Math.min(this.cols - 1, b[1] + arrow[1]))];
      run = () => (e.shiftKey ? this.select(a, to) : this.go(to[0], to[1], 'end'));
    } else if (e.key === 'Backspace' || e.key === 'Delete') run = () => this.clear();
    else if (e.key === 'Enter' || e.key === 'Tab') {
      run = () => {
        this.select(null);
        this.open(r0, c0, 'all');
      };
    } else if (e.key === 'Escape') run = () => this.leave(1);
    else if (e.key === 'a' && mod) run = () => this.select([0, 0], [this.rows - 1, this.cols - 1]);
    else if (e.key === 's' && mod) run = () => this.host.save();
    else if (e.key.toLowerCase() === 'z' && mod) run = () => (e.shiftKey ? redo : undo)(this.view);
    if (!run) return;
    e.preventDefault();
    e.stopPropagation();
    run();
  }

  /** Puts the selected cells on a clipboard: tabs for spreadsheets, a table for documents. */
  copy(data) {
    const { r0, r1, c0, c1 } = this.range;
    const cells = gridOf(this.read()).slice(r0, r1 + 1).map((row) => row.slice(c0, c1 + 1).map(decode));
    const esc = (s) => s.replace(/[&<>]/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[x]).replace(/\n/g, '<br>');
    data.setData('text/plain', cells.map((row) => row.map((s) => s.replace(/\n/g, ' ')).join('\t')).join('\n'));
    data.setData('text/html', `<table>${cells.map((row) => `<tr>${row.map((s) => `<td>${esc(s)}</td>`).join('')}</tr>`).join('')}</table>`);
  }

  /** Empties the selected cells; whole rows or columns that are already empty go away. */
  clear() {
    if (this.locked || !this.range) return;
    const { r0, r1, c0, c1, a, b } = this.range;
    const table = this.read();
    const { align } = table;
    const grid = gridOf(table);
    const height = r1 - r0 + 1;
    const width = c1 - c0 + 1;
    if (grid.slice(r0, r1 + 1).every((row) => row.slice(c0, c1 + 1).every((x) => !x))) {
      if (width === table.n && r0 > 0) {
        grid.splice(r0, height);
        this.put(grid, align, [Math.min(r0, grid.length - 1), 0]);
      } else if (height === grid.length && width < table.n) {
        for (const row of [...grid, align]) row.splice(c0, width);
        this.put(grid, align, [0, Math.min(c0, align.length - 1)]);
      }
      return;
    }
    for (let r = r0; r <= r1; r++) grid[r].fill('', c0, c1 + 1);
    this.put(grid, align, null);
    this.select(a, b);
  }

  paste(e, r, c) {
    const text = clipboardText(e);
    if (this.locked || !/[\t\n]/.test(text)) return false; // plain words go into the cell as usual
    e.preventDefault();
    const cells = pastedCells(text);
    const table = this.read();
    const { align } = table;
    const grid = gridOf(table);
    const width = Math.max(table.n, c + Math.max(...cells.map((row) => row.length)));
    while (grid.length < r + cells.length) grid.push([]);
    for (const row of [...grid, align]) while (row.length < width) row.push('');
    cells.forEach((row, i) => row.forEach((x, k) => {
      grid[r + i][c + k] = encode(x);
    }));
    return this.put(grid, align, [r + cells.length - 1, c + cells[cells.length - 1].length - 1]);
  }

  // ── Changing the shape: each is one step to undo ──

  /** Writes the table again and opens the cell `want`. */
  put(grid, align, want) {
    const { from, to } = this.read();
    this.close(false);
    this.want = want;
    this.view.dispatch({ changes: { from, to, insert: gridText(grid, align) }, selection: { anchor: from }, userEvent: 'input.table' });
    return true;
  }
  /** `edit(grid, align)` changes both in place. */
  reshape(edit, want) {
    const table = this.read();
    const grid = gridOf(table);
    edit(grid, table.align);
    return this.put(grid, table.align, want);
  }

  addRow(i, c = 0, count = 1) {
    const { from, to, n } = this.read();
    if (count < 0) return this.reshape((grid) => grid.splice(count), [this.rows + count - 1, c]);
    if (count === 1 && i >= this.rows) {
      // One more at the end leaves the rows above as they were written.
      this.close(false);
      this.want = [i, c, 'end'];
      this.view.dispatch({ changes: { from: to, insert: `\n${rowText(blank(n))}` }, selection: { anchor: from }, userEvent: 'input.table' });
      return true;
    }
    return this.reshape((grid) => grid.splice(i, 0, ...Array.from({ length: count }, () => blank(n))), [i, c]);
  }
  addCol(i, count = 1) {
    if (count < 0) return this.reshape((grid, align) => [...grid, align].forEach((row) => row.splice(count)), [0, this.cols + count - 1]);
    return this.reshape((grid, align) => [...grid, align].forEach((row) => row.splice(i, 0, ...blank(count))), [0, i]);
  }
  duplicate(kind, i) {
    if (kind === 'r') return this.reshape((grid) => grid.splice(i + 1, 0, [...grid[i]]), [i + 1, 0]);
    return this.reshape((grid, align) => [...grid, align].forEach((row) => row.splice(i + 1, 0, row[i])), [0, i + 1]);
  }
  delRow(i, r = Math.max(0, i - 1), c = 0) {
    return this.reshape((grid) => grid.splice(i, 1), [r, c]);
  }
  delCol(i) {
    if (this.cols === 1) return this.remove();
    return this.reshape((grid, align) => [...grid, align].forEach((row) => row.splice(i, 1)), [0, Math.max(0, i - 1)]);
  }
  move(kind, from, to) {
    if (from === to) return;
    const shift = (list) => list.splice(to, 0, list.splice(from, 1)[0]);
    if (kind === 'r') this.reshape(shift, [to, 0]);
    else this.reshape((grid, align) => [...grid, align].forEach(shift), [0, to]);
  }
  setAlign(i, side) {
    this.reshape((_, align) => {
      align[i] = side;
    }, [0, i]);
  }
  /** Numbers by size, words by the reader's language; empty cells always last. */
  sort(c, dir) {
    const number = (x) => parseFloat(/^[^\d-]*(-?[\d,]*\.?\d+)/.exec(x)?.[1].replace(/,/g, ''));
    const words = new Intl.Collator(getLang(), { numeric: true });
    return this.reshape((grid) => {
      const rows = grid.splice(1);
      const numbers = rows.every((row) => !row[c] || !Number.isNaN(number(row[c])));
      rows.sort((x, y) => {
        if (!x[c] || !y[c]) return !x[c] - !y[c];
        return dir * (numbers ? number(x[c]) - number(y[c]) : words.compare(decode(x[c]), decode(y[c])));
      });
      grid.push(...rows);
    }, null);
  }
  remove() {
    const { from, to } = this.read();
    this.close(false);
    this.view.dispatch({ changes: { from, to: Math.min(this.view.state.doc.length, to + 1) }, selection: { anchor: from }, userEvent: 'delete.table' });
    this.view.focus();
    return true;
  }

  /** The + bars: a click adds one, pulling adds several, pushing back removes empty ones. */
  pull(e, kind) {
    e.preventDefault();
    if (e.button || this.locked) return;
    const col = kind === 'c';
    const table = this.table.getBoundingClientRect();
    const box = this.box.getBoundingClientRect();
    const size = col ? COL_W : ROW_H;
    const start = col ? e.clientX : e.clientY;
    const grid = gridOf(this.read());
    let spare = 0; // empty ones at the end, which pushing back may remove
    if (col) while (spare < this.cols - 1 && grid.every((row) => !row[this.cols - 1 - spare])) spare++;
    else while (spare < grid.length - 2 && grid[grid.length - 1 - spare].every((x) => !x)) spare++;
    let n = 1;
    track(
      (m) => {
        const d = (col ? m.clientX : m.clientY) - start;
        this.drop.hidden = Math.abs(d) <= 8;
        n = 1;
        if (this.drop.hidden) return;
        n = d > 0 ? Math.min(20, Math.max(1, Math.round(d / size))) : -Math.min(spare, Math.round(-d / size));
        const long = Math.max(2, Math.abs(n) * size);
        const back = n < 0 ? Math.min(long, col ? table.width : table.height) : 0;
        this.drop.className = 'tb-drop tb-ghost';
        this.drop.textContent = n ? `${n > 0 ? '+' : '−'}${Math.abs(n)}` : '';
        this.placeDrop(col
          ? { left: table.right - box.left - back, top: table.top - box.top, width: long, height: table.height }
          : { left: table.left - box.left, top: table.bottom - box.top - back, width: table.width, height: long });
      },
      () => {
        this.drop.hidden = true;
        this.drop.className = 'tb-drop';
        this.drop.textContent = '';
        if (n && col) this.addCol(this.cols, n);
        else if (n) this.addRow(this.rows, 0, n);
      },
    );
  }
  placeDrop(rect) {
    this.drop.hidden = false;
    for (const [side, px] of Object.entries(rect)) this.drop.style[side] = `${px}px`;
  }

  // ── Grips and menu ──

  hideGrips() {
    this.gripC.dataset.on = this.gripR.dataset.on = '';
  }
  /** The grips stand at the column and the row under the pointer, near the table's edges. */
  hover(e) {
    if (this.dragging) return;
    this.hideGrips();
    if (this.locked) return;
    const box = this.box.getBoundingClientRect();
    const table = this.table.getBoundingClientRect();
    const col = e.clientY < table.top + 34 && [...this.table.rows[0].cells].find((x) => {
      const q = x.getBoundingClientRect();
      return e.clientX >= q.left && e.clientX < q.right;
    });
    if (col) {
      const q = col.getBoundingClientRect();
      this.gripC.index = col.cellIndex;
      this.gripC.style.left = `${q.left + q.width / 2 - box.left}px`;
      this.gripC.dataset.on = '1';
    }
    const row = e.clientX < table.left + 60 && [...this.table.rows].slice(1).find((x) => {
      const q = x.getBoundingClientRect();
      return e.clientY >= q.top && e.clientY < q.bottom;
    });
    if (row) {
      const q = row.getBoundingClientRect();
      this.gripR.index = row.rowIndex;
      this.gripR.style.top = `${q.top + q.height / 2 - box.top}px`;
      this.gripR.dataset.on = '1';
    }
  }

  /** A grip dragged moves its column or row; clicked, it opens the menu. */
  grab(e, kind) {
    if (e.button || this.locked) return;
    e.preventDefault();
    const col = kind === 'c';
    const grip = col ? this.gripC : this.gripR;
    const from = grip.index;
    const items = col ? [...this.table.rows[0].cells] : [...this.table.rows].slice(1);
    let to = null;
    grip.setPointerCapture(e.pointerId);
    grip.onpointermove = (m) => {
      if (!this.dragging && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 5) return;
      this.dragging = true;
      const box = this.box.getBoundingClientRect();
      const table = this.table.getBoundingClientRect();
      let k = items.findIndex((x) => {
        const q = x.getBoundingClientRect();
        return col ? m.clientX < q.left + q.width / 2 : m.clientY < q.top + q.height / 2;
      });
      if (k < 0) k = items.length;
      const q = items[Math.min(k, items.length - 1)].getBoundingClientRect();
      const last = k === items.length;
      to = col ? k : k + 1; // the heading row stays first
      this.placeDrop(col
        ? { left: (last ? q.right : q.left) - box.left - 1, top: table.top - box.top, width: 2, height: table.height }
        : { left: table.left - box.left, top: (last ? q.bottom : q.top) - box.top - 1, width: table.width, height: 2 });
    };
    grip.onpointerup = grip.onpointercancel = (up) => {
      grip.onpointermove = grip.onpointerup = grip.onpointercancel = null;
      this.drop.hidden = true;
      const moved = this.dragging;
      this.dragging = false;
      if (up.type === 'pointercancel') return;
      if (!moved) {
        const q = grip.getBoundingClientRect();
        this.menu(q.left, q.bottom + 4, col ? 0 : from, col ? from : 0, kind);
      } else if (to !== null) this.move(kind, from, to > from ? to - 1 : to);
    };
  }

  /** `kind`: 'r' for a row, 'c' for a column, 'both' for a cell. */
  menu(x, y, r, c, kind) {
    const { el, show, close } = popup('', t('de.tableMenu'));
    const add = (label, run, when = true) => {
      if (!when) return;
      const b = popupButton('', label, () => {
        close();
        run();
      });
      b.setAttribute('role', 'menuitem');
      el.append(b);
    };
    const line = () => el.append(make('hr'));
    if (kind !== 'c') {
      add(t('de.rowAbove'), () => this.addRow(r), r > 0);
      add(t('de.rowBelow'), () => this.addRow(r + 1));
      add(t('de.rowUp'), () => this.move('r', r, r - 1), r > 1);
      add(t('de.rowDown'), () => this.move('r', r, r + 1), r > 0 && r < this.rows - 1);
      add(t('de.rowCopy'), () => this.duplicate('r', r), r > 0 && kind === 'r');
      add(t('de.rowDelete'), () => this.delRow(r), r > 0);
      line();
    }
    if (kind !== 'r') {
      add(t('de.colLeft'), () => this.addCol(c));
      add(t('de.colRight'), () => this.addCol(c + 1));
      add(t('de.colToLeft'), () => this.move('c', c, c - 1), c > 0);
      add(t('de.colToRight'), () => this.move('c', c, c + 1), c < this.cols - 1);
      add(t('de.colCopy'), () => this.duplicate('c', c), kind === 'c');
      add(t('de.colDelete'), () => this.delCol(c));
      line();
      if (this.rows > 2) {
        add(t('de.sortUp'), () => this.sort(c, 1));
        add(t('de.sortDown'), () => this.sort(c, -1));
        line();
      }
      add(t('de.alignLeft'), () => this.setAlign(c, 'left'));
      add(t('de.alignCenter'), () => this.setAlign(c, 'center'));
      add(t('de.alignRight'), () => this.setAlign(c, 'right'));
      line();
    }
    add(t('de.tableDelete'), () => this.remove());
    show(x, y);
  }
}

// ── Tables in the document ──────────────────────────────────────────────────

/** Every table that starts at the beginning of a line; one in a list or a quote stays source. */
function findTables(state) {
  const out = [];
  (ensureSyntaxTree(state, state.doc.length, 40) || syntaxTree(state)).iterate({
    enter(node) {
      if (node.name === 'Document') return true;
      if (node.name === 'Table') {
        const { from } = state.doc.lineAt(node.from);
        const { to } = state.doc.lineAt(node.to);
        if (from === node.from) out.push(Decoration.replace({ widget: new TableWidget(state.sliceDoc(from, to)), block: true }).range(from, to));
      }
      return false;
    },
  });
  return Decoration.set(out);
}

export const tables = StateField.define({
  create: findTables,
  update(value, tr) {
    if (tr.isUserEvent('input.type.compose')) return value.map(tr.changes); // see the rule in live.js
    const stale = tr.docChanged || tr.effects.some((e) => e.is(rebuild)) || syntaxTree(tr.state) !== syntaxTree(tr.startState);
    return stale ? findTables(tr.state) : value;
  },
  provide: (field) => [EditorView.decorations.from(field), EditorView.atomicRanges.of((view) => view.state.field(field))],
});

/** The table that ends (`side` -1) or starts (1) exactly at `pos`. */
function tableAt(state, pos, side) {
  let hit = null;
  state.field(tables).between(pos, pos, (from, to) => {
    if ((side < 0 ? to : from) === pos) hit = { from, to };
  });
  return hit;
}
/** The tables drawn at the moment. */
export const drawnTables = (view) => [...view.contentDOM.querySelectorAll('.tb')].map((box) => box.ctl);
const drawnAt = (view, from) => drawnTables(view).find((table) => table.pos === from);

/** The caret goes from the text into the table next to it. */
const enter = (dir) => (view) => {
  const sel = view.state.selection.main;
  if (!sel.empty || view.state.readOnly) return false;
  const line = view.state.doc.lineAt(sel.head);
  const next = dir > 0
    ? tableAt(view.state, line.to + 1, 1) || tableAt(view.state, sel.head, 1)
    : tableAt(view.state, line.from - 1, -1) || tableAt(view.state, sel.head, -1);
  if (!next) return false;
  if (sel.head !== next.from && sel.head !== next.to) {
    const moved = view.moveVertically(sel, dir > 0);
    if (moved.head >= line.from && moved.head <= line.to && moved.head !== sel.head) return false; // a wrapped line: still inside it
  }
  const table = drawnAt(view, next.from);
  if (!table) return false;
  if (dir > 0) table.open(0, 0, 'start');
  else table.open(table.rows - 1, 0, 'end');
  return true;
};
const enterFromEdge = (dir) => (view) => {
  const sel = view.state.selection.main;
  const line = view.state.doc.lineAt(sel.head);
  return sel.empty && sel.head === (dir > 0 ? line.to : line.from) && enter(dir)(view);
};

/** Backspace right under a table goes into its last cell instead of joining the lines. */
function backInto(view) {
  const sel = view.state.selection.main;
  const line = view.state.doc.lineAt(sel.head);
  const above = sel.empty && sel.head === line.from && tableAt(view.state, line.from - 1, -1);
  const table = above && drawnAt(view, above.from);
  if (!table) return false;
  table.open(table.rows - 1, table.cols - 1, 'end');
  return true;
}

/** How `pos` stands to a table: at its 'end', its 'start', on the line 'under' it, or null. */
export function besideTable(state, pos) {
  const line = state.doc.lineAt(pos);
  if (tableAt(state, pos, -1)) return 'end';
  if (tableAt(state, pos, 1)) return 'start';
  return line.from && tableAt(state, line.from - 1, -1) ? 'under' : null;
}

/** Text typed right next to a table must not become a row of it: a blank line goes in between.
 *  (Composed text cannot be changed on the way; live.js adds the line when it is confirmed.) */
const keepApart = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('input') || tr.isUserEvent('input.table') || tr.isUserEvent('input.type.compose')) return tr;
  const { doc, selection } = tr.startState;
  const { head, empty } = selection.main;
  const where = empty && besideTable(tr.startState, head);
  if (!where) return tr;
  const typed = [];
  tr.changes.iterChanges((from, to, _a, _b, text) => typed.push({ from, to, text: text.toString() }));
  const [{ from, to, text }] = typed;
  if (typed.length !== 1 || from !== head || to !== head || !text) return tr;
  if (where === 'under' && (/^[|\n]/.test(text) || doc.lineAt(head).length)) return tr;
  const before = { end: '\n\n', under: '\n', start: '' }[where];
  const after = where === 'start' ? '\n\n' : '';
  return {
    changes: { from: head, insert: before + text + after },
    selection: { anchor: head + before.length + text.length },
    userEvent: 'input.type',
    scrollIntoView: true,
  };
});

// ── New tables ──────────────────────────────────────────────────────────────

/** Writes a table over `from`–`to`, with a blank line where text is next to it, and opens a cell. */
function insertAt(view, from, to, grid, cell) {
  const { doc } = view.state;
  const before = from > 0 && doc.lineAt(from - 1).length ? '\n' : '';
  let after = '';
  if (to >= doc.length) after = '\n\n';
  else if (doc.lineAt(to + 1).length) after = '\n';
  const at = from + before.length;
  view.dispatch({
    changes: { from, to, insert: before + gridText(grid, blank(grid[0].length)) + after },
    selection: { anchor: at },
    userEvent: 'input.table',
    scrollIntoView: true,
  });
  drawnAt(view, at)?.open(...cell);
}

/** A new table where the caret is: `rows` counts the rows under the heading; `cells` fills it. */
export function insertTable(view, cols = 3, rows = 2, cells) {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const beside = besideTable(state, line.from);
  const grid = cells || Array.from({ length: rows + 1 }, () => blank(cols));
  if (!line.length && beside !== 'under') {
    insertAt(view, line.from, line.to, grid, [0, 0]);
    return;
  }
  // After this line, or after the table the caret is next to.
  const { to } = (beside && (tableAt(state, line.from - 1, -1) || tableAt(state, line.from, 1))) || line;
  view.dispatch({ changes: { from: to, insert: '\n\n' }, selection: { anchor: to + 2 }, userEvent: 'input.table' });
  insertAt(view, to + 2, to + 2, grid, [0, 0]);
}

/** `| a | b |` and Enter: the rest of the table is made. */
function completeHeader(view) {
  const { state } = view;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  if (!sel.empty || sel.head !== line.to || !/^\|.*[^\s|].*\|\s*$/.test(line.text)) return false;
  if (syntaxTree(state).resolveInner(line.from, 1).name.startsWith('Table')) return false;
  const head = cellTexts(line.text).map((c) => c.trim());
  if (head.length < 2) return false;
  insertAt(view, line.from, line.to, [head, blank(head.length)], [1, 0]);
  return true;
}

/** Spreadsheet cells pasted into the text become a table. */
const pasteTable = EditorView.domEventHandlers({
  paste(e, view) {
    const lines = clipboardText(e).split('\n');
    if (view.state.readOnly || lines.length < 2 || !lines.every((l) => l.includes('\t'))) return false;
    const rows = lines.map((l) => l.split('\t'));
    const n = Math.max(...rows.map((row) => row.length));
    e.preventDefault();
    insertTable(view, n, rows.length - 1, rows.map((row) => Array.from({ length: n }, (_, k) => encode(row[k] || ''))));
    return true;
  },
});

const SIZE_COLS = 8;
const SIZE_ROWS = 6;

/** A grid under `button` to choose the size of a new table from. */
export function pickSize(view, button) {
  const { el, show, close } = popup('tb-size', t('de.pickSize'), () => view.focus());
  const squares = make('div', 'tb-size-grid');
  const words = make('p');
  const mark = (c, r) => {
    words.textContent = c ? t('de.size', { c, r }) : t('de.pickSize');
    [...squares.children].forEach((x, i) => x.classList.toggle('on', i % SIZE_COLS < c && Math.floor(i / SIZE_COLS) < r));
  };
  for (let i = 0; i < SIZE_COLS * SIZE_ROWS; i++) {
    const c = (i % SIZE_COLS) + 1;
    const r = Math.floor(i / SIZE_COLS) + 1;
    const b = popupButton('', '', () => {
      close();
      insertTable(view, c, r);
    });
    b.setAttribute('role', 'menuitem');
    b.setAttribute('aria-label', t('de.size', { c, r }));
    b.onmouseenter = b.onfocus = () => mark(c, r);
    squares.append(b);
  }
  el.append(squares, words);
  mark(0, 0);
  const q = button.getBoundingClientRect();
  show(q.left, q.bottom + 6);
}

export const tableEditing = [
  tables,
  keepApart,
  pasteTable,
  Prec.high(keymap.of([
    { key: 'ArrowDown', run: enter(1) },
    { key: 'ArrowRight', run: enterFromEdge(1) },
    { key: 'ArrowUp', run: enter(-1) },
    { key: 'ArrowLeft', run: enterFromEdge(-1) },
    { key: 'Backspace', run: backInto },
    { key: 'Enter', run: completeHeader },
  ])),
];
