// Workbench: the right-hand side panel beside the conversation (after the
// file panel of Claude's desktop app). Tabs of things to look at or work on —
// workspace files in a code editor (CodeMirror 6, loaded on first use), and,
// in later releases, documents and a browser. Resizable from its left edge,
// can take the whole content area, remembers its width.
//
// Files: opened from the "Edited N files" card, from a tool row, or with
// Quick Open (⌘P / the + button). Edits are saved with ⌘S (never
// automatically); a file the agent changes while it is open reloads by itself
// unless you have unsaved edits, in which case a bar offers to reload.

import { describe, redraw, pressOn } from './theme-hooks.js';
import { state, on, emit, activeView } from './state.js';
import { jobLabel, jobState, stopJob, refreshBackground } from './background.js';
import { transport } from './transport.js';
import { html, raw, setHtml, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { t, onLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { mountDocument } from './docview.js';
import { mountBrowser, toUrl, hostOf } from './browser.js';
import { diffHtml, parseUnifiedDiff } from './diff.js';
import { renderMarkdownDoc } from './markdown.js';

let root = null;
let stage = null;
let tabs = []; // { id, kind: 'file', path, root, rel, name, info, dirty, stale, loading, error }
let activeId = null;
let seq = 0;
const views = new Map(); // tab id -> { el, cm?: EditorView, saved?: Text }

let cmMod = null;
const loadCM = () => (cmMod ??= import('../vendor/codemirror/codemirror.js'));

const MIN_W = 320;
/** The conversation keeps at least this much room beside the panel. */
const MIN_MAIN = 460;
const isOpen = () => stage?.dataset.wb === 'open' || stage?.dataset.wb === 'max';

// ── Paths & languages ───────────────────────────────────────────────────────

const LANG_BY_EXT = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx', ts: 'ts', mts: 'ts', cts: 'ts', tsx: 'tsx',
  py: 'python', pyi: 'python', rs: 'rust', html: 'html', htm: 'html', vue: 'vue', svelte: 'html',
  css: 'css', scss: 'css', less: 'css', json: 'json', jsonc: 'json', md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  c: 'cpp', h: 'cpp', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', m: 'cpp', mm: 'cpp',
  java: 'java', go: 'go', sql: 'sql', xml: 'xml', svg: 'xml', plist: 'xml', yml: 'yaml', yaml: 'yaml', php: 'php',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', toml: 'toml', swift: 'swift', rb: 'ruby', lua: 'lua',
  kt: 'kotlin', kts: 'kotlin', cs: 'csharp',
};
const LANG_BY_NAME = { dockerfile: 'dockerfile', makefile: 'shell', '.zshrc': 'shell', '.bashrc': 'shell', 'cargo.lock': 'toml' };

function langOf(name) {
  const n = name.toLowerCase();
  if (LANG_BY_NAME[n]) return LANG_BY_NAME[n];
  const ext = n.includes('.') ? n.split('.').pop() : '';
  return LANG_BY_EXT[ext] || null;
}

const sep = (p) => p.replace(/\\/g, '/');
function joinPath(rootDir, p) {
  if (!p) return rootDir || '';
  if (/^([a-zA-Z]:)?[\\/]/.test(p) || p.startsWith('~/')) return p;
  return `${sep(rootDir || '').replace(/\/+$/, '')}/${sep(p).replace(/^\.\//, '')}`;
}
const baseName = (p) => sep(p).split('/').pop();

function crumbs(tab) {
  const rel = tab.rel || tab.path;
  const parts = sep(rel).split('/').filter(Boolean);
  const name = parts.pop() || rel;
  const dirs = parts.slice(-3);
  return html`${parts.length > dirs.length ? html`<span class="pr-wb-crumb is-dim">…</span><span class="pr-wb-sep">/</span>` : ''}${dirs.map((d) => html`<span class="pr-wb-crumb is-dim">${d}</span><span class="pr-wb-sep">/</span>`)}<span class="pr-wb-crumb">${name}</span>`;
}

function currentRoot() {
  const v = activeView();
  return v?.session?.cwd || state.draft?.cwd || '';
}

// ── Layout ──────────────────────────────────────────────────────────────────

let movingTimer = 0;
function endMoving() {
  clearTimeout(movingTimer);
  if (stage.dataset.wbMoving == null) return;
  delete stage.dataset.wbMoving;
  for (const v of views.values()) v.cm?.requestMeasure();
}

function setMode(mode) {
  if (!stage) return;
  const from = stage.dataset.wb || 'closed';
  // Coming back from full size: no slide, it's already on screen.
  if (from === 'max' && mode === 'open') stage.dataset.wbInstant = '';
  // Width first, so the panel animates straight to its final size.
  if (mode === 'open') applyWidth(+lsGet('wbWidth', 0) || defaultWidth());
  // Opening or closing slides: native views (the built-in browser) can't be
  // clipped by CSS, so they stay hidden until the slide ends.
  if ((from === 'closed') !== (mode === 'closed') && from !== 'max' && mode !== 'max' && stage.dataset.wbInstant == null) {
    stage.dataset.wbMoving = '';
    clearTimeout(movingTimer);
    movingTimer = setTimeout(endMoving, 450);
  }
  stage.dataset.wb = mode; // closed | open | max
  if (stage.dataset.wbInstant != null) requestAnimationFrame(() => requestAnimationFrame(() => delete stage.dataset.wbInstant));
  emit('workbench', mode);
  tellOpened();
}

export function toggleWorkbench(force) {
  const want = force ?? !isOpen();
  if (want && !tabs.length) {
    setMode('open');
    render();
    return;
  }
  setMode(want ? (stage.dataset.wbLast === 'max' ? 'max' : 'open') : 'closed');
  if (want) render();
}

/** The widest the panel can be beside the conversation. */
function maxWidth() {
  const main = stage.querySelector('.ag-v2-main');
  // The inspector slides: what it is about to take (or give back) counts already.
  const insp = stage.querySelector('.pr-inspector');
  const taking = insp ? (stage.dataset.inspector === 'open' ? insp.firstElementChild?.offsetWidth || 0 : 0) - insp.getBoundingClientRect().width : 0;
  const total = (main?.getBoundingClientRect().width || 0) + (root.getBoundingClientRect().width || 0) - taking;
  return Math.max(MIN_W, Math.round(total - MIN_MAIN));
}

function applyWidth(w) {
  const v = Math.round(Math.min(Math.max(w, MIN_W), maxWidth()));
  stage.style.setProperty('--pr-wb-w', `${v}px`);
  return v;
}

// The panel's edge, for a theme with a handle of its own for it.
function resizeModel() {
  return {
    props: { width: parseInt(stage.style.getPropertyValue('--pr-wb-w'), 10), min: MIN_W, max: maxWidth(), rest: defaultWidth(), label: t('wb.resize') },
    act: {
      /** While it is held: only the width on the page. */
      live(w) {
        stage.dataset.wbDrag = 'true';
        applyWidth(w);
      },
      /** The width to keep. */
      keep(w) {
        lsSet('wbWidth', applyWidth(w));
        letGo();
      },
    },
  };
}

function letGo() {
  delete stage.dataset.wbDrag;
  for (const v of views.values()) v.cm?.requestMeasure();
  redraw('workbench-resize');
}

function initResize(handle) {
  // A theme's handle is told how wide the panel is and may be when it is about to be used, and let go of however that ends.
  for (const name of ['pointerenter', 'focusin']) handle.addEventListener(name, () => stage.dataset.wbDrag || redraw('workbench-resize'));
  for (const name of ['pointerup', 'pointercancel']) handle.addEventListener(name, () => handle.partBody && stage.dataset.wbDrag && letGo());
  handle.addEventListener('pointerdown', (e) => {
    // (A theme's own handle has taken the press.)
    if (e.defaultPrevented || e.button !== 0 || stage.dataset.wb === 'max') return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = root.getBoundingClientRect().width;
    stage.dataset.wbDrag = 'true';
    const move = (ev) => applyWidth(startW + (startX - ev.clientX));
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      delete stage.dataset.wbDrag;
      lsSet('wbWidth', Math.round(root.getBoundingClientRect().width));
      for (const v of views.values()) v.cm?.requestMeasure();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  handle.addEventListener('dblclick', () => {
    lsSet('wbWidth', applyWidth(defaultWidth()));
  });
}

// ── Tabs ────────────────────────────────────────────────────────────────────

function tabIcon(tab) {
  if (tab.kind === 'job') return icon('terminal', 13);
  if (tab.kind === 'browser') return icon('globe', 13);
  if (tab.kind === 'diff') return icon('file-edit', 13);
  if (tab.kind === 'file') return icon(tab.info?.kind === 'image' ? 'image' : tab.info?.kind === 'document' ? 'file' : 'file-code', 13);
  return icon('file', 13);
}

function tabName(tb) {
  if (tb.kind === 'job') return jobLabel(state.jobs.get(tb.jobId) || { command: tb.jobId });
  if (tb.kind === 'browser') return tb.title || hostOf(tb.url) || t('br.newTab');
  if (tb.kind === 'diff') return t('wb.diffTab', { name: tb.name });
  return tb.name;
}

function tabsHtml() {
  return html`${tabs.map(
    (tb) => html`<div class="pr-wb-tab" role="tab" data-tab="${tb.id}" data-active="${tb.id === activeId}" aria-selected="${tb.id === activeId}" title="${tb.kind === 'browser' ? tb.url || '' : tb.path}">
      <button type="button" class="pr-wb-tab-main" data-wbact="select" data-id="${tb.id}">${tabIcon(tb)}<span class="pr-wb-tab-name">${tabName(tb)}</span>${tb.kind === 'job' && state.jobs.get(tb.jobId)?.status === 'running' ? html`<span class="pr-wb-tab-live" aria-hidden="true"></span>` : ''}</button>
      <button type="button" class="pr-wb-tab-x" data-wbact="close" data-id="${tb.id}" data-dirty="${!!tb.dirty}" aria-label="${t('wb.close')}" data-tip="${t('wb.close')}">${icon('x', 12)}<span class="pr-wb-dot" aria-hidden="true"></span></button>
    </div>`,
  )}`;
}

function headHtml() {
  const max = stage?.dataset.wb === 'max';
  return html`
      <div class="pr-wb-tabs" role="tablist">${tabsHtml()}</div>
      <button type="button" class="pr-wb-tool" data-wbact="quick-open" data-tip="${t('wb.quickOpen')}" data-tip-desc="⌘P">${icon('plus', 14)}</button>
      <button type="button" class="pr-wb-tool" data-wbact="new-browser" data-testid="wb-new-browser" data-tip="${t('br.newTab')}">${icon('globe', 14)}</button>
      <span class="pr-wb-grow"></span>
      <button type="button" class="pr-wb-tool" data-wbact="max" data-tip="${max ? t('wb.restore') : t('wb.maximize')}">${icon(max ? 'minimize' : 'maximize', 14)}</button>
      <button type="button" class="pr-wb-tool" data-wbact="hide" data-tip="${t('wb.hide')}">${icon('panel-right', 14)}</button>`;
}

function emptyHtml() {
  return html`<div class="pr-wb-empty">
    <div class="pr-wb-empty-ico">${icon('file-code', 24)}</div>
    <div class="pr-wb-empty-title">${t('wb.emptyTitle')}</div>
    <div class="pr-wb-empty-desc">${t('wb.emptyDesc')}</div>
    <button type="button" class="pr-btn-ghost pr-wb-empty-btn" data-wbact="quick-open">${icon('search', 13)}<span>${t('wb.quickOpen')}</span><kbd>⌘P</kbd></button>
  </div>`;
}

// A theme's `file-header`, `diff-view` and `job-header`: the tab they belong to.
const tabAt = (el) => tabs.find((x) => x.id === el.closest('.pr-wb-view')?.dataset.tab);

function fileModel(el) {
  const tb = tabAt(el);
  if (!tb) return null;
  const info = tb.info || {};
  const diff = tb.kind === 'diff';
  const text = tb.kind === 'file' && info.kind === 'text';
  const at = { id: tb.id };
  return {
    props: {
      kind: tb.kind,
      path: tb.path || '',
      parts: sep(tb.rel || tb.path || '').split('/').filter(Boolean),
      dirty: !!tb.dirty,
      readonly: text && !!info.readonly,
      markdown: text && isMd(tb) ? mdView(tb) : '',
      added: diff ? tb.added : 0,
      removed: diff ? tb.removed : 0,
      canSave: text && !info.readonly,
      canOpen: diff && tb.change !== 'deleted' && !tb.remote,
      canReload: tb.kind === 'file',
      labels: { unsaved: t('wb.unsaved'), readonly: t('wb.readonly'), changes: t('wb.changes'), preview: t('wb.mdPreview'), source: t('wb.mdSource'), save: t('wb.save'), copyPath: t('wb.copyPath'), reload: t('wb.reload'), openFile: t('wb.openFile') },
    },
    act: {
      save: () => press({ wbact: 'save', ...at }),
      copyPath: () => press({ wbact: 'copy-path', ...at }),
      reload: () => press({ wbact: 'reload', ...at }),
      open: () => press({ wbact: 'open-real' }),
      view: (view) => press({ wbact: 'md-view', view, ...at }),
    },
  };
}

function diffModel(el) {
  const tb = tabAt(el);
  if (!tb) return null;
  const n = tb.diffs.length;
  return {
    props: {
      path: tb.path,
      added: tb.added,
      removed: tb.removed,
      edits: tb.diffs.map((d, i) => ({ label: n > 1 ? t('wb.editN', { i: i + 1, n }) : '', rows: parseUnifiedDiff(d).rows.filter((r) => r.type !== 'file') })),
    },
    act: {},
  };
}

function jobModel(el) {
  const tb = tabAt(el);
  const job = tb && state.jobs.get(tb.jobId);
  if (!job) return null;
  const at = { id: tb.id };
  const follow = !!jobViews.get(tb.id)?.follow;
  const { tone, text } = jobState(job);
  return {
    props: {
      command: job.command,
      cwd: job.cwd || '',
      status: job.status,
      text,
      tone,
      url: job.url || '',
      stopping: !!job.stopping,
      follow,
      labels: { open: t('bg.open'), stop: t('bg.stop'), stopping: t('bg.stopping'), follow: t('bg.follow') },
    },
    act: {
      url: () => press({ wbact: 'job-url', ...at }),
      stop: () => press({ wbact: 'job-stop', ...at }),
      follow: () => press({ wbact: 'job-follow', on: String(follow), ...at }),
    },
  };
}

// What a program wrote, for a theme with a view of its own for it. (Prism's words stay in the page.)
function outputModel(el) {
  const tb = tabAt(el);
  const v = tb && jobViews.get(tb.id);
  if (!v) return null;
  const job = state.jobs.get(tb.jobId) || {};
  return { props: { text: v.text || '', skipped: v.skipped || '', running: job.status === 'running', exitCode: job.exit_code ?? null, command: job.command || '', follow: !!v.follow }, act: { follow: (on) => setFollow(tb, on) } };
}

/** Which file is looked at now: a card of changes marks it. */
function tellOpened() {
  const tb = isOpen() ? tabs.find((x) => x.id === activeId) : null;
  const path = tb && (tb.kind === 'file' || tb.kind === 'diff') ? tb.path : '';
  if (state.wbFile === path) return;
  state.wbFile = path;
  emit('wb-file');
}

let shellReady = false;
// A theme's workbench header (part `workbench-header`): the tabs and tools as data.
function headModel() {
  const max = stage?.dataset.wb === 'max';
  return {
    tabs: tabs.map((tb) => ({
      id: tb.id,
      name: tabName(tb),
      kind: tb.kind,
      title: (tb.kind === 'browser' ? tb.url : tb.path) || '',
      icon: String(tabIcon(tb).s ?? tabIcon(tb)),
      active: tb.id === activeId,
      dirty: !!tb.dirty,
      running: tb.kind === 'job' && state.jobs.get(tb.jobId)?.status === 'running',
    })),
    maximized: max,
    labels: { close: t('wb.close'), quickOpen: t('wb.quickOpen'), newBrowser: t('br.newTab'), maximize: max ? t('wb.restore') : t('wb.maximize'), hide: t('wb.hide') },
  };
}

/** What Prism's own click handler is asked for, without its button. */
const press = (data) => pressOn(root, data);

const headActs = {
  select: (id) => press({ wbact: 'select', id }),
  close: closeTab,
  quickOpen: () => press({ wbact: 'quick-open' }),
  newBrowser: () => press({ wbact: 'new-browser' }),
  maximize: () => press({ wbact: 'max' }),
  hide: () => press({ wbact: 'hide' }),
};

function render() {
  if (!root) return;
  if (!shellReady) {
    setHtml(root, html`<div class="pr-wb-resize" title="${t('wb.resize')}"></div><header class="pr-wb-head"></header><div class="pr-wb-body"></div>`);
    initResize(root.querySelector('.pr-wb-resize'));
    shellReady = true;
  }
  setHtml(root.querySelector('.pr-wb-head'), headHtml());
  const body = root.querySelector('.pr-wb-body');
  let empty = body.querySelector(':scope > .pr-wb-empty');
  if (!tabs.length) {
    if (!empty) {
      const d = document.createElement('div');
      setHtml(d, emptyHtml());
      body.appendChild(d.firstElementChild);
    }
  } else if (empty) empty.remove();
  for (const tb of tabs) {
    const v = ensureView(tb);
    v.el.hidden = tb.id !== activeId;
    if (tb.id === activeId) v.cm?.requestMeasure();
  }
  for (const v of views.values()) v.br?.sync();
  for (const [id, v] of views) {
    if (!tabs.some((x) => x.id === id)) {
      v.cm?.destroy();
      v.doc?.destroy();
      v.br?.destroy();
      v.el.remove();
      views.delete(id);
      const jv = jobViews.get(id);
      if (jv) {
        clearTimeout(jv.timer);
        jobViews.delete(id);
      }
    }
  }
  root.querySelector(`.pr-wb-tab[data-active="true"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  redraw('workbench-header');
  tellOpened();
}

function select(id) {
  if (!tabs.some((x) => x.id === id)) return;
  activeId = id;
  render();
  const v = views.get(id);
  if (v?.cm) requestAnimationFrame(() => v.cm.focus());
}

/** False when it stays (its changes are kept). */
async function closeTab(id) {
  const tb = tabs.find((x) => x.id === id);
  if (!tb) return;
  if (tb.dirty) {
    const ok = await confirmDialog({ title: t('wb.discardTitle', { name: tb.name }), body: t('wb.discardBody'), confirm: t('wb.discard'), danger: true });
    if (!ok) return false;
  }
  const i = tabs.indexOf(tb);
  tabs.splice(i, 1);
  if (activeId === id) activeId = tabs[Math.min(i, tabs.length - 1)]?.id || null;
  render();
  return true;
}

// ── File views ──────────────────────────────────────────────────────────────

// Markdown files open as a rendered preview (like GitHub's Preview / Code);
// "Source" shows the editor. Edits made in Source show up in the preview.
const isMd = (tb) => tb.kind === 'file' && tb.info?.kind === 'text' && langOf(tb.name) === 'markdown';
const mdView = (tb) => tb.mdView || 'preview';
const dirOf = (p) => sep(p || '').replace(/\/[^/]*$/, '') || '/';
const mdImages = new Map(); // absolute path → data URL | null | Promise

function mdImage(tb, src) {
  let rel = src.split(/[?#]/)[0];
  try { rel = decodeURI(rel); } catch {}
  const abs = joinPath(dirOf(tb.path), rel);
  const hit = mdImages.get(abs);
  if (hit !== undefined) return hit;
  const p = transport
    .call('file_read', { path: abs, root: tb.root || undefined })
    .then((info) => (info?.kind === 'image' && info.data_url) || null)
    .catch(() => null)
    .then((url) => {
      mdImages.set(abs, url);
      return url;
    });
  mdImages.set(abs, p);
  return p;
}

/** Show or update the preview of a Markdown tab whose editor lives in `content`. */
function syncMd(tb, v, content) {
  const view = isMd(tb) ? mdView(tb) : '';
  content.dataset.md = view;
  if (view !== 'preview') return;
  if (!v.mdEl || v.mdEl.parentNode !== content) {
    v.mdEl = document.createElement('div');
    v.mdEl.className = 'pr-wb-md';
    v.mdEl.dataset.testid = 'wb-md-preview';
    v.mdEl.innerHTML = '<article class="pr-md pr-wb-md-doc"></article>';
    content.appendChild(v.mdEl);
    v.mdSrc = null;
  }
  const text = v.cm ? v.cm.state.doc.toString() : tb.info.text;
  if (text === v.mdSrc) return;
  v.mdSrc = text;
  renderMarkdownDoc(v.mdEl.firstChild, text, { image: (src) => mdImage(tb, src), name: String(tb.name || '').replace(/\.[^.]+$/, '') });
}

/** A link inside a Markdown preview: an anchor in the page, or another file. */
function followMdLink(tb, href) {
  const v = views.get(tb.id);
  if (href.startsWith('#')) {
    let id = href.slice(1);
    try { id = decodeURIComponent(id); } catch {}
    const h = [...(v?.mdEl?.querySelectorAll('[data-anchor]') || [])].find((x) => x.dataset.anchor === id.toLowerCase());
    h?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  let rel = href.split(/[?#]/)[0];
  try { rel = decodeURI(rel); } catch {}
  if (rel) openFile(joinPath(dirOf(tb.path), rel), tb.root);
}

function fileHeadHtml(tb) {
  const info = tb.info || {};
  const editable = info.kind === 'text' && !info.readonly;
  const md = isMd(tb) ? mdView(tb) : '';
  return html`
    <div class="pr-wb-crumbs" title="${tb.path}">${crumbs(tb)}${tb.dirty ? html`<span class="pr-wb-dirty">${t('wb.unsaved')}</span>` : ''}</div>
    <div class="pr-wb-actions">
      ${md
        ? html`<div class="pr-wb-seg" role="tablist" aria-label="${t('wb.mdToggle')}" data-testid="wb-md-toggle">
            <button type="button" role="tab" data-wbact="md-view" data-view="preview" aria-selected="${md === 'preview'}">${t('wb.mdPreview')}</button>
            <button type="button" role="tab" data-wbact="md-view" data-view="source" aria-selected="${md === 'source'}">${t('wb.mdSource')}</button>
          </div>`
        : ''}
      ${info.readonly && info.kind === 'text' ? html`<span class="pr-wb-badge">${t('wb.readonly')}</span>` : ''}
      ${editable ? html`<button type="button" class="pr-wb-tool" data-wbact="save" data-tip="${t('wb.save')}" data-tip-desc="⌘S" ${tb.dirty ? '' : raw('disabled')}>${icon('save', 14)}</button>` : ''}
      <button type="button" class="pr-wb-tool" data-wbact="copy-path" data-tip="${t('wb.copyPath')}">${icon('copy', 14)}</button>
      <button type="button" class="pr-wb-tool" data-wbact="reload" data-tip="${t('wb.reload')}">${icon('refresh', 14)}</button>
    </div>`;
}

// ── Diff views (the "Edited N files" card) ──────────────────────────────────

function diffHeadHtml(tb) {
  // A file on an SSH host has no local copy to open.
  const gone = tb.change === 'deleted' || tb.remote;
  return html`
    <div class="pr-wb-crumbs" title="${tb.path}">${crumbs(tb)}<span class="pr-wb-badge">${t('wb.changes')}</span>
      <span class="pr-stat pr-wb-diffstat">${tb.added ? html`<span class="pr-add">+${tb.added}</span>` : ''}${tb.removed ? html`<span class="pr-del">−${tb.removed}</span>` : ''}</span></div>
    <div class="pr-wb-actions">
      ${gone ? '' : html`<button type="button" class="pr-btn-ghost pr-wb-openfile" data-wbact="open-real">${icon('file-code', 13)}<span>${t('wb.openFile')}</span></button>`}
      <button type="button" class="pr-wb-tool" data-wbact="copy-path" data-tip="${t('wb.copyPath')}">${icon('copy', 14)}</button>
    </div>`;
}

function diffBodyHtml(tb) {
  const n = tb.diffs.length;
  return html`<div class="pr-wb-diff">${tb.diffs.map((d, i) => html`
    ${n > 1 ? html`<div class="pr-wb-diff-step">${t('wb.editN', { i: i + 1, n })}</div>` : ''}
    ${diffHtml(d).html}`)}</div>`;
}

/** Show what a turn changed in a file. `f`: an aggregated change with `diffs`. */
export function openDiff(f, rootDir = currentRoot()) {
  if (!root || !f?.path) return;
  const abs = joinPath(rootDir, f.path);
  if (!isOpen()) setMode(stage.dataset.wbLast === 'max' ? 'max' : 'open');
  let tb = tabs.find((x) => x.kind === 'diff' && x.path === abs);
  if (!tb) {
    tb = { id: `t${++seq}`, kind: 'diff', path: abs, root: rootDir, rel: sep(f.path), name: baseName(f.path), rev: 0 };
    tabs.push(tb);
  }
  Object.assign(tb, { diffs: f.diffs || [], added: f.added || 0, removed: f.removed || 0, change: f.kind, remote: !!f.host });
  tb.rev++;
  activeId = tb.id;
  render();
}

function staleHtml(tb) {
  if (!tb.stale) return '';
  return html`<div class="pr-wb-bar" role="status">${icon('info', 13)}<span>${t('wb.changedOnDisk')}</span>
    <button type="button" class="pr-btn-ghost" data-wbact="reload">${t('wb.reloadDisk')}</button>
    <button type="button" class="pr-btn-ghost" data-wbact="keep">${t('wb.keepMine')}</button></div>`;
}

function noticeHtml(tb) {
  const info = tb.info || {};
  if (tb.loading) return html`<div class="pr-wb-note"><span class="pr-spin is-sm"></span><span>${t('wb.loading')}</span></div>`;
  if (tb.error) return html`<div class="pr-wb-note is-bad">${icon('x-circle', 16)}<span>${t(`wb.err.${tb.error}`) !== `wb.err.${tb.error}` ? t(`wb.err.${tb.error}`) : t('wb.err.generic', { e: tb.error })}</span></div>`;
  if (info.kind === 'binary') return html`<div class="pr-wb-note">${icon('file', 16)}<span>${t('wb.binary')}</span></div>`;
  if (info.kind === 'too_large') return html`<div class="pr-wb-note">${icon('file', 16)}<span>${t('wb.tooLarge')}</span></div>`;
  return '';
}

function ensureView(tb) {
  let v = views.get(tb.id);
  if (!v) {
    const el = document.createElement('section');
    el.className = 'pr-wb-view';
    el.dataset.tab = tb.id;
    setHtml(el, html`<div class="pr-wb-filehead"></div><div class="pr-wb-stale"></div><div class="pr-wb-content"></div>`);
    root.querySelector('.pr-wb-body').appendChild(el);
    v = { el, cm: null, doc: null, br: null, saved: null, rev: -1 };
    views.set(tb.id, v);
    if (tb.kind === 'browser') {
      el.classList.add('is-browser');
      const content = el.querySelector('.pr-wb-content');
      content.dataset.kind = 'browser';
      v.br = mountBrowser(content, tb, { onChange: () => renameTab(tb) });
    }
    if (tb.kind === 'job') {
      el.classList.add('is-job');
      const content = el.querySelector('.pr-wb-content');
      content.dataset.kind = 'job';
      jobView(tb, content);
    }
  }
  if (tb.kind === 'job') {
    if (v.rev !== tb.rev) {
      v.rev = tb.rev;
      renderJob(tb, v);
    }
    return v;
  }
  if (tb.kind === 'diff') {
    if (v.rev !== tb.rev) {
      v.rev = tb.rev;
      setHtml(v.el.querySelector('.pr-wb-filehead'), diffHeadHtml(tb));
      const content = v.el.querySelector('.pr-wb-content');
      content.dataset.kind = 'diff';
      setHtml(content, diffBodyHtml(tb));
    }
    return v;
  }
  if (tb.kind === 'browser') return v;
  if (v.rev !== tb.rev) {
    v.rev = tb.rev;
    setHtml(v.el.querySelector('.pr-wb-filehead'), fileHeadHtml(tb));
    setHtml(v.el.querySelector('.pr-wb-stale'), staleHtml(tb));
    const content = v.el.querySelector('.pr-wb-content');
    const info = tb.info || {};
    const wantsEditor = !tb.loading && !tb.error && info.kind === 'text';
    const wantsDoc = !tb.loading && !tb.error && info.kind === 'document';
    content.dataset.kind = tb.loading || tb.error ? '' : info.kind || '';
    if (!wantsDoc || tb.reloaded) {
      v.doc?.destroy();
      v.doc = null;
    }
    if (wantsDoc) {
      v.cm?.destroy();
      v.cm = null;
      if (!v.doc) {
        tb.reloaded = false;
        v.doc = { destroy() { this.dead = true; } };
        const pending = v.doc;
        mountDocument(content, tb).then((ctl) => {
          if (pending.dead || v.doc !== pending) ctl.destroy();
          else v.doc = ctl;
        });
      }
    } else if (!wantsEditor) {
      v.cm?.destroy();
      v.cm = null;
      if (!tb.loading && !tb.error && info.kind === 'image') setHtml(content, html`<div class="pr-wb-image"><img src="${info.data_url}" alt="${tb.name}" /></div>`);
      else setHtml(content, noticeHtml(tb));
    } else if (!v.cm || tb.reloaded) {
      tb.reloaded = false;
      mountEditor(tb, v, content);
    }
    if (wantsEditor) syncMd(tb, v, content);
    else delete content.dataset.md;
  }
  return v;
}

function touch(tb) {
  tb.rev = (tb.rev || 0) + 1;
}

function editorTheme(cm) {
  return cm.EditorView.theme({
    '&': { height: '100%', fontSize: '12.5px', backgroundColor: 'transparent', color: 'var(--foreground)' },
    '.cm-scroller': { fontFamily: 'var(--ag-v2-font-mono)', lineHeight: '1.6' },
    '.cm-content': { caretColor: 'var(--primary)', padding: '8px 0' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--placeholder)', border: 'none', paddingLeft: '6px' },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 14px 0 10px', minWidth: '34px' },
    '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--foreground) 4%, transparent)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--foreground)' },
    '&.cm-focused .cm-cursor': { borderLeftColor: 'var(--primary)', borderLeftWidth: '2px' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'color-mix(in srgb, var(--primary) 26%, transparent) !important' },
    '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--primary) 14%, transparent)' },
    '.cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--primary) 18%, transparent)', outline: 'none' },
    '.cm-foldGutter .cm-gutterElement': { color: 'var(--placeholder)', padding: '0 4px' },
    '.cm-foldPlaceholder': { backgroundColor: 'var(--surface-2)', border: 'none', color: 'var(--muted-foreground)' },
    '.cm-panels': { backgroundColor: 'var(--surface-1)', color: 'var(--foreground)', borderColor: 'var(--border)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border-etched)' },
    '.cm-search': { fontFamily: 'var(--ag-v2-font-sans)', fontSize: '12px', padding: '6px 8px' },
    '.cm-search input, .cm-search button': { fontFamily: 'inherit', fontSize: '12px' },
    '.cm-textfield': { backgroundColor: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: '6px', color: 'var(--foreground)', padding: '3px 6px' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: '6px', color: 'var(--foreground)' },
    '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--warning) 28%, transparent)' },
    '.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--warning) 50%, transparent)' },
    '.cm-tooltip': { backgroundColor: 'var(--surface-3)', border: '1px solid var(--border)', color: 'var(--foreground)' },
  });
}

function highlightStyle(cm) {
  const { tags: k } = cm;
  return cm.HighlightStyle.define([
    { tag: [k.keyword, k.controlKeyword, k.moduleKeyword, k.operatorKeyword, k.definitionKeyword, k.modifier], color: 'var(--tk-k)' },
    { tag: [k.string, k.special(k.string), k.regexp, k.character, k.attributeValue], color: 'var(--tk-s)' },
    { tag: [k.number, k.bool, k.null, k.atom, k.unit], color: 'var(--tk-n)' },
    { tag: [k.function(k.variableName), k.function(k.propertyName), k.macroName], color: 'var(--tk-f)' },
    { tag: [k.typeName, k.className, k.namespace, k.tagName, k.standard(k.typeName)], color: 'var(--tk-t)' },
    { tag: [k.propertyName, k.attributeName], color: 'var(--tk-p)' },
    { tag: [k.meta, k.annotation, k.processingInstruction, k.labelName], color: 'var(--tk-d)' },
    { tag: [k.comment, k.lineComment, k.blockComment, k.docComment], color: 'var(--placeholder)', fontStyle: 'italic' },
    { tag: k.heading, color: 'var(--tk-k)', fontWeight: '600' },
    { tag: k.emphasis, fontStyle: 'italic' },
    { tag: k.strong, fontWeight: '600' },
    { tag: k.link, color: 'var(--tk-f)', textDecoration: 'underline' },
    { tag: k.invalid, color: 'var(--danger)' },
  ]);
}

async function mountEditor(tb, v, content) {
  setHtml(content, html`<div class="pr-wb-note"><span class="pr-spin is-sm"></span></div>`);
  let cm;
  try {
    cm = await loadCM();
  } catch (e) {
    setHtml(content, html`<pre class="pr-wb-plain">${tb.info.text}</pre>`);
    return;
  }
  if (!views.has(tb.id) || views.get(tb.id) !== v) return;
  v.cm?.destroy();
  content.replaceChildren();
  const langId = langOf(tb.name);
  const lang = langId && cm.LANGS[langId] ? cm.LANGS[langId]() : [];
  const readOnly = !!tb.info.readonly;
  const text = tb.info.eol === 'crlf' ? tb.info.text.replace(/\r\n/g, '\n') : tb.info.text;
  const save = () => {
    saveTab(tb);
    return true;
  };
  const state0 = cm.EditorState.create({
    doc: text,
    extensions: [
      cm.lineNumbers(),
      cm.highlightActiveLineGutter(),
      cm.highlightSpecialChars(),
      cm.history(),
      cm.foldGutter({ openText: '▾', closedText: '▸' }),
      cm.drawSelection(),
      cm.dropCursor(),
      cm.EditorState.allowMultipleSelections.of(true),
      cm.indentOnInput(),
      cm.syntaxHighlighting(highlightStyle(cm)),
      cm.bracketMatching(),
      cm.closeBrackets(),
      cm.rectangularSelection(),
      cm.crosshairCursor(),
      cm.highlightActiveLine(),
      cm.highlightSelectionMatches(),
      cm.keymap.of([{ key: 'Mod-s', run: save, preventDefault: true }, ...cm.closeBracketsKeymap, ...cm.defaultKeymap, ...cm.searchKeymap, ...cm.historyKeymap, ...cm.foldKeymap, cm.indentWithTab]),
      cm.EditorState.readOnly.of(readOnly),
      cm.EditorView.editable.of(!readOnly),
      editorTheme(cm),
      lang,
      cm.EditorView.updateListener.of((u) => {
        if (!u.docChanged) return;
        const dirty = !u.state.doc.eq(v.saved);
        if (dirty !== !!tb.dirty) {
          tb.dirty = dirty;
          refreshChrome(tb);
        }
      }),
    ],
  });
  v.cm = new cm.EditorView({ state: state0, parent: content });
  v.saved = v.cm.state.doc;
  syncMd(tb, v, content);
  if (tb.scrollTop) requestAnimationFrame(() => { v.cm.scrollDOM.scrollTop = tb.scrollTop; tb.scrollTop = 0; });
}

function renameTab(tb) {
  const el = root?.querySelector(`.pr-wb-tab[data-tab="${tb.id}"]`);
  if (!el) return;
  el.querySelector('.pr-wb-tab-name').textContent = tabName(tb);
  el.title = tb.url || '';
}

/** Open a web page in a browser tab (reuses a tab already showing it). */
export function openUrl(url) {
  if (!root) return;
  const u = url ? toUrl(url) : '';
  if (url && !u) return;
  if (!isOpen()) setMode(stage.dataset.wbLast === 'max' ? 'max' : 'open');
  const same = u && tabs.find((x) => x.kind === 'browser' && x.url === u);
  if (same) return select(same.id);
  const tb = { id: `t${++seq}`, kind: 'browser', url: u, title: '', rev: 0 };
  tabs.push(tb);
  activeId = tb.id;
  render();
  return tb;
}

/** Tab strip + file header without touching the editor. */
function refreshChrome(tb) {
  const v = views.get(tb.id);
  if (v) setHtml(v.el.querySelector('.pr-wb-filehead'), fileHeadHtml(tb));
  const x = root.querySelector(`.pr-wb-tab-x[data-id="${tb.id}"]`);
  if (x) x.dataset.dirty = String(!!tb.dirty);
}

// ── Background process output ───────────────────────────────────────────────

/** Where each job tab has read to, and whether it follows the end. */
const jobViews = new Map(); // tab id -> { next, follow, timer, el }

function jobView(tb, content) {
  setHtml(
    content,
    html`<div class="pr-wb-job">
      <div class="pr-wb-jobhead"></div>
      <div class="pr-wb-jobout ag-v2-scroll" role="log" aria-live="polite"></div>
    </div>`,
  );
  const v = jobViews.get(tb.id) || { next: 0, follow: true, timer: 0 };
  v.el = content;
  jobViews.set(tb.id, v);
  pollJob(tb);
}

function pollJob(tb) {
  const v = jobViews.get(tb.id);
  if (!v) return;
  clearTimeout(v.timer);
  const step = async () => {
    if (!jobViews.has(tb.id) || !tabs.some((t) => t.id === tb.id)) return;
    try {
      // From where this tab has read to: the whole output the first time.
      const chunk = await transport.call('background_output', { id: tb.jobId, from: v.next });
      if (chunk?.job) state.jobs.set(tb.jobId, chunk.job);
      if (chunk) appendOutput(tb, v, chunk);
    } catch {}
    renderJobHead(tb, v, state.jobs.get(tb.jobId));
    renameTab(tb);
    if (state.jobs.get(tb.jobId)?.status === 'running' && jobViews.has(tb.id)) v.timer = setTimeout(step, 1000);
  };
  step();
}

function renderJobHead(tb, v, job) {
  const head = v.el.querySelector('.pr-wb-jobhead');
  const j = state.jobs.get(tb.jobId) || job;
  if (!head || !j) return;
  const st = jobState(j);
  const k = `${j.status}|${j.url}|${st.text}|${v.follow}`;
  if (head.dataset.k === k) return;
  head.dataset.k = k;
  redraw('job-output');
  setHtml(
    head,
    html`<span class="pr-wb-job-dot" data-tone="${st.tone}" aria-hidden="true"></span>
      <span class="pr-wb-job-cmd pr-mono" title="${j.cwd}">${j.command}</span>
      <span class="pr-wb-job-state">${st.text}</span>
      <span class="pr-wb-grow"></span>
      ${j.url ? html`<button type="button" class="pr-btn-ghost pr-wb-job-btn" data-wbact="job-url" data-id="${tb.id}" title="${j.url}">${icon('globe', 12)}<span>${t('bg.open')}</span></button>` : ''}
      ${j.status === 'running'
        ? html`<button type="button" class="pr-btn-ghost pr-wb-job-btn" data-wbact="job-stop" data-id="${tb.id}" ${j.stopping ? 'disabled' : ''}>${icon('stop', 11)}<span>${j.stopping ? t('bg.stopping') : t('bg.stop')}</span></button>`
        : ''}
      <button type="button" class="pr-btn-ghost pr-wb-job-btn" data-wbact="job-follow" data-id="${tb.id}" data-on="${v.follow}" title="${t('bg.follow')}">${icon('chevron-down', 12)}<span>${t('bg.follow')}</span></button>`,
  );
}

/** Whether a program's output is followed to its end as it comes. */
function setFollow(tb, on) {
  const v = tb && jobViews.get(tb.id);
  if (!v || v.follow === on) return;
  v.follow = on;
  const out = v.el?.querySelector('.pr-wb-jobout');
  if (out && on) out.scrollTop = out.scrollHeight;
  renderJobHead(tb, v, state.jobs.get(tb.jobId));
}

function appendOutput(tb, v, chunk) {
  const out = v.el.querySelector('.pr-wb-jobout');
  if (!out) return;
  const atEnd = out.scrollHeight - out.scrollTop - out.clientHeight < 24;
  if (chunk.skipped) {
    const note = document.createElement('div');
    note.className = 'pr-wb-job-skip';
    note.textContent = t('bg.skipped', { n: chunk.skipped });
    out.appendChild(note);
  }
  v.text = (v.text || '') + (chunk.text || '');
  if (chunk.skipped) v.skipped = t('bg.skipped', { n: chunk.skipped });
  if (chunk.text) {
    // A text node: output is not markup.
    out.appendChild(document.createTextNode(chunk.text));
  }
  v.next = chunk.next ?? v.next;
  if (v.follow || atEnd) out.scrollTop = out.scrollHeight;
}

function renderJob(tb, v) {
  renderJobHead(tb, v, state.jobs.get(tb.jobId));
}

/** Open a process's output in the workbench (one tab per process). */
export function openJobTab(job) {
  if (!root || !job) return;
  state.jobs.set(job.id, job);
  let tb = tabs.find((x) => x.kind === 'job' && x.jobId === job.id);
  if (!tb) {
    tb = { id: `t${++seq}`, kind: 'job', jobId: job.id, rev: 0 };
    tabs.push(tb);
  }
  if (!isOpen()) setMode(stage.dataset.wbLast === 'max' ? 'max' : 'open');
  activeId = tb.id;
  render();
  const v = jobViews.get(tb.id);
  if (v) renderJobHead(tb, v, state.jobs.get(tb.jobId));
  return tb;
}

async function loadTab(tb, { keepScroll = false } = {}) {
  const v = views.get(tb.id);
  if (keepScroll && v?.cm) tb.scrollTop = v.cm.scrollDOM.scrollTop;
  tb.loading = !tb.info;
  tb.error = null;
  touch(tb);
  render();
  try {
    const info = await transport.call('file_read', { path: tb.path, root: tb.root || undefined });
    tb.info = info;
    tb.path = info.path || tb.path;
    tb.rel = info.rel || tb.rel;
    tb.name = info.name || tb.name;
    tb.dirty = false;
    tb.stale = false;
    tb.reloaded = true;
  } catch (e) {
    tb.error = String(e?.message || e).replace(/^Error:\s*/, '');
  }
  tb.loading = false;
  touch(tb);
  render();
}

async function saveTab(tb) {
  const v = views.get(tb.id);
  if (!v?.cm || !tb.info || tb.info.readonly) return;
  const text = v.cm.state.doc.toString();
  const doc = v.cm.state.doc;
  const write = (force) => transport.call('file_write', {
    path: tb.path,
    text,
    eol: tb.info.eol,
    expected_mtime_ms: force ? undefined : tb.info.mtime_ms,
  });
  try {
    let r;
    try {
      r = await write(false);
    } catch (e) {
      if (!/changed_on_disk/.test(String(e?.message || e))) throw e;
      const ok = await confirmDialog({ title: t('wb.conflictTitle'), body: t('wb.conflictBody', { name: tb.name }), confirm: t('wb.overwrite'), danger: true });
      if (!ok) return;
      r = await write(true);
    }
    tb.info.mtime_ms = r.mtime_ms;
    tb.info.size = r.size;
    v.saved = doc;
    tb.dirty = !v.cm.state.doc.eq(doc);
    tb.stale = false;
    refreshChrome(tb);
    setHtml(v.el.querySelector('.pr-wb-stale'), '');
    emit('toast', { level: 'success', text: t('wb.saved', { name: tb.name }) });
  } catch (e) {
    emit('toast', { level: 'error', text: t('wb.saveFailed', { e: String(e?.message || e) }) });
  }
}

// ── Opening ─────────────────────────────────────────────────────────────────

/** Open (or focus) a file in the workbench. `path` may be relative to `rootDir`. */
export async function openFile(path, rootDir = currentRoot()) {
  if (!root || !path) return;
  const abs = joinPath(rootDir, path);
  let tb = tabs.find((x) => x.kind === 'file' && (x.path === abs || x.info?.path === abs));
  if (!isOpen()) setMode(stage.dataset.wbLast === 'max' ? 'max' : 'open');
  if (tb) {
    select(tb.id);
    return tb;
  }
  tb = { id: `t${++seq}`, kind: 'file', path: abs, root: rootDir, rel: sep(path), name: baseName(path), info: null, rev: 0 };
  tabs.push(tb);
  activeId = tb.id;
  render();
  await loadTab(tb);
  return tb;
}

/** Files written by the agent: reload open tabs (or flag them if edited). */
function onFilesChanged({ cwd, paths }) {
  for (const p of paths || []) {
    const abs = joinPath(cwd, p);
    for (const tb of tabs) {
      if (tb.kind !== 'file' || (tb.path !== abs && !tb.path.endsWith(`/${sep(p)}`))) continue;
      if (tb.dirty) {
        tb.stale = true;
        touch(tb);
        render();
      } else loadTab(tb, { keepScroll: true });
    }
  }
}

/** On window focus: notice edits made in another editor. */
async function checkDisk() {
  for (const tb of tabs) {
    if (tb.kind !== 'file' || !tb.info?.mtime_ms) continue;
    try {
      const s = await transport.call('file_stat', { path: tb.path });
      if (!s.exists || s.mtime_ms === tb.info.mtime_ms) continue;
      if (tb.dirty) {
        tb.stale = true;
        touch(tb);
        render();
      } else loadTab(tb, { keepScroll: true });
    } catch {}
  }
}

// ── Quick open ──────────────────────────────────────────────────────────────

let qo = null;

function score(q, path) {
  // Subsequence match; bonus for matches in the file name and for runs.
  const s = path.toLowerCase();
  const name = s.slice(s.lastIndexOf('/') + 1);
  let i = 0;
  let run = 0;
  let sc = 0;
  for (const ch of q) {
    const j = s.indexOf(ch, i);
    if (j < 0) return -1;
    run = j === i ? run + 1 : 0;
    sc += 1 + run * 2 + (j >= s.length - name.length ? 2 : 0);
    i = j + 1;
  }
  if (name.startsWith(q)) sc += 20;
  else if (name.includes(q)) sc += 10;
  return sc - s.length * 0.01;
}

export async function quickOpen() {
  if (qo) return closeQuickOpen();
  const rootDir = currentRoot();
  qo = document.createElement('div');
  qo.className = 'pr-qo-layer';
  setHtml(qo, html`<div class="pr-qo" role="dialog" aria-label="${t('wb.quickOpen')}">
    <label class="pr-qo-search">${icon('search', 14)}<input type="text" placeholder="${t('wb.qoPlaceholder')}" spellcheck="false" autocomplete="off" /></label>
    <div class="pr-qo-root">${rootDir || t('wb.noFolder')}</div>
    <div class="pr-qo-list" role="listbox"><div class="pr-qo-empty"><span class="pr-spin is-sm"></span></div></div>
  </div>`);
  (stage || document.body).appendChild(qo);
  const input = qo.querySelector('input');
  const list = qo.querySelector('.pr-qo-list');
  input.focus();
  let files = [];
  let shown = [];
  let kb = 0;
  const draw = () => {
    const q = input.value.trim().toLowerCase().replace(/\s+/g, '');
    shown = q ? files.map((f) => [score(q, f), f]).filter(([s]) => s >= 0).sort((a, b) => b[0] - a[0]).slice(0, 60).map(([, f]) => f) : files.slice(0, 60);
    const raw = input.value.trim();
    const web = raw && /^(https?:\/\/|localhost[:/]|[^\s/]+\.[a-z]{2,}(\/|$))/i.test(raw) ? toUrl(raw) : null;
    if (web) shown.unshift({ url: web });
    kb = Math.min(kb, Math.max(0, shown.length - 1));
    setHtml(list, shown.length
      ? html`${shown.map((f, i) => (typeof f === 'object'
        ? html`<button type="button" class="pr-qo-row" role="option" data-url="${f.url}" data-kb="${i === kb}">${icon('globe', 13)}<span class="pr-qo-name">${t('br.openUrl')}</span><span class="pr-qo-dir">${f.url}</span></button>`
        : html`<button type="button" class="pr-qo-row" role="option" data-path="${f}" data-kb="${i === kb}">${icon('file-code', 13)}<span class="pr-qo-name">${baseName(f)}</span><span class="pr-qo-dir">${f.slice(0, Math.max(0, f.length - baseName(f).length - 1))}</span></button>`))}`
      : html`<div class="pr-qo-empty">${files.length ? t('wb.qoNone') : t('wb.qoNoFiles')}</div>`);
    list.querySelector('[data-kb="true"]')?.scrollIntoView({ block: 'nearest' });
  };
  let loaded = false;
  // A theme's `quick-open`. Its own field has the focus, not Prism's.
  qo.model = () => ({
    props: {
      query: input.value,
      root: rootDir || '',
      placeholder: t('wb.qoPlaceholder'),
      rows: shown.map((f, i) => (typeof f === 'object'
        ? { kind: 'url', name: t('br.openUrl'), dir: f.url, active: i === kb }
        : { kind: 'file', name: baseName(f), dir: f.slice(0, Math.max(0, f.length - baseName(f).length - 1)), active: i === kb })),
      loading: !!rootDir && !loaded && !shown.length,
      empty: shown.length ? '' : loaded || !rootDir ? (files.length ? t('wb.qoNone') : rootDir ? t('wb.qoNoFiles') : t('wb.noFolder')) : '',
      labels: { title: t('wb.quickOpen') },
    },
    act: {
      query(text) {
        input.value = text;
        input.dispatchEvent(new Event('input'));
      },
      move: (step) => input.dispatchEvent(new KeyboardEvent('keydown', { key: step > 0 ? 'ArrowDown' : 'ArrowUp' })),
      choose: (i = kb) => list.querySelectorAll('.pr-qo-row')[i]?.click(),
      close: closeQuickOpen,
    },
  });
  input.addEventListener('input', () => { kb = 0; if (loaded || input.value.trim()) draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      kb = Math.max(0, Math.min(shown.length - 1, kb + (e.key === 'ArrowDown' ? 1 : -1)));
      draw();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const pick = shown[kb];
      if (pick) { closeQuickOpen(); if (typeof pick === 'object') openUrl(pick.url); else openFile(pick, rootDir); }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeQuickOpen();
    }
  });
  qo.addEventListener('pointerdown', (e) => { if (e.target === qo) closeQuickOpen(); });
  list.addEventListener('click', (e) => {
    const row = e.target.closest('[data-path], [data-url]');
    if (!row) return;
    closeQuickOpen();
    if (row.dataset.url) openUrl(row.dataset.url);
    else openFile(row.dataset.path, rootDir);
  });
  if (!rootDir) { files = []; draw(); return; }
  try {
    const r = await transport.call('file_list', { root: rootDir, limit: 8000 });
    files = r.files || [];
  } catch {
    files = [];
  }
  loaded = true;
  if (qo) draw();
}

function closeQuickOpen() {
  qo?.remove();
  qo = null;
}

// ── Init ────────────────────────────────────────────────────────────────────

const defaultWidth = () => Math.round(Math.min(760, window.innerWidth * 0.42));

export function initWorkbench(el, stageEl) {
  root = el;
  stage = stageEl;
  stage.dataset.wb = 'closed';
  describe('workbench-header', () => ({ props: headModel(), act: headActs }));
  describe('file-header', fileModel);
  describe('diff-view', diffModel);
  describe('job-header', jobModel);
  describe('job-output', outputModel);
  describe('workbench-resize', resizeModel);
  describe('quick-open', (el) => el.parentElement?.model?.());
  const w = +lsGet('wbWidth', 0);
  stage.style.setProperty('--pr-wb-w', `${w >= MIN_W ? w : defaultWidth()}px`);
  root.addEventListener('transitionend', (e) => {
    if (e.target === root && e.propertyName === 'width') endMoving();
  });
  let rz = 0;
  const fit = () => {
    cancelAnimationFrame(rz);
    rz = requestAnimationFrame(() => { if (stage.dataset.wb === 'open') applyWidth(+lsGet('wbWidth', 0) || defaultWidth()); });
  };
  window.addEventListener('resize', fit);
  new MutationObserver(fit).observe(stage, { attributes: true, attributeFilter: ['data-inspector'] });
  root.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-wbact]');
    if (!a) return;
    const id = a.dataset.id;
    const tb = tabs.find((x) => x.id === (id || activeId));
    switch (a.dataset.wbact) {
      case 'select': return select(id);
      case 'job-stop': {
        const jt = tabs.find((x) => x.id === id);
        if (jt) await stopJob(jt.jobId);
        refreshBackground();
        return;
      }
      case 'job-url': {
        const jt = tabs.find((x) => x.id === id);
        const url = jt && state.jobs.get(jt.jobId)?.url;
        if (url) openUrl(url);
        return;
      }
      case 'job-follow': {
        setFollow(tabs.find((x) => x.id === id), a.dataset.on !== 'true');
        return;
      }
      case 'close': return closeTab(id);
      case 'quick-open': return quickOpen();
      case 'new-browser': return openUrl('');
      case 'hide': return toggleWorkbench(false);
      case 'max': {
        const next = stage.dataset.wb === 'max' ? 'open' : 'max';
        stage.dataset.wbLast = next;
        setMode(next);
        render();
        for (const v of views.values()) v.cm?.requestMeasure();
        return;
      }
      case 'md-view': {
        if (!tb || mdView(tb) === a.dataset.view) return;
        tb.mdView = a.dataset.view;
        touch(tb);
        render();
        if (tb.mdView === 'source') views.get(tb.id)?.cm?.focus();
        return;
      }
      case 'save': return tb && saveTab(tb);
      case 'reload': return tb && loadTab(tb, { keepScroll: true });
      case 'keep':
        if (tb) { tb.stale = false; touch(tb); render(); }
        return;
      case 'open-real':
        if (tb?.kind === 'diff') openFile(tb.rel, tb.root);
        return;
      case 'copy-path':
        if (tb) {
          try { await navigator.clipboard.writeText(tb.path); } catch {}
          emit('toast', { level: 'success', text: t('ctx.copied') });
        }
        return;
      default:
    }
  });
  // Links in a Markdown preview.
  const mdLink = (e) => {
    const a = e.target.closest('.pr-wb-md [data-md-href]');
    if (!a) return false;
    const tb = tabs.find((x) => x.id === activeId);
    if (tb) followMdLink(tb, a.dataset.mdHref);
    return true;
  };
  root.addEventListener('click', (e) => { if (mdLink(e)) e.preventDefault(); });
  root.addEventListener('keydown', (e) => { if (e.key === 'Enter' && mdLink(e)) e.preventDefault(); });
  // Middle-click closes a tab.
  root.addEventListener('auxclick', (e) => {
    const tab = e.target.closest('.pr-wb-tab');
    if (e.button === 1 && tab) closeTab(tab.dataset.tab);
  });
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      // A group's room has no workbench to open files in.
      if (stage.dataset.view !== 'groups') quickOpen();
    } else if (mod && e.key.toLowerCase() === 'w' && root.contains(document.activeElement) && activeId) {
      e.preventDefault();
      closeTab(activeId);
    }
  });
  window.addEventListener('focus', () => { if (tabs.length) checkDisk(); });
  on('open-file', ({ path, cwd }) => openFile(path, cwd || currentRoot()));
  on('open-diff', (f) => openDiff(f, f.cwd || currentRoot()));
  on('open-url', ({ url }) => openUrl(url));
  on('open-job', (job) => openJobTab(job));
  // A process changed (state, last lines): its tab's head and name follow.
  on('background', () => {
    let touched = false;
    for (const tb of tabs.filter((x) => x.kind === 'job')) {
      const v = jobViews.get(tb.id);
      if (!v) continue;
      renderJobHead(tb, v, state.jobs.get(tb.jobId));
      renameTab(tb);
      touched = true;
    }
    if (touched) render();
  });
  on('files-changed', onFilesChanged);
  const all = () => {
    for (const tb of tabs) touch(tb);
    root.querySelector(':scope > .pr-wb-body > .pr-wb-empty')?.remove();
    if (shellReady) render();
  };
  onLang(all);
  on('theme', fit); // (another theme may leave another room around it)
  on('parts', () => queueMicrotask(all)); // (the icons may be the theme's; after its parts have gone)
}
