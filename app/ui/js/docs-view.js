// Documents place: one folder of Markdown notes on this computer.
//
// Left the folders and notes, then the note that is open, and beside it, when
// wanted, its outline or the notes around it. What is on the disk
// is looked at when the place is opened, when Prism comes to the front and
// after every change made here; nothing asks for it in between.

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, morph, $, debounce, fmtDateTime, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { t, onLang, getLang } from './i18n.js';
import { bytesToBase64 } from './attachments.js';
import { openMenuAt, openMenuAtPoint, writeClipboard } from './contextmenu.js';
import { choiceDialog, confirmDialog, promptDialog } from './dialogs.js';
import { formModal, formHead, focusOnOpen } from './form-modal.js';
import { noteKeeper } from './docs/note.js';
import { webPage } from './docs/web.js';
import { refreshNames, linkTo } from './docs/names.js';
import { closePeek, peek } from './docs/peek.js';
import { openUrl } from './providers/chatgpt.js';
import { tabsHtml, tabName, tabIcon, settleRow, dragTabs } from './docs/tabs.js';
import { dragRows, mayGo } from './docs/carry.js';
import { createMap } from './docs/map.js';
import { createSide } from './docs/side.js';
import { createProps } from './docs/props.js';
import { shape } from './docs/graph-data.js';
import { closestOf, partQuery } from './parts.js';
import { describe, redraw } from './theme-hooks.js';
import { group, rowData, treeHtml, treeData, recentHtml, foundHtml, foundData, hitsHtml, hitsData, linksHtml, linksData, isNote, isPicture, titleOf, nameOf, dirOf } from './docs/tree.js';

const RECENT = 5;
const GRAPH = ':graph'; // the graph's tab among the paths that are remembered; no file is called that
const PICTURE_LIMIT = 25 * 1024 * 1024; // as docs.rs

let root;
let ask;
let where = null; // docs_state: { folder, exists, suggested }
let entries = [];
let tree = group([]);
let order = {}; // folders arranged by hand: path → names
let truncated = false;
let query = '';
let hits = []; // what the notes themselves have of it
let names = []; // { path, title, aliases }: what a [[link]] can lead to
let about = null; // docs_about of the note in front, with its path
let openNames = false;
let opened = new Set(); // folders that stand open
let more = new Set(); // folders whose long list is shown whole
let recent = [];
let tabs = []; // { id, kind: 'note' | 'picture' | 'graph' | 'empty', path, snap?, src? }
let shown = null; // the tab in front
let closed = []; // paths of closed tabs, the last one at the end
let ids = 0;
let editor = null;
let composing = 0; // when the last composition in the title ended
let looking = null;
let naming = null; // the title on its way to being the file's name
let last = ''; // the note that was in front the last time: the light in the whole graph
let map = null; // docs/map.js, made when its tab is first opened
let side = null; // docs/side.js
let props = null; // docs/props.js
let queue = Promise.resolve(); // one tab after the other comes to the front

// The editor is a big module; it is read when the first note is opened.
let editorMod = null;
const loadEditor = () => (editorMod ??= import('./docs/editor.js'));

const words = (e) => {
  const c = String(e?.message || e).replace(/^Error:\s*/, '');
  const k = `dv.err.${c.split(':')[0]}`;
  return t(k) === k ? t('err.generic', { e: c }) : t(k);
};
const fail = (e) => emit('toast', { level: 'error', text: words(e) });
const call = (cmd, args) => transport.call(cmd, args);
const entryOf = (path) => entries.find((e) => e.path === path);
const abs = (path) => {
  const f = where.folder.replace(/[\\/]+$/, '');
  const s = f.includes('\\') ? '\\' : '/';
  return path ? `${f}${s}${path.replaceAll('/', s)}` : f;
};

const keeper = noteKeeper({
  text: () => (editor?.view.composing ? null : editor?.text()),
  changed: () => drawState(),
  theirs: (n) => {
    editor?.setText(n.text);
    editor?.setReadOnly(n.readonly);
    count();
  },
  saved: (e) => {
    const was = entryOf(e.path);
    if (was) Object.assign(was, e);
    drawnAgain();
  },
});

/** `ask(text)`: starts a conversation with `text` in its box. */
export function initDocsView(el, fns) {
  root = el;
  ({ ask } = fns);
  root.addEventListener('click', onClick);
  root.addEventListener('auxclick', onAuxClick);
  root.addEventListener('mousedown', (e) => e.button === 1 && closestOf(e, '.dv-row-hit, [data-dv-hit], [data-tab]:not(.ds)') && e.preventDefault());
  side = createSide({
    load: () => loadGraph(),
    headings: () => editor?.headings() || [],
    topLine: () => editor?.lineAt($('.dv-page', root), 90) || 0,
    goTo: (line) => editor?.scrollTo(line),
    onOpen: (n, e) => openNode(n, e.metaKey || e.ctrlKey),
    onMenu: nodeMenu,
    onMap: openMap,
  });
  props = createProps({
    editor: () => editor,
    readOnly: () => !!keeper.note?.readonly,
    tags: () => call('docs_tags'),
    inUse: () => call('docs_props'),
    notes: noteNames,
    known: (target) => !editor || editor.known(target),
    onFollow: (target, how) => followLink(target, how),
    onOpen: (address, how) => openAddress(address, how),
    onHover: (link, e) => lookAt(link, e),
    onTag(tag) {
      query = `#${tag}`;
      draw();
      search();
    },
    composes,
  });
  // A scroll does not bubble.
  root.addEventListener('scroll', (e) => e.target.matches?.('.dv-page') && side.scrolled(), true);
  dragTabs(root, (id, to) => {
    const tab = tabs.find((x) => x.id === id);
    tabs = tabs.filter((x) => x !== tab);
    tabs.splice(to, 0, tab);
    remember();
    draw();
  });
  dragRows(root, {
    drop: carry,
    unfold: (dir) => {
      opened.add(dir);
      remember();
      draw();
    },
  });
  document.addEventListener('keydown', onTabKey);
  window.addEventListener('resize', debounce(() => state.view === 'docs' && settleRow(root), 120));
  root.addEventListener('contextmenu', onContext);
  root.addEventListener('input', onInput);
  root.addEventListener('keydown', onKey);
  root.addEventListener('focusout', onLeaveField);
  root.addEventListener('compositionend', (e) => {
    composing = performance.now();
    if (closestOf(e, '[data-dv-q]')) search();
  });
  listenForDrops();
  tellThemes();
  on('view', (v) => v !== 'docs' && keeper.save());
  // The AI changed one, or a change by it was taken back.
  on('notes-changed', async () => {
    if (state.view !== 'docs') return;
    await looking;
    look();
  });
  window.addEventListener('blur', () => {
    props.flush();
    keeper.save();
  });
  window.addEventListener('focus', () => state.view === 'docs' && look());
  onLang(() => {
    if (where) draw();
    props.draw();
    editor?.refresh();
    drawLinks();
  });
}

/** `path`: the note to open, at that `part` of it. */
export async function showDocs(path, part = '') {
  await looking;
  await look();
  if (!path) return;
  if (entryOf(path)) await open(path, { newTab: true, part });
  else fail('not_found');
}

// ── The folder ──────────────────────────────────────────────────────────────

/** Looks at the folder again, and at the open note's file. One look at a time. */
function look() {
  return (looking ??= (async () => {
    try {
      const before = where?.folder;
      where = await call('docs_state');
      const had = entries;
      if (!where.exists) entries = [];
      else ({ entries, truncated, order = {} } = await call('docs_tree'));
      names = entries.length ? await call('docs_names') : [];
      tree = group(entries, order);
      if (before !== where.folder) await enter();
      else if (where.exists) prune();
      draw();
      if (editor && had.map((e) => e.path).join('\n') !== entries.map((e) => e.path).join('\n')) editor.refresh();
      lookAround();
      drawnAgain();
      if (where.exists && keeper.note) await keeper.seen(entryOf(keeper.note.path));
    } catch (e) {
      fail(e);
    } finally {
      looking = null;
    }
  })());
}

/** Another folder: what stood open in it the last time. */
async function enter() {
  drop();
  tabs = [];
  closed = [];
  query = '';
  more = new Set();
  last = '';
  map?.forget();
  side.forget();
  const kept = (lsGet('docs', {}) || {})[where.folder] || {};
  opened = new Set(kept.opened || []);
  recent = kept.recent || [];
  if (!where.exists) return;
  tabs = (kept.tabs || []).filter((p) => p === GRAPH || entryOf(p)).map((path) => tabOf(path));
  last = entryOf(kept.last) && isNote(kept.last) ? kept.last : '';
  const tab = tabs.find((x) => idOf(x) === kept.last) || tabs[0];
  if (tab) await show(tab, { quiet: true });
}

/** Tabs whose file is gone are closed. The one in front asks first: its text may be the only one. */
function prune() {
  if (truncated) return;
  tabs = tabs.filter((x) => x === shown || !x.path || entryOf(x.path));
}

function remember() {
  if (!where?.folder) return;
  lsSet('docs', { ...(lsGet('docs', {}) || {}), [where.folder]: { opened: [...opened], recent, tabs: tabs.map(idOf).filter(Boolean), last: shown ? idOf(shown) : '' } });
}

async function useFolder(path, create = false) {
  if (!path) return;
  if (!(await leaving())) return;
  try {
    await call('docs_open', { path, create });
    await look();
  } catch (e) {
    fail(e);
  }
}

/** The system's folder dialog; a browser has none, so there it asks for the path. */
const chooseFolder = () => (transport.pickFolder
  ? transport.pickFolder().catch(() => null)
  : promptDialog({ title: t('dv.pathTitle'), body: t('folder.browserHint'), value: where?.suggested || '', confirm: t('common.confirm') }));

// ── The open notes ──────────────────────────────────────────────────────────

const tabOf = (path = '') => ({ id: String(++ids), kind: !path ? 'empty' : path === GRAPH ? 'graph' : isNote(path) ? 'note' : 'picture', path: path === GRAPH ? '' : path });
const idOf = (tab) => (tab.kind === 'graph' ? GRAPH : tab.path);

/** Whether everything written is on the disk, so that the note may be left. */
async function settled() {
  editor?.settle();
  await null;
  await relinking;
  if (await keeper.save()) return true;
  if (editor?.view.composing) return false;
  $('.dv-alert', root)?.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(5px)' }, { transform: 'translateX(-4px)' }, { transform: 'none' }], { duration: 220 });
  if (!keeper.note?.problem) fail(keeper.note?.error || 'no_version');
  return false;
}

/** The same, and a title that is being written becomes the file's name first. */
async function leaving() {
  const f = $('.dv-title', root);
  if (f && f === document.activeElement) f.blur();
  props.flush();
  await naming;
  await editor?.arrived();
  return settled();
}

/** Takes the editor away. */
function drop() {
  closePeek();
  editor?.destroy();
  editor = null;
  keeper.close();
  shown = null;
}

/**
 * Brings a tab to the front. One that is not in the row yet takes the place of
 * the tab in front, or stands beside it (`beside`). There is only one editor:
 * a tab that is left keeps its text, undo history and place as a snapshot.
 */
function show(tab, how = {}) {
  const run = queue.then(() => bring(tab, how));
  queue = run.catch(() => {});
  return run;
}

async function bring(tab, { quiet = false, title = false, beside = false, line = 0, part = '' } = {}) {
  if (tab === shown) {
    if (line) goToLine(line);
    if (part) goToPart(part);
    if (!quiet) editor?.focus();
    return true;
  }
  if (!(await leaving())) return false;
  let n = null;
  let mod = null;
  try {
    if (tab.kind === 'note') {
      mod = await loadEditor();
      n = await keeper.open(tab.path);
    } else if (tab.kind === 'picture') tab.src = (await call('file_read', { path: abs(tab.path) })).data_url || '';
  } catch (e) {
    if (!quiet) fail(e);
    return false;
  }
  // From here to the new editor nothing waits, so no key falls in between.
  closePeek();
  const old = shown;
  if (editor && old) old.snap = editor.snapshot();
  editor?.destroy();
  editor = null;
  if (!n) keeper.close();
  if (!tabs.includes(tab)) {
    const at = tabs.indexOf(old);
    if (at < 0) tabs.push(tab);
    else tabs.splice(beside ? at + 1 : at, beside ? 0 : 1, tab);
  }
  shown = tab;
  about = null;
  openNames = false;
  if (n) {
    last = tab.path;
    recent = [tab.path, ...recent.filter((p) => p !== tab.path)].slice(0, 30);
    for (let d = dirOf(tab.path); d; d = dirOf(d)) opened.add(d);
  }
  remember();
  draw();
  drawLinks();
  if (n) {
    const host = $('.dv-editor', root);
    host.replaceChildren();
    $('.dv-page', root).scrollTop = 0;
    editor = mod.createDocEditor({
      parent: host,
      text: n.text,
      readOnly: n.readonly,
      notes: noteNames,
      onChange: typed,
      onFront: () => props.draw(),
      onFollow: followLink,
      onOpen: openAddress,
      onHover: lookAt,
      readNote: readNamed,
      onNameBlock: nameBlock,
      onHeading: (h) => (relinking = relinking.then(() => headingRenamed(h)).catch(fail)),
      onSave: () => keeper.save(),
      resolveImage: pictureIn,
      loadImage: (url) => call('docs_web_picture', { url }),
      onPictures: takePictures,
      onMenu: (e, items) => openMenuAtPoint(e.clientX, e.clientY, items),
    });
    if (tab.snap) {
      editor.restore(tab.snap);
      tab.snap = null;
      editor.setReadOnly(n.readonly);
      editor.setText(n.text); // it may have been changed elsewhere meanwhile
    }
    props.mount($('.dv-props', root));
    drawSide();
    lookAround();
    count();
    if (line) goToLine(line);
    if (part) goToPart(part);
    side.typed();
    if (title) {
      const f = $('.dv-title', root);
      f.focus();
      f.select();
    } else if (!quiet) editor.focus();
  }
  return true;
}

function goToLine(n) {
  if (!editor) return;
  const { doc } = editor.view.state;
  const { from } = doc.line(Math.min(Math.max(1, n), doc.lines));
  editor.view.dispatch({ selection: { anchor: from }, scrollIntoView: true });
}

/** `[[Note#Heading]]`, `[[Note#^block]]`: to that part, when it is there. */
function goToPart(part) {
  const line = editor?.lineOf(part);
  if (line) editor.scrollTo(line);
}

// ── The graph ───────────────────────────────────────────────────────────────

const topFolders = () => (tree.kids.get('') || []).filter((e) => e.dir).map((e) => e.path);
const loadGraph = async (args = {}) => {
  const folders = topFolders();
  return shape(await call('docs_graph', { folders, ...args }), folders);
};

/** Notes or links may be others now: the graph that is on the screen is asked for again. */
const drawnAgain = debounce(() => {
  if (state.view !== 'docs' || !where?.exists) return;
  if (shown?.kind === 'graph') map.refresh().catch(fail);
  else side.refresh();
}, 300);

function openMap() {
  const there = tabs.find((x) => x.kind === 'graph');
  return there ? show(there) : show(tabOf(GRAPH), { beside: !!shown && shown.kind !== 'empty' });
}

/** A note in a graph was clicked. One that is not written yet is made, when that is meant. */
async function openNode({ path, title, missing, from = '' }, beside = false) {
  if (!missing) {
    await open(path, { newTab: beside });
    return;
  }
  if (!(await confirmDialog({ title: t('dg.makeTitle', { name: title }), body: t('dg.makeBody'), confirm: t('pp.create') }))) return;
  await newNote(dirOf(from), { title, write: true });
}
const nodeMenu = (n, x, y) => openMenuAtPoint(x, y, n.missing ? [{ id: 'new', icon: 'file-edit', label: t('dv.new'), run: () => openNode(n) }] : [{ id: 'open', icon: 'file', label: t('dg.open'), run: () => openNode(n) }, ...menuOf(n.path)]);

/** Asks who links to the note in front, and puts it under the text. */
async function lookAround() {
  const path = shown?.kind === 'note' ? shown.path : '';
  const now = path ? await call('docs_about', { path }).catch(() => null) : null;
  if (path !== (shown?.kind === 'note' ? shown.path : '')) return;
  about = now;
  drawLinks();
}

function drawLinks() {
  const el = root && $('.dv-links', root);
  if (el) setHtml(el, about ? linksHtml(about, openNames) : '');
  redraw('docs-links');
}

/** Opens a note or a picture: where it already is, else in the tab in front or in a new one. */
function open(path, { newTab = false, ...how } = {}) {
  if (!isNote(path) && !isPicture(path)) return openOutside(path);
  const there = tabs.find((x) => x.path === path);
  // The graph stays where it is; what is opened from it stands beside it.
  return there ? show(there, how) : show(tabOf(path), { ...how, beside: (newTab && shown?.kind !== 'empty') || shown?.kind === 'graph' });
}

const openOutside = (path) => call('docs_open_file', { path }).catch((e) => fail(/unknown command/.test(e?.message) ? 'unsupported' : e));

const newTab = () => (shown?.kind === 'empty' ? null : show(tabs.find((x) => x.kind === 'empty') || tabOf(), { beside: true }));

/** `lost`: its text is given up, or its file is in the Trash. */
async function closeTab(tab, { lost = false } = {}) {
  if (!tab || !tabs.includes(tab)) return;
  if (tab === shown) {
    if (!lost && !(await leaving())) return;
    const at = tabs.indexOf(tab);
    drop();
    tabs = tabs.filter((x) => x !== tab);
    if (tab.path && !lost) closed = [...closed, tab.path].slice(-20);
    const next = tabs[Math.min(at, tabs.length - 1)];
    if (next && (await show(next))) return;
  } else {
    tabs = tabs.filter((x) => x !== tab);
    if (tab.path) closed = [...closed, tab.path].slice(-20);
  }
  remember();
  draw();
}

async function reopen() {
  let path = closed.pop();
  while (path && (!entryOf(path) || tabs.some((x) => x.path === path))) path = closed.pop();
  if (path) await open(path, { newTab: true });
}

function step(by) {
  if (tabs.length > 1) show(tabs[(tabs.indexOf(shown) + by + tabs.length) % tabs.length]);
}

// ── What the text leads to ──────────────────────────────────────────────────

const noteNames = () => names;
const fold = (s) => s.normalize('NFC').toLowerCase();
/** A clicked link. To a note that is not there yet: it is made. */
async function followLink(target, { newTab: beside = false } = {}) {
  const [first, ...rest] = target.split('#');
  const name = first.trim();
  const part = rest.join('#');
  if (!name) {
    if (part) goToPart(part);
    return;
  }
  const path = await call('docs_resolve', { from: shown?.path || '', target: name }).catch(() => null);
  if (path) {
    open(path, { newTab: beside, part });
    return;
  }
  const dir = dirOf(name);
  await newNote(dir && entryOf(dir)?.dir ? dir : dirOf(shown?.path || ''), { title: nameOf(name), beside, write: true });
}

/** The pointer is on a link in the text: what it leads to is shown beside it. */
function lookAt(link, e) {
  const { path } = shown;
  const text = () => editor?.view.state.doc.toString();
  peek(e.target.closest('.lv-link'), e, { ...link, from: path, text }, (to, how) => (to === path && !how.newTab ? goToPart(how.part) : open(to, how)));
}

/** The text of the note a link of that name means. */
async function readNamed(name) {
  const path = await call('docs_resolve', { from: shown?.path || '', target: name });
  if (!path || !isNote(path)) return null;
  return path === shown?.path ? editor.view.state.doc.toString() : (await call('docs_read', { path })).text;
}

/** A block of the note of that name gets the name a link to it was just written with. */
async function nameBlock(name, { line, insert, was }) {
  try {
    const path = await call('docs_resolve', { from: shown?.path || '', target: name });
    if (path === shown?.path) {
      const { doc } = editor.view.state;
      const l = line <= doc.lines ? doc.line(line) : null;
      if (l?.text !== was) throw new Error('changed_on_disk');
      editor.view.dispatch({ changes: { from: l.to, insert }, userEvent: 'input.complete' });
      return;
    }
    const n = await call('docs_read', { path });
    const lines = n.text.split('\n');
    if (n.readonly || lines[line - 1] !== was) throw new Error('changed_on_disk');
    lines[line - 1] += insert;
    await call('docs_save', { path, text: lines.join('\n'), eol: n.eol, expected_mtime_ms: n.mtime_ms, keep: false });
    await looking;
    await look();
  } catch {
    emit('toast', { level: 'error', text: t('dv.err.noName', { name }) });
  }
}

// A heading of the note got other words, and the links to it get them as well.
let relinking = Promise.resolve();
async function headingRenamed({ was, now, i, j }) {
  const path = keeper.note?.path;
  const ed = editor;
  if (!path || !ed) return;
  const text = () => ed.view.state.doc.toString();
  const used = await call('docs_headings_used', { path, text: text() });
  const { renamedParts } = await import('./docs/parts.js');
  const parts = renamedParts(was, now, i, j, used);
  if (!Object.keys(parts).length) return;
  const back = Object.fromEntries(Object.entries(parts).map(([a, b]) => [b, a]));
  const relink = async (args) => {
    const done = await call('docs_relink', { path, text: text(), ...args });
    // The links of the note itself change where one writes: between two keys, never within a word.
    for (let k = 0, at = text(), { own } = done; own.length && ed === editor && k < 50; k++) {
      if (ed.change(at, own)) break;
      await new Promise((r) => setTimeout(r, 120));
      at = text();
      ({ own } = await call('docs_relink', { path, text: at, parts: args.parts, only: [] }));
    }
    if (done.left.length) emit('toast', { level: 'error', text: t('dv.touchLeft', { names: done.left.map(titleOf).join(t('dv.comma')) }) });
    if (done.changed.length) await look();
    return done.changed;
  };
  const changed = await relink({ parts });
  const n = changed.length;
  if (n) emit('toast', { level: 'success', text: t(n === 1 ? 'dv.relinked1' : 'dv.relinked', { n, name: now[j].text }), action: { label: t('dv.undo'), run: () => relink({ parts: back, only: changed }).catch(fail) } });
}

/** Opens what a `[words](address)` or a bare address leads to: a web page in the browser, else a file of this folder. */
async function openAddress(address, { newTab: beside = false } = {}) {
  const page = webPage(address);
  if (page) return openUrl(page);
  if (/^[a-z][a-z0-9+.-]*:/i.test(address)) return fail('unsupported');
  let [target, part = ''] = address.split('#');
  try {
    [target, part] = [decodeURIComponent(target), decodeURIComponent(part)];
  } catch {}
  if (!target) return goToPart(part); // a part of this note
  const path = await call('docs_resolve', { from: shown?.path || '', target, markdown: true }).catch(() => null);
  return path ? open(path, { newTab: beside, part }) : fail('not_found');
}

/** An address for a picture in the text: beside the note, from the top, or anywhere by its name. Only from this folder. */
async function pictureIn(src) {
  let name = src;
  try {
    name = decodeURIComponent(src);
  } catch {}
  if (/^[a-z][a-z0-9+.-]*:/i.test(name)) return null;
  const at = [];
  for (const part of `${dirOf(shown?.path || '')}/${name}`.split('/')) {
    if (part === '..') at.pop();
    else if (part && part !== '.') at.push(part);
  }
  const e = entryOf(at.join('/')) || entryOf(name.replace(/^\/+/, '')) || entries.find((x) => !x.dir && fold(nameOf(x.path)) === fold(nameOf(name)));
  return e && !e.dir && isPicture(e.path) ? (await call('file_read', { path: abs(e.path) })).data_url || null : null;
}

/** Copies pasted or dropped pictures into the folder's own place for them, and gives the shortest name that leads to each. */
async function takePictures(items) {
  const { folder } = where;
  const dir = ['附件', 'Attachments', 'attachments'].find((d) => entryOf(d)?.dir) || t('dv.attachments');
  const paths = [];
  let failed = null;
  const copied = items.some((x) => x.file) ? await copiedFiles() : [];
  const add = async (more) => paths.push((await call('docs_add_picture', { dir, ...more })).path);
  for (const { file, path, quiet } of items) {
    try {
      const from = file && copied.find((x) => fold(x.split(/[\\/]/).pop()) === fold(file.name));
      // The app may not be allowed to read it there; what was pasted it has.
      if (from && (await add({ path: from }).catch(() => 0))) continue;
      if (file?.size > PICTURE_LIMIT) throw new Error('picture_too_large');
      // A picture that was copied, not a file, comes without a name of its own.
      const named = file && !/^image\.\w+$/i.test(file.name) ? file.name : `${t('dv.pasted')} ${stamp()}`;
      await add(path ? { path } : { name: named, data: bytesToBase64(await file.arrayBuffer()) });
    } catch (e) {
      if (!quiet || !/not_found|not_a_picture/.test(e?.message || e)) failed = e;
    }
  }
  if (failed) fail(failed);
  if (!paths.length) return [];
  await looking;
  await look();
  if (where.folder !== folder) return [];
  return paths.map((path) => (entries.some((e) => !e.dir && e.path !== path && fold(nameOf(e.path)) === fold(nameOf(path))) ? path : nameOf(path)));
}

/** Where files copied in the Finder are. The page only gets their bytes; from the file itself they need no second place on the disk. */
const copiedFiles = async () => (await window.__TAURI__?.core?.invoke('clipboard_files').catch(() => null)) || [];

/** "2026-12-25 17.05.09": a time as a file name can have it. */
function stamp() {
  const d = new Date();
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '.');
}

/** Files dragged from the system: the app's window gets their paths, a browser the files (docs/intake.js). */
function listenForDrops() {
  const ev = window.__TAURI__?.event;
  if (!ev?.listen) return;
  const here = () => (state.view === 'docs' && shown?.kind === 'note' && !document.querySelector('.pr-modal-layer') ? editor : null);
  // Windows counts the screen's own dots, the others the page's.
  const at = ({ position: { x, y } }) => (/Win/.test(navigator.platform) ? [x / devicePixelRatio, y / devicePixelRatio] : [x, y]);
  ev.listen('tauri://drag-over', (e) => here()?.dragged(...at(e.payload))).catch(() => {});
  ev.listen('tauri://drag-leave', () => editor?.dragged()).catch(() => {});
  ev.listen('tauri://drag-drop', (e) => {
    const paths = (e.payload?.paths || []).filter(isPicture);
    editor?.dragged();
    if (!here() || !e.payload?.paths?.length) return;
    if (paths.length) editor.dropPaths(paths, ...at(e.payload));
    else fail('not_a_picture');
  }).catch(() => {});
}

function typed() {
  keeper.typed();
  side.typed();
  count();
}

const count = debounce(() => {
  const el = root && $('.dv-words', root);
  if (!el || !editor) return;
  // A Chinese character is a word, and so is a run of letters.
  const n = (editor.text().slice(editor.front().body || 0).match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) || []).length;
  el.textContent = t('dv.words', { n: n.toLocaleString(getLang()) });
}, 250);

/** `write`: it has its name already, so on to the text. */
async function newNote(dir = shown ? dirOf(shown.path) : '', { title = t('dv.untitled'), beside = true, write = false } = {}) {
  if (!(await leaving())) return;
  try {
    const e = await call('docs_new', { dir, title });
    if (dir) opened.add(dir);
    query = '';
    await look();
    await open(e.path, { title: !write, newTab: beside });
  } catch (e) {
    fail(e);
  }
}

async function newFolder(dir = '') {
  const name = await promptDialog({ title: t('dv.newFolder'), body: dir ? t('dv.goesIn', { name: dir }) : t('dv.goesTop'), confirm: t('pp.create') });
  if (!name) return;
  try {
    const e = await call('docs_new_folder', { dir, name });
    if (dir) opened.add(dir);
    opened.add(e.path);
    query = '';
    remember();
    await look();
    const row = root.querySelector(`[data-key="f-${CSS.escape(e.path)}"] .dv-row-hit`);
    row?.scrollIntoView({ block: 'nearest' });
    row?.focus({ preventScroll: true });
  } catch (e) {
    fail(e);
  }
}

// ── Changing what is there ──────────────────────────────────────────────────

/** A path after `from` became `to`: the thing itself and all that is in it. */
const follow = (path, from, to) => (path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path);

/** Links to it stand in other notes: says in which, and asks. Null: leave everything as it is. */
async function withLinks(args) {
  const notes = await call('docs_touches', args);
  if (!notes.length) return false;
  const n = notes.length;
  const some = notes.slice(0, 6).map((x) => titleOf(x.path));
  const says = await choiceDialog({
    title: t(n === 1 ? 'dv.touch1' : 'dv.touch', { n }),
    body: t('dv.touchBody', { names: some.join(t('dv.comma')) + (n > some.length ? t('dv.andMore', { n: n - some.length }) : '') }),
    choices: [{ id: 'no', label: t('dv.touchNo') }, { id: 'yes', label: t('dv.touchYes'), primary: true }],
  });
  return says && says === 'yes';
}

/** `docs_rename` / `docs_move`, and everything here that knows the old path. */
async function relocate(cmd, args) {
  const inIt = keeper.note && follow(keeper.note.path, args.path, '\0') !== keeper.note.path;
  // The links in the open note may change as well, so it is saved in any case.
  if (!(await settled())) return null;
  try {
    const links = await withLinks(args);
    if (links === null) return null;
    const e = await call(cmd, { ...args, links });
    if (e.links.left.length) emit('toast', { level: 'error', text: t('dv.touchLeft', { names: e.links.left.map(titleOf).join(t('dv.comma')) }) });
    const to = (p) => follow(p, args.path, e.path);
    opened = new Set([...opened].map(to));
    recent = recent.map(to);
    for (const tab of tabs) tab.path = to(tab.path);
    closed = closed.map(to);
    last = to(last);
    if (inIt) keeper.moved(to(keeper.note.path), args.path === keeper.note.path ? e.mtime_ms : 0);
    remember();
    await look();
    return e;
  } catch (e) {
    fail(e);
    return null;
  }
}

async function rename(path) {
  const e = entryOf(path);
  const name = await promptDialog({ title: t('dv.rename'), value: titleOf(path), confirm: t('dv.rename') });
  if (e && name && name !== titleOf(path)) await relocate('docs_rename', { path, name });
}

/** Moves it into `dir`, and offers the way back. */
async function carry(path, dir, by = null) {
  const from = dirOf(path);
  if (dir === from) {
    if (by) await place(path, by);
    return;
  }
  const was = order[from];
  const done = await relocate('docs_move', { path, dir });
  if (!done) return;
  if (by) await place(done.path, by);
  emit('toast', { level: 'success', text: t('dv.moved', { dir: dir || t('dv.top') }), action: { label: t('dv.undo'), run: async () => {
    if ((await relocate('docs_move', { path: done.path, dir: from })) && was) await arrange(from, was);
  } } });
}

/** Puts it next to another one of its folder. */
async function place(path, { path: other, after }) {
  const dir = dirOf(path);
  const was = (tree.kids.get(dir) || []).map((e) => nameOf(e.path));
  const names = was.filter((n) => n !== nameOf(path));
  names.splice(names.indexOf(nameOf(other)) + after, 0, nameOf(path));
  if (names.join('/') !== was.join('/')) await arrange(dir, names);
}

/** The order of a folder in the list; no names: by name again. */
async function arrange(dir, names) {
  // Seen at once; what the disk says comes after it. A row that is moved loses the focus.
  const held = document.activeElement?.closest('.dv-row')?.dataset.key;
  order = { ...order, [dir]: names };
  tree = group(entries, order);
  draw();
  if (held) root.querySelector(`[data-key="${CSS.escape(held)}"] .dv-row-hit`)?.focus();
  await call('docs_arrange', { dir, names }).catch(fail);
  await looking;
  await look();
}
const sortItem = (dir) => (order[dir]?.length ? [{ id: 'by-name', icon: 'list', label: t('dv.byName'), run: () => arrange(dir, []) }] : []);

async function moveTo(path) {
  const dirs = ['', ...entries.filter((e) => e.dir).map((e) => e.path).sort(new Intl.Collator(getLang(), { numeric: true }).compare)].filter((d) => mayGo(path, d));
  const { layer, close } = formModal(
    html`${formHead(t('dv.moveTo'))}
      <div class="pv-form-body ag-v2-scroll dv-dirs">${dirs.map((d) => html`<button type="button" class="dv-dir" data-dir="${d}">${icon('folder', 16)}<span>${d || t('dv.top')}</span></button>`)}</div>`,
    { testid: 'docs-move', onSubmit: () => null },
  );
  layer.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-dir]');
    if (!b) return;
    close();
    await carry(path, b.dataset.dir);
  });
  focusOnOpen(layer, () => $('.dv-dir', layer)?.focus());
}

async function trash(path) {
  const dir = !!entryOf(path)?.dir;
  const n = dir ? entries.filter((e) => !e.dir && e.path.startsWith(`${path}/`)).length : 0;
  const ok = await confirmDialog({ title: t(dir ? 'dv.trashDir' : 'dv.trashNote', { name: titleOf(path) }), body: dir && n ? t('dv.trashDirBody', { n }) : t('dv.trashNoteBody'), confirm: t('dv.trash'), danger: true });
  if (!ok) return;
  const inIt = shown?.path && follow(shown.path, path, '\0') !== shown.path;
  // What is written goes to the Trash with it.
  if (inIt && !(await settled())) return;
  try {
    await call('docs_trash', { path });
    const gone = tabs.filter((x) => x.path && follow(x.path, path, '\0') !== x.path);
    tabs = tabs.filter((x) => x === shown || !gone.includes(x));
    if (gone.includes(shown)) await closeTab(shown, { lost: true });
    recent = recent.filter((p) => follow(p, path, '\0') === p);
    remember();
  } catch (e) {
    fail(e);
  }
  await look();
}

/** Older texts of a note: look at one, put it back. */
async function versions(path) {
  let list;
  try {
    list = await call('docs_versions', { path });
  } catch (e) {
    return fail(e);
  }
  const { layer, close } = formModal(
    html`${formHead(t('dv.versions'))}
      <div class="dv-vers">${list.length
        ? html`<div class="dv-vers-list ag-v2-scroll">${list.map((v) => html`<button type="button" class="dv-ver" data-at="${v.at_ms}" aria-pressed="false">${fmtDateTime(new Date(v.at_ms).toISOString(), getLang())}</button>`)}</div><pre class="dv-ver-text ag-v2-scroll pr-selectable" tabindex="0"></pre>`
        : html`<p class="pp-muted">${t('dv.versionsNone')}</p>`}</div>
      <div class="pv-form-foot"><span class="pv-grow"></span><button type="button" class="pv-btn" data-close>${t('dv.close')}</button>${list.length ? html`<button type="submit" class="pv-btn is-ink">${t('dv.putBack')}</button>` : ''}</div>`,
    {
      testid: 'docs-versions',
      wide: true,
      onSubmit: async () => {
        const text = $('.dv-ver-text', layer).textContent;
        if (keeper.note?.path !== path || !(await settled())) return null;
        // The text it takes the place of becomes an old version itself.
        await call('docs_keep', { path, text: editor.text() }).catch(fail);
        editor.setText(text);
        typed();
        close();
        return null;
      },
    },
  );
  const pick = async (b) => {
    const text = await call('docs_version_text', { path, at_ms: +b.dataset.at }).catch((e) => (fail(e), ''));
    for (const x of layer.querySelectorAll('.dv-ver')) x.setAttribute('aria-pressed', String(x === b));
    $('.dv-ver-text', layer).textContent = text;
  };
  layer.addEventListener('click', (e) => e.target.closest('.dv-ver') && pick(e.target.closest('.dv-ver')));
  if (list.length) pick($('.dv-ver', layer));
  focusOnOpen(layer, () => $(list.length ? '.dv-ver' : '.pv-btn', layer)?.focus());
}

/** A new conversation that has the note in its first line. */
async function askAbout(path) {
  if (!(await leaving())) return;
  await refreshNames();
  ask(`${linkTo(path)} `);
}

// ── Menus ───────────────────────────────────────────────────────────────────

const opener = () => window.__TAURI__?.opener;
const revealLabel = () => t(/Mac/.test(navigator.platform) ? 'dv.revealMac' : /Win/.test(navigator.platform) ? 'dv.revealWin' : 'dv.reveal');
const fileItems = (path, dir) => [
  ...(opener()?.revealItemInDir ? [{ id: 'reveal', icon: 'external', label: revealLabel(), run: () => opener().revealItemInDir(abs(path)).catch(fail) }] : []),
  ...(!dir && opener() ? [{ id: 'openwith', icon: 'file', label: t('dv.openWith'), run: async () => (await keeper.save(), call('docs_open_file', { path }).catch(fail)) }] : []),
  { id: 'copy', icon: 'copy', label: t('dv.copyPath'), run: () => writeClipboard(abs(path)) },
];

/** What can be made in a folder; '': at the top. */
const addItems = (dir) => [
  { id: 'new', icon: 'file-edit', label: t('dv.new'), run: () => newNote(dir) },
  { id: 'newdir', icon: 'folder-plus', label: t('dv.newFolder'), run: () => newFolder(dir) },
];

function menuOf(path) {
  const e = entryOf(path);
  const dir = !!e?.dir;
  return [
    ...(!dir && (isNote(path) || isPicture(path)) && !tabs.some((x) => x.path === path) ? [{ id: 'newtab', icon: 'plus', label: t('dv.openInTab'), run: () => open(path, { newTab: true }) }, 'sep'] : []),
    ...(dir ? [...addItems(path), ...sortItem(path), 'sep'] : []),
    { id: 'rename', icon: 'pencil', label: t('dv.rename'), run: () => rename(path) },
    { id: 'move', icon: 'folder', label: t('dv.moveTo'), run: () => moveTo(path) },
    ...(!dir && isNote(path) && where.ai ? [{ id: 'ask', icon: 'message', label: t('nt.ask'), run: () => askAbout(path) }] : []),
    ...(keeper.note?.path === path ? [{ id: 'versions', icon: 'history', label: t('dv.versions'), run: () => versions(path) }] : []),
    'sep',
    ...fileItems(path, dir),
    'sep',
    { id: 'trash', icon: 'trash', label: t('dv.trash'), danger: true, run: () => trash(path) },
  ];
}

const graphItems = () => [
  { id: 'again', icon: 'refresh', label: t('dg.again'), desc: t('dg.againDesc'), run: () => map.refresh({ again: true }).catch(fail) },
];

const tabMenu = (tab) => [
  { id: 'close', icon: 'x', label: t('dv.close'), run: () => closeTab(tab) },
  ...(tabs.length > 1 ? [{ id: 'others', icon: 'x', label: t('dv.closeOthers'), run: async () => {
    if (!(await show(tab))) return;
    closed = [...closed, ...tabs.filter((x) => x !== tab && x.path).map((x) => x.path)].slice(-20);
    tabs = [tab];
    remember();
    draw();
  } }] : []),
  ...(tab.path ? ['sep', ...menuOf(tab.path)] : tab.kind === 'graph' && tab === shown ? ['sep', ...graphItems()] : []),
];

const placeMenu = () => [
  { id: 'refresh', icon: 'refresh', label: t('dv.refresh'), run: look },
  ...sortItem(''),
  'sep',
  ...fileItems('', true),
  'sep',
  { id: 'ai', icon: 'message', label: t('nt.ai'), desc: t('nt.aiDesc'), checked: !!where.ai, run: async () => {
    where = await call('docs_use', { ai: !where.ai }).catch((e) => (fail(e), where));
    emit('notes-changed');
  } },
  'sep',
  { id: 'change', icon: 'folder', label: t('dv.change'), run: async () => useFolder(await chooseFolder()) },
];

// ── Drawing ─────────────────────────────────────────────────────────────────

function startHtml() {
  const at = where.folder && !where.exists;
  const short = (p) => String(p || '').replace(/^\/(Users|home)\/[^/]+/, '~');
  return html`<div class="dv-start" data-key="start"><div class="dv-start-in">
    <h1 class="pp-title">${t(at ? 'dv.gone' : 'dv.startTitle')}</h1>
    <p>${at ? t('dv.goneBody', { path: short(where.folder) }) : t('dv.startBody')}</p>
    ${at ? html`<button type="button" class="dv-choice" data-dv="look">${icon('refresh', 18)}<span><b>${t('dv.retry')}</b></span></button>` : html`<button type="button" class="dv-choice" data-dv="start-new">${icon('folder-plus', 18)}<span><b>${t('dv.startNew')}</b><small>${short(where.suggested)}</small></span></button>`}
    <button type="button" class="dv-choice" data-dv="change">${icon('folder', 18)}<span><b>${t('dv.startOpen')}</b><small>${t('dv.startOpenDesc')}</small></span></button>
  </div></div>`;
}

function listHtml() {
  const q = query.trim();
  const here = shown?.path || '';
  const n = tree.notes.get('') || 0;
  const late = recent.filter((p) => entryOf(p)).slice(0, RECENT);
  const found = q ? [...hitsHtml(hits, here), ...foundHtml(entries, q, here, new Set(hits.map((h) => h.path)))] : null;
  return html`<aside class="dv-list" aria-label="${t('dv.nav')}">
    <div class="dv-head"><b>${t('dv.nav')}</b>
      <button type="button" class="pr-icon-btn" data-dv="map" data-testid="docs-graph" aria-pressed="${shown?.kind === 'graph'}" aria-label="${t('dg.title')}" title="${t('dg.title')}">${icon('graph', 16)}</button>
      <button type="button" class="pr-icon-btn" data-dv="new" data-testid="docs-new" aria-label="${t('dv.new')}" title="${t('dv.new')}">${icon('file-edit', 16)}</button>
      <button type="button" class="pr-icon-btn" data-dv="new-folder" data-testid="docs-new-folder" aria-label="${t('dv.newFolder')}" title="${t('dv.newFolder')}">${icon('folder-plus', 16)}</button>
      <button type="button" class="pr-icon-btn" data-dv="place-menu" aria-haspopup="menu" aria-expanded="false" aria-label="${t('dv.more')}" title="${t('dv.more')}">${icon('more', 16)}</button></div>
    <div class="dv-search">${icon('search', 14)}<input type="text" data-dv-q value="${query}" placeholder="${t('dv.search')}" aria-label="${t('dv.search')}" spellcheck="false" />${query ? html`<button type="button" class="pr-icon-btn" data-dv="clear" aria-label="${t('dv.clear')}">${icon('x', 12)}</button>` : ''}</div>
    <div class="dv-rows ag-v2-scroll">
      ${found
        ? found.length ? found : html`<p class="dv-none">${t('dv.none', { q })}</p>`
        : html`${late.length ? html`<h2 class="dv-sec">${t('dv.recent')}</h2>${recentHtml(late, '')}` : ''}
          ${entries.length ? html`<h2 class="dv-sec">${t('dv.files')}</h2>${treeHtml(tree, { opened, current: here, more })}` : ''}`}
    </div>
    <div class="dv-foot">${truncated ? t('dv.cut') : t(n === 1 ? 'dv.count1' : 'dv.count', { n: n.toLocaleString(getLang()) })}</div>
  </aside>`;
}

function mainHtml() {
  const note = shown?.kind === 'note';
  const dir = dirOf(shown?.path || '');
  const at = html`<span class="dv-crumb">${dir.split('/').filter(Boolean).join(' / ')}</span>`;
  return html`<section class="dv-main">
    ${tabs.length ? html`<div class="dv-bar">${tabsHtml(tabs, shown)}
      <span class="dv-state" role="status"></span>
      ${note && !keeper.note?.readonly ? html`<button type="button" class="pr-icon-btn" data-dv="table" data-testid="docs-table" aria-haspopup="dialog" aria-label="${t('dv.table')}" title="${t('dv.table')}">${icon('table', 16)}</button>` : ''}
      ${shown?.path || shown?.kind === 'graph' ? html`<button type="button" class="pr-icon-btn" data-dv="${shown.path ? 'menu' : 'graph-menu'}" data-path="${shown.path}" data-testid="docs-more" aria-haspopup="menu" aria-expanded="false" aria-label="${t('dv.more')}" title="${t('dv.more')}">${icon('more', 16)}</button>` : ''}
      ${note ? html`<button type="button" class="pr-icon-btn dv-side-btn" data-dv="side" data-testid="docs-side" aria-pressed="${side.open}" aria-label="${t('ds.toggle')}" title="${t('ds.toggle')}">${icon('panel-right', 16)}</button>` : ''}</div>` : ''}
    <div class="dv-alert-slot" data-morph="skip"></div>
    ${note
      ? html`<div class="dv-page ag-v2-scroll" data-key="page"><div class="dv-sheet">
          ${at}
          <textarea class="dv-title" rows="1" spellcheck="false" aria-label="${t('dv.titleLabel')}" data-morph="skip"></textarea>
          <div class="dv-props" data-morph="skip"></div>
          <div class="dv-editor" data-morph="skip"></div>
          <div class="dv-links" data-morph="skip"></div>
        </div></div>
        <span class="dv-words" data-morph="skip"></span>`
      : shown?.kind === 'picture'
        ? html`<div class="dv-picture" data-key="picture"><img src="${shown.src}" alt="${nameOf(shown.path)}" /></div>`
        : shown?.kind === 'graph'
          ? html`<div class="dv-graph" data-key="graph" data-morph="skip"></div>`
        : html`<div class="dv-empty" data-key="none">${icon('book', 28)}<p>${t('dv.pick')}</p><button type="button" class="pp-ink" data-dv="new">${icon('plus', 14)}${t('dv.new')}</button></div>`}
  </section>${note && side.open ? html`<aside class="dv-side" data-key="side" data-morph="skip" aria-label="${t('ds.toggle')}"></aside>` : ''}`;
}

// ── What a theme is told ────────────────────────────────────────────────────
// Its rows, tabs and buttons carry what Prism's own do (`data-dv`, `data-path`, `data-tab`; ui/themes/README.md):
// clicks, keys, menus and dragging are the page's, for both.

const tool = (dv, label, ico, more = {}) => ({ dv, label, icon: icon(ico, 16).s, path: '', menu: false, pressed: false, id: '', ...more });

function tellThemes() {
  const ifHere = (props) => () => (where ? { props: props(), act: {} } : null);
  describe('docs-start', () => {
    if (!where || where.exists) return null;
    const at = !!where.folder;
    const short = (p) => String(p || '').replace(/^\/(Users|home)\/[^/]+/, '~');
    return { props: {
      heading: t(at ? 'dv.gone' : 'dv.startTitle'),
      body: at ? t('dv.goneBody', { path: short(where.folder) }) : t('dv.startBody'),
      choices: [
        at ? { dv: 'look', label: t('dv.retry'), desc: '', icon: icon('refresh', 18).s } : { dv: 'start-new', label: t('dv.startNew'), desc: short(where.suggested), icon: icon('folder-plus', 18).s },
        { dv: 'change', label: t('dv.startOpen'), desc: t('dv.startOpenDesc'), icon: icon('folder', 18).s },
      ],
    }, act: {} };
  });
  describe('docs-head', ifHere(() => ({
    heading: t('dv.nav'),
    tools: [
      tool('map', t('dg.title'), 'graph', { pressed: shown?.kind === 'graph', id: 'docs-graph' }), tool('new', t('dv.new'), 'file-edit', { id: 'docs-new' }),
      tool('new-folder', t('dv.newFolder'), 'folder-plus', { id: 'docs-new-folder' }), tool('place-menu', t('dv.more'), 'more', { menu: true }),
    ],
  })));
  describe('docs-search', (el) => (el.matches('.dg-search') ? map?.search() || null : where ? { props: { note: '', query, placeholder: t('dv.search'), clear: t('dv.clear') }, act: {
    clear() {
      query = '';
      hits = [];
      draw();
    },
  } } : null));
  describe('docs-rows', ifHere(() => {
    const q = query.trim();
    const here = shown?.path || '';
    const late = recent.filter((p) => entryOf(p)).slice(0, RECENT);
    const found = q ? [...hitsData(hits, here), ...foundData(entries, q, here, new Set(hits.map((h) => h.path)))] : [];
    return {
      none: q && !found.length ? t('dv.none', { q }) : '',
      moreLabel: t('dv.more'),
      groups: q ? [{ id: 'found', label: '', rows: found }] : [
        ...(late.length ? [{ id: 'recent', label: t('dv.recent'), rows: late.map((path) => rowData({ path }, { key: 'r' })) }] : []),
        ...(entries.length ? [{ id: 'files', label: t('dv.files'), rows: treeData(tree, { opened, current: here, more }) }] : []),
      ],
    };
  }));
  describe('docs-bar', (el) => {
    if (!where || !tabs.length) return null;
    const note = shown?.kind === 'note';
    const state = $('.dv-state', el);
    return { props: {
      label: t('dv.tabs'),
      tabs: tabs.map((x) => ({ id: x.id, name: tabName(x), icon: icon(tabIcon(x), 14).s, title: x.path, where: x.path && tabs.some((y) => y !== x && y.path && titleOf(y.path) === titleOf(x.path)) ? dirOf(x.path) || t('dv.top') : '', active: x === shown, unsaved: x === shown && keeper.note?.status === 'unsaved', closeLabel: t('dv.closeTab', { name: tabName(x) }) })),
      newTab: t('dv.newTab'),
      state: state?.textContent || '',
      warn: state?.dataset.tone === 'warn',
      tools: [
        ...(note && !keeper.note?.readonly ? [tool('table', t('dv.table'), 'table', { id: 'docs-table' })] : []),
        ...(shown?.path || shown?.kind === 'graph' ? [tool(shown.path ? 'menu' : 'graph-menu', t('dv.more'), 'more', { path: shown.path, menu: true, id: 'docs-more' })] : []),
        ...(note ? [tool('side', t('ds.toggle'), 'panel-right', { pressed: side.open, id: 'docs-side' })] : []),
      ],
    }, act: {
      tab: (id) => show(tabs.find((x) => x.id === id)),
      close: (id) => closeTab(tabs.find((x) => x.id === id)),
    } };
  });
  describe('docs-empty', ifHere(() => ({ icon: icon('book', 28).s, body: t('dv.pick'), action: t('dv.new') })));
  describe('docs-alert', (el) => ({ props: {
    heading: $('b', el)?.textContent || '',
    body: $('div > span', el)?.textContent || '',
    acts: [...el.querySelectorAll('button[data-dv]')].map((b) => ({ dv: b.dataset.dv, label: b.textContent, main: b.classList.contains('pp-ink') })),
  }, act: {} }));
  describe('docs-links', () => (about && (about.backlinks.length || about.unlinked.length) ? { props: linksData(about, openNames), act: {} } : null));
}

function draw() {
  if (!root) return;
  morph(root, where.exists ? html`<div class="dv" data-key="dv">${listHtml()}${mainHtml()}</div>` : startHtml());
  const f = $('.dv-title', root);
  if (f && f !== document.activeElement) setTitle(f);
  drawState();
  settleRow(root);
  const slot = $('.dv-graph', root);
  if (slot) {
    map ??= createMap({ load: (args) => loadGraph({ places: true, ...args }), onOpen: (n, e) => openNode(n, e.metaKey || e.ctrlKey), onMenu: nodeMenu });
    const fresh = map.el.parentElement !== slot;
    map.mount(slot, last);
    if (fresh) map.refresh().catch(fail);
  }
  drawSide();
  for (const name of ['docs-start', 'docs-head', 'docs-search', 'docs-rows', 'docs-empty']) redraw(name);
}

/** The panel waits for the editor: it reads the outline from it. */
function drawSide() {
  const slot = $('.dv-side', root);
  if (slot && editor) side.mount(slot, shown.path);
}

function setTitle(f) {
  f.value = titleOf(shown.path);
  f.readOnly = !!keeper.note?.readonly;
  fit(f);
}

function fit(f) {
  f.style.height = 'auto';
  f.style.height = `${f.scrollHeight}px`;
}

/** The line that says whether it is saved, and the box that asks when it can't be. */
function drawState() {
  const n = keeper.note;
  const el = root && $('.dv-state', root);
  if (!el) return;
  $('.dv-tab[data-on="true"]', root).dataset.unsaved = String(n?.status === 'unsaved');
  const say = !n ? '' : n.readonly ? t('dv.readonly') : n.status === 'saving' ? t('dv.saving') : n.status === 'unsaved' ? t('dv.unsaved') : t('dv.saved');
  if (el.textContent !== say) {
    el.textContent = say;
    settleRow(root); // it is wider or narrower now
  }
  el.dataset.tone = n?.error || n?.problem ? 'warn' : '';
  redraw('docs-bar');
  const slot = $('.dv-alert-slot', root);
  const kind = n?.problem || (n?.error ? `error-${n.error}` : '');
  if (slot.dataset.kind === kind) return;
  slot.dataset.kind = kind;
  const box = (title, body, acts) => html`<div class="dv-alert" role="alert">${icon('alert-triangle', 18)}<div><b>${title}</b>${body ? html`<span>${body}</span>` : ''}</div>${acts}</div>`;
  const btn = (act, label, ink) => html`<button type="button" class="${ink ? 'pp-ink is-sm' : 'pp-ghost'}" data-dv="${act}">${label}</button>`;
  setHtml(slot, !kind ? '' : n.problem === 'changed'
    ? box(t('dv.conflict'), t('dv.conflictBody'), html`${btn('theirs', t('dv.takeTheirs'))}${btn('mine', t('dv.keepMine'), true)}`)
    : n.problem === 'removed'
      ? box(t('dv.removed'), t('dv.removedBody'), html`${btn('close', t('dv.close'))}${btn('mine', t('dv.saveAgain'), true)}`)
      : box(words(n.error), '', btn('save', t('dv.retry'), true)));
}

// ── Events ──────────────────────────────────────────────────────────────────

async function onClick(e) {
  const a = closestOf(e, '[data-dv]');
  if (!a) {
    // The empty part of the sheet belongs to the text.
    if (e.target.matches?.('.dv-page, .dv-sheet, .dv-props')) editor?.focus();
    return;
  }
  const path = a.dataset.path;
  switch (a.dataset.dv) {
    case 'new': return newNote();
    case 'new-folder': return newFolder();
    case 'add': return openMenuAt(a, addItems(path), { focus: e.detail === 0 });
    case 'look': return look();
    case 'start-new': return useFolder(where.suggested, true);
    case 'change': return useFolder(await chooseFolder());
    case 'toggle':
      if (!opened.delete(path)) opened.add(path);
      remember();
      return draw();
    case 'more-rows':
      more.add(path);
      return draw();
    case 'open': return open(path, { newTab: e.metaKey || e.ctrlKey, line: +a.dataset.line || 0 });
    case 'named':
      openNames = !openNames;
      drawLinks();
      return $('.dv-named', root)?.focus();
    case 'tab': return show(tabs.find((x) => x.id === a.dataset.tab));
    case 'tab-close': return closeTab(tabs.find((x) => x.id === a.dataset.tab));
    case 'tab-new': return newTab();
    case 'tab-all': return openMenuAt(a, tabs.map((x) => ({ id: `tab-${x.id}`, icon: x === shown ? 'check' : tabIcon(x), label: tabName(x), run: () => show(x) })), { focus: e.detail === 0 });
    case 'map': return openMap();
    case 'graph-menu': return openMenuAt(a, graphItems(), { focus: e.detail === 0 });
    case 'side':
      side.toggle();
      return draw();
    case 'table': return editor?.openTableSize(a);
    case 'menu': return openMenuAt(a, menuOf(path), { focus: e.detail === 0 });
    case 'place-menu': return openMenuAt(a, placeMenu(), { focus: e.detail === 0 });
    case 'clear':
      query = '';
      hits = [];
      draw();
      return $('[data-dv-q]', root)?.focus();
    case 'save': return keeper.save();
    case 'mine':
      await keeper.keepMine();
      return look();
    case 'theirs': return keeper.takeTheirs().catch(fail);
    case 'close': return closeTab(shown, { lost: true });
    default:
  }
}

function onAuxClick(e) {
  if (e.button !== 1) return;
  const tab = closestOf(e, '[data-tab]:not(.ds)');
  const row = closestOf(e, '.dv-row-hit[data-dv="open"], [data-dv-hit][data-dv="open"]');
  if (tab) closeTab(tabs.find((x) => x.id === tab.dataset.tab));
  else if (row) open(row.dataset.path, { newTab: true });
  else return;
  e.preventDefault();
}

/** ⌘T, ⌘W, ⇧⌘T and ⌃Tab. Without a tab ⌘W is the window's, as everywhere. */
function onTabKey(e) {
  if (state.view !== 'docs' || state.settingsOpen || !where?.exists || e.defaultPrevented || composes(e) || document.querySelector('.pr-modal-layer:not([hidden])')) return;
  const mod = /Mac/.test(navigator.platform) ? e.metaKey && !e.ctrlKey : e.ctrlKey;
  const key = e.key.toLowerCase();
  if (e.key === 'Tab' && e.ctrlKey && !e.metaKey && !e.altKey) step(e.shiftKey ? -1 : 1);
  else if (!mod || e.altKey) return;
  else if (key === 't') e.shiftKey ? reopen() : newTab();
  else if (key === 'w' && !e.shiftKey && tabs.length) closeTab(shown || tabs[0]);
  else return;
  e.preventDefault();
}

function onContext(e) {
  const tab = closestOf(e, '[data-tab]:not(.ds)');
  if (tab) {
    e.preventDefault();
    e.stopPropagation();
    openMenuAt(tab, tabMenu(tabs.find((x) => x.id === tab.dataset.tab)));
    return;
  }
  // Beside the rows: something new at the top.
  const free = !closestOf(e, '.dv-row') && e.target.closest('.dv-rows');
  if (free) {
    e.preventDefault();
    e.stopPropagation();
    openMenuAtPoint(e.clientX, e.clientY, [...addItems(''), ...sortItem('')]);
    return;
  }
  const b = closestOf(e, '.dv-row')?.querySelector('[data-dv="menu"]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  openMenuAt(b, menuOf(b.dataset.path));
}

function onInput(e) {
  if (e.target.matches('.dv-title')) fit(e.target);
  else if (closestOf(e, '[data-dv-q]')) {
    query = closestOf(e, '[data-dv-q]').value;
    // The list is redrawn around the box, never under a composition.
    if (!e.isComposing) search();
  }
}

/** The notes with the words in them. The list waits for the answer, so it does not jump twice. */
const search = debounce(async () => {
  const q = query;
  const found = q.trim() ? await call('docs_search', { query: q, limit: 60 }).catch(() => []) : [];
  if (q !== query) return;
  hits = found;
  draw();
}, 90);

/** Enter while a word is being composed belongs to the input method (WebKit sends it just after the end). */
const composes = (e) => e.isComposing || e.keyCode === 229 || performance.now() - composing < 100;

/** The rows that are seen: Prism's own, or a theme's (`[data-dv-hit]`). */
const rowsIn = () => partQuery(root, '.dv-row-hit, [data-dv-hit]').filter((x) => x.offsetWidth);

function onKey(e) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !e.defaultPrevented) {
    e.preventDefault();
    props.flush();
    keeper.save();
    return;
  }
  if (e.target.matches('.dv-title')) {
    if (composes(e)) return;
    if (e.key === 'Enter' || (e.key === 'ArrowDown' && e.target.selectionStart === e.target.value.length)) {
      e.preventDefault();
      editor?.focus();
    } else if (e.key === 'Escape') {
      setTitle(e.target);
      editor?.focus();
    }
    return;
  }
  if (closestOf(e, '[data-dv-q]')) {
    if (composes(e)) return;
    if (e.key === 'Escape' && query) {
      e.preventDefault();
      query = '';
      hits = [];
      closestOf(e, '[data-dv-q]').value = '';
      draw();
    } else if (e.key === 'Enter') rowsIn()[0]?.click();
    else if (e.key === 'ArrowDown') { e.preventDefault(); rowsIn()[0]?.focus(); }
    return;
  }
  const hit = e.target.closest?.('.dv-tab-hit');
  if (hit && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    const all = [...root.querySelectorAll('.dv-tab-hit')];
    all[all.indexOf(hit) + (e.key === 'ArrowLeft' ? -1 : 1)]?.focus();
    e.preventDefault();
    return;
  }
  const row = closestOf(e, '.dv-row-hit, [data-dv-hit]');
  if (!row) return;
  if (e.key === 'Backspace' && e.metaKey) {
    e.preventDefault();
    trash(row.dataset.path);
    return;
  }
  // ⌥↑ and ⌥↓ move it among its kind, as dragging does.
  if (e.altKey && !e.metaKey && !e.ctrlKey && /^Arrow(Up|Down)$/.test(e.key) && row.closest('[data-key^="f-"]')) {
    e.preventDefault();
    const { path } = row.dataset;
    const like = (tree.kids.get(dirOf(path)) || []).filter((x) => !!x.dir === !!entryOf(path)?.dir);
    const other = like[like.findIndex((x) => x.path === path) + (e.key === 'ArrowUp' ? -1 : 1)];
    if (other) place(path, { path: other.path, after: e.key === 'ArrowDown' });
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const rows = rowsIn();
  const at = rows.indexOf(row);
  const go = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
  const dir = row.dataset.dv === 'toggle' ? row.dataset.path : null;
  if (go != null) rows[go]?.focus();
  else if (dir && ((e.key === 'ArrowRight' && !opened.has(dir)) || (e.key === 'ArrowLeft' && opened.has(dir)))) row.click();
  else return;
  e.preventDefault();
}

/** Leaving the title gives the file its new name. */
function onLeaveField(e) {
  if (!e.target.matches?.('.dv-title') || !shown || !keeper.note) return;
  const f = e.target;
  const { path } = shown;
  const name = f.value.replace(/\s+/g, ' ').trim();
  if (!name || name === titleOf(path)) {
    setTitle(f);
    return;
  }
  naming = relocate('docs_rename', { path, name }).then(() => {
    naming = null;
    if (shown?.kind === 'note' && f.isConnected) setTitle(f);
  });
}
