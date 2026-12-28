// Projects place. A project is a folder with a name: every conversation in it
// together, with instructions they share.
//
// Pages: the list, and a project's own page. A new one (the button at the top
// right) is a name, a line about it, then its work folder; its instructions
// are written on its page. An empty list says what projects are and stays a list.

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, morph, $, basename, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { t, onLang, getLang } from './i18n.js';
import { loadProjects, chatsOf, recentFolders, removeProject, projectFor } from './projects.js';
import { hostState, loadHosts, toneOf } from './hosts.js';
import { openMenuAt, writeClipboard } from './contextmenu.js';
import { formModal, formHead, field, focusOnOpen, saveOnEnter } from './form-modal.js';
import { promptDialog } from './dialogs.js';
import { resetDraftFromConfig } from './session.js';
import { featureOn } from './features.js';
import { runStatusOf } from './persist.js';
import { hasPart } from './parts.js';
import { describe, redraw, anchorAt, pressOn } from './theme-hooks.js';

/** The search box shows from this many projects on. */
const SEARCH_FROM = 6;
/** Conversations on a project's page before "Show all". */
const PREVIEW = 10;

let root;
let acts;
let page = { mode: 'list', pid: null };
let query = '';
let sort = lsGet('projSort', 'recent'); // 'recent' | 'name'
let allChats = false;

const byId = (id) => (state.projects || []).find((p) => p.id === id) || null;
/** Where a folder is, in short: its name and the one it is in. */
const place = (p) => String(p || '').replace(/^\/(Users|home)\/[^/]+/, '~').split(/[\\/]+/).filter(Boolean).slice(-2).join('/') || String(p || '');
const fail = (e) => emit('toast', { level: 'error', text: t('err.generic', { e: e?.message || e }) });
const count = (n) => (n ? t(n === 1 ? 'pp.chat1' : 'pp.chats', { n }) : t('proj.empty'));

function ago(iso) {
  const ms = Date.parse(iso || '');
  if (Number.isNaN(ms)) return '';
  const rtf = new Intl.RelativeTimeFormat(getLang(), { numeric: 'auto' });
  const s = (ms - Date.now()) / 1000;
  const steps = [
    [60, 'second'],
    [3600, 'minute', 60],
    [86400, 'hour', 3600],
    [86400 * 7, 'day', 86400],
    [86400 * 30, 'week', 86400 * 7],
  ];
  if (Math.abs(s) < 45) return t('pp.justNow');
  for (const [lim, unit, div = 1] of steps) if (Math.abs(s) < lim) return rtf.format(Math.round(s / div), unit);
  return new Date(ms).toLocaleDateString(getLang(), { month: 'short', day: 'numeric' });
}

const at = (th) => String(th.updated_at || th.created_at || '');

/** A project's conversations, newest first (a group's only while Groups is on). */
const chatsIn = (p) => chatsOf(p).filter((th) => !th.group_id || featureOn('groups')).sort((a, b) => at(b).localeCompare(at(a)));

/** 'waiting' (for the person) | 'running' | '' */
function workOf(th) {
  const v = state.views.get(th.id);
  const kw = runStatusOf(th.id, th.persistent);
  if (v?.approvals?.length || v?.questions?.length || kw === 'needs_you') return 'waiting';
  return v?.running || kw === 'working' ? 'running' : '';
}

// The branch a project's folder is on: asked once a minute at most.
const heads = new Map(); // cwd → { head, at }
function branchOf(cwd) {
  const hit = heads.get(cwd);
  if (!hit || Date.now() - hit.at > 60_000) {
    heads.set(cwd, { head: hit?.head || null, at: Date.now() });
    transport.call('git_head', { cwd }).then((head) => {
      const old = heads.get(cwd)?.head;
      heads.set(cwd, { head: head || null, at: Date.now() });
      if (JSON.stringify(old || null) !== JSON.stringify(head || null) && state.view === 'projects') render();
    }).catch(() => {});
  }
  const h = heads.get(cwd)?.head;
  return h ? h.branch || h.commit || '' : '';
}

export function initProjectsView(el, actions) {
  root = el;
  acts = actions;
  root.addEventListener('click', onClick);
  root.addEventListener('contextmenu', onContext);
  root.addEventListener('input', onInput);
  root.addEventListener('keydown', onKey);
  followMenus();
  const rerender = () => state.view === 'projects' && render();
  for (const ev of ['projects', 'threads', 'running', 'hosts', 'features', 'persist-summary']) on(ev, rerender);
  on('attention', rerender);
  on('parts', rerender);
  onLang(rerender);
  describe('projects-page', () => ({ props: listModel(), act: listActs }));
  describe('project-page', () => {
    const p = byId(page.pid);
    return p && { props: detailModel(p), act: detailActs(p) };
  });
}

/** Shows a page: {mode:'list'} | {mode:'detail', pid}. {mode:'create', cwd}
 *  opens the dialog for a new one; {mode:'edit', pid} opens the project with its dialog. */
export function showProjects(next = { mode: 'list' }) {
  const p = next.pid ? byId(next.pid) : null;
  page = p ? { mode: 'detail', pid: p.id } : { mode: 'list', pid: null };
  query = '';
  allChats = false;
  render();
  if (next.mode === 'create') newProject(next.cwd);
  else if (next.mode === 'edit' && p) editDialog(p);
  else if (p) acts.focusComposer();
}

export function projectsTitle() {
  return (page.mode === 'detail' && byId(page.pid)?.name) || t('proj.section');
}

// ── The list ─────────────────────────────────────────────────────────────────

function render() {
  if (!root) return;
  const p = page.mode === 'detail' ? byId(page.pid) : null;
  if (!p) page = { mode: 'list', pid: null };
  const moved = (state.projectPage || null) !== page.pid;
  if (moved) takeBox(page.pid);
  // A theme's page holds the message box beside its own drawing, so it is the page's own child there.
  const own = !!p && hasPart('project-page');
  const dock = box(); // held: the morph may take the place it is in away
  morph(root, html`<div class="pp-scroll ag-v2-scroll"><div class="pp-page" data-mode="${page.mode}" data-key="${page.mode}-${page.pid || ''}">${own ? html`<div class="pp-composer" data-key="pp-own-composer" data-morph="skip" data-testid="project-composer"></div>` : ''}${p ? detailHtml(p, own) : listHtml()}</div></div>`);
  const holder = p && $('.pp-composer', root);
  if (holder && !holder.contains(dock)) holder.append(dock);
  if (moved) {
    emit('project-page');
    emit('session');
  }
  redraw(p ? 'project-page' : 'projects-page');
  emit('projects-title');
}

// ── The message box ──────────────────────────────────────────────────────────
// A project's page has the app's own message box (composer.js), moved here
// while the page is open; a new conversation starts in the project's folder.

const box = () => document.getElementById('composer-dock');

/** The box leaves the page it is on, for `pid`'s (null: back to the chat). What
 *  was picked for a new conversation there (model, hosts) stays behind. */
function takeBox(pid) {
  document.getElementById('view-chat').append(box());
  state.projectPage = pid;
  state.draft.ssh_hosts = null;
  if (pid) resetDraftFromConfig();
}

export function leaveProjectPage() {
  if (state.projectPage) takeBox(null);
}

/** A menu of the box opens downwards here: scrolled to when it doesn't fit. */
function followMenus() {
  // Again as it grows: the model list fills in after it opens.
  const sizes = new ResizeObserver((list) => {
    for (const { target } of list) {
      if (target.isConnected) target.scrollIntoView({ block: 'nearest' });
      else sizes.unobserve(target);
    }
  });
  new MutationObserver((list) => {
    for (const { addedNodes } of list)
      for (const n of addedNodes) if (n.nodeType === 1 && n.matches(MENUS) && n.closest('.pp-composer')) sizes.observe(n);
  }).observe(box(), { childList: true, subtree: true });
}
const MENUS = '.ag-v2-popover, .pr-menu, .pr-fm-card, .pr-slash';

/** The projects the search leaves, pinned first, then as sorted. */
function listed() {
  const q = query.trim().toLowerCase();
  return (state.projects || [])
    .filter((p) => !q || `${p.name} ${p.cwd} ${p.description || ''}`.toLowerCase().includes(q))
    .map((p) => {
      const chats = chatsIn(p);
      return { p, chats, at: (chats[0] && at(chats[0])) || p.created_at || '' };
    })
    .sort((a, b) => !!b.p.pinned - !!a.p.pinned || (sort === 'name' ? a.p.name.localeCompare(b.p.name, getLang()) : b.at.localeCompare(a.at)));
}

// ── A theme's pages (parts `projects-page`, `project-page`) ─────────────────

const chatModel = (th) => {
  const work = workOf(th);
  return { id: th.id, title: th.title || t('sidebar.untitled'), group: !!th.group_id, work, workLabel: work ? t(work === 'waiting' ? 'pp.waiting' : 'pp.runningNow') : '', ago: ago(at(th)) };
};

function statusOf(chats) {
  const work = chats.map(workOf);
  for (const [tone, one, many] of [['waiting', 'pp.waiting1', 'pp.waitingN'], ['running', 'pp.running1', 'pp.runningN']]) {
    const n = work.filter((w) => w === tone).length;
    if (n) return { tone, text: t(n === 1 ? one : many, { n }) };
  }
  return null;
}

function listModel() {
  const all = state.projects || [];
  const q = query.trim();
  const rows = listed();
  return {
    title: t('proj.section'),
    search: { show: all.length >= SEARCH_FROM, query },
    sort: all.length > 1 ? { value: sort, options: [{ value: 'recent', label: t('pp.sortRecent') }, { value: 'name', label: t('pp.sortName') }] } : null,
    projects: rows.map(({ p, chats, at: last }) => ({
      id: p.id,
      name: p.name,
      description: p.description || '',
      pinned: !!p.pinned,
      path: place(p.cwd),
      tip: p.cwd,
      branch: branchOf(p.cwd),
      status: statusOf(chats),
      count: chats.length,
      countText: chats.length ? count(chats.length) : '',
      ago: last ? ago(last) : '',
      chats: [...chats].sort(byWork).slice(0, 2).map(chatModel),
    })),
    recent: (q ? [] : recentFolders(6)).map((r) => ({ path: r.path, name: basename(r.path) || r.path, place: place(r.path), meta: `${count(r.n)} · ${ago(r.at)}` })),
    empty: all.length ? null : { title: t('pp.emptyTitle'), body: t('pp.emptyBody') },
    noMatch: all.length && !rows.length ? t('pp.noMatch', { q }) : '',
    labels: { new: t('pp.new'), sort: t('pp.sort'), search: t('pp.search'), clear: t('sidebar.clear'), recent: t('pp.recentTitle'), add: t('pp.addThis'), newChat: t('proj.newChat'), more: t('proj.more'), pinned: t('pp.pinned'), noChats: t('proj.empty') },
  };
}

function detailModel(p) {
  const chats = chatsIn(p);
  const hosts = hostState.list || [];
  const on = new Set(p.ssh_hosts || []);
  return {
    id: p.id,
    title: p.name,
    description: p.description || '',
    path: place(p.cwd),
    tip: p.cwd,
    branch: branchOf(p.cwd),
    pinned: !!p.pinned,
    instructions: (p.instructions || '').trim(),
    active: chats.filter(workOf).sort(byWork).map(chatModel),
    chats: chats.filter((th) => !workOf(th)).map(chatModel),
    preview: PREVIEW,
    showAll: allChats,
    hosts: hosts.map((h) => ({ id: h.id, label: h.label, target: h.target, on: on.has(h.id), tone: toneOf(h.id) })),
    labels: {
      back: t('pp.all'), pin: t(p.pinned ? 'pp.unpin' : 'pp.pin'), more: t('proj.more'), active: t('pp.active'), chats: t('proj.chats'),
      showAll: t('proj.showAll', { n: chats.filter((th) => !workOf(th)).length }), showLess: t('proj.showLess'), noChats: t('pp.noChats'),
      instructions: t('proj.instructions'), editInstructions: t((p.instructions || '').trim() ? 'pp.editShort' : 'pp.add'), noInstructions: t('pp.instrEmpty'), agentsHint: t('pp.agentsHint'),
      hosts: t('pp.hosts'), manageHosts: t('pp.manageHosts'), hostsHint: t('pp.hostsHint'),
    },
  };
}

/** What Prism's own click handler is asked for, without its button. */
const press = (data) => pressOn(root, data);

const menuAt = (pid, x, y) => {
  const p = byId(pid);
  if (p) openMenuAt(anchorAt(x, y), projectMenu(p));
};

const listActs = {
  add: () => press({ pp: 'add' }),
  sort(value) {
    sort = value;
    lsSet('projSort', value);
    render();
  },
  search(text) {
    query = text;
    render();
  },
  open: (pid) => press({ pp: 'open', pid }),
  newChat: (pid) => press({ pp: 'chat', pid }),
  menu: menuAt,
  openThread: (id) => press({ pp: 'thread', id }),
  use: (path) => press({ pp: 'use', path }),
};

const detailActs = (p) => ({
  back: () => press({ pp: 'back' }),
  pin: () => press({ pp: 'pin', pid: p.id }),
  menu: (x, y) => menuAt(p.id, x, y),
  editInstructions: () => press({ pp: 'edit-instr', pid: p.id }),
  openThread: (id) => press({ pp: 'thread', id }),
  toggleChats: () => press({ pp: 'all-chats' }),
  toggleHost: (host) => press({ pp: 'host', pid: p.id, host }),
  manageHosts: () => press({ pp: 'manage-hosts' }),
});

// ── The list, as Prism draws it ─────────────────────────────────────────────

function listHtml() {
  const projects = state.projects || [];
  const q = query.trim().toLowerCase();
  const rows = listed();
  const recent = q ? [] : recentFolders(6);
  return html`
    <header class="pp-head">
      <h1 class="pp-title">${t('proj.section')}</h1>
      <div class="pp-head-acts">
        ${projects.length > 1 ? html`<button type="button" class="pp-sort" data-pp="sort" data-testid="project-sort" aria-haspopup="menu" aria-expanded="false" aria-label="${t('pp.sort')}">${t(sort === 'name' ? 'pp.sortName' : 'pp.sortRecent')}${icon('chevron-down', 12)}</button>` : ''}
        <button type="button" class="pp-ink" data-pp="add" data-testid="project-add">${icon('plus', 14)}<span>${t('pp.new')}</span></button>
      </div>
    </header>
    ${projects.length >= SEARCH_FROM
      ? html`<label class="pp-search">${icon('search', 14)}<input type="text" data-pp-q value="${query}" placeholder="${t('pp.search')}" aria-label="${t('pp.search')}" spellcheck="false" autocomplete="off" /></label>`
      : ''}
    ${!projects.length
      ? html`<div class="pp-empty" data-testid="projects-empty">
          <span class="pp-empty-ico">${icon('folder', 28)}</span>
          <b>${t('pp.emptyTitle')}</b>
          <p>${t('pp.emptyBody')}</p>
        </div>`
      : rows.length
        ? html`<div class="pp-grid" data-testid="project-list">${rows.map(cardHtml)}</div>`
        : html`<div class="pp-none">${t('pp.noMatch', { q: query.trim() })}<button type="button" class="pp-link" data-pp="clear">${t('sidebar.clear')}</button></div>`}
    ${recent.length
      ? html`<section class="pp-recent" data-testid="project-recent">
          <h2 class="pp-h2">${t('pp.recentTitle')}</h2>
          <div class="pp-grid is-quiet">${recent.map((r) => html`<div class="pp-card" data-key="rf-${r.path}">
            <span class="pp-card-top"><span class="pp-card-ico">${icon('history', 16)}</span><b class="pp-card-name"><span>${basename(r.path) || r.path}</span></b></span>
            <span class="pp-path" title="${r.path}">${place(r.path)}</span>
            <span class="pp-card-foot"><span class="pp-card-meta">${count(r.n)} · ${ago(r.at)}</span><button type="button" class="pp-ghost" data-pp="use" data-path="${r.path}">${t('pp.addThis')}</button></span>
          </div>`)}</div>
        </section>`
      : ''}`;
}

/** "2 waiting for you", else "1 running". */
function statusHtml(chats) {
  const work = chats.map(workOf);
  const waiting = work.filter((w) => w === 'waiting').length;
  const running = work.filter((w) => w === 'running').length;
  if (waiting) return html`<span class="pp-state" data-tone="waiting"><i></i>${t(waiting === 1 ? 'pp.waiting1' : 'pp.waitingN', { n: waiting })}</span>`;
  if (running) return html`<span class="pp-state" data-tone="running"><i></i>${t(running === 1 ? 'pp.running1' : 'pp.runningN', { n: running })}</span>`;
  return '';
}

const branchHtml = (cwd) => {
  const b = branchOf(cwd);
  return b ? html`<span class="pp-branch" title="${b}">${icon('git-branch', 11)}<span>${b}</span></span>` : '';
};

/** What waits for you first, then what is at work, then the newest. */
const RANK = { waiting: 0, running: 1, '': 2 };
const byWork = (a, b) => RANK[workOf(a)] - RANK[workOf(b)];

function cardHtml({ p, chats, at: last }) {
  const top = [...chats].sort(byWork).slice(0, 2);
  const state = statusHtml(chats);
  return html`<article class="pp-card" data-key="pr-${p.id}" data-pid="${p.id}">
    <button type="button" class="pp-card-hit" data-pp="open" data-pid="${p.id}" aria-label="${p.name}" title="${p.cwd}"></button>
    <span class="pp-card-top">
      <span class="pp-card-ico">${icon('folder', 16)}</span>
      <b class="pp-card-name"><span title="${p.name}">${p.name}</span>${p.pinned ? html`<span class="pp-pin" title="${t('pp.pinned')}">${icon('pin', 11)}</span>` : ''}</b>
      <span class="pp-card-acts">
        <button type="button" class="pr-icon-btn" data-pp="chat" data-pid="${p.id}" aria-label="${t('proj.newChat')}" title="${t('proj.newChat')}">${icon('sparkles-pen', 14)}</button>
        <button type="button" class="pr-icon-btn" data-pp="menu" data-pid="${p.id}" aria-haspopup="menu" aria-expanded="false" aria-label="${t('proj.more')}" title="${t('proj.more')}">${icon('more', 15)}</button>
      </span>
    </span>
    <span class="pp-path" title="${p.cwd}">${place(p.cwd)}</span>
    ${p.description ? html`<span class="pp-about" title="${p.description}">${p.description}</span>` : ''}
    <span class="pp-card-chats">${top.length
      ? top.map((th) => html`<span data-key="pc-${th.id}" data-work="${workOf(th)}">${icon(th.group_id ? 'agents' : 'message', 12)}<span data-title-of="${th.id}">${th.title || t('sidebar.untitled')}</span></span>`)
      : html`<span class="is-none">${t('proj.empty')}</span>`}</span>
    <span class="pp-card-foot">${state || branchHtml(p.cwd) || html`<span></span>`}<span class="pp-card-meta">${chats.length ? `${count(chats.length)} · ` : ''}${last ? ago(last) : ''}</span></span>
  </article>`;
}

// ── A project's page ─────────────────────────────────────────────────────────

function chatHtml(th) {
  const work = workOf(th);
  return html`<button type="button" class="pp-chat" data-pp="thread" data-id="${th.id}" data-key="pt-${th.id}" data-work="${work}">
    <span class="pp-chat-ico">${icon(th.group_id ? 'agents' : 'message', 14)}</span>
    <span class="pp-chat-title" data-title-of="${th.id}">${th.title || t('sidebar.untitled')}</span>
    ${work ? html`<span class="pp-state" data-tone="${work}"><i></i>${t(work === 'waiting' ? 'pp.waiting' : 'pp.runningNow')}</span>` : ''}
    <span class="pp-chat-at">${ago(at(th))}</span>
  </button>`;
}

function detailHtml(p, boxOutside = false) {
  const chats = chatsIn(p);
  const active = chats.filter(workOf).sort(byWork);
  const rest = chats.filter((th) => !workOf(th));
  const shown = allChats ? rest : rest.slice(0, PREVIEW);
  const instr = (p.instructions || '').trim();
  return html`
    <button type="button" class="pp-back" data-pp="back">${icon('arrow-left', 14)}<span>${t('pp.all')}</span></button>
    <header class="pp-dhead">
      <div class="pp-dhead-text">
        <h1 class="pp-title">${p.name}</h1>
        ${p.description ? html`<p class="pp-dhead-about pr-selectable">${p.description}</p>` : ''}
        <span class="pp-dhead-path"><span class="pp-path" title="${p.cwd}">${place(p.cwd)}</span>${branchHtml(p.cwd)}</span>
      </div>
      <button type="button" class="pr-icon-btn pp-dhead-btn" data-pp="pin" data-pid="${p.id}" aria-pressed="${!!p.pinned}" aria-label="${t(p.pinned ? 'pp.unpin' : 'pp.pin')}" title="${t(p.pinned ? 'pp.unpin' : 'pp.pin')}">${icon('pin', 15)}</button>
      <button type="button" class="pr-icon-btn pp-dhead-btn" data-pp="menu" data-pid="${p.id}" aria-haspopup="menu" aria-expanded="false" aria-label="${t('proj.more')}" title="${t('proj.more')}">${icon('more', 16)}</button>
    </header>
    <div class="pp-detail">
      <div class="pp-main">
        ${boxOutside ? '' : html`<div class="pp-composer" data-morph="skip" data-testid="project-composer"></div>`}
        ${active.length
          ? html`<section class="pp-chats" data-testid="project-active"><h2 class="pp-h2">${t('pp.active')}</h2><div class="pp-chat-list">${active.map(chatHtml)}</div></section>`
          : ''}
        ${rest.length || !active.length
          ? html`<section class="pp-chats"><h2 class="pp-h2">${t('proj.chats')}<span class="pp-count">${rest.length || ''}</span></h2>
              ${rest.length
                ? html`<div class="pp-chat-list">${shown.map(chatHtml)}</div>
                  ${rest.length > PREVIEW ? html`<button type="button" class="pp-link pp-more" data-pp="all-chats">${allChats ? t('proj.showLess') : t('proj.showAll', { n: rest.length })}</button>` : ''}`
                : html`<div class="pp-chats-empty">${t('pp.noChats')}</div>`}
            </section>`
          : ''}
      </div>
      <aside class="pp-side">
        <section class="pp-box" data-testid="project-instructions">
          <div class="pp-box-head"><h2 class="pp-h2">${t('proj.instructions')}</h2><button type="button" class="pp-link" data-pp="edit-instr" data-pid="${p.id}">${instr ? t('pp.editShort') : t('pp.add')}</button></div>
          ${instr ? html`<p class="pp-instr pr-selectable">${instr}</p>` : html`<p class="pp-muted">${t('pp.instrEmpty')}</p>`}
          <p class="pp-hint">${t('pp.agentsHint')}</p>
        </section>
        ${hostsBoxHtml(p)}
      </aside>
    </div>`;
}

/** Hosts new conversations in this project attach (ticked here, saved at once). */
function hostsBoxHtml(p) {
  const list = hostState.list;
  if (list == null) loadHosts();
  if (!list?.length) return '';
  const on = new Set(p.ssh_hosts || []);
  return html`<section class="pp-box pp-hosts" data-testid="project-hosts">
    <div class="pp-box-head"><h2 class="pp-h2">${t('pp.hosts')}</h2><button type="button" class="pp-link" data-pp="manage-hosts">${t('pp.manageHosts')}</button></div>
    <div class="pp-host-list">${list.map(
      (h) => html`<button type="button" class="pp-host" role="checkbox" aria-checked="${on.has(h.id)}" data-pp="host" data-pid="${p.id}" data-host="${h.id}">
        <span class="pp-host-check">${on.has(h.id) ? icon('check', 11) : ''}</span>
        <span class="pp-host-text"><b>${h.label}</b><small class="pr-mono">${h.target}</small></span>
        <span class="pr-mcp-dot" data-tone="${toneOf(h.id)}" aria-hidden="true"></span>
      </button>`,
    )}</div>
    <p class="pp-muted">${t('pp.hostsHint')}</p>
  </section>`;
}

/** A project's page, from any place. */
const openPage = (pid) => emit('open-projects', { mode: 'detail', pid });

// ── Adding and changing ──────────────────────────────────────────────────────

async function save(project) {
  const saved = await transport.call('save_project', { project });
  await loadProjects();
  return saved;
}

const patch = (p, change) => save({ ...p, ...change }).catch(fail);

/** The dialog for a new project; `cwd`: its folder, when that is known already. */
export function newProject(cwd = '') {
  const known = cwd && projectFor(cwd);
  if (known) openPage(known.id);
  else editDialog(null, { cwd });
}

const projectMenu = (p) => [
  { id: 'chat', icon: 'sparkles-pen', label: t('proj.newChat'), run: () => acts.startChat(p.cwd, '') },
  { id: 'pin', icon: 'pin', label: t(p.pinned ? 'pp.unpin' : 'pp.pin'), run: () => patch(p, { pinned: !p.pinned }) },
  { id: 'edit', icon: 'pencil', label: t('proj.edit'), run: () => editDialog(p) },
  'sep',
  ...(window.__TAURI__?.opener?.revealItemInDir ? [{ id: 'reveal', icon: 'external', label: t('pp.reveal'), run: () => window.__TAURI__.opener.revealItemInDir(p.cwd).catch(fail) }] : []),
  { id: 'copy', icon: 'copy', label: t('pp.copyPath'), run: () => writeClipboard(p.cwd) },
  'sep',
  { id: 'remove', icon: 'trash', label: t('proj.remove'), danger: true, run: () => removeProject(p) },
];

/** The system's folder dialog; a browser has none, so there it asks for the path. */
const chooseFolder = (cur) => (transport.pickFolder
  ? transport.pickFolder().catch(() => null)
  : promptDialog({ title: t('pp.folder'), body: t('folder.browserHint'), value: cur, placeholder: t('folder.placeholder'), confirm: t('folder.apply') }));

/**
 * A project's name, what it is, its folder and (once it exists) its
 * instructions. null: a new one, in `cwd` if that is known.
 */
function editDialog(p, { focus = '', cwd = '' } = {}) {
  const recent = p || cwd ? [] : recentFolders(4);
  const { layer } = formModal(
    html`${formHead(p ? t('proj.editTitle') : t('pp.createTitle'))}
      <div class="pv-form-body ag-v2-scroll">
        ${field(t('proj.name'), html`<input class="pv-input" name="name" value="${p?.name || basename(cwd)}" maxlength="60" placeholder="${t(p ? 'pp.nameAuto' : 'pp.namePh')}" autocomplete="off" spellcheck="false" />`)}
        ${field(html`${t('pp.about')}<em class="pp-opt">${t('proj.optional')}</em>`, html`<textarea class="pv-input pv-textarea pp-about-box" name="description" rows="2" maxlength="200" placeholder="${t('pp.aboutPh')}">${p?.description || ''}</textarea>`)}
        ${field(t('pp.folder'), html`<input type="hidden" name="cwd" /><button type="button" class="pv-input pp-folder" data-pick></button>
          ${recent.length ? html`<span class="pp-recents" role="group" aria-label="${t('pp.recentTitle')}">${recent.map((r) => html`<button type="button" class="pp-recent-chip" data-recent="${r.path}" title="${r.path}">${icon('history', 12)}<span>${basename(r.path) || r.path}</span></button>`)}</span>` : ''}`, p ? '' : t('pp.folderHint'))}
        ${p ? field(html`${t('proj.instructions')}<em class="pp-opt">${t('proj.optional')}</em>`, html`<textarea class="pv-input pv-textarea pp-instr-box" name="instructions" rows="6" placeholder="${t('proj.instructionsPh')}">${p.instructions || ''}</textarea>`, t('proj.instructionsHint')) : ''}
        <div class="pr-mcp-formerr" role="alert" hidden></div>
      </div>
      <div class="pv-form-foot"><span class="pv-grow"></span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink">${p ? t('proj.save') : t('pp.create')}</button></div>`,
    {
      testid: 'project-form',
      onSubmit: async (form) => {
        const cwd = form.cwd.value.trim();
        const name = form.name.value.trim() || basename(cwd);
        const description = form.description.value.trim();
        if (!cwd) {
          pick.focus();
          return t('pp.needFolder');
        }
        const clash = (state.projects || []).find((x) => x.id !== p?.id && projectFor(cwd)?.id === x.id);
        if (clash) return t('pp.exists', { name: clash.name });
        try {
          const saved = await save({ ...(p || { id: '' }), name, description, cwd, instructions: form.instructions ? form.instructions.value.trim() : '' });
          if (!p) openPage(saved.id);
          return '';
        } catch (e) {
          const m = String(e?.message || e);
          return m.startsWith('folder does not exist') ? t('pp.noFolder', { path: cwd }) : m;
        }
      },
    },
  );
  const form = layer.querySelector('form');
  // Enter after the name of a new project goes on to the rest of it.
  form.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.target !== form.elements.name || form.cwd.value.trim()) return;
    e.preventDefault();
    form.description.focus();
  });
  saveOnEnter(form, form.querySelector('[type=submit]'));
  // The folder is chosen, never typed: the field is one button that shows it.
  const pick = layer.querySelector('[data-pick]');
  const folder = (path) => {
    form.cwd.value = path;
    pick.title = path;
    setHtml(pick, path
      ? html`${icon('folder', 14)}<span class="pp-folder-name">${basename(path) || path}</span><span class="pp-path">${place(path)}</span><span class="pp-folder-act">${t('pp.change')}</span>`
      : html`${icon('folder-plus', 14)}<span class="pp-folder-ph">${t('pp.pick')}</span>`);
    for (const b of layer.querySelectorAll('[data-recent]')) b.setAttribute('aria-pressed', String(b.dataset.recent === path));
  };
  layer.querySelector('.pp-recents')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-recent]');
    if (b) chosen(b.dataset.recent);
  });
  const chosen = (path) => {
    if (!path) return;
    folder(path);
    layer.querySelector('.pr-mcp-formerr').hidden = true;
    form.querySelector('[type=submit]').focus();
  };
  folder(p?.cwd || cwd);
  pick.addEventListener('click', async () => chosen(await chooseFolder(form.cwd.value)));
  focusOnOpen(layer, () => {
    const el = form.elements[focus || 'name'];
    el.focus();
    if (el.name === 'name') el.select();
  });
}

async function toggleHost(p, host) {
  const cur = new Set(p.ssh_hosts || []);
  if (!cur.delete(host)) cur.add(host);
  await patch(p, { ssh_hosts: [...cur] });
}

// ── Events ───────────────────────────────────────────────────────────────────

async function onClick(e) {
  const a = e.target.closest('[data-pp]');
  if (!a) return;
  const p = a.dataset.pid ? byId(a.dataset.pid) : null;
  switch (a.dataset.pp) {
    case 'add':
      newProject();
      break;
    case 'sort':
      openMenuAt(a, ['recent', 'name'].map((v) => ({
        id: v,
        icon: v === 'name' ? 'list' : 'history',
        label: t(v === 'name' ? 'pp.sortName' : 'pp.sortRecent'),
        checked: sort === v,
        run: () => {
          sort = v;
          lsSet('projSort', v);
          render();
        },
      })), { focus: e.detail === 0 });
      break;
    case 'menu':
      if (p) openMenuAt(a, projectMenu(p), { focus: e.detail === 0 });
      break;
    case 'open':
      showProjects({ mode: 'detail', pid: a.dataset.pid });
      break;
    case 'back':
      showProjects();
      break;
    case 'use':
      newProject(a.dataset.path);
      break;
    case 'clear':
      query = '';
      render();
      $('[data-pp-q]', root)?.focus();
      break;
    case 'pin':
      if (p) patch(p, { pinned: !p.pinned });
      break;
    case 'edit-instr':
      if (p) editDialog(p, { focus: 'instructions' });
      break;
    case 'chat':
      if (p) acts.startChat(p.cwd, '');
      break;
    case 'thread':
      acts.openThread(a.dataset.id);
      break;
    case 'all-chats':
      allChats = !allChats;
      render();
      break;
    case 'host':
      if (p) toggleHost(p, a.dataset.host);
      break;
    case 'manage-hosts':
      emit('open-settings', 'hosts');
      break;
    default:
  }
}

/** A right click on a project's row: its own menu. */
function onContext(e) {
  const row = e.target.closest('.pp-card[data-pid]');
  const p = row && byId(row.dataset.pid);
  if (!p) return;
  e.preventDefault();
  e.stopPropagation();
  openMenuAt(row.querySelector('[data-pp="menu"]'), projectMenu(p));
}

function onInput(e) {
  const el = e.target;
  if (el.matches('[data-pp-q]')) {
    query = el.value;
    render();
  }
}

function onKey(e) {
  if (e.isComposing || e.keyCode === 229) return;
  const el = e.target;
  if (el.matches?.('[data-pp-q]') && e.key === 'Escape' && query) {
    e.preventDefault();
    query = '';
    render();
  }
}
