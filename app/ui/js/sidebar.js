// Left sidebar: new chat and the other places (images, projects, groups),
// Projects (named folders, each expandable to its conversations), other
// conversations by date, and Settings at the foot. Collapsed, only their icons
// stay, in a narrow rail. The working folder of a new chat is chosen at the
// composer.
// DOM structure and class names derived from Obsidian Prism workbench/app.js
// (https://github.com/RMvdesi/obsidian-prism, Copyright (C) 2026 RMvdesi, GPL-3.0);
// modified for the Prism desktop app, 2026-11-28 to 2026-12-26.

import { state, emit, on } from './state.js';
import { html, morph, $, lsGet, lsSet } from './util.js';
import { describe, redraw, pressOn } from './theme-hooks.js';
import { icon } from './icons.js';
import { t, onLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { featureOn } from './features.js';
import { newProject } from './projects-view.js';
import { projectFor, currentProject, chatsOf, removeProject } from './projects.js';
import { imageThumb, cachedThumb } from './images.js';
import { updateState, installUpdate, hideUpdateCard } from './updater.js';
import { writeClipboard } from './contextmenu.js';
import { runStatusOf } from './persist.js';
import { transport } from './transport.js';
import { formModal, formHead, field, focusOnOpen } from './form-modal.js';

const PREVIEW = 5;
let root;
let actions;
let query = '';
let searchOpen = false;
let menuFor = null; // project id whose "…" menu is open
const storedOpen = lsGet('openProjects', null);
const openProjects = new Set(Array.isArray(storedOpen) ? storedOpen : []);
const showAll = new Set();
let seededOpen = Array.isArray(storedOpen);
// Select mode: checkboxes on the conversation rows, deleting several at once.
let selecting = false;
const selected = new Set();

function persistOpen() {
  lsSet('openProjects', [...openProjects]);
}

/** Path of a conversation's transcript (`$PRISM_HOME/threads/<id>.json`). */
function transcriptPath(id) {
  const dir = state.paths?.threads || '';
  if (!dir) return `${id}.json`;
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}${id}.json`;
}

function threadAction(act, id) {
  if (!id) return;
  if (act === 'open') actions.openThread(id);
  else if (act === 'copy-id') writeClipboard(id, t('sidebar.copiedId'));
  else if (act === 'copy-path') writeClipboard(transcriptPath(id), t('sidebar.copiedPath'));
  else if (act === 'save-note') emit('note-conversation', { id });
  else if (act === 'export-md') emit('export-conversation', { id });
  else if (act === 'export-json') emit('export-conversation-json', { id });
  else if (act === 'pin' || act === 'unpin') setPinned(id, act === 'pin');
  else if (act === 'rename') renameDialog(id);
  else if (act === 'select') startSelect(id);
}

/** Name a conversation; Prism doesn't change that name again. */
function renameDialog(id) {
  const th = state.threads.find((x) => x.id === id);
  if (!th) return;
  const { layer } = formModal(
    html`${formHead(t('title.rename'))}
      <div class="pv-form-body">${field(t('title.name'), html`<input class="pv-input" name="title" maxlength="120" value="${th.title || ''}" autocomplete="off" spellcheck="false" />`)}<div class="pr-mcp-formerr" role="alert" hidden></div></div>
      <div class="pv-form-foot"><span class="pv-grow"></span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink">${t('title.save')}</button></div>`,
    {
      testid: 'rename-form',
      onSubmit: async (form) => {
        const title = form.elements.title.value.trim();
        if (!title) return t('title.needed');
        if (title === th.title) return '';
        try {
          await transport.call('rename_thread', { thread_id: id, title });
          return '';
        } catch (e) {
          return t('title.failed', { e: e?.message || e });
        }
      },
    },
  );
  const input = layer.querySelector('input');
  focusOnOpen(layer, () => {
    input.focus();
    input.select();
  });
}

/** Pin a conversation to the top (「釘選」) or take it off; kept by the bridge. */
async function setPinned(id, on) {
  try {
    state.pins = (await transport.call('set_pinned', { thread_id: id, pinned: on })) || [];
    emit('threads');
  } catch (e) {
    emit('toast', { level: 'error', text: t('pin.failed', { e: e.message }) });
  }
}

export const isPinned = (id) => (state.pins || []).includes(id);

const isRunning = (id) => !!state.views.get(id)?.running;

function startSelect(id = null) {
  selecting = true;
  selected.clear();
  if (id && !isRunning(id)) selected.add(id);
  render();
}

function endSelect() {
  selecting = false;
  selected.clear();
  render();
}

/** Delete the selected conversations, after a confirmation with their count. */
async function deleteSelected() {
  const ids = [...selected].filter((id) => !isRunning(id) && state.threads.some((th) => th.id === id));
  if (!ids.length) return;
  const ok = await confirmDialog({
    title: t('sel.confirmTitle', { n: ids.length }),
    body: t('sel.confirmBody', { n: ids.length }),
    confirm: t('sel.delete'),
    danger: true,
  });
  if (!ok) return;
  const failed = await actions.deleteThreads(ids);
  for (const id of ids) if (!failed.some((f) => f.id === id)) selected.delete(id);
  if (failed.length) emit('toast', { level: 'error', text: t('sel.partial', { n: failed.length, e: failed[0].error }) });
  else emit('toast', { level: 'success', text: t('sel.deleted', { n: ids.length }) });
  if (!selected.size) selecting = false;
  render();
}

export function initSidebar(el, acts) {
  root = el;
  actions = acts;
  on('thread-action', (ev) => threadAction(ev.act, ev.id));
  root.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-action]');
    if (!a) return;
    const pid = a.dataset.pid;
    const project = pid ? (state.projects || []).find((p) => p.id === pid) : null;
    switch (a.dataset.action) {
      case 'new':
        actions.newChat();
        break;
      case 'new-image':
        actions.newImage();
        break;
      case 'groups-page':
        emit('open-groups', { mode: 'list' });
        break;
      case 'docs-page':
        emit('open-docs');
        break;
      case 'image-works':
        actions.openWorks();
        break;
      case 'open-image':
        if (e.target.closest('[data-action="delete-image"]')) return;
        actions.openImage(a.dataset.id);
        break;
      case 'delete-image': {
        e.stopPropagation();
        const s = state.imageSessions.find((x) => x.id === a.dataset.id);
        const ok = await confirmDialog({
          title: t('ig.delete'),
          body: `${t('ig.deleteConfirm', { title: s?.title || '' })}${s?.running ? ` ${t('ig.v.deleteRunning')}` : ''}`,
          confirm: t('ig.delete'),
          danger: true,
        });
        if (ok) actions.deleteImage(a.dataset.id);
        break;
      }
      case 'open':
        if (e.target.closest('[data-action="delete"], [data-action="copy-id"]')) return;
        actions.openThread(a.dataset.id);
        break;
      case 'toggle-select': {
        const id = a.dataset.id;
        if (!id || isRunning(id)) break;
        if (selected.has(id)) selected.delete(id);
        else selected.add(id);
        renderSessions();
        break;
      }
      case 'select-group': {
        const ids = (a.dataset.ids || '').split(',').filter((id) => id && !isRunning(id));
        const all = ids.length && ids.every((id) => selected.has(id));
        for (const id of ids) {
          if (all) selected.delete(id);
          else selected.add(id);
        }
        renderSessions();
        break;
      }
      case 'select-start':
        startSelect();
        break;
      case 'select-done':
        endSelect();
        break;
      case 'select-delete':
        deleteSelected();
        break;
      case 'copy-id':
        e.stopPropagation();
        threadAction('copy-id', a.dataset.id);
        break;
      case 'delete': {
        e.stopPropagation();
        const th = state.threads.find((x) => x.id === a.dataset.id);
        const ok = await confirmDialog({
          title: t('sidebar.delete'),
          body: t('sidebar.deleteConfirm', { title: th?.title || t('sidebar.untitled') }),
          confirm: t('sidebar.delete'),
          danger: true,
        });
        if (ok) actions.deleteThread(a.dataset.id);
        break;
      }
      case 'settings':
        actions.openSettings();
        break;
      case 'update-install':
        installUpdate();
        break;
      case 'update-hide':
        hideUpdateCard();
        break;
      case 'toggle-search':
        searchOpen = !searchOpen;
        if (!searchOpen) query = '';
        render();
        if (searchOpen) requestAnimationFrame(() => $('.ag-v2-search-input', root)?.focus());
        break;
      case 'clear-search':
        query = '';
        render();
        break;
      case 'collapse':
        toggleCollapsed();
        break;
      case 'proj-add':
        newProject();
        break;
      case 'proj-page':
        menuFor = null;
        emit('open-projects', project ? { mode: 'detail', pid } : { mode: 'list' });
        break;
      case 'proj-toggle':
        if (!project) break;
        if (openProjects.has(pid)) openProjects.delete(pid);
        else openProjects.add(pid);
        persistOpen();
        renderSessions();
        break;
      case 'proj-chat':
        if (!project) break;
        menuFor = null;
        openProjects.add(pid);
        persistOpen();
        actions.startChat(project.cwd, '');
        break;
      case 'proj-menu':
        menuFor = menuFor === pid ? null : pid;
        renderSessions();
        break;
      case 'proj-edit':
        menuFor = null;
        renderSessions();
        if (project) emit('open-projects', { mode: 'edit', pid });
        break;
      case 'proj-remove':
        menuFor = null;
        renderSessions();
        if (project) await removeProject(project);
        break;
      case 'proj-all':
        if (showAll.has(pid)) showAll.delete(pid);
        else showAll.add(pid);
        renderSessions();
        break;
      default:
    }
  });
  root.addEventListener('input', (e) => {
    if (e.target.classList.contains('ag-v2-search-input')) {
      query = e.target.value;
      renderSessions();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (menuFor && !e.target.closest('.pr-proj-menu, [data-action="proj-menu"]')) {
      menuFor = null;
      renderSessions();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (menuFor && e.key === 'Escape') {
      menuFor = null;
      renderSessions();
    } else if (selecting && e.key === 'Escape' && !document.querySelector('.pr-modal-layer') && !e.target.closest?.('input, textarea')) {
      endSelect();
    }
  });
  on('threads', render);
  on('image-sessions', renderSessions);
  on('image-active', renderSessions);
  on('projects', render);
  on('groups', render);
  on('active', render);
  on('running', renderSessions);
  // Keep working: a chat's run rests, needs you, pauses (the row's mark).
  on('persist', renderSessions);
  on('persist-summary', renderSessions);
  // A group at work while you are elsewhere: a dot on Groups (the rows may be out of the list).
  on('running', () => {
    const live = String(groupsLive());
    for (const b of root.querySelectorAll('[data-action="groups-page"]')) b.dataset.live = live;
  });
  on('cwd', render);
  on('view', render);
  on('settings-open', render);
  on('features', render);
  on('sidebar-toggle', toggleCollapsed);
  on('update', render);
  onLang(render);
  on('parts', render); // (its icons may be the theme's)
  describe('sidebar', sidebarPart);
  render();
}

// ── A theme's sidebar (part `sidebar`) ──────────────────────────────────────
// The whole column as plain data, to arrange as it likes. What it does goes
// through the same handler as Prism's own buttons.

/** What Prism's own click handler is asked for, without its button. */
const press = (data) => pressOn(root, data);

const time = (x) => x.updated_at || x.created_at;

function chatModel(th) {
  if (th.kind === 'image') return imageModel(th);
  const running = isRunning(th.id);
  const kw = !running && runStatusOf(th.id, th.persistent);
  return {
    id: th.id,
    kind: 'chat',
    title: th.title || t('sidebar.untitled'),
    tip: th.cwd || '',
    time: time(th) || '',
    active: th.id === state.activeId && state.view === 'chat',
    running,
    pinned: isPinned(th.id),
    selected: selected.has(th.id),
    kw: KW_ROW[kw] ? { state: kw, label: t(KW_ROW[kw][1]), icon: icon(KW_ROW[kw][0], 11).s } : null,
    badge: null,
  };
}

function imageModel(s) {
  const thumb = s.cover ? cachedThumb(s.cover) : null;
  return {
    id: s.id,
    kind: 'image',
    title: s.title || t('ig.new'),
    time: time(s) || '',
    active: state.view === 'images' && state.activeImage === s.id,
    running: !!s.pending,
    thumb: thumb || '',
    fresh: !!s.isNew,
  };
}

/** `[{id, label, rows}]`, newest first; empty spans left out. */
const dated = (list, model) => ['today', 'week', 'older']
  .map((id) => ({ id, label: t(`sidebar.${id}`), rows: list.filter((x) => group(time(x)) === id).map(model) }))
  .filter((g) => g.rows.length);

function sidebarModel() {
  const q = query.trim().toLowerCase();
  const u = updateState();
  const projects = (state.projects || []).map((p) => {
    const all = chatsOf(p).filter((th) => !isGroupThread(th) && matches(th, q));
    return {
      id: p.id,
      name: p.name,
      tip: p.cwd,
      open: q ? true : openProjects.has(p.id),
      current: currentProject()?.id === p.id,
      running: all.some((th) => isRunning(th.id)),
      showAll: showAll.has(p.id) || !!q,
      preview: PREVIEW,
      rows: all.map(chatModel),
      match: !q || all.length > 0 || p.name.toLowerCase().includes(q),
    };
  }).filter((p) => p.match);
  const pins = (state.pins || []).map((id) => state.threads.find((th) => th.id === id)).filter((th) => th && !isGroupThread(th) && matches(th, q));
  const byTime = (a, b) => String(time(b)).localeCompare(String(time(a)));
  const loose = state.threads.filter((th) => !isGroupThread(th) && !projectFor(th.cwd) && !isPinned(th.id) && matches(th, q)).sort(byTime);
  const images = featureOn('images') ? imageRows(q).sort(byTime) : null;
  const shown = u.info && !u.hidden && ['available', 'downloading', 'installing', 'restarting', 'error'].includes(u.status);
  return {
    collapsed: !!state.prefs.sidebarCollapsed,
    title: 'Prism',
    newChat: { label: t('sidebar.new'), icon: icon('sparkles-pen', 14).s, kbd: '⌘N', active: state.view === 'home' },
    places: places().map((n) => ({ id: n.id, label: t(n.label), icon: icon(n.icon, 14).s, active: state.view === n.id, live: n.id === 'groups' && groupsLive() })),
    mark: 'assets/logo.webp',
    settings: { label: t('sidebar.settings'), icon: icon('settings-gear', 14).s, kbd: '⌘,', active: !!state.settingsOpen, update: !!u.info && u.status !== 'latest' },
    query,
    pinned: pins.map(chatModel),
    projects,
    chats: dated(loose, chatModel),
    images: images && dated(images, imageModel),
    works: (state.imageSessions || []).length ? { label: t('ig.works'), active: state.view === 'images' && state.imagesPage === 'works' } : null,
    select: selecting ? { count: [...selected].filter((id) => state.threads.some((th) => th.id === id)).length } : null,
    update: shown ? {
      version: u.info.version,
      status: u.status,
      title: t('upd.available', { v: u.info.version }),
      line: u.status === 'error' ? t('upd.retry') : u.status === 'downloading' ? (u.waiting ? t('upd.waiting') : t('upd.downloading')) : u.status === 'installing' ? t('upd.installing') : u.status === 'restarting' ? t('upd.restarting') : t('upd.action'),
      percent: u.total ? Math.min(100, Math.round((u.got / u.total) * 100)) : null,
      busy: ['downloading', 'installing', 'restarting'].includes(u.status),
      error: u.status === 'error' ? String(u.error || '') : '',
    } : null,
    empty: q && !projects.length && !loose.length && !pins.length && !images?.length ? t('sidebar.noMatch', { q }) : '',
    labels: {
      pinned: t('pin.section'), projects: t('proj.section'), chats: t('proj.chats'), images: t('ig.section'),
      noChats: t('sidebar.empty'), noImages: t('ig.empty'), noProjectChats: t('proj.empty'),
      search: t('sidebar.search'), clear: t('sidebar.clear'),
      collapse: t('sidebar.collapse'), expand: t('sidebar.expand'),
      newProject: t('pp.new'), newProjectChat: t('proj.newChat'), more: t('proj.more'), openProject: t('pp.openPage'), editProject: t('proj.edit'), removeProject: t('proj.remove'),
      showAll: t('proj.showAll', { n: '{n}' }), showLess: t('proj.showLess'),
      copyId: t('sidebar.copyId'), delete: t('sidebar.delete'), deleteImage: t('ig.delete'),
      select: t('sel.start'), selectAll: t('sel.all'), selectNone: t('sel.none'), selectDelete: t('sel.delete'), done: t('sel.done'),
      selected: t('sel.count', { n: '{n}' }), updateLater: t('upd.later'), running: t('sel.running'),
    },
  };
}

/** The row Prism drew for a conversation: its right-click menu is asked there. */
const rowOf = (id) => root.querySelector(`[data-testid="conversation-row-sidebar"][data-id="${CSS.escape(id)}"]`);

const sidebarActs = {
  newChat: () => press({ action: 'new' }),
  place: (id) => press({ action: places().find((n) => n.id === id)?.action || '' }),
  settings: () => press({ action: 'settings' }),
  collapse: toggleCollapsed,
  search(text) {
    query = text;
    searchOpen = !!text;
    render();
  },
  open: (id) => press({ action: 'open', id }),
  openImage: (id) => press({ action: 'open-image', id }),
  remove: (id) => press({ action: 'delete', id }),
  removeImage: (id) => press({ action: 'delete-image', id }),
  copyId: (id) => threadAction('copy-id', id),
  copyPath: (id) => threadAction('copy-path', id),
  pin: (id, on) => threadAction(on ? 'pin' : 'unpin', id),
  rename: (id) => threadAction('rename', id),
  export: (id, kind) => threadAction(kind === 'json' ? 'export-json' : 'export-md', id),
  menu(id, x, y) {
    const row = rowOf(id) || root;
    if (row === root) return;
    row.dispatchEvent(new MouseEvent('contextmenu', { clientX: x, clientY: y, bubbles: true, cancelable: true }));
  },
  toggleProject: (pid) => press({ action: 'proj-toggle', pid }),
  showAll: (pid) => press({ action: 'proj-all', pid }),
  newProject: () => press({ action: 'proj-add' }),
  projectChat: (pid) => press({ action: 'proj-chat', pid }),
  projectPage: (pid) => press({ action: 'proj-page', pid }),
  editProject: (pid) => press({ action: 'proj-edit', pid }),
  removeProject: (pid) => press({ action: 'proj-remove', pid }),
  works: () => press({ action: 'image-works' }),
  select: (id) => (selecting ? press({ action: 'toggle-select', id }) : startSelect(id)),
  selectMany(ids) {
    press({ action: 'select-group', ids: ids.join(',') });
  },
  selectDelete: deleteSelected,
  selectDone: endSelect,
  update: () => press({ action: 'update-install' }),
  updateLater: () => press({ action: 'update-hide' }),
};

const sidebarPart = () => ({ props: sidebarModel(), act: sidebarActs });

let movingT = 0;
function toggleCollapsed() {
  state.prefs.sidebarCollapsed = !state.prefs.sidebarCollapsed;
  lsSet('sidebarCollapsed', state.prefs.sidebarCollapsed);
  // The content moves as layers while the edge slides (app.css).
  const stage = document.getElementById('stage');
  if (stage) {
    stage.dataset.sideMoving = '';
    clearTimeout(movingT);
    movingT = setTimeout(() => delete stage.dataset.sideMoving, 320);
  }
  render();
  emit('sidebar-collapsed', state.prefs.sidebarCollapsed);
}

// Layout (after Codex and Claude): the places sit under "New chat" in one
// column with the conversations; Settings is at the foot and opens a dialog.
const NAV = [
  { id: 'images', feature: true, action: 'new-image', icon: 'image', label: 'ig.nav', testid: 'new-image-button' },
  { id: 'projects', action: 'proj-page', icon: 'folder', label: 'proj.nav', testid: 'projects-button' },
  { id: 'groups', feature: true, action: 'groups-page', icon: 'agents', label: 'grp.nav', testid: 'groups-button' },
  { id: 'docs', feature: true, action: 'docs-page', icon: 'book', label: 'dv.nav', testid: 'docs-button' },
];

/** The places shown: a feature that is switched off has none. */
const places = () => NAV.filter((n) => !n.feature || featureOn(n.id));

/** A group's conversation runs and its room is not the place open. */
function groupsLive() {
  return state.view !== 'groups' && state.threads.some((th) => th.group_id && state.views.get(th.id)?.running);
}

function navHtml() {
  const v = state.view;
  return html`
    <nav class="ag-v2-sidebar-actions pr-sb-nav" aria-label="Prism">
      <button type="button" class="ag-v2-new-chat-btn pr-sb-item" data-testid="new-conversation-button" data-action="new" data-active="${v === 'home'}">
        <span class="ag-v2-new-chat-lead">${icon('sparkles-pen', 14)}<span>${t('sidebar.new')}</span></span>
        <span class="ag-v2-kbd-hint">⌘N</span>
      </button>
      ${places().map((n) => html`<button type="button" class="ag-v2-new-chat-btn pr-sb-item" data-testid="${n.testid}" data-action="${n.action}" data-active="${v === n.id}" aria-current="${v === n.id ? 'page' : 'false'}" ${n.id === 'groups' ? html`data-live="${groupsLive()}"` : ''}>
        <span class="ag-v2-new-chat-lead">${icon(n.icon, 14)}<span>${t(n.label)}</span></span>
      </button>`)}
    </nav>`;
}

/** Collapsed: the same places as icons only (new chat, the places, Settings at the foot). */
function miniHtml() {
  const v = state.view;
  const u = updateState();
  const dot = !!u.info && u.status !== 'latest';
  const btn = (action, ico, label, active, testid, extra = '') => html`<button type="button" class="pr-sb-rail-btn" data-action="${action}" data-testid="${testid}" data-active="${active}" aria-current="${active ? 'page' : 'false'}" aria-label="${label}" data-tip="${label}" data-tip-side="right" ${extra}>${icon(ico, 16)}</button>`;
  return html`
    ${btn('new', 'sparkles-pen', `${t('sidebar.new')} ⌘N`, v === 'home', 'mini-new')}
    ${places().map((n) => btn(n.action, n.icon, t(n.label), v === n.id, `mini-${n.id}`, n.id === 'groups' ? html`data-live="${groupsLive()}"` : ''))}
    <span class="pr-sb-rail-gap"></span>
    <button type="button" class="pr-sb-rail-btn" data-action="settings" data-testid="mini-settings" data-active="${!!state.settingsOpen}" data-update="${dot}" aria-label="${t('sidebar.settings')}" data-tip="${dot ? t('upd.available', { v: u.info.version }) : `${t('sidebar.settings')} ⌘,`}" data-tip-side="right">${icon('settings-gear', 16)}</button>`;
}

function footHtml() {
  const u = updateState();
  const dot = !!u.info && u.status !== 'latest';
  return html`<div class="pr-sb-foot">
    <button type="button" class="ag-v2-new-chat-btn pr-sb-item" data-testid="settings-button" data-action="settings" data-active="${!!state.settingsOpen}" data-update="${dot}" title="${dot ? t('upd.available', { v: u.info.version }) : t('sidebar.settings')}">
      <span class="ag-v2-new-chat-lead">${icon('settings-gear', 14)}<span>${t('sidebar.settings')}</span></span>
      <span class="ag-v2-kbd-hint">⌘,</span>
    </button>
  </div>`;
}

function mainLevelHtml() {
  return html`
    <div class="pr-panel-head">
      <span class="pr-panel-title">Prism</span>
    </div>
    ${navHtml()}
    <div class="ag-v2-scroll ag-v2-sidebar-sessions" data-glide-host data-selecting="${selecting}">${sessionsHtml()}</div>
    <div class="pr-sel-bar-slot">${selectBarHtml()}</div>
    ${updateCardHtml()}
    ${footHtml()}`;
}

// "A new version is out" — at the foot of the panel, until it is installed or
// hidden for this session. Collapsed sidebar: a dot on the Settings button.
function updateCardHtml() {
  const u = updateState();
  const shown = u.info && !u.hidden && ['available', 'downloading', 'installing', 'restarting', 'error'].includes(u.status);
  if (!shown) return '';
  const v = u.info.version;
  const pct = u.total ? Math.min(100, Math.round((u.got / u.total) * 100)) : null;
  const busy = ['downloading', 'installing', 'restarting'].includes(u.status);
  const line =
    u.status === 'downloading' ? (u.waiting ? t('upd.waiting') : pct == null ? t('upd.downloading') : t('upd.downloadingPct', { n: pct }))
    : u.status === 'installing' ? t('upd.installing')
    : u.status === 'restarting' ? t('upd.restarting')
    : u.status === 'error' ? t('upd.failed')
    : t('upd.action');
  return html`<div class="pr-upd" data-testid="update-card" data-status="${u.status}" role="status">
    <span class="pr-upd-ico" aria-hidden="true">${u.status === 'error' ? icon('info', 16) : busy ? html`<span class="pr-spin is-xs"></span>` : icon('download', 16)}</span>
    <button type="button" class="pr-upd-main" data-action="update-install" ${busy ? 'disabled' : ''} title="${u.status === 'error' ? u.error : t('upd.hint', { v })}">
      <span class="pr-upd-title">${t('upd.available', { v })}</span>
      <span class="pr-upd-line">${u.status === 'error' ? t('upd.retry') : line}</span>
    </button>
    ${busy ? '' : html`<button type="button" class="pr-icon-btn pr-upd-x" data-action="update-hide" aria-label="${t('upd.later')}" title="${t('upd.later')}">${icon('x', 12)}</button>`}
    ${u.status === 'downloading' ? html`<span class="pr-upd-bar" aria-hidden="true"><i style="width:${pct ?? 8}%"></i></span>` : ''}
  </div>`;
}

function group(iso) {
  const d = new Date(iso);
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= startOfDay) return 'today';
  if (now - d < 7 * 86400_000) return 'week';
  return 'older';
}

function matches(th, q) {
  return !q || `${th.title} ${th.cwd} ${th.model}`.toLowerCase().includes(q);
}

/** A group's conversation lives in the group's room (the Groups place), not in this list. */
const isGroupThread = (th) => !!(th.group_id || th.group);

/** Image sessions (and a brand-new one being generated) as list items. */
function imageRows(q) {
  const rows = (state.imageSessions || []).filter((s) => !q || s.title.toLowerCase().includes(q)).map((s) => ({ ...s, kind: 'image', pending: s.running > 0 }));
  for (const p of state.imagePending.values()) {
    const existing = rows.find((r) => r.id === p.sessionId);
    if (existing) existing.pending = true;
    else rows.push({ id: p.sessionId, kind: 'image', title: p.prompt, pending: true, isNew: true, updated_at: new Date(p.started).toISOString() });
  }
  return rows;
}

function imageRowHtml(s) {
  const active = state.view === 'images' && state.activeImage === s.id;
  const thumb = s.cover ? cachedThumb(s.cover) : null;
  return html`<button type="button" data-testid="conversation-row-sidebar" class="pr-img-row" data-glide-row data-action="open-image" data-id="${s.id}" data-key="img-${s.id}" data-active="${active}" title="${s.title}">
    ${active ? html`<span class="ag-v2-glide-bg" aria-hidden="true"></span>` : ''}
    <span class="pr-img-thumb" data-pending="${!!s.pending}">${thumb ? html`<img alt="" src="${thumb}" />` : s.cover ? html`<img alt="" data-thumb="${s.cover}" />` : icon('image', 16)}</span>
    <span class="ag-v2-row-title">${s.title || t('ig.new')}</span>
    ${s.isNew ? '' : html`<span class="ag-v2-row-more pr-row-del" data-action="delete-image" data-id="${s.id}" title="${t('ig.delete')}" role="button">${icon('trash', 13)}</span>`}
  </button>`;
}

function hydrateThumbs() {
  root.querySelectorAll('img[data-thumb]:not([src])').forEach((img) => {
    imageThumb(img.dataset.thumb).then(() => renderSessions()).catch(() => {});
  });
}

// Keep working: a quiet mark on a chat whose run rests, waits for you, is paused or works.
const KW_ROW = { working: ['infinity', 'kw.st.working'], resting: ['moon', 'kw.st.resting'], needs_you: ['bell', 'kw.st.needsYou'], paused: ['pause', 'kw.st.paused'] };

function rowHtml(th) {
  if (th.kind === 'image') return imageRowHtml(th);
  const active = th.id === state.activeId && state.view === 'chat';
  const running = !!state.views.get(th.id)?.running;
  const kw = runStatusOf(th.id, th.persistent);
  const mark = !running && KW_ROW[kw];
  if (selecting) {
    // A checkbox instead of the row's buttons; a running one can't be picked.
    const on = selected.has(th.id);
    return html`<button type="button" data-testid="conversation-row-sidebar" data-glide-row data-action="toggle-select" data-id="${th.id}" data-selecting="true" data-selected="${on}" data-running="${running}" role="checkbox" aria-checked="${on}" ${running ? html`aria-disabled="true" title="${t('sel.running')}"` : html`title="${th.title || ''}"`}>
      <span class="pr-sel-box" aria-hidden="true">${on ? icon('check', 11) : ''}</span>
      <span class="ag-v2-row-title">${th.title || t('sidebar.untitled')}</span>
      ${running ? html`<span class="ag-v2-row-spinner-wrap"><span data-testid="status-loading-spinner"><span data-agent-state-dot></span><span data-agent-state-dot></span><span data-agent-state-dot></span></span></span>` : ''}
    </button>`;
  }
  return html`<button type="button" data-testid="conversation-row-sidebar" data-glide-row data-action="open" data-id="${th.id}" data-active="${active}" data-running="${running}" data-kw="${mark ? kw : ''}" data-pinned="${isPinned(th.id)}" title="${th.cwd}">
    ${active ? html`<span class="ag-v2-glide-bg" aria-hidden="true"></span>` : ''}
    <span class="ag-v2-row-title" data-title-of="${th.id}">${th.title || t('sidebar.untitled')}</span>
    ${mark ? html`<span class="pr-row-kw" data-kw="${kw}" data-testid="sidebar-kw" title="${t(mark[1])}" aria-label="${t(mark[1])}">${icon(mark[0], 11)}</span>` : ''}
    ${running ? html`<span class="ag-v2-row-spinner-wrap"><span data-testid="status-loading-spinner"><span data-agent-state-dot></span><span data-agent-state-dot></span><span data-agent-state-dot></span></span></span>` : ''}
    <span class="ag-v2-row-more pr-row-copy" data-action="copy-id" data-testid="conversation-copy-id" data-id="${th.id}" title="${t('sidebar.copyId')}" role="button">${icon('copy', 12)}</span>
    <span class="ag-v2-row-more pr-row-del" data-action="delete" data-id="${th.id}" title="${t('sidebar.delete')}" role="button">${icon('trash', 13)}</span>
  </button>`;
}

/** Opening a conversation of a project unfolds the project, once: it can be folded again. */
let unfoldedFor = null;
function unfoldCurrent() {
  if (state.activeId === unfoldedFor) return;
  const p = state.activeId ? currentProject() : null;
  if (state.activeId && !p) return;
  unfoldedFor = state.activeId;
  if (!p || openProjects.has(p.id)) return;
  openProjects.add(p.id);
  persistOpen();
}

function projectHtml(p, q) {
  const all = chatsOf(p).filter((th) => !isGroupThread(th) && matches(th, q));
  if (q && !all.length && !p.name.toLowerCase().includes(q)) return '';
  const open = q ? true : openProjects.has(p.id);
  const current = currentProject()?.id === p.id;
  const running = all.some((th) => state.views.get(th.id)?.running);
  // The open conversation is always listed, however old.
  const list = showAll.has(p.id) || q ? all : all.filter((th, i) => i < PREVIEW || th.id === state.activeId);
  return html`<div class="pr-proj" data-key="proj-${p.id}" data-open="${open}" data-current="${current}" data-menu="${menuFor === p.id}">
    <div class="pr-proj-line">
      <button type="button" class="pr-proj-row" data-glide-row data-action="proj-toggle" data-pid="${p.id}" aria-expanded="${open}" title="${p.cwd}">
        <span class="pr-proj-ico">${icon('folder', 15)}<span class="pr-proj-chev">${icon('chevron-right', 12)}</span></span>
        <span class="pr-proj-name">${p.name}</span>
        ${running ? html`<span class="pr-proj-live" aria-hidden="true"></span>` : ''}
        <span class="pr-proj-count">${all.length || ''}</span>
      </button>
      ${selecting
        ? selectAllHtml(all, 'pr-proj-selall')
        : html`<span class="pr-proj-actions">
        <button type="button" class="pr-icon-btn" data-action="proj-chat" data-pid="${p.id}" title="${t('proj.newChat')}" aria-label="${t('proj.newChat')}">${icon('sparkles-pen', 13)}</button>
        <button type="button" class="pr-icon-btn" data-action="proj-menu" data-pid="${p.id}" title="${t('proj.more')}" aria-label="${t('proj.more')}" aria-expanded="${menuFor === p.id}">${icon('more', 13)}</button>
      </span>`}
      ${menuFor === p.id
        ? html`<div class="pr-proj-menu" role="menu" data-exit data-glide-host>
            <button type="button" role="menuitem" data-glide-row data-action="proj-chat" data-pid="${p.id}">${icon('sparkles-pen', 13)}<span>${t('proj.newChat')}</span></button>
            <button type="button" role="menuitem" data-glide-row data-action="proj-page" data-pid="${p.id}">${icon('external', 13)}<span>${t('pp.openPage')}</span></button>
            <button type="button" role="menuitem" data-glide-row data-action="proj-edit" data-pid="${p.id}">${icon('edit', 13)}<span>${t('proj.edit')}</span></button>
            <div class="pr-proj-menu-sep"></div>
            <button type="button" role="menuitem" class="is-danger" data-glide-row data-action="proj-remove" data-pid="${p.id}">${icon('trash', 13)}<span>${t('proj.remove')}</span></button>
          </div>`
        : ''}
    </div>
    <div class="pr-proj-body"><div class="pr-proj-chats">
      ${all.length
        ? html`${list.map(rowHtml)}${!q && all.length > PREVIEW
            ? html`<button type="button" class="pr-proj-all" data-glide-row data-action="proj-all" data-pid="${p.id}">${showAll.has(p.id) ? t('proj.showLess') : t('proj.showAll', { n: all.length })}</button>`
            : ''}`
        : html`<div class="pr-proj-empty">${t('proj.empty')}</div>`}
    </div></div>
  </div>`;
}

function sessionsHtml() {
  const q = query.trim().toLowerCase();
  const projects = state.projects || [];
  unfoldCurrent();
  if (!seededOpen && projects.length) {
    // First run: open the project of the current folder.
    const cur = projectFor(state.cwd);
    if (cur) openProjects.add(cur.id);
    seededOpen = true;
  }
  // Pinned conversations sit at the top (most recently pinned first), not in the date groups.
  const pinned = (state.pins || []).map((id) => state.threads.find((th) => th.id === id)).filter((th) => th && !isGroupThread(th) && matches(th, q));
  const pinnedIds = new Set(pinned.map((th) => th.id));
  const loose = state.threads
    .filter((th) => !isGroupThread(th) && !projectFor(th.cwd) && !pinnedIds.has(th.id) && matches(th, q))
    .sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  const imgs = (featureOn('images') ? imageRows(q) : []).sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  const projHtml = projects.map((p) => projectHtml(p, q)).filter(Boolean);
  const groups = { today: [], week: [], older: [] };
  for (const th of loose) groups[group(th.updated_at || th.created_at)].push(th);
  const imgGroups = { today: [], week: [], older: [] };
  for (const s of imgs) imgGroups[group(s.updated_at || s.created_at)].push(s);
  const dateGroups = (gs, chats = false) => ['today', 'week', 'older'].map((g) =>
    gs[g].length
      ? html`<div class="ag-v2-sidebar-group">
          <div class="ag-v2-sidebar-group-head"><span>${t(`sidebar.${g}`)}</span>${chats && selecting ? selectAllHtml(gs[g]) : ''}</div>
          <div class="ag-v2-sidebar-group-collapse"><div class="ag-v2-sidebar-group-rows">${gs[g].map(rowHtml)}</div></div>
        </div>`
      : '',
  );
  if (q && !projHtml.length && !loose.length && !imgs.length && !pinned.length) {
    return html`<div class="ag-v2-sidebar-empty"><span>${t('sidebar.noMatch', { q })}</span><button type="button" class="ag-v2-sidebar-empty-reset" data-action="clear-search">${t('sidebar.clear')}</button></div>`;
  }
  return html`
    ${pinned.length
      ? html`<section class="pr-sb-sec" data-key="sec-pinned" data-testid="sidebar-pinned">
          <div class="pr-sb-sec-head"><span class="pr-sb-sec-title">${icon('pin', 11)}${t('pin.section')}</span>${selecting ? selectAllHtml(pinned) : ''}</div>
          <div class="ag-v2-sidebar-group-rows">${pinned.map(rowHtml)}</div>
        </section>`
      : ''}
    ${projHtml.length
      ? html`<section class="pr-sb-sec" data-key="sec-projects">
          <div class="pr-sb-sec-head"><span class="pr-sb-sec-title">${t('proj.section')}</span>
            <button type="button" class="pr-icon-btn pr-sb-sec-act" data-action="proj-add" data-testid="sidebar-project-add" title="${t('pp.new')}" aria-label="${t('pp.new')}">${icon('plus', 13)}</button></div>
          ${projHtml}
        </section>`
      : ''}
    ${loose.length || !q
      ? html`<section class="pr-sb-sec" data-key="sec-chats">
          <div class="pr-sb-sec-head"><span class="pr-sb-sec-title">${t('proj.chats')}</span>
            ${!selecting && state.threads.some((th) => !isGroupThread(th))
              ? html`<button type="button" class="pr-icon-btn pr-sb-sec-act" data-action="select-start" data-testid="sidebar-select" title="${t('sel.startTip')}" aria-label="${t('sel.start')}">${icon('check', 12)}</button>`
              : ''}
          </div>
          ${!loose.length
            ? html`<div class="pr-proj-empty is-flat">${t('sidebar.empty')}</div>`
            : dateGroups(groups, true)}
        </section>`
      : ''}
    ${featureOn('images') && (imgs.length || !q)
      ? html`<section class="pr-sb-sec">
          <div class="pr-sb-sec-head"><span class="pr-sb-sec-title">${t('ig.section')}</span>
            ${(state.imageSessions || []).length ? html`<button type="button" class="ig-sb-works" data-action="image-works" data-testid="image-works-button" data-active="${state.view === 'images' && state.imagesPage === 'works'}">${t('ig.works')}</button>` : ''}</div>
          ${!imgs.length ? html`<div class="pr-proj-empty is-flat">${t('ig.empty')}</div>` : dateGroups(imgGroups)}
        </section>`
      : ''}`;
}

/** 「全選」 for a section's conversations (the running ones can't be picked). */
function selectAllHtml(list, cls = '') {
  const ids = list.filter((th) => !isRunning(th.id)).map((th) => th.id);
  if (!ids.length) return '';
  const all = ids.every((id) => selected.has(id));
  return html`<button type="button" class="pr-sel-all ${cls}" data-action="select-group" data-ids="${ids.join(',')}" data-testid="select-all">${all ? t('sel.none') : t('sel.all')}</button>`;
}

/** Select mode's bar at the foot of the list: the count, 刪除, 完成. */
function selectBarHtml() {
  if (!selecting) return '';
  const n = [...selected].filter((id) => state.threads.some((th) => th.id === id)).length;
  return html`<div class="pr-sel-bar" data-testid="select-bar" role="toolbar" aria-label="${t('sel.start')}">
    <span class="pr-sel-count" data-testid="select-count">${t('sel.count', { n })}</span>
    <button type="button" class="pr-btn is-danger-ghost pr-sel-del" data-action="select-delete" data-testid="select-delete" ${n ? '' : 'disabled'}>${icon('trash', 12)}<span>${t('sel.delete')}</span></button>
    <button type="button" class="pr-btn pr-sel-done" data-action="select-done" data-testid="select-done">${t('sel.done')}</button>
  </div>`;
}

function renderSessions() {
  const el = $('.ag-v2-sidebar-sessions', root);
  if (el) morph(el, sessionsHtml());
  const bar = $('.pr-sel-bar-slot', root);
  if (bar) morph(bar, selectBarHtml());
  hydrateThumbs();
  redraw('sidebar');
}

function render() {
  const collapsed = !!state.prefs.sidebarCollapsed;
  root.dataset.collapsed = String(collapsed);
  const stage = document.getElementById('stage');
  if (stage) stage.dataset.side = collapsed ? 'mini' : 'full';
  root.dataset.searchOpen = String(searchOpen);
  morph(
    root,
    html`<nav class="pr-sb-rail" aria-label="Prism" aria-hidden="${!collapsed}" ${collapsed ? '' : 'inert'}>${miniHtml()}</nav>
      <div class="pr-panel" aria-hidden="${collapsed}" ${collapsed ? 'inert' : ''}>
        <div class="pr-panel-inner">${mainLevelHtml()}</div>
      </div>`,
  );
  redraw('sidebar');
}
