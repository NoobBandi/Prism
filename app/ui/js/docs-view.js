// Documents place: one folder of Markdown notes on this computer.
//
// Left the folders and notes, right the note that is open. What is on the disk
// is looked at when the place is opened, when Prism comes to the front and
// after every change made here; nothing asks for it in between.

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, morph, $, debounce, fmtDateTime, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { t, onLang, getLang } from './i18n.js';
import { openMenuAt, writeClipboard } from './contextmenu.js';
import { confirmDialog, promptDialog } from './dialogs.js';
import { formModal, formHead, focusOnOpen } from './form-modal.js';
import { createDocEditor } from './docs/editor.js';
import { noteKeeper } from './docs/note.js';
import { group, treeHtml, recentHtml, foundHtml, isNote, isPicture, titleOf, nameOf, dirOf } from './docs/tree.js';

const RECENT = 5;

let root;
let where = null; // docs_state: { folder, exists, suggested }
let entries = [];
let tree = group([]);
let truncated = false;
let query = '';
let opened = new Set(); // folders that stand open
let more = new Set(); // folders whose long list is shown whole
let recent = [];
let shown = null; // { kind: 'note' | 'picture', path, src? }
let editor = null;
let composing = 0; // when the last composition in the title ended
let looking = null;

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
  },
});

export function initDocsView(el) {
  root = el;
  root.addEventListener('click', onClick);
  root.addEventListener('contextmenu', onContext);
  root.addEventListener('input', onInput);
  root.addEventListener('keydown', onKey);
  root.addEventListener('focusout', onLeaveField);
  root.addEventListener('compositionend', () => (composing = performance.now()));
  on('view', (v) => v !== 'docs' && keeper.save());
  window.addEventListener('blur', () => keeper.save());
  window.addEventListener('focus', () => state.view === 'docs' && look());
  onLang(() => {
    if (where) draw();
  });
}

export function showDocs() {
  look();
}

// ── The folder ──────────────────────────────────────────────────────────────

/** Looks at the folder again, and at the open note's file. One look at a time. */
function look() {
  return (looking ??= (async () => {
    try {
      const before = where?.folder;
      where = await call('docs_state');
      if (before !== where.folder) await enter();
      if (!where.exists) entries = [];
      else ({ entries, truncated } = await call('docs_tree'));
      tree = group(entries);
      draw();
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
  shut();
  query = '';
  more = new Set();
  const kept = (lsGet('docs', {}) || {})[where.folder] || {};
  opened = new Set(kept.opened || []);
  recent = kept.recent || [];
  if (where.exists && kept.last) await openNote(kept.last, { quiet: true });
}

function remember() {
  if (!where?.folder) return;
  lsSet('docs', { ...(lsGet('docs', {}) || {}), [where.folder]: { opened: [...opened], recent, last: shown?.kind === 'note' ? shown.path : '' } });
}

async function useFolder(path, create = false) {
  if (!path) return;
  if (!(await settled())) return;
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

// ── The open note ───────────────────────────────────────────────────────────

/** Whether the open note may be left: saved, or its text given up. */
async function settled() {
  if (await keeper.save()) return true;
  $('.dv-alert', root)?.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(5px)' }, { transform: 'translateX(-4px)' }, { transform: 'none' }], { duration: 220 });
  if (!keeper.note?.problem) fail(keeper.note?.error || 'no_version');
  return false;
}

function shut() {
  editor?.destroy();
  editor = null;
  keeper.close();
  shown = null;
}

async function openNote(path, { quiet = false, title = false } = {}) {
  if (shown?.path === path && keeper.note) {
    editor?.focus();
    return true;
  }
  if (!(await settled())) return false;
  try {
    const n = await keeper.open(path);
    editor?.destroy();
    editor = null;
    shown = { kind: 'note', path };
    recent = [path, ...recent.filter((p) => p !== path)].slice(0, 30);
    for (let d = dirOf(path); d; d = dirOf(d)) opened.add(d);
    remember();
    draw();
    const host = $('.dv-editor', root);
    host.replaceChildren();
    const made = await createDocEditor({ parent: host, text: n.text, readOnly: n.readonly, label: titleOf(path), onChange: typed, onSave: () => keeper.save() });
    // Another note was opened while the editor loaded.
    if (shown?.path !== path || !host.isConnected) {
      made.destroy();
      return false;
    }
    editor = made;
    count();
    if (title) {
      const f = $('.dv-title', root);
      f.focus();
      f.select();
    } else if (!quiet) editor.focus();
    return true;
  } catch (e) {
    if (!quiet) fail(e);
    return false;
  }
}

async function openOther(path) {
  if (!isPicture(path)) return call('docs_open_file', { path }).catch((e) => fail(/unknown command/.test(e?.message) ? 'unsupported' : e));
  if (!(await settled())) return;
  try {
    const f = await call('file_read', { path: abs(path) });
    shut();
    shown = { kind: 'picture', path, src: f.data_url || '' };
    draw();
  } catch (e) {
    fail(e);
  }
}

function typed() {
  keeper.typed();
  count();
}

const count = debounce(() => {
  const el = root && $('.dv-words', root);
  if (!el || !editor) return;
  // A Chinese character is a word, and so is a run of letters.
  const n = (editor.text().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) || []).length;
  el.textContent = t('dv.words', { n: n.toLocaleString(getLang()) });
}, 250);

async function newNote(dir = shown ? dirOf(shown.path) : '') {
  if (!(await settled())) return;
  try {
    const e = await call('docs_new', { dir, title: t('dv.untitled') });
    if (dir) opened.add(dir);
    query = '';
    await look();
    await openNote(e.path, { title: true });
  } catch (e) {
    fail(e);
  }
}

async function newFolder(dir = '') {
  const name = await promptDialog({ title: t('dv.newFolder'), confirm: t('pp.create') });
  if (!name) return;
  try {
    const e = await call('docs_new_folder', { dir, name });
    if (dir) opened.add(dir);
    opened.add(e.path);
    remember();
    await look();
  } catch (e) {
    fail(e);
  }
}

// ── Changing what is there ──────────────────────────────────────────────────

/** A path after `from` became `to`: the thing itself and all that is in it. */
const follow = (path, from, to) => (path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path);

/** `docs_rename` / `docs_move`, and everything here that knows the old path. */
async function relocate(cmd, args) {
  const inIt = keeper.note && follow(keeper.note.path, args.path, '\0') !== keeper.note.path;
  if (inIt && !(await settled())) return null;
  try {
    const e = await call(cmd, args);
    const to = (p) => follow(p, args.path, e.path);
    opened = new Set([...opened].map(to));
    recent = recent.map(to);
    if (shown) shown.path = to(shown.path);
    if (inIt) keeper.moved(to(keeper.note.path), args.path === shown?.path ? e.mtime_ms : 0);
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

async function moveTo(path) {
  const dirs = ['', ...entries.filter((e) => e.dir).map((e) => e.path).sort(new Intl.Collator(getLang(), { numeric: true }).compare)].filter((d) => d !== dirOf(path) && d !== path && !d.startsWith(`${path}/`));
  const { layer, close } = formModal(
    html`${formHead(t('dv.moveTo'))}
      <div class="pv-form-body ag-v2-scroll dv-dirs">${dirs.map((d) => html`<button type="button" class="dv-dir" data-dir="${d}">${icon('folder', 16)}<span>${d || t('dv.top')}</span></button>`)}</div>`,
    { testid: 'docs-move', onSubmit: () => null },
  );
  layer.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-dir]');
    if (!b) return;
    close();
    const done = await relocate('docs_move', { path, dir: b.dataset.dir });
    if (done) emit('toast', { level: 'success', text: t('dv.moved', { dir: b.dataset.dir || t('dv.top') }) });
  });
  focusOnOpen(layer, () => $('.dv-dir', layer)?.focus());
}

async function trash(path) {
  const dir = !!entryOf(path)?.dir;
  const n = dir ? entries.filter((e) => !e.dir && e.path.startsWith(`${path}/`)).length : 0;
  const ok = await confirmDialog({ title: t(dir ? 'dv.trashDir' : 'dv.trashNote', { name: titleOf(path) }), body: dir && n ? t('dv.trashDirBody', { n }) : t('dv.trashNoteBody'), confirm: t('dv.trash'), danger: true });
  if (!ok) return;
  const inIt = shown && follow(shown.path, path, '\0') !== shown.path;
  // What is written goes to the Trash with it.
  if (inIt && !(await settled())) return;
  try {
    await call('docs_trash', { path });
    if (inIt) shut();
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

// ── Menus ───────────────────────────────────────────────────────────────────

const opener = () => window.__TAURI__?.opener;
const revealLabel = () => t(/Mac/.test(navigator.platform) ? 'dv.revealMac' : /Win/.test(navigator.platform) ? 'dv.revealWin' : 'dv.reveal');
const fileItems = (path, dir) => [
  ...(opener()?.revealItemInDir ? [{ id: 'reveal', icon: 'external', label: revealLabel(), run: () => opener().revealItemInDir(abs(path)).catch(fail) }] : []),
  ...(!dir && opener() ? [{ id: 'openwith', icon: 'file', label: t('dv.openWith'), run: async () => (await keeper.save(), call('docs_open_file', { path }).catch(fail)) }] : []),
  { id: 'copy', icon: 'copy', label: t('dv.copyPath'), run: () => writeClipboard(abs(path)) },
];

function menuOf(path) {
  const e = entryOf(path);
  const dir = !!e?.dir;
  return [
    ...(dir ? [{ id: 'new', icon: 'file-edit', label: t('dv.new'), run: () => newNote(path) }, { id: 'newdir', icon: 'folder-plus', label: t('dv.newFolder'), run: () => newFolder(path) }, 'sep'] : []),
    { id: 'rename', icon: 'pencil', label: t('dv.rename'), run: () => rename(path) },
    { id: 'move', icon: 'folder', label: t('dv.moveTo'), run: () => moveTo(path) },
    ...(keeper.note?.path === path ? [{ id: 'versions', icon: 'history', label: t('dv.versions'), run: () => versions(path) }] : []),
    'sep',
    ...fileItems(path, dir),
    'sep',
    { id: 'trash', icon: 'trash', label: t('dv.trash'), danger: true, run: () => trash(path) },
  ];
}

const placeMenu = () => [
  { id: 'newdir', icon: 'folder-plus', label: t('dv.newFolder'), run: () => newFolder() },
  { id: 'refresh', icon: 'refresh', label: t('dv.refresh'), run: look },
  'sep',
  ...fileItems('', true),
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
  const found = q ? foundHtml(entries, q, here) : null;
  return html`<aside class="dv-list" aria-label="${t('dv.nav')}">
    <div class="dv-head"><b>${t('dv.nav')}</b>
      <button type="button" class="pr-icon-btn" data-dv="new" data-testid="docs-new" aria-label="${t('dv.new')}" title="${t('dv.new')}">${icon('plus', 16)}</button>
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
  if (!shown) return html`<section class="dv-main" data-key="none"><div class="dv-empty">${icon('book', 28)}<p>${t('dv.pick')}</p><button type="button" class="pp-ink" data-dv="new">${icon('plus', 14)}${t('dv.new')}</button></div></section>`;
  const dir = dirOf(shown.path);
  return html`<section class="dv-main" data-key="${shown.kind}">
    <div class="dv-bar"><span class="dv-crumb">${dir.split('/').filter(Boolean).join(' / ')}</span><span class="dv-state" role="status"></span>
      <button type="button" class="pr-icon-btn" data-dv="menu" data-path="${shown.path}" data-testid="docs-more" aria-haspopup="menu" aria-expanded="false" aria-label="${t('dv.more')}" title="${t('dv.more')}">${icon('more', 16)}</button></div>
    <div class="dv-alert-slot" data-morph="skip"></div>
    ${shown.kind === 'picture'
      ? html`<div class="dv-picture"><img src="${shown.src}" alt="${nameOf(shown.path)}" /></div>`
      : html`<div class="dv-page ag-v2-scroll"><div class="dv-sheet">
          <textarea class="dv-title" rows="1" spellcheck="false" aria-label="${t('dv.titleLabel')}" data-morph="skip"></textarea>
          <div class="dv-editor" data-morph="skip"></div>
        </div></div>
        <span class="dv-words" data-morph="skip"></span>`}
  </section>`;
}

function draw() {
  if (!root) return;
  morph(root, where.exists ? html`<div class="dv" data-key="dv">${listHtml()}${mainHtml()}</div>` : startHtml());
  const f = $('.dv-title', root);
  if (f && f !== document.activeElement) setTitle(f);
  drawState();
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
  el.textContent = !n ? '' : n.readonly ? t('dv.readonly') : n.status === 'saving' ? t('dv.saving') : n.status === 'unsaved' ? t('dv.unsaved') : t('dv.saved');
  el.dataset.tone = n?.error || n?.problem ? 'warn' : '';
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
  const a = e.target.closest('[data-dv]');
  if (!a) {
    // The empty part of the sheet belongs to the text.
    if (e.target.matches?.('.dv-page, .dv-sheet')) editor?.focus();
    return;
  }
  const path = a.dataset.path;
  switch (a.dataset.dv) {
    case 'new': return newNote();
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
    case 'open': return isNote(path) ? openNote(path) : openOther(path);
    case 'menu': return openMenuAt(a, menuOf(path), { focus: e.detail === 0 });
    case 'place-menu': return openMenuAt(a, placeMenu(), { focus: e.detail === 0 });
    case 'clear':
      query = '';
      draw();
      return $('[data-dv-q]', root)?.focus();
    case 'save': return keeper.save();
    case 'mine':
      await keeper.keepMine();
      return look();
    case 'theirs': return keeper.takeTheirs().catch(fail);
    case 'close':
      shut();
      remember();
      return draw();
    default:
  }
}

function onContext(e) {
  const b = e.target.closest('.dv-row')?.querySelector('[data-dv="menu"]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  openMenuAt(b, menuOf(b.dataset.path));
}

function onInput(e) {
  if (e.target.matches('.dv-title')) fit(e.target);
  else if (e.target.matches('[data-dv-q]')) {
    query = e.target.value;
    // The list is redrawn around the box, never under a composition.
    if (!e.isComposing) draw();
  }
}

/** Enter while a word is being composed belongs to the input method (WebKit sends it just after the end). */
const composes = (e) => e.isComposing || e.keyCode === 229 || performance.now() - composing < 100;

function onKey(e) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !e.defaultPrevented) {
    e.preventDefault();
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
  if (e.target.matches('[data-dv-q]')) {
    if (composes(e)) return;
    if (e.key === 'Escape' && query) {
      e.preventDefault();
      query = '';
      e.target.value = '';
      draw();
    } else if (e.key === 'Enter') $('.dv-rows .dv-row-hit', root)?.click();
    else if (e.key === 'ArrowDown') { e.preventDefault(); $('.dv-rows .dv-row-hit', root)?.focus(); }
    return;
  }
  const row = e.target.closest?.('.dv-row-hit');
  if (!row || e.metaKey || e.ctrlKey || e.altKey) return;
  const rows = [...root.querySelectorAll('.dv-row-hit')];
  const at = rows.indexOf(row);
  const go = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
  const dir = row.dataset.dv === 'toggle' ? row.dataset.path : null;
  if (go != null) rows[go]?.focus();
  else if (dir && ((e.key === 'ArrowRight' && !opened.has(dir)) || (e.key === 'ArrowLeft' && opened.has(dir)))) row.click();
  else if (e.key === 'Backspace' && e.metaKey) trash(row.dataset.path);
  else return;
  e.preventDefault();
}

/** Leaving the title gives the file its new name. */
async function onLeaveField(e) {
  if (!e.target.matches?.('.dv-title') || !shown || !keeper.note) return;
  const f = e.target;
  const path = shown.path;
  const name = f.value.replace(/\s+/g, ' ').trim();
  if (!name || name === titleOf(path)) return setTitle(f);
  await relocate('docs_rename', { path, name });
  if (shown) setTitle(f);
}
