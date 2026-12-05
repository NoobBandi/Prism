// Left sidebar: new chat, search, Projects (named folders, each expandable to
// its conversations), other conversations by date, settings. Collapses to
// Prism's zen rail. The working folder of a new chat is chosen at the composer.
// DOM structure and class names derived from Obsidian Prism workbench/app.js
// (https://github.com/RMvdesi/obsidian-prism, Copyright (C) 2026 RMvdesi, GPL-3.0);
// modified for the Prism desktop app, 2026-11-28 to 2026-12-05.

import { state, emit, on } from './state.js';
import { html, morph, $, lsGet, lsSet } from './util.js';
import { icon, brandMark } from './icons.js';
import { t, onLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { projectFor, chatsOf, removeProject } from './projects.js';
import { imageThumb, cachedThumb } from './images.js';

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

function persistOpen() {
  lsSet('openProjects', [...openProjects]);
}

export function initSidebar(el, acts) {
  root = el;
  actions = acts;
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
      case 'new-garden':
        actions.newGarden();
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
          body: t('ig.deleteConfirm', { title: s?.title || '' }),
          confirm: t('ig.delete'),
          danger: true,
        });
        if (ok) actions.deleteImage(a.dataset.id);
        break;
      }
      case 'open':
        if (e.target.closest('[data-action="delete"]')) return;
        actions.openThread(a.dataset.id);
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
      case 'folder-rail':
        emit('pick-folder');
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
        state.prefs.sidebarCollapsed = !state.prefs.sidebarCollapsed;
        lsSet('sidebarCollapsed', state.prefs.sidebarCollapsed);
        render();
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
        // set-folder starts a new chat when one is open; otherwise just go home.
        if (state.activeId) emit('set-folder', project.cwd);
        else {
          emit('set-folder', project.cwd);
          actions.newChat();
        }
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
    }
  });
  on('threads', render);
  on('image-sessions', renderSessions);
  on('image-active', renderSessions);
  on('projects', render);
  on('active', render);
  on('running', renderSessions);
  on('cwd', render);
  on('view', render);
  onLang(render);
  render();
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

/** Image sessions (and a brand-new one being generated) as list items. */
function imageRows(q) {
  const rows = (state.imageSessions || []).filter((s) => !q || s.title.toLowerCase().includes(q)).map((s) => ({ ...s, kind: 'image' }));
  for (const p of state.imagePending.values()) {
    const existing = rows.find((r) => r.id === p.sessionId);
    if (existing) existing.pending = true;
    else if (!p.sessionId) rows.push({ id: p.id, kind: 'image', title: p.prompt, pending: true, isNew: true, updated_at: new Date(p.started).toISOString() });
  }
  return rows;
}

function imageRowHtml(s) {
  const active = state.view === 'images' && (state.activeImage === s.id || (s.isNew && !state.activeImage));
  const thumb = s.cover ? cachedThumb(s.cover) : null;
  return html`<button type="button" data-testid="conversation-row-sidebar" class="pr-img-row" data-glide-row data-action="open-image" data-id="${s.isNew ? '' : s.id}" data-key="img-${s.id}" data-active="${active}" title="${s.title}">
    ${active ? html`<span class="ag-v2-glide-bg" aria-hidden="true"></span>` : ''}
    <span class="pr-img-thumb" data-pending="${!!s.pending}">${thumb ? html`<img alt="" src="${thumb}" />` : s.cover ? html`<img alt="" data-thumb="${s.cover}" />` : icon('image', 11)}</span>
    <span class="ag-v2-row-title">${s.title || t('ig.new')}</span>
    ${s.isNew ? '' : html`<span class="ag-v2-row-more pr-row-del" data-action="delete-image" data-id="${s.id}" title="${t('ig.delete')}" role="button">${icon('trash', 13)}</span>`}
  </button>`;
}

function hydrateThumbs() {
  root.querySelectorAll('img[data-thumb]:not([src])').forEach((img) => {
    imageThumb(img.dataset.thumb, 56).then(() => renderSessions()).catch(() => {});
  });
}

function rowHtml(th) {
  if (th.kind === 'image') return imageRowHtml(th);
  const active = th.id === state.activeId && state.view !== 'settings';
  const running = !!state.views.get(th.id)?.running;
  return html`<button type="button" data-testid="conversation-row-sidebar" data-glide-row data-action="open" data-id="${th.id}" data-active="${active}" data-running="${running}" title="${th.cwd}">
    ${active ? html`<span class="ag-v2-glide-bg" aria-hidden="true"></span>` : ''}
    <span class="ag-v2-row-title">${th.title || t('sidebar.untitled')}</span>
    ${running ? html`<span class="ag-v2-row-spinner-wrap"><span data-testid="status-loading-spinner"><span data-agent-state-dot></span><span data-agent-state-dot></span><span data-agent-state-dot></span></span></span>` : ''}
    <span class="ag-v2-row-more pr-row-del" data-action="delete" data-id="${th.id}" title="${t('sidebar.delete')}" role="button">${icon('trash', 13)}</span>
  </button>`;
}

function currentCwd() {
  return state.activeId ? state.views.get(state.activeId)?.session?.cwd || state.cwd : state.cwd;
}

function projectHtml(p, q) {
  const all = chatsOf(p).filter((th) => matches(th, q));
  if (q && !all.length && !p.name.toLowerCase().includes(q)) return '';
  const open = q ? true : openProjects.has(p.id);
  const current = projectFor(currentCwd())?.id === p.id;
  const running = all.some((th) => state.views.get(th.id)?.running);
  const list = showAll.has(p.id) || q ? all : all.slice(0, PREVIEW);
  return html`<div class="pr-proj" data-key="proj-${p.id}" data-open="${open}" data-current="${current}" data-menu="${menuFor === p.id}">
    <div class="pr-proj-line">
      <button type="button" class="pr-proj-row" data-glide-row data-action="proj-toggle" data-pid="${p.id}" aria-expanded="${open}" title="${p.cwd}">
        <span class="pr-proj-ico">${icon('folder', 15)}<span class="pr-proj-chev">${icon('chevron-right', 12)}</span></span>
        <span class="pr-proj-name">${p.name}</span>
        ${running ? html`<span class="pr-proj-live" aria-hidden="true"></span>` : ''}
        <span class="pr-proj-count">${all.length || ''}</span>
      </button>
      <span class="pr-proj-actions">
        <button type="button" class="pr-icon-btn" data-action="proj-chat" data-pid="${p.id}" title="${t('proj.newChat')}" aria-label="${t('proj.newChat')}">${icon('sparkles-pen', 13)}</button>
        <button type="button" class="pr-icon-btn" data-action="proj-menu" data-pid="${p.id}" title="${t('proj.more')}" aria-label="${t('proj.more')}" aria-expanded="${menuFor === p.id}">${icon('more', 13)}</button>
      </span>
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
  if (!seededOpen && projects.length) {
    // First run: open the project of the current folder.
    const cur = projectFor(state.cwd);
    if (cur) openProjects.add(cur.id);
    seededOpen = true;
  }
  const loose = state.threads
    .filter((th) => !projectFor(th.cwd) && matches(th, q))
    .sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  const imgs = imageRows(q).sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  const projHtml = projects.map((p) => projectHtml(p, q)).filter(Boolean);
  const groups = { today: [], week: [], older: [] };
  for (const th of loose) groups[group(th.updated_at || th.created_at)].push(th);
  const imgGroups = { today: [], week: [], older: [] };
  for (const s of imgs) imgGroups[group(s.updated_at || s.created_at)].push(s);
  const dateGroups = (gs) => ['today', 'week', 'older'].map((g) =>
    gs[g].length
      ? html`<div class="ag-v2-sidebar-group">
          <div class="ag-v2-sidebar-group-head"><span>${t(`sidebar.${g}`)}</span></div>
          <div class="ag-v2-sidebar-group-collapse"><div class="ag-v2-sidebar-group-rows">${gs[g].map(rowHtml)}</div></div>
        </div>`
      : '',
  );
  if (q && !projHtml.length && !loose.length && !imgs.length) {
    return html`<div class="ag-v2-sidebar-empty"><span>${t('sidebar.noMatch', { q })}</span><button type="button" class="ag-v2-sidebar-empty-reset" data-action="clear-search">${t('sidebar.clear')}</button></div>`;
  }
  return html`
    ${projHtml.length
      ? html`<section class="pr-sb-sec" data-key="sec-projects">
          <div class="pr-sb-sec-head"><span class="pr-sb-sec-title">${t('proj.section')}</span></div>
          ${projHtml}
        </section>`
      : ''}
    ${loose.length || !q
      ? html`<section class="pr-sb-sec">
          <div class="pr-sb-sec-head"><span class="pr-sb-sec-title">${t('proj.chats')}</span></div>
          ${!loose.length
            ? html`<div class="pr-proj-empty is-flat">${t('sidebar.empty')}</div>`
            : dateGroups(groups)}
        </section>`
      : ''}
    ${imgs.length || !q
      ? html`<section class="pr-sb-sec">
          <div class="pr-sb-sec-head"><span class="pr-sb-sec-title">${t('ig.section')}</span></div>
          ${!imgs.length ? html`<div class="pr-proj-empty is-flat">${t('ig.empty')}</div>` : dateGroups(imgGroups)}
        </section>`
      : ''}`;
}

function renderSessions() {
  const el = $('.ag-v2-sidebar-sessions', root);
  if (el) morph(el, sessionsHtml());
  hydrateThumbs();
}

function render() {
  const collapsed = !!state.prefs.sidebarCollapsed;
  root.dataset.collapsed = String(collapsed);
  root.dataset.searchOpen = String(searchOpen);
  morph(
    root,
    html`
      <div class="ag-v2-sidebar-top pr-drag" data-tauri-drag-region>
        <span class="pr-sb-brand" data-tauri-drag-region>${brandMark(18)}<span data-tauri-drag-region>Prism</span></span>
        <div class="ag-v2-sidebar-top-tools">
          <button type="button" class="ag-v2-top-icon-btn ag-v2-collapse-btn" data-action="toggle-search" data-active="${searchOpen}" aria-label="${t('sidebar.search')}">${icon('search', 14)}</button>
          <button type="button" class="ag-v2-collapse-btn" data-action="collapse" aria-label="${collapsed ? t('sidebar.expand') : t('sidebar.collapse')}" title="${collapsed ? t('sidebar.expand') : t('sidebar.collapse')}">${icon('panel-left', 14.5)}</button>
        </div>
      </div>
      <div class="ag-v2-sidebar-expanded-body">
        <div class="ag-v2-sidebar-actions">
          <button type="button" class="ag-v2-new-chat-btn" data-testid="new-conversation-button" data-action="new">
            <span class="ag-v2-new-chat-lead">${icon('sparkles-pen', 14)}<span>${t('sidebar.new')}</span></span>
            <span class="ag-v2-kbd-hint">⌘N</span>
          </button>
          <button type="button" class="ag-v2-new-chat-btn pr-nav-images" data-testid="new-image-button" data-action="new-image" data-active="${state.view === 'images'}">
            <span class="ag-v2-new-chat-lead">${icon('image', 14)}<span>${t('ig.nav')}</span></span>
          </button>
          <button type="button" class="ag-v2-new-chat-btn pr-nav-projects" data-testid="projects-button" data-action="proj-page" data-active="${state.view === 'projects'}">
            <span class="ag-v2-new-chat-lead">${icon('folder', 14)}<span>${t('proj.nav')}</span></span>
          </button>
          <button type="button" class="ag-v2-new-chat-btn pr-nav-garden" data-testid="garden-button" data-action="new-garden" data-active="${state.view === 'garden'}">
            <span class="ag-v2-new-chat-lead">${icon('sprout', 14)}<span>${t('garden.nav')}</span></span>
          </button>
          <div class="ag-v2-sidebar-search-collapse" data-open="${searchOpen}">
            <div class="ag-v2-sidebar-search-inner">
              <div class="ag-v2-sidebar-search">
                <span class="ag-v2-search-ico" aria-hidden="true">${icon('search', 13)}</span>
                <input type="text" class="ag-v2-search-input" placeholder="${t('sidebar.search')}" value="${query}" autocomplete="off" spellcheck="false" />
              </div>
            </div>
          </div>
        </div>
        <div class="ag-v2-scroll ag-v2-sidebar-sessions" data-glide-host>${sessionsHtml()}</div>
        <div class="ag-v2-sidebar-footer-wrap">
          <button type="button" class="ag-v2-sidebar-footer" data-action="settings" data-active="${state.view === 'settings'}">
            ${icon('settings-gear', 14)}<span class="ag-v2-footer-label">${t('sidebar.settings')}</span>
          </button>
        </div>
      </div>
      <div class="ag-v2-sidebar-rail-body">
        <button type="button" class="ag-v2-rail-btn is-primary-action" data-action="new" aria-label="${t('sidebar.new')}" title="${t('sidebar.new')}">${icon('sparkles-pen', 15)}</button>
        <div class="ag-v2-rail-nav">
          <button type="button" class="ag-v2-rail-btn" data-action="folder-rail" title="${t('sidebar.folder')}">${icon('folder', 15)}</button>
        </div>
        <button type="button" class="ag-v2-rail-btn is-footer-rail" data-action="settings" data-active="${state.view === 'settings'}" title="${t('sidebar.settings')}">${icon('settings-gear', 15)}</button>
      </div>`,
  );
}
