// Projects page (Claude Desktop style): one place to browse every project,
// open one (its chats, instructions and folder side by side, with a box to
// start a new chat in it), and create or edit a project inline — no modal.
//
// Pages: list → detail(pid) → edit(pid); list → create. With no projects yet
// the list page *is* the create form.

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, morph, $, basename, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { sendKeyHtml } from './composer-parts.js';
import { t, onLang, getLang } from './i18n.js';
import { loadProjects, chatsOf, shortPath, recentFolders, removeProject, projectFor } from './projects.js';
import { hostState, loadHosts, toneOf } from './hosts.js';

let root;
let acts;
let page = { mode: 'list', pid: null };
let query = '';
let sort = lsGet('projSort', 'recent'); // 'recent' | 'name'
let menuFor = null;
let form = null; // { id, cwd, name, instructions, created_at, nameTouched, typing, error, busy }

const norm = (p) => String(p || '').replace(/[\\/]+$/, '');
const byId = (id) => (state.projects || []).find((p) => p.id === id) || null;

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

/** Last activity of a project: newest chat, else when it was created. */
function lastActive(p) {
  let best = p.created_at || '';
  for (const th of chatsOf(p)) {
    const at = th.updated_at || th.created_at || '';
    if (at > best) best = at;
  }
  return best;
}

export function initProjectsView(el, actions) {
  root = el;
  acts = actions;
  root.addEventListener('click', onClick);
  root.addEventListener('input', onInput);
  root.addEventListener('keydown', onKey);
  root.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.matches('[data-pp-start]')) startFromBox($('.pp-start-input', e.target));
    else submitForm();
  });
  document.addEventListener('pointerdown', (e) => {
    if (menuFor && !e.target.closest('.pp-menu, [data-pp="menu"]')) {
      menuFor = null;
      render();
    }
  });
  const rerender = () => state.view === 'projects' && !form && render();
  on('projects', rerender);
  on('threads', rerender);
  on('running', rerender);
  on('hosts', rerender);
  onLang(() => state.view === 'projects' && render());
}

/** Shows a page: {mode:'list'} | {mode:'create', cwd?} | {mode:'detail'|'edit', pid}. */
export function showProjects(next = { mode: 'list' }) {
  menuFor = null;
  page = { mode: next.mode || 'list', pid: next.pid || null };
  form = null;
  if (page.mode === 'create') form = blankForm(next.cwd || '');
  if (page.mode === 'edit') {
    const p = byId(page.pid);
    if (!p) page = { mode: 'list', pid: null };
    else form = { ...p, nameTouched: true, typing: false, error: '', busy: false };
  }
  if ((page.mode === 'detail' || page.mode === 'edit') && !byId(page.pid)) page = { mode: 'list', pid: null };
  render();
  if (page.mode === 'detail') $('.pp-start-input', root)?.focus();
  else if (form) (form.cwd ? $('[name="name"]', root) : $('.pp-pick', root))?.focus();
}

export function projectsTitle() {
  if ((page.mode === 'detail' || page.mode === 'edit') && byId(page.pid)) return byId(page.pid).name;
  if (page.mode === 'create' || !(state.projects || []).length) return t('pp.createTitle');
  return t('proj.section');
}

function blankForm(cwd) {
  return { id: '', cwd, name: cwd ? basename(cwd) : '', instructions: '', created_at: '', nameTouched: false, typing: false, error: '', busy: false };
}

// ── rendering ────────────────────────────────────────────────────────────────

function render() {
  if (!root) return;
  const projects = state.projects || [];
  let body;
  if (page.mode === 'detail') body = detailHtml(byId(page.pid));
  else if (page.mode === 'edit' || page.mode === 'create') body = formHtml();
  else if (!projects.length) {
    form = form || blankForm('');
    body = formHtml({ first: true });
  } else body = listHtml(projects);
  morph(root, html`<div class="pp-scroll ag-v2-scroll"><div class="pp-page" data-mode="${page.mode}">${body}</div></div>`);
  emit('projects-title');
}

function listHtml(projects) {
  const q = query.trim().toLowerCase();
  const rows = projects
    .filter((p) => !q || `${p.name} ${p.cwd} ${p.instructions || ''}`.toLowerCase().includes(q))
    .map((p) => ({ p, at: lastActive(p), chats: chatsOf(p) }))
    .sort((a, b) => (sort === 'name' ? a.p.name.localeCompare(b.p.name, getLang()) : b.at.localeCompare(a.at)));
  return html`
    <header class="pp-head">
      <h1 class="pp-title">${t('proj.section')}</h1>
      <button type="button" class="pp-ink" data-pp="new">${icon('plus', 14)}<span>${t('pp.new')}</span></button>
    </header>
    <div class="pp-tools">
      <label class="pp-search">
        ${icon('search', 14)}
        <input type="text" data-pp-q value="${query}" placeholder="${t('pp.search')}" spellcheck="false" autocomplete="off" />
      </label>
      <div class="pp-seg" role="tablist" aria-label="${t('pp.sort')}">
        <button type="button" role="tab" data-pp="sort" data-v="recent" aria-selected="${sort === 'recent'}">${t('pp.sortRecent')}</button>
        <button type="button" role="tab" data-pp="sort" data-v="name" aria-selected="${sort === 'name'}">${t('pp.sortName')}</button>
      </div>
    </div>
    ${rows.length
      ? html`<div class="pp-grid">${rows.map(cardHtml)}</div>`
      : html`<div class="pp-none">${t('pp.noMatch', { q: query.trim() })}</div>`}`;
}

function cardHtml({ p, at, chats }) {
  const running = chats.some((th) => state.views.get(th.id)?.running);
  const instr = (p.instructions || '').trim();
  return html`<article class="pp-card" data-key="pc-${p.id}" data-menu="${menuFor === p.id}">
    <button type="button" class="pp-card-hit" data-pp="open" data-pid="${p.id}" aria-label="${p.name}"></button>
    <div class="pp-card-top">
      <span class="pp-card-ico">${icon('folder', 15)}</span>
      <h3 class="pp-card-name">${p.name}</h3>
      ${running ? html`<span class="pp-live" title="${t('pp.running')}"></span>` : ''}
      <button type="button" class="pp-card-more" data-pp="menu" data-pid="${p.id}" aria-label="${t('proj.more')}" aria-expanded="${menuFor === p.id}">${icon('more', 14)}</button>
    </div>
    <p class="pp-card-desc" data-empty="${!instr}">${instr || t('pp.noInstr')}</p>
    <div class="pp-card-foot">
      <span class="pp-card-path" title="${p.cwd}">${shortPath(p.cwd)}/${basename(p.cwd)}</span>
      <span class="pp-card-meta">${t('pp.chats', { n: chats.length })}${at ? html` · ${ago(at)}` : ''}</span>
    </div>
    ${menuFor === p.id ? menuHtml(p) : ''}
  </article>`;
}

function menuHtml(p) {
  return html`<div class="pp-menu" role="menu">
    <button type="button" role="menuitem" data-pp="chat" data-pid="${p.id}">${icon('edit', 13)}<span>${t('proj.newChat')}</span></button>
    <button type="button" role="menuitem" data-pp="edit" data-pid="${p.id}">${icon('pencil', 13)}<span>${t('proj.edit')}</span></button>
    <div class="pp-menu-sep"></div>
    <button type="button" role="menuitem" class="is-danger" data-pp="remove" data-pid="${p.id}">${icon('trash', 13)}<span>${t('proj.remove')}</span></button>
  </div>`;
}

function detailHtml(p) {
  if (!p) return '';
  const chats = chatsOf(p).sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  const instr = (p.instructions || '').trim();
  const last = lastActive(p);
  return html`
    <button type="button" class="pp-back" data-pp="back">${icon('arrow-left', 14)}<span>${t('pp.all')}</span></button>
    <header class="pp-dhead" data-menu="${menuFor === p.id}">
      <span class="pp-dhead-ico">${icon('folder', 18)}</span>
      <div class="pp-dhead-text">
        <h1 class="pp-title">${p.name}</h1>
        <span class="pp-dhead-path" title="${p.cwd}">${p.cwd}</span>
      </div>
      <button type="button" class="pp-ghost" data-pp="edit" data-pid="${p.id}">${icon('pencil', 13)}<span>${t('pp.editShort')}</span></button>
      <button type="button" class="pp-ghost is-icon" data-pp="menu" data-pid="${p.id}" aria-label="${t('proj.more')}">${icon('more', 14)}</button>
      ${menuFor === p.id ? menuHtml(p) : ''}
    </header>
    <div class="pp-detail">
      <div class="pp-main">
        <form class="pp-start pr-composer" data-pp-start data-pid="${p.id}">
          <textarea class="pp-start-input pr-composer__input pr-selectable" rows="1" placeholder="${t('pp.startPh', { name: p.name })}" spellcheck="false"></textarea>
          <div class="pp-start-foot pr-composer__bar">
            <span class="pp-start-hint pr-composer__hint">${icon('folder', 12)}<span>${basename(p.cwd)}</span>${instr ? html`<span class="pp-dot">·</span><span>${t('pp.withInstr')}</span>` : ''}</span>
            ${sendKeyHtml({ type: 'submit', hook: 'data-pp-send', testid: 'project-start', label: t('pp.start'), title: `${t('pp.start')} · Enter` })}
          </div>
        </form>
        <section class="pp-chats">
          <h2 class="pp-h2">${t('proj.chats')}<span class="pp-count">${chats.length || ''}</span></h2>
          ${chats.length
            ? html`<div class="pp-chat-list">${chats.map((th) => {
                const running = !!state.views.get(th.id)?.running;
                return html`<button type="button" class="pp-chat" data-pp="thread" data-id="${th.id}" data-key="pt-${th.id}">
                  <span class="pp-chat-title">${th.title || t('sidebar.untitled')}</span>
                  ${running ? html`<span class="pp-live"></span>` : ''}
                  <span class="pp-chat-at">${ago(th.updated_at || th.created_at)}</span>
                </button>`;
              })}</div>`
            : html`<div class="pp-chats-empty">${t('pp.noChats')}</div>`}
        </section>
      </div>
      <aside class="pp-side">
        <section class="pp-box">
          <div class="pp-box-head"><h2 class="pp-h2">${t('proj.instructions')}</h2><button type="button" class="pp-link" data-pp="edit" data-pid="${p.id}">${instr ? t('pp.editShort') : t('pp.add')}</button></div>
          ${instr ? html`<p class="pp-instr pr-selectable">${instr}</p>` : html`<p class="pp-muted">${t('pp.instrEmpty')}</p>`}
        </section>
        ${hostsBoxHtml(p)}
        <section class="pp-box">
          <div class="pp-box-head"><h2 class="pp-h2">${t('proj.folder')}</h2></div>
          <div class="pp-folder"><span class="pp-folder-ico">${icon('folder', 14)}</span><span class="pp-folder-text"><b>${basename(p.cwd)}</b><small class="pr-selectable">${p.cwd}</small></span></div>
          <p class="pp-muted">${t('pp.agentsHint')}</p>
        </section>
        <section class="pp-box pp-facts">
          <div><span>${t('pp.factChats')}</span><b>${chats.length}</b></div>
          ${last ? html`<div><span>${t('pp.factLast')}</span><b>${ago(last)}</b></div>` : ''}
          ${p.created_at ? html`<div><span>${t('pp.factCreated')}</span><b>${new Date(p.created_at).toLocaleDateString(getLang(), { year: 'numeric', month: 'short', day: 'numeric' })}</b></div>` : ''}
        </section>
      </aside>
    </div>`;
}

/** Hosts new conversations in this project attach (ticked here, saved at once). */
function hostsBoxHtml(p) {
  const list = hostState.list;
  if (list == null) loadHosts();
  const on = new Set(p.ssh_hosts || []);
  return html`<section class="pp-box pp-hosts" data-testid="project-hosts">
    <div class="pp-box-head"><h2 class="pp-h2">${t('pp.hosts')}</h2><button type="button" class="pp-link" data-pp="manage-hosts">${t('pp.manageHosts')}</button></div>
    ${list && list.length
      ? html`<div class="pp-host-list">${list.map(
          (h) => html`<button type="button" class="pp-host" role="checkbox" aria-checked="${on.has(h.id)}" data-pp="host" data-pid="${p.id}" data-host="${h.id}">
            <span class="pp-host-check">${on.has(h.id) ? icon('check', 11) : ''}</span>
            <span class="pp-host-text"><b>${h.label}</b><small class="pr-mono">${h.target}</small></span>
            <span class="pr-mcp-dot" data-tone="${toneOf(h.id)}" aria-hidden="true"></span>
          </button>`,
        )}</div>
        <p class="pp-muted">${t('pp.hostsHint')}</p>`
      : html`<p class="pp-muted">${list ? t('pp.hostsNone') : t('wb.loading')}</p>`}
  </section>`;
}

async function toggleProjectHost(p, host) {
  const cur = new Set(p.ssh_hosts || []);
  if (cur.has(host)) cur.delete(host);
  else cur.add(host);
  const next = { ...p, ssh_hosts: [...cur] };
  try {
    await transport.call('save_project', { project: next });
    await loadProjects();
  } catch (err) {
    emit('toast', { level: 'error', text: t('err.generic', { e: err?.message || err }) });
  }
}

function folderBlock() {
  const f = form;
  if (f.typing) {
    return html`<div class="pp-pathrow">
      <input class="pp-input pr-mono" name="cwd" type="text" value="${f.cwd}" placeholder="${t('folder.placeholder')}" spellcheck="false" autocomplete="off" />
      <button type="button" class="pp-ghost" data-pp="path-done">${t('pp.ok')}</button>
    </div>`;
  }
  if (f.cwd) {
    return html`<div class="pp-chosen">
      <span class="pp-chosen-ico">${icon('folder', 16)}</span>
      <span class="pp-chosen-text"><b>${basename(f.cwd) || f.cwd}</b><small>${f.cwd}</small></span>
      <button type="button" class="pp-ghost" data-pp="pick">${t('pp.change')}</button>
    </div>`;
  }
  const recent = recentFolders(4);
  return html`
    <button type="button" class="pp-pick" data-pp="pick">
      <span class="pp-pick-ico">${icon('folder-plus', 18)}</span>
      <span class="pp-pick-text"><b>${t('pp.pick')}</b><small>${t('pp.pickSub')}</small></span>
    </button>
    <div class="pp-pick-alt">
      ${recent.length
        ? html`<span class="pp-pick-label">${t('pp.recent')}</span>${recent.map((r) => html`<button type="button" class="pp-chip" data-pp="use" data-path="${r.path}" title="${r.path}">${icon('history', 12)}<span>${basename(r.path) || r.path}</span></button>`)}<span class="pp-pick-sep"></span>`
        : ''}
      <button type="button" class="pp-link" data-pp="type-path">${t('pp.typePath')}</button>
    </div>`;
}

function formHtml({ first = false } = {}) {
  const f = form;
  const editing = !!f.id;
  return html`
    ${first ? '' : html`<button type="button" class="pp-back" data-pp="${editing ? 'back-detail' : 'back'}" data-pid="${f.id}">${icon('arrow-left', 14)}<span>${editing ? f.name : t('pp.all')}</span></button>`}
    <form class="pp-form" novalidate>
      <header class="pp-form-head">
        <h1 class="pp-title">${editing ? t('proj.editTitle') : first ? t('pp.firstTitle') : t('pp.createTitle')}</h1>
        <p class="pp-sub">${t('pp.what')}</p>
      </header>
      <div class="pp-field">
        <span class="pp-label">${t('pp.qFolder')}</span>
        ${folderBlock()}
      </div>
      <label class="pp-field">
        <span class="pp-label">${t('pp.qName')}</span>
        <input class="pp-input" name="name" type="text" value="${f.name}" maxlength="60" placeholder="${t('pp.namePh')}" spellcheck="false" autocomplete="off" />
      </label>
      <label class="pp-field">
        <span class="pp-label">${t('pp.qInstr')} <em>${t('proj.optional')}</em></span>
        <textarea class="pp-input pp-area" name="instructions" rows="5" placeholder="${t('proj.instructionsPh')}">${f.instructions}</textarea>
        <span class="pp-hint">${t('proj.instructionsHint')}</span>
      </label>
      ${f.error ? html`<div class="pp-error">${icon('info', 13)}<span>${f.error}</span></div>` : ''}
      <div class="pp-form-foot">
        ${first ? '' : html`<button type="button" class="pp-ghost" data-pp="${editing ? 'back-detail' : 'back'}" data-pid="${f.id}">${t('common.cancel')}</button>`}
        <button type="submit" class="pp-ink" ${f.busy ? 'disabled' : ''}>${editing ? t('proj.save') : t('pp.create')}</button>
      </div>
    </form>`;
}

// ── behaviour ────────────────────────────────────────────────────────────────

/** Copies typed values into `form` before a re-render replaces the inputs. */
function captureForm() {
  if (!form) return;
  const get = (n) => root.querySelector(`[name="${n}"]`);
  if (get('name')) form.name = get('name').value;
  if (get('instructions')) form.instructions = get('instructions').value;
  if (get('cwd')) form.cwd = get('cwd').value.trim();
}

function setCwd(path) {
  captureForm();
  form.cwd = path;
  form.typing = false;
  form.error = '';
  if (!form.nameTouched || !form.name.trim()) form.name = basename(path) || '';
  render();
  const n = $('[name="name"]', root);
  n?.focus();
  n?.select();
}

async function pickFolder() {
  let p = null;
  if (transport.pickFolder) p = await transport.pickFolder().catch(() => null);
  else {
    captureForm();
    form.typing = true;
    render();
    $('[name="cwd"]', root)?.focus();
    return;
  }
  if (p) setCwd(p);
}

async function submitForm() {
  if (!form || form.busy) return;
  captureForm();
  // Default hosts are set on the project page, not in this form: keep them.
  const next = { id: form.id, name: form.name.trim(), cwd: form.cwd.trim(), instructions: form.instructions.trim(), created_at: form.created_at || '', ssh_hosts: byId(form.id)?.ssh_hosts || [] };
  if (!next.cwd || !next.name) {
    form.error = t('proj.required');
    render();
    requestAnimationFrame(() => (next.cwd ? $('[name="name"]', root) : $('.pp-pick, [name="cwd"]', root))?.focus());
    return;
  }
  const clash = (state.projects || []).find((p) => p.id !== next.id && norm(p.cwd) === norm(next.cwd));
  if (clash) {
    form.error = t('pp.exists', { name: clash.name });
    render();
    return;
  }
  form.busy = true;
  render();
  try {
    const saved = await transport.call('save_project', { project: next });
    await loadProjects();
    form = null;
    showProjects({ mode: 'detail', pid: saved?.id || projectFor(next.cwd)?.id });
  } catch (err) {
    form.busy = false;
    form.error = err.message || String(err);
    render();
  }
}

async function onClick(e) {
  const a = e.target.closest('[data-pp]');
  if (!a) return;
  const pid = a.dataset.pid;
  const p = pid ? byId(pid) : null;
  switch (a.dataset.pp) {
    case 'new':
      showProjects({ mode: 'create' });
      break;
    case 'open':
      showProjects({ mode: 'detail', pid });
      break;
    case 'back':
      showProjects({ mode: 'list' });
      break;
    case 'back-detail':
      showProjects(byId(pid) ? { mode: 'detail', pid } : { mode: 'list' });
      break;
    case 'edit':
      showProjects({ mode: 'edit', pid });
      break;
    case 'menu':
      e.stopPropagation();
      menuFor = menuFor === pid ? null : pid;
      render();
      break;
    case 'remove':
      menuFor = null;
      render();
      if (p && (await removeProject(p)) && page.pid === pid) showProjects({ mode: 'list' });
      break;
    case 'chat':
      menuFor = null;
      if (p) acts.startChat(p.cwd, '');
      break;
    case 'thread':
      acts.openThread(a.dataset.id);
      break;
    case 'host':
      if (p) toggleProjectHost(p, a.dataset.host);
      break;
    case 'manage-hosts':
      emit('open-settings', 'hosts');
      break;
    case 'sort':
      sort = a.dataset.v;
      lsSet('projSort', sort);
      render();
      break;
    case 'pick':
      pickFolder();
      break;
    case 'use':
      setCwd(a.dataset.path);
      break;
    case 'type-path':
      captureForm();
      form.typing = true;
      render();
      $('[name="cwd"]', root)?.focus();
      break;
    case 'path-done': {
      const v = $('[name="cwd"]', root)?.value.trim() || '';
      if (v) setCwd(v);
      else {
        captureForm();
        form.typing = false;
        render();
      }
      break;
    }
    default:
  }
}

function onInput(e) {
  const el = e.target;
  if (el.matches('[data-pp-q]')) {
    query = el.value;
    const pos = el.selectionStart;
    render();
    const q = $('[data-pp-q]', root);
    q?.focus();
    q?.setSelectionRange(pos, pos);
    return;
  }
  if (!form) return;
  if (el.name === 'name') form.nameTouched = !!el.value.trim();
  if (el.name === 'cwd' && !form.nameTouched) {
    const n = $('[name="name"]', root);
    if (n) n.value = basename(el.value.trim()) || '';
  }
  if (el.classList.contains('pp-start-input')) {
    // Grows to the composer's own limit (composer-box.css), as every box does.
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, parseFloat(getComputedStyle(el).maxHeight) || 380)}px`;
  }
}

function onKey(e) {
  if (e.isComposing || e.keyCode === 229) return;
  const el = e.target;
  if (el.classList?.contains('pp-start-input') && e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    startFromBox(el);
    return;
  }
  if (el.name === 'cwd' && e.key === 'Enter') {
    e.preventDefault();
    const v = el.value.trim();
    if (v) setCwd(v);
    return;
  }
  if (e.key === 'Escape') {
    if (menuFor) {
      menuFor = null;
      render();
    } else if (page.mode === 'edit') showProjects({ mode: 'detail', pid: page.pid });
    else if (page.mode === 'create' && (state.projects || []).length) showProjects({ mode: 'list' });
  }
}

function startFromBox(ta) {
  const p = byId(page.pid);
  if (!p) return;
  acts.startChat(p.cwd, ta.value.trim());
}
