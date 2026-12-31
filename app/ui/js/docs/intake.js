// Pictures that come into a note from outside (GPL-3.0-only): pasted, dropped,
// or pasted as the path of a file. The host copies them into the notes' folder
// and says how to write them; that takes a moment, so their place in the text
// is held meanwhile and moves along with what is typed.
import { EditorView, StateEffect, StateField, syntaxTree } from '../../vendor/codemirror/codemirror.js';
import { PICTURE_FILE } from './picture.js';
import { besideTable, docHost, tables } from './table.js';

const hold = StateEffect.define();
const letGo = StateEffect.define();

/** Places that wait for their picture: `{ id, from, to }`. */
const held = StateField.define({
  create: () => [],
  update(list, tr) {
    let now = list;
    if (now.length && tr.docChanged) {
      now = now.map(({ id, from, to }) => {
        const start = tr.changes.mapPos(from, from === to ? -1 : 1);
        return { id, from: start, to: Math.max(start, tr.changes.mapPos(to, -1)) };
      });
    }
    for (const e of tr.effects) {
      if (e.is(hold)) now = [...now, e.value];
      if (e.is(letGo)) now = now.filter((x) => x.id !== e.value);
    }
    return now;
  },
});

/** The file a pasted line means when it is nothing but the path of a picture, else ''. */
export function picturePath(line) {
  let s = line.trim().replace(/^(['"])(.*)\1$/, '$2');
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.host && u.host !== 'localhost') return '';
      s = decodeURIComponent(u.pathname).replace(/^\/([a-z]:)/i, '$1');
    } catch {
      return '';
    }
  } else if (/^[/~]/.test(s)) s = s.replace(/\\(.)/g, '$1'); // as a terminal writes a space
  return PICTURE_FILE.test(s) && /^(\/[^/]|~\/|[a-z]:[\\/])/i.test(s) ? s : '';
}

/** The words that came with pasted files say nothing more than the files do: their names, or where they are from. */
const onlyNames = (text, files) => text.split('\n').every((line) => {
  const s = line.trim();
  return !s || /^(https?|file):\/\/\S+$/i.test(s) || files.some((f) => s === f.name || s.endsWith(`/${f.name}`));
});

/** Writes the pictures over `from`–`to`: on lines of their own there, else between the words. The caret goes behind them, so they show at once. */
function write(view, names, { id, from, to }) {
  const { state } = view;
  const { doc } = state;
  const line = doc.lineAt(from);
  const inCell = !state.field(tables, false);
  const alone = !inCell && !doc.sliceString(line.from, from).trim() && !doc.sliceString(to, doc.lineAt(to).to).trim();
  const beside = !inCell && besideTable(state, from);
  const before = { end: '\n\n', under: alone ? '\n' : '' }[beside] || '';
  let text = names.map((n) => `![[${n}]]`).join(alone || beside === 'end' ? '\n' : ' ');
  const next = doc.lineAt(to).number < doc.lines ? doc.line(doc.lineAt(to).number + 1) : null;
  if (beside === 'start') text += '\n\n';
  else if (alone || beside === 'end') text += next && !next.length ? '' : '\n';
  else if (doc.sliceString(to, to + 1) !== ' ') text += ' ';
  const behind = /\s$/.test(text) ? 0 : 1; // over the space or line end that was there
  const { main } = state.selection;
  view.dispatch({
    changes: { from, to, insert: before + text },
    ...(main.empty && main.head === to ? { selection: { anchor: from + before.length + text.length + behind }, scrollIntoView: true } : {}),
    effects: letGo.of(id),
    userEvent: 'input.table.picture', // it keeps its own distance from a table
  });
}

/** `items`: `[{ file } | { path }]`. They go over `from`–`to`, unless the words there were changed meanwhile. */
function take(view, items, from, to = from) {
  const host = view.state.facet(docHost);
  const id = {};
  const words = view.state.sliceDoc(from, to);
  view.dispatch({ effects: hold.of({ id, from, to }) });
  return host.takeIn(items, () => view.dom.isConnected, (names) => {
    const place = view.state.field(held).find((x) => x.id === id);
    if (names.length && !view.state.readOnly && view.state.sliceDoc(place.from, place.to) === words) write(view, names, place);
    else view.dispatch({ effects: letGo.of(id) });
  });
}

/** Source code and links keep what is pasted into them as it is. */
function isPlain(state, pos) {
  for (let n = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (/Code|^(Link|Image|URL|WebLink|Autolink|WikiLink|WikiEmbed|HTMLBlock)$/.test(n.name)) return true;
  }
  return false;
}

function paste(e, view) {
  const data = e.clipboardData;
  if (!data || view.state.readOnly) return false;
  const text = data.getData('text/plain').replace(/\r\n?/g, '\n').trim();
  const files = [...data.files];
  const pictures = files.filter((f) => f.type.startsWith('image/'));
  const { from } = view.state.selection.main;
  if (pictures.length && onlyNames(text, files)) {
    e.preventDefault();
    if (!view.state.selection.main.empty) view.dispatch(view.state.replaceSelection(''));
    take(view, pictures.map((file) => ({ file })), from);
    return true;
  }
  const paths = text ? text.split('\n').map(picturePath) : [];
  if (!paths.length || !paths.every(Boolean) || isPlain(view.state, from)) return false;
  // The path itself comes first: it stays when there is no such picture, and
  // one undo brings it back.
  e.preventDefault();
  view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.paste', scrollIntoView: true });
  const { head } = view.state.selection.main;
  take(view, paths.map((path) => ({ path, quiet: true })), head - text.length, head);
  return true;
}

// ── Dropping ────────────────────────────────────────────────────────────────

let mark = null;
/** Where it would go: the place in the text at this point of the window; never inside a table. */
function placeAt(view, x, y) {
  const pos = view.posAtCoords({ x, y }, false);
  for (let n = syntaxTree(view.state).resolveInner(view.state.doc.lineAt(pos).from, 1); n; n = n.parent) if (n.name === 'Table') return n.to;
  return pos;
}
/** A line in the text where a dragged picture would go; without a point it goes away. */
export function showDrop(view, x, y) {
  const at = x === undefined || view.state.readOnly ? null : view.coordsAtPos(placeAt(view, x, y));
  if (!at) {
    mark?.remove();
    mark = null;
    return;
  }
  if (!mark) {
    mark = document.createElement('div');
    mark.className = 'de-drop';
    (document.getElementById('stage') || document.body).append(mark);
  }
  Object.assign(mark.style, { left: `${at.left - 1}px`, top: `${at.top}px`, height: `${at.bottom - at.top}px` });
}
export function dropAt(view, items, x, y) {
  showDrop(view);
  if (view.state.readOnly) return;
  const pos = placeAt(view, x, y);
  view.focus();
  view.dispatch({ selection: { anchor: pos } });
  take(view, items, pos);
}

/** Has pictures chosen in the system's window and puts them where the caret is. */
export function choosePictures(view) {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', multiple: true });
  input.onchange = () => {
    if (!view.dom.isConnected || view.state.readOnly || !input.files.length) return;
    view.focus();
    take(view, [...input.files].map((file) => ({ file })), view.state.selection.main.head);
  };
  input.click();
}

const carriesFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');

export const intake = [
  held,
  EditorView.domEventHandlers({
    paste,
    dragover(e, view) {
      if (!carriesFiles(e)) return false;
      e.preventDefault();
      showDrop(view, e.clientX, e.clientY);
      return true;
    },
    dragleave(e, view) {
      if (!view.dom.contains(e.relatedTarget)) showDrop(view);
      return false;
    },
    drop(e, view) {
      showDrop(view);
      const pictures = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
      if (!pictures.length) return false;
      e.preventDefault();
      dropAt(view, pictures.map((file) => ({ file })), e.clientX, e.clientY);
      return true;
    },
  }),
];
