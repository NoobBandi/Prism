// Groups page: the teams a conversation can be handed to. A group is a lead
// and up to eleven members, each on its own model with its own persona;
// writers change files, reviewers and advisors only look, image members draw.
// Pages: list → create (step 1: a name and where to start from) → detail(id)
// (step 2 the first time: set up the members, each in its own dialog; then
// start group conversations) → edit(id) (name, approvals, limits).
// With no groups yet the page is the create form.
// Same building blocks as the Projects page (pp-* styles in projects.css).

import { state, emit, on, getView } from './state.js';
import { transport } from './transport.js';
import { html, morph, $, basename } from './util.js';
import { icon } from './icons.js';
import { t, onLang, getLang } from './i18n.js';
import { faceHtml, facesHtml, clusterHtml, COLORS, memberColor, initial } from './faces.js';
import { confirmDialog } from './dialogs.js';
import { enabledOf, providerLabel } from './providers/core.js';
import { modelLabel } from './picker.js';
import { folderLabel, projectFor, recentFolders, shortPath, isScratch } from './projects.js';
import { roomConvHtml, fillRoom } from './group-room.js';
import { syncMirror, updateMenu, closeMenu, menuKey, callable } from './group-mention.js';
import { bindQuestions } from './groups.js';
import { syncApproval } from './approval.js';

let root;
let acts;
let page = { mode: 'list', id: null };
let form = null; // { group, error, busy, from }
let imageModels = null;
let folderOpen = false; // the work-folder menu on a group's page
let historyOpen = false; // the conversations menu in a room's header
let tick = 0; // a second's timer while the room's conversation runs
let rafPending = false;
const drafts = {}; // what is typed in each room's box, kept across renders

// The conversation each room shows: a thread id, or 'new' for a fresh one;
// none picked = the group's latest.
const convPick = (() => {
  try {
    return JSON.parse(localStorage.getItem('prism.groupConv') || '{}') || {};
  } catch {
    return {};
  }
})();
const saveConvPick = () => localStorage.setItem('prism.groupConv', JSON.stringify(convPick));

const byId = (id) => (state.groups || []).find((g) => g.id === id) || null;
const POLICIES = ['always_ask', 'dangerous_only', 'full_auto'];

export async function loadGroups() {
  try {
    state.groups = (await transport.call('list_groups')) || [];
  } catch {
    state.groups = [];
  }
  emit('groups');
}

export function initGroupsView(el, actions) {
  root = el;
  acts = actions;
  bindQuestions(root);
  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  root.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.matches('[data-gp-start]')) start(e.target);
    else save();
  });
  // The composer grows with what you type, up to its max height.
  root.addEventListener('input', (e) => {
    const ta = e.target.closest('.gp-composer .pp-start-input');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
    const g = byId(ta.closest('form')?.dataset.id);
    if (g) drafts[g.id] = ta.value;
    syncMirror(ta, g);
    updateMenu(ta, g);
  });
  // The @ menu follows the caret; the highlight layer follows the scroll.
  root.addEventListener('keyup', (e) => {
    const ta = e.target.closest('.gp-composer .pp-start-input');
    if (ta && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End')) updateMenu(ta, byId(ta.closest('form')?.dataset.id));
  });
  root.addEventListener('scroll', (e) => {
    if (e.target.matches?.('.gp-composer .pp-start-input')) syncMirror(e.target, byId(e.target.closest('form')?.dataset.id));
  }, true);
  root.addEventListener('focusout', (e) => {
    if (e.target.matches?.('.gp-composer .pp-start-input')) closeMenu();
  });
  root.addEventListener('keydown', (e) => {
    if (e.target.closest('.gp-composer .pp-start-input') && !e.isComposing && e.keyCode !== 229 && menuKey(e)) return;
    const ta = e.target.closest('.pp-start-input');
    if (ta && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      start(ta.closest('form'));
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (historyOpen && !e.target.closest('.gp-hm, [data-gp="history"]')) {
      historyOpen = false;
      render();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (folderOpen && !e.target.closest('.gp-fm, [data-gp="folder"]')) {
      folderOpen = false;
      render();
    }
  });
  root.addEventListener('keydown', (e) => {
    if (historyOpen && e.key === 'Escape') {
      e.stopPropagation();
      historyOpen = false;
      render();
      $('[data-gp="history"]', root)?.focus();
      return;
    }
    if (folderOpen && e.key === 'Escape') {
      e.stopPropagation();
      folderOpen = false;
      render();
      $('[data-gp="folder"]', root)?.focus();
    }
  });
  const rerender = () => state.view === 'groups' && !form && render();
  on('groups', rerender);
  on('cwd', rerender);
  on('projects', rerender);
  on('threads', rerender);
  on('turn-complete', rerender);
  on('group', (id) => state.view === 'groups' && !form && (id === state.activeId ? schedule() : render()));
  // The room's conversation streams in like a chat (one paint per frame).
  on('blocks', (id) => state.view === 'groups' && !form && id === state.activeId && schedule());
  on('running', (id) => state.view === 'groups' && !form && schedule());
  on('config', rerender);
  on('models', () => state.view === 'groups' && render());
  onLang(() => state.view === 'groups' && render());
}

/** Shows a page: {mode:'list'} | {mode:'create'} | {mode:'detail'|'edit', id, fresh?}. */
export async function showGroups(next = { mode: 'list' }) {
  page = { mode: next.mode || 'list', id: next.id || null, fresh: !!next.fresh };
  form = null;
  historyOpen = false;
  if (next.conv && next.id) {
    convPick[next.id] = next.conv;
    saveConvPick();
  }
  if (!state.groups?.length) await loadGroups();
  if (!imageModels) {
    imageModels = [];
    transport.call('image_models').then((r) => {
      imageModels = r || [];
      if (state.view === 'groups') render();
    }).catch(() => {});
  }
  if ((page.mode === 'detail' || page.mode === 'edit') && !byId(page.id)) page = { mode: 'list', id: null };
  // Like a messenger: back to the group you had open (else the first one).
  if (page.mode === 'list' && state.groups.length) {
    const last = byId(localStorage.getItem('prism.groupLast')) || state.groups[0];
    page = { mode: 'detail', id: last.id, fresh: false };
  }
  if (page.mode === 'detail') localStorage.setItem('prism.groupLast', page.id);
  if (page.mode === 'create' || (page.mode === 'list' && !state.groups.length)) form = { group: blank(), error: '', busy: false, from: 'team' };
  if (page.mode === 'edit') form = { group: structuredClone(byId(page.id)), error: '', busy: false };
  render();
  if (form && !form.group.id) $('[name="name"]', root)?.focus();
  else if (page.mode === 'detail' && !page.fresh) $('.pp-start-input', root)?.focus();
}

export function groupsTitle() {
  if ((page.mode === 'detail' || page.mode === 'edit') && byId(page.id)) return byId(page.id).name;
  if (form && !form.group.id) return t('grp.createTitle');
  return t('grp.section');
}

// ── models ──────────────────────────────────────────────────────────────────

/** Chat models to pick from: [provider, model, label], every provider's enabled models. */
function chatModels() {
  const out = [];
  for (const [pid, p] of Object.entries(state.config?.providers || {})) {
    let ids = enabledOf(p);
    if (!ids.length) ids = (state.models.get(pid)?.models || []).map((m) => m.id);
    for (const id of ids) out.push([pid, id]);
  }
  return out;
}

function firstChat() {
  const d = state.draft;
  if (d?.provider && d?.model) return [d.provider, d.model];
  return chatModels()[0] || ['', ''];
}

/** A member on the first chat model (or the first image model). */
function newMember(name = '', title = '', persona = '', permission = 'writer', kind = 'chat') {
  const [p, m] = firstChat();
  const img = imageModels?.[0];
  return {
    id: '', name, title, persona, provider: kind === 'image' ? img?.provider || p : p, model: kind === 'image' ? img?.id || 'qwen-image-plus' : m,
    kind, permission, can_assign: false, output_dir: null, image_size: null, color: '',
  };
}

/** The starter team, or just a lead. */
function startingMembers(from) {
  const lead = newMember(t('grp.tpl.leadName'), t('grp.tpl.leadTitle'), t('grp.tpl.leadPersona'));
  lead.color = 'violet';
  if (from !== 'team') return [lead];
  const team = [
    lead,
    newMember(t('grp.tpl.devName'), t('grp.tpl.devTitle'), t('grp.tpl.devPersona')),
    newMember(t('grp.tpl.revName'), t('grp.tpl.revTitle'), t('grp.tpl.revPersona'), 'reviewer'),
    newMember(t('grp.tpl.artName'), t('grp.tpl.artTitle'), t('grp.tpl.artPersona'), 'writer', 'image'),
  ];
  ['violet', 'blue', 'teal', 'rose'].forEach((c, k) => (team[k].color = c));
  return team;
}

function blank() {
  return {
    id: '', name: '', description: '', members: [], lead: '', approval_policy: 'dangerous_only', reply: 'auto',
    budgets: { max_assignments: 500, max_steps: 5000, max_cost_usd: 5, max_minutes: 1440 }, created_at: '', updated_at: '',
  };
}

/** What a member is, for lists: its position, else what it can do. */
const kindLabel = (m) => m.title || (m.kind === 'image' ? t('grp.kind.image') : m.permission === 'writer' ? t('grp.canEdit') : t('grp.readOnly'));

// ── work folder ─────────────────────────────────────────────────────────────

/** Where a group's next conversation runs: {path} ('' = a scratch folder). A
 *  group without its own folder follows the folder the app has open. */
export function groupFolder(g) {
  if (typeof g?.folder === 'string') return { path: g.folder, own: true };
  return { path: state.noFolder ? '' : state.cwd || '', own: false };
}

function folderChipHtml(g) {
  const { path } = groupFolder(g);
  const none = !path || isScratch(path);
  return html`<span class="gp-fwrap">
    <button type="button" class="gp-fchip" data-gp="folder" data-id="${g.id}" aria-haspopup="menu" aria-expanded="${folderOpen}" title="${none ? t('folder.noneSub') : path}" data-testid="group-folder">
      ${icon(none ? 'message' : 'folder', 12)}<span>${none ? t('grp.scratch') : folderLabel(path)}</span>${icon('chevron-down', 11)}
    </button>
    ${folderOpen ? folderMenuHtml(g) : ''}
  </span>`;
}

/** Projects, recent folders, a scratch folder or another folder. */
function folderMenuHtml(g) {
  const { path } = groupFolder(g);
  const cur = path && !isScratch(path) ? path : null;
  const seen = new Set();
  const item = (p, name, sub, ico) => {
    seen.add(p);
    return html`<button type="button" class="pr-fm-item" role="menuitem" data-gp="fm-pick" data-id="${g.id}" data-path="${p}" data-current="${p === cur}" title="${p}">
      <span class="pr-fm-ico">${icon(ico, 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${name}</span><span class="pr-fm-path">${sub}</span></span>
      ${p === cur ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>`;
  };
  const projects = (state.projects || []).map((pr) => item(pr.cwd, pr.name, `${shortPath(pr.cwd)}/${basename(pr.cwd)}`, 'folder'));
  const recent = recentFolders().filter((r) => !seen.has(r.path)).map((r) => item(r.path, basename(r.path) || r.path, shortPath(r.path), 'history'));
  const extra = cur && !seen.has(cur) ? item(cur, basename(cur) || cur, shortPath(cur), 'folder') : '';
  return html`<div class="pr-fm gp-fm" role="menu">
    <button type="button" class="pr-fm-item" role="menuitem" data-gp="fm-none" data-id="${g.id}" data-current="${!cur}">
      <span class="pr-fm-ico">${icon('message', 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${t('grp.scratch')}</span><span class="pr-fm-path">${t('grp.scratchSub')}</span></span>
      ${!cur ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>
    <div class="pr-fm-sep"></div>
    ${extra}
    ${projects.length ? html`<div class="pr-fm-label">${t('folder.projects')}</div>${projects}` : ''}
    ${recent.length ? html`<div class="pr-fm-label">${t('folder.recent')}</div>${recent}` : ''}
    <div class="pr-fm-sep"></div>
    <button type="button" class="pr-fm-item is-action" role="menuitem" data-gp="fm-open" data-id="${g.id}"><span class="pr-fm-ico">${icon('folder-plus', 14)}</span><span class="pr-fm-name">${t('folder.open')}</span></button>
  </div>`;
}

/** Saves the group's own folder ('' = scratch). */
async function setGroupFolder(id, path) {
  const g = byId(id);
  folderOpen = false;
  if (!g) return render();
  const next = structuredClone(g);
  next.folder = path;
  try {
    await saveGroup(next);
  } catch (err) {
    emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
  }
  render();
  $('.pp-start-input', root)?.focus();
}

async function pickOtherFolder(id) {
  folderOpen = false;
  render();
  let path = null;
  if (transport.pickFolder) path = await transport.pickFolder().catch(() => null);
  else {
    const { promptDialog } = await import('./dialogs.js');
    path = await promptDialog({ title: t('folder.title'), body: t('folder.browserHint'), value: groupFolder(byId(id)).path, placeholder: t('folder.placeholder'), confirm: t('folder.apply') });
  }
  if (path) setGroupFolder(id, path);
}

// ── rendering ───────────────────────────────────────────────────────────────

function schedule() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    if (state.view === 'groups' && !form) render();
  });
}

/** The thread the room of `g` shows (null: a fresh conversation). */
function curConvOf(g) {
  const want = convPick[g.id];
  if (want === 'new') return null;
  const convs = convsOf(g);
  if (want && convs.some((c) => c.id === want)) return want;
  return convs[convs.length - 1]?.id || null;
}

/**
 * The room's conversation is the app's active one while the room is shown:
 * approvals, questions, Stop and the title bar's RUNNING then work as in a
 * chat. Loads the thread the first time.
 */
function syncActive(id) {
  if (state.view !== 'groups') return;
  if (state.activeId !== id) {
    state.activeId = id;
    emit('active');
    syncApproval();
  }
  if (!id) return;
  const v = getView(id);
  if (!v.loaded && !v.loading) {
    v.loading = true;
    Promise.resolve(acts.loadThread?.(id)).finally(() => {
      v.loading = false;
      schedule();
    });
  }
}

function render() {
  if (!root) return;
  const groups = state.groups || [];
  const sel = page.mode === 'detail' || page.mode === 'edit' ? byId(page.id) : null;
  const room = !form && sel && page.mode === 'detail' ? sel : null;
  const convId = room ? curConvOf(room) : null;
  syncActive(convId);
  const view = convId ? getView(convId) : null;
  const sc0 = $('.gp-feed', root);
  const stick = !sc0 || sc0.scrollHeight - sc0.scrollTop - sc0.clientHeight < 90;
  let main;
  if (form) main = html`<div class="pp-scroll ag-v2-scroll gp-formscroll"><div class="pp-page gp-page" data-mode="${form.group.id ? 'edit' : 'create'}">${form.group.id ? settingsHtml() : createHtml()}</div></div>`;
  else if (sel) main = roomHtml(sel, view);
  else main = pickHtml(groups);
  // No groups yet: the create form alone, without an empty list beside it.
  const lone = !groups.length;
  morph(root, html`<div class="gp-shell" data-lone="${lone}" data-mode="${form ? (form.group.id ? 'edit' : 'create') : page.mode}">
    ${lone ? '' : listHtml(groups, sel?.id || (form?.group.id ?? ''))}
    <section class="gp-main">${main}</section>
  </div>`);
  emit('groups-title');
  if (room) {
    const sc = $('.gp-feed', root);
    if (view) fillRoom(sc, view, room);
    const ta = $('.gp-composer .pp-start-input', root);
    if (ta) syncMirror(ta, room);
    const key = `${room.id}|${convId || 'new'}`;
    if (sc && (sc.dataset.conv !== key || stick)) {
      sc.dataset.conv = key;
      sc.scrollTop = sc.scrollHeight;
    }
  }
  // The typing line's clock.
  const live = !!view?.running;
  if (live && !tick) tick = setInterval(schedule, 1000);
  else if (!live && tick) {
    clearInterval(tick);
    tick = 0;
  }
}

// ── data for the list and the room ──────────────────────────────────────────

/** The group's conversations, oldest first. */
function convsOf(g) {
  return (state.threads || [])
    .filter((th) => (th.group_id ? th.group_id === g.id : th.group === g.name))
    .sort((a, b) => Date.parse(a.updated_at || a.created_at) - Date.parse(b.updated_at || b.created_at));
}

/** Ids of the group's members at work in a running conversation, and that conversation. */
function workingOf(g) {
  for (const th of convsOf(g)) {
    const v = state.views.get(th.id);
    if (!v?.running || !v.group) continue;
    const ids = new Set((v.group.members || []).filter((m) => m.state === 'working' || m.state === 'running').map((m) => m.id));
    if (!ids.size) ids.add(g.lead);
    return { ids, th };
  }
  return { ids: new Set(), th: null };
}

const leadOf = (g) => g.members.find((m) => m.id === g.lead) || g.members[0] || null;

/** "14:05" today, else "12/14". */
function when(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(+d)) return '';
  const today = new Date().toDateString() === d.toDateString();
  try {
    return today ? d.toLocaleTimeString(getLang(), { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString(getLang(), { month: 'numeric', day: 'numeric' });
  } catch {
    return '';
  }
}

// ── the list of groups (left) ───────────────────────────────────────────────

function listHtml(groups, selId) {
  return html`<nav class="gp-list" aria-label="${t('grp.section')}">
    <div class="gp-list-head">
      <h1 class="gp-list-title">${t('grp.section')}</h1>
      <button type="button" class="gp-icon-btn" data-gp="new" data-testid="group-new" title="${t('grp.new')}" aria-label="${t('grp.new')}">${icon('plus', 15)}</button>
    </div>
    <div class="gp-list-rows ag-v2-scroll">${groups.map((g) => rowHtml(g, g.id === selId))}</div>
  </nav>`;
}

function rowHtml(g, on) {
  const convs = convsOf(g);
  const last = convs[convs.length - 1];
  const work = workingOf(g);
  const who = work.ids.size ? g.members.find((m) => work.ids.has(m.id)) : null;
  let preview;
  const said = last ? lastSaid(g, last.id) : null;
  if (who) preview = html`<span class="gp-row-live">${t('grp.isWorking', { name: who.name })}</span>`;
  else if (said) preview = html`<span class="gp-row-from">${said.name}：</span>${said.text}`;
  else if (last) preview = html`<span class="gp-row-from">${t('grp.you')}：</span>${last.title}`;
  else preview = g.description || t('grp.nMembers', { n: g.members.length });
  return html`<button type="button" class="gp-row" data-gp="open" data-id="${g.id}" data-on="${on}" aria-current="${on ? 'true' : 'false'}" data-key="gr-${g.id}" data-testid="group-card">
    ${clusterHtml(g.members, { size: 40, lead: g.lead, working: work.ids })}
    <span class="gp-row-text">
      <span class="gp-row-top"><b>${g.name}</b><time>${last ? when(last.updated_at || last.created_at) : ''}</time></span>
      <span class="gp-row-sub">${preview}</span>
    </span>
  </button>`;
}

/** The last thing said in a loaded conversation: {name, text}. */
function lastSaid(g, id) {
  const v = state.views.get(id);
  if (!v?.loaded) return null;
  const plain = (s) => s.replace(/^\s*(?:[-*•]|\d+\.)\s+/gm, '').replace(/[#*`>_]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const said = (s) => s?.trim() && !/^\s*[(（]?\s*pass\s*[)）]?[.。]?\s*$/i.test(s);
  for (let i = v.blocks.length - 1; i >= 0; i--) {
    const b = v.blocks[i];
    if (b.kind === 'user') return { name: t('grp.you'), text: b.text.slice(0, 80) };
    if (b.kind === 'text' && said(b.text)) return { name: leadOf(g)?.name || '', text: plain(b.text) };
    // A member's reply in the room.
    if (b.kind === 'tool' && b.call_id) {
      const a = [...(v.assignments?.values?.() || [])].reverse().find((x) => x.call_id === b.call_id && x.room && said(x.result));
      if (a) return { name: g.members.find((m) => m.id === a.member)?.name || a.member, text: plain(a.result) };
    }
  }
  return null;
}

/** Nothing picked: a quiet note beside the list. */
function pickHtml(groups) {
  return html`<div class="gp-pick">
    ${facesHtml(groups.flatMap((g) => g.members).slice(0, 4), { max: 4, size: 34 })}
    <p class="gp-pick-title">${t('grp.pickTitle')}</p>
    <p class="pp-muted gp-pick-sub">${t('grp.intro')}</p>
    <button type="button" class="pp-ghost" data-gp="new">${icon('plus', 13)}<span>${t('grp.new')}</span></button>
  </div>`;
}

// ── the room (a group's page) ───────────────────────────────────────────────

function roomHtml(g, view) {
  const work = workingOf(g);
  const who = work.ids.size ? g.members.find((m) => work.ids.has(m.id)) : null;
  const panel = panelOpen();
  return html`<div class="gp-room" data-panel="${panel}" data-key="room-${g.id}">
    <div class="gp-room-main">
      <header class="gp-rhead">
        <button type="button" class="gp-rname" data-gp="panel" aria-expanded="${panel}" title="${t('grp.info')}">
          <b>${g.name}</b>
          <small data-live="${!!who}">${who ? t('grp.isWorking', { name: who.name }) : g.description || t('grp.nMembers', { n: g.members.length })}</small>
        </button>
        <span class="gp-grow"></span>
        <button type="button" class="gp-rfaces" data-gp="panel" aria-expanded="${panel}" aria-label="${t('grp.nMembers', { n: g.members.length })}" title="${t('grp.info')}" data-testid="group-faces">
          ${facesHtml(g.members, { max: 4, size: 24, lead: g.lead, working: work.ids })}
        </button>
        <button type="button" class="gp-icon-btn" data-gp="new-conv" data-id="${g.id}" title="${t('grp.room.newConv')}" aria-label="${t('grp.room.newConv')}" data-testid="group-new-conv" ${view ? '' : 'disabled'}>${icon('edit', 15)}</button>
        <span class="gp-hwrap">
          <button type="button" class="gp-icon-btn" data-gp="history" data-id="${g.id}" aria-expanded="${historyOpen}" title="${t('grp.room.history')}" aria-label="${t('grp.room.history')}" data-testid="group-history" ${convsOf(g).length ? '' : 'disabled'}>${icon('clock-history', 15)}</button>
          ${historyOpen ? historyHtml(g, view) : ''}
        </span>
        <button type="button" class="gp-icon-btn" data-gp="edit" data-id="${g.id}" title="${t('grp.settings')}" aria-label="${t('grp.settings')}" data-testid="group-edit">${icon('settings-gear', 15)}</button>
      </header>
      <div class="gp-feed ag-v2-scroll" data-testid="group-feed">
        <div class="gp-feed-in">
          ${introHtml(g)}
          ${page.fresh ? step2Html() : ''}
          ${view ? html`${startLineHtml(view, g)}${roomConvHtml(view, g)}` : ''}
        </div>
      </div>
      ${page.fresh ? '' : composerHtml(g, view)}
    </div>
    ${panel ? panelHtml(g, work) : ''}
  </div>`;
}

/** The lead introduces itself and the team, like a bot's first message. */
function introHtml(g) {
  const lead = leadOf(g);
  if (!lead) return '';
  const others = g.members.filter((m) => m !== lead);
  const names = others.map((m) => m.name).join(t('grp.listSep'));
  const text = others.length
    ? t('grp.hello', { name: lead.name, title: lead.title || t('grp.lead'), group: g.name, others: names })
    : t('grp.helloSolo', { name: lead.name, title: lead.title || t('grp.lead'), group: g.name });
  return html`<div class="gp-msg is-member" data-testid="group-intro">
    ${faceHtml(lead, { size: 30, lead: true })}
    <div class="gp-msg-body">
      <div class="gp-msg-who"><b>${lead.name}</b>${lead.title ? html`<span>${lead.title}</span>` : ''}</div>
      <p class="gp-bubble">${text}</p>
      ${others.length
        ? html`<div class="gp-team">${others.map((m) => html`<button type="button" class="gp-team-chip" data-gp="member" data-id="${g.id}" data-i="${g.members.indexOf(m)}" title="${modelLabel(m.provider, m.model)}">
            ${faceHtml(m, { size: 18 })}<span>${m.name}</span>${m.title ? html`<small>${m.title}</small>` : ''}
          </button>`)}</div>`
        : ''}
    </div>
  </div>`;
}

function step2Html() {
  return html`<div class="gp-step2" data-testid="group-step2">
    <div class="gp-step2-text">
      <span class="gp-step">${t('grp.step', { n: 2 })}</span>
      <b>${t('grp.step2Title')}</b>
      <p>${t('grp.step2Sub')}</p>
    </div>
    <button type="button" class="pp-ink is-sm gp-step2-done" data-gp="fresh-done" data-testid="group-step2-done">${t('grp.done')}</button>
  </div>`;
}

/** The conversations menu: a fresh one, the earlier ones, the full trace. */
function historyHtml(g, view) {
  const convs = convsOf(g).slice().reverse();
  return html`<div class="pr-fm gp-hm" role="menu" data-testid="group-history-menu">
    <button type="button" class="pr-fm-item is-action" role="menuitem" data-gp="new-conv" data-id="${g.id}"><span class="pr-fm-ico">${icon('edit', 14)}</span><span class="pr-fm-name">${t('grp.room.newConv')}</span></button>
    <div class="pr-fm-sep"></div>
    <div class="pr-fm-label">${t('grp.room.earlier')}</div>
    ${convs.map((th) => html`<button type="button" class="pr-fm-item" role="menuitemradio" aria-checked="${th.id === view?.id}" data-current="${th.id === view?.id}" data-gp="pick-conv" data-id="${g.id}" data-thread="${th.id}" data-testid="group-conv">
      <span class="pr-fm-ico">${icon('message', 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${th.title || t('sidebar.untitled')}</span><span class="pr-fm-path gp-hm-when">${dayLabel(th.updated_at || th.created_at)} · ${when(th.updated_at || th.created_at)}</span></span>
      ${th.id === view?.id ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>`)}
    ${view ? html`<div class="pr-fm-sep"></div>
      <button type="button" class="pr-fm-item" role="menuitem" data-gp="full" data-thread="${view.id}" data-testid="group-full-menu"><span class="pr-fm-ico">${icon('list', 14)}</span><span class="pr-fm-text"><span class="pr-fm-name">${t('grp.room.fullTrace')}</span><span class="pr-fm-path gp-hm-when">${t('grp.room.fullTraceSub')}</span></span></button>` : ''}
  </div>`;
}

/** "Today · 14:05": where the conversation starts, under the lead's hello. */
function startLineHtml(view, g) {
  const th = (state.threads || []).find((x) => x.id === view.id);
  const first = view.blocks.find((b) => b.kind === 'user');
  const iso = first?.at ? new Date(first.at).toISOString() : th?.created_at;
  if (!iso) return '';
  return html`<div class="gp-day" data-key="day-${view.id}"><span>${dayLabel(iso)} · ${when(iso) || ''}</span></div>`;
}

function dayLabel(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(+d)) return '';
  const now = new Date();
  if (now.toDateString() === d.toDateString()) return t('sidebar.today');
  try {
    return d.toLocaleDateString(getLang(), { month: 'long', day: 'numeric', weekday: 'short' });
  } catch {
    return '';
  }
}

function composerHtml(g, view) {
  const running = !!view?.running;
  const ph = t(view ? 'grp.room.replyPh' : 'grp.startPh', { name: g.name });
  return html`<form class="gp-composer" data-gp-start data-id="${g.id}" data-running="${running}">
    <div class="gp-inwrap">
      <div class="gp-mirror" data-morph="skip" aria-hidden="true"></div>
      <textarea class="pp-start-input pr-selectable" rows="1" placeholder="${ph}" spellcheck="false" data-testid="group-start-input">${drafts[g.id] || ''}</textarea>
    </div>
    <div class="gp-composer-foot">
      <span class="pp-start-hint">${folderChipHtml(g)}<span class="pp-dot">·</span><span>${running ? t('grp.room.interjectHint') : t(`grp.reply.hint.${g.reply || 'auto'}`)}</span>${callable(g).length > 1 ? html`<span class="pp-dot">·</span><span>${t('grp.room.atHint')}</span>` : ''}</span>
      ${running
        ? html`<button type="button" class="gp-send is-stop" data-gp="stop" data-testid="group-stop" title="${t('composer.stop')}" aria-label="${t('composer.stop')}"><span class="gp-stop-sq" aria-hidden="true"></span></button>`
        : html`<button type="submit" class="gp-send" data-testid="group-start" title="${t('composer.send')}" aria-label="${t('composer.send')}">${icon('arrow-up', 15)}</button>`}
    </div>
  </form>`;
}

// ── the info panel (right): who is in the group and how it works ────────────

function panelOpen() {
  return localStorage.getItem('prism.groupPanel') !== 'false';
}

function panelHtml(g, work) {
  const b = g.budgets || {};
  const { path } = groupFolder(g);
  return html`<aside class="gp-panel ag-v2-scroll" data-testid="group-panel" aria-label="${t('grp.info')}">
    <div class="gp-p-top">
      ${facesHtml(g.members, { max: 5, size: 40, lead: g.lead, working: work.ids })}
      <h2>${g.name}</h2>
      ${g.description ? html`<p>${g.description}</p>` : ''}
      <span class="gp-p-count">${t('grp.nMembers', { n: g.members.length })}</span>
    </div>
    <div class="gp-p-sec" data-testid="group-members">
      <div class="gp-p-head"><span>${t('grp.members')}</span>
        <button type="button" class="gp-p-add" data-gp="add-member" data-id="${g.id}" data-testid="group-add-member" ${g.members.length >= 12 ? 'disabled' : ''}>${icon('plus', 12)}<span>${t('grp.addMember')}</span></button>
      </div>
      ${g.members.map((m, i) => html`<button type="button" class="gp-p-member" data-gp="member" data-id="${g.id}" data-i="${i}" data-key="pm-${m.id}" data-testid="group-member-row">
        ${faceHtml(m, { size: 32, lead: m.id === g.lead, state: work.ids.has(m.id) ? 'working' : '' })}
        <span class="gp-p-mtext">
          <b>${m.name}${m.id === g.lead ? html`<em>${t('grp.lead')}</em>` : ''}</b>
          <small>${kindLabel(m)}</small>
        </span>
        <span class="gp-p-model pr-mono" title="${m.provider} · ${m.model}">${modelLabel(m.provider, m.model)}</span>
      </button>`)}
    </div>
    <div class="gp-p-sec">
      <div class="gp-p-head"><span>${t('grp.howItWorks')}</span></div>
      <div class="gp-p-fact">${icon('folder', 13)}<span>${t('grp.folderRow')}</span><b title="${path || ''}">${!path || isScratch(path) ? t('grp.scratch') : folderLabel(path)}</b></div>
      <div class="gp-p-fact">${icon('coins', 13)}<span>${t('grp.costRow')}</span><b>$${b.max_cost_usd}</b></div>
      <div class="gp-p-fact">${icon('message', 13)}<span>${t('grp.reply.label')}</span><b>${t(`grp.reply.${g.reply || 'auto'}`)}</b></div>
      <div class="gp-p-fact">${icon('shield', 13)}<span>${t('grp.approvals')}</span><b>${t(`policy.${g.approval_policy}`)}</b></div>
      <p class="gp-p-note">${t('grp.autoLimits')}</p>
    </div>
  </aside>`;
}

function modelOptions(m) {
  const cur = JSON.stringify([m.provider, m.model]);
  const groups = new Map();
  const list = m.kind === 'image' ? (imageModels || []).map((x) => [x.provider, x.id, x.name]) : chatModels();
  for (const [pid, id, name] of list) {
    if (!groups.has(pid)) groups.set(pid, []);
    groups.get(pid).push([id, name]);
  }
  const known = list.some(([pid, id]) => pid === m.provider && id === m.model);
  return html`
    ${!known && m.model ? html`<option value="${cur}" selected>${providerLabel(m.provider)} · ${m.model}</option>` : ''}
    ${!m.model ? html`<option value="" selected disabled>${t('grp.pickModel')}</option>` : ''}
    ${[...groups].map(([pid, ids]) => html`<optgroup label="${providerLabel(pid)}">${ids.map(
      ([id, name]) => html`<option value="${JSON.stringify([pid, id])}" ${pid === m.provider && id === m.model ? 'selected' : ''}>${name || modelLabel(pid, id)}</option>`,
    )}</optgroup>`)}`;
}

/** Step 1: a name, a line about it and what to start from. Members are step 2. */
function createHtml() {
  const g = form.group;
  const first = !(state.groups || []).length;
  const opt = (v) => html`<label class="gp-from" data-on="${form.from === v}">
    <input type="radio" name="from" value="${v}" ${form.from === v ? 'checked' : ''} />
    <span class="gp-from-ico">${icon(v === 'team' ? 'agents' : 'pencil', 14)}</span>
    <span class="gp-from-text"><b>${t(`grp.from.${v}`)}</b><small>${t(`grp.from.${v}Desc`)}</small></span>
  </label>`;
  return html`
    <form class="pp-form gp-form" novalidate>
      <header class="pp-form-head">
        <span class="gp-step">${t('grp.step', { n: 1 })}</span>
        <h1 class="pp-title">${first ? t('grp.firstTitle') : t('grp.createTitle')}</h1>
        <p class="pp-sub">${t('grp.step1Sub')}</p>
      </header>
      <label class="pp-field">
        <span class="pp-label">${t('grp.f.groupName')}</span>
        <input class="pp-input" name="name" type="text" value="${g.name}" maxlength="60" placeholder="${t('grp.namePh')}" spellcheck="false" autocomplete="off" data-testid="group-name" />
      </label>
      <label class="pp-field">
        <span class="pp-label">${t('grp.f.desc')} <em>${t('proj.optional')}</em></span>
        <input class="pp-input" name="description" type="text" value="${g.description}" maxlength="140" placeholder="${t('grp.descPh')}" spellcheck="false" autocomplete="off" />
      </label>
      <div class="pp-field" role="radiogroup" aria-label="${t('grp.startFrom')}">
        <span class="pp-label">${t('grp.startFrom')}</span>
        <div class="gp-froms">${opt('team')}${opt('lead')}</div>
      </div>
      ${form.error ? html`<div class="pp-error">${icon('info', 13)}<span>${form.error}</span></div>` : ''}
      <div class="pp-form-foot">
        ${first ? '' : html`<button type="button" class="pp-ghost" data-gp="back">${t('common.cancel')}</button>`}
        <button type="submit" class="pp-ink" data-testid="group-save" ${form.busy ? 'disabled' : ''}><span>${t('grp.next')}</span>${icon('chevron-right', 14)}</button>
      </div>
    </form>`;
}

/** Who answers a message that names nobody (the engine's `ReplyMode`). */
const REPLY_MODES = ['auto', 'lead', 'everyone'];
const REPLY_ICON = { auto: 'sparkle', lead: 'star', everyone: 'agents' };

/** Group settings: name, description, who answers, approvals and limits (members are on the group's page). */
function settingsHtml() {
  const g = form.group;
  const b = g.budgets;
  return html`
    <button type="button" class="pp-back" data-gp="back-detail" data-id="${g.id}">${icon('arrow-left', 14)}<span>${g.name}</span></button>
    <form class="pp-form gp-form" novalidate>
      <header class="pp-form-head">
        <h1 class="pp-title">${t('grp.settings')}</h1>
      </header>
      <label class="pp-field">
        <span class="pp-label">${t('grp.f.groupName')}</span>
        <input class="pp-input" name="name" type="text" value="${g.name}" maxlength="60" spellcheck="false" autocomplete="off" />
      </label>
      <label class="pp-field">
        <span class="pp-label">${t('grp.f.desc')} <em>${t('proj.optional')}</em></span>
        <input class="pp-input" name="description" type="text" value="${g.description}" maxlength="140" placeholder="${t('grp.descPh')}" spellcheck="false" autocomplete="off" />
      </label>
      <div class="pp-field" role="radiogroup" aria-label="${t('grp.reply.label')}">
        <span class="pp-label">${t('grp.reply.label')}</span>
        <div class="gp-froms is-3">${REPLY_MODES.map((v) => html`<label class="gp-from" data-on="${(g.reply || 'auto') === v}" data-testid="group-reply-${v}">
          <input type="radio" name="reply" value="${v}" ${(g.reply || 'auto') === v ? 'checked' : ''} />
          <span class="gp-from-ico">${icon(REPLY_ICON[v], 14)}</span>
          <span class="gp-from-text"><b>${t(`grp.reply.${v}`)}</b><small>${t(`grp.reply.${v}Desc`)}</small></span>
        </label>`)}</div>
        <span class="pp-hint">${t('grp.reply.atAlways')}</span>
      </div>
      <div class="pp-field">
        <span class="pp-label">${t('grp.approvals')}</span>
        <select class="pp-input gp-select" name="approval_policy">${POLICIES.map((p) => html`<option value="${p}" ${g.approval_policy === p ? 'selected' : ''}>${t(`policy.${p}`)}</option>`)}</select>
        <span class="pp-hint">${t('grp.approvalsHint')}</span>
      </div>
      <div class="pp-field">
        <span class="pp-label">${t('grp.costLimit')}</span>
        <div class="gp-cost"><span>$</span><input class="pp-input" name="max_cost_usd" type="number" min="0.01" step="0.5" value="${b.max_cost_usd}" data-testid="group-cost" /></div>
        <span class="pp-hint">${t('grp.costHint')}</span>
      </div>
      ${form.error ? html`<div class="pp-error">${icon('info', 13)}<span>${form.error}</span></div>` : ''}
      <div class="pp-form-foot">
        <button type="button" class="pp-ghost gp-delete" data-gp="delete" data-id="${g.id}">${icon('trash', 13)}<span>${t('grp.delete')}</span></button><span class="gp-grow"></span>
        <button type="button" class="pp-ghost" data-gp="back-detail" data-id="${g.id}">${t('common.cancel')}</button>
        <button type="submit" class="pp-ink" data-testid="group-save" ${form.busy ? 'disabled' : ''}>${t('proj.save')}</button>
      </div>
    </form>`;
}

// ── behaviour ───────────────────────────────────────────────────────────────

/** Copies typed values into `form` before a re-render replaces the inputs. */
function capture() {
  if (!form) return;
  const g = form.group;
  const val = (n) => root.querySelector(`[name="${n}"]`)?.value;
  g.name = val('name') ?? g.name;
  g.description = val('description') ?? g.description;
  if (g.id) {
    g.approval_policy = val('approval_policy') ?? g.approval_policy;
    g.reply = root.querySelector('input[name="reply"]:checked')?.value || g.reply || 'auto';
    g.budgets.max_cost_usd = parseFloat(val('max_cost_usd')) || g.budgets.max_cost_usd;
  } else {
    form.from = root.querySelector('input[name="from"]:checked')?.value || form.from;
  }
}

function onChange(e) {
  if (!form || !e.target.matches('input[name="from"], input[name="reply"]')) return;
  capture();
  render();
}

/** Saves a group; returns the saved one or throws. Ids come from names on the
 *  backend, so a lead given by name points at the right member afterwards. */
async function saveGroup(g) {
  for (const m of g.members) if (!m.id) m.id = '';
  if (!g.lead) g.lead = (g.members.find((m) => m.kind === 'chat') || {}).name || '';
  const saved = await transport.call('save_group', { group: g });
  await loadGroups();
  return saved;
}

async function save() {
  if (!form || form.busy) return;
  capture();
  const g = structuredClone(form.group);
  g.name = g.name.trim();
  if (!g.name) {
    form.error = t('grp.nameNeeded');
    render();
    $('[name="name"]', root)?.focus();
    return;
  }
  const creating = !g.id;
  if (creating && form.from === 'lead') {
    // The lead is set up first (name, model, then its questions); the group
    // is made when that dialog is finished.
    g.members = [];
    memberDialog(g, null, { lead: true, onSaved: (saved) => { form = null; showGroups({ mode: 'detail', id: saved.id, fresh: true }); } });
    return;
  }
  if (creating) {
    g.members = startingMembers(form.from);
    g.lead = g.members[0].name;
  }
  form.busy = true;
  form.error = '';
  render();
  try {
    const saved = await saveGroup(g);
    form = null;
    showGroups({ mode: 'detail', id: saved.id, fresh: creating });
  } catch (err) {
    form.busy = false;
    form.error = err.message || String(err);
    render();
  }
}

// ── member dialog ───────────────────────────────────────────────────────────

/** Member dialog. A new member is made first (name, kind, model) and then
 *  asks, in a short chat, what its position is, what to keep in mind and
 *  whether it may change files: the answers are its title, persona and
 *  permission. An existing member opens as a plain form. Saves the group. */
function memberDialog(g, i, opts = {}) {
  const isNew = i == null;
  const asLead = !!opts.lead; // setting up a new group's lead
  const d = isNew ? newMember() : structuredClone(g.members[i]);
  // A new member gets a colour nobody in the group has yet.
  if (isNew && !d.color) {
    const used = new Set(g.members.map(memberColor));
    d.color = COLORS.find((c) => !used.has(c)) || COLORS[g.members.length % COLORS.length];
  }
  const wasLead = !isNew && d.id === g.lead;
  let makeLead = wasLead || asLead;
  let stage = isNew ? 'setup' : 'form'; // setup → talk → (saved) | form
  let step = 0; // talk: index of the question being asked
  const said = []; // talk: the person's answers, shown as bubbles
  let error = '';
  let busy = false;
  const el = document.createElement('div');
  el.className = 'pr-modal-layer';
  document.getElementById('stage').appendChild(el);

  // The questions, in order. `key` is what the answer becomes.
  const questions = () => {
    const q = [{ key: 'title', text: t(asLead ? 'grp.ask.titleLead' : d.kind === 'image' ? 'grp.ask.titleImage' : 'grp.ask.title', { name: d.name, group: g.name }), ph: t(d.kind === 'image' ? 'grp.ask.titleImagePh' : 'grp.ask.titlePh'), need: true }];
    if (d.kind === 'image') q.push({ key: 'persona', text: t('grp.ask.style'), ph: t('grp.f.stylePh'), skip: true });
    else {
      q.push({ key: 'persona', text: t('grp.ask.persona', { title: d.title }), ph: t('grp.f.personaPh'), skip: true });
      q.push({ key: 'permission', text: t('grp.ask.permission'), choices: [['writer', t('grp.ask.canEdit')], ['reviewer', t('grp.ask.readOnly')]] });
    }
    return q;
  };

  const seg = (name, value, opts) => html`<div class="gp-seg" role="radiogroup">${opts.map(([v, label]) => html`<label class="gp-seg-opt" data-on="${value === v}"><input type="radio" name="${name}" value="${v}" ${value === v ? 'checked' : ''} /><span>${label}</span></label>`)}</div>`;
  const kindField = () => html`<div class="pp-field"><span class="pp-label">${t('grp.f.kind')}</span>${seg('kind', d.kind, [['chat', t('grp.kind.chat')], ['image', t('grp.kind.image')]])}</div>`;
  const modelField = () => html`<label class="pp-field"><span class="pp-label">${t('grp.f.model')}</span><select class="pp-input gp-select gp-model" data-f="model">${modelOptions(d)}</select></label>`;
  const nameField = () => html`<label class="pp-field"><span class="pp-label">${t('grp.f.name')}</span><input class="pp-input" data-f="name" type="text" value="${d.name}" maxlength="40" placeholder="${t('grp.f.namePh')}" spellcheck="false" autocomplete="off" /></label>`;
  const colorField = () => html`<div class="pp-field"><span class="pp-label">${t('grp.color')}</span><div class="gp-colors" role="radiogroup" aria-label="${t('grp.color')}">${COLORS.map((c) => html`<label class="gp-color" data-on="${memberColor(d) === c}"><input type="radio" name="color" value="${c}" ${memberColor(d) === c ? 'checked' : ''} aria-label="${c}" /><span class="gf" data-c="${c}" style="--gf:28px" aria-hidden="true"><span class="gf-i">${d.name.trim() ? initial(d.name) : ''}</span></span></label>`)}</div></div>`;
  const errorLine = () => (error ? html`<div class="pp-error">${icon('info', 13)}<span>${error}</span></div>` : '');

  const setupBody = () => html`${asLead ? html`<p class="pp-sub gp-mdlg-intro">${t('grp.leadIntro', { group: g.name })}</p>` : ''}${nameField()}${colorField()}${asLead ? '' : kindField()}${modelField()}<p class="pp-hint">${t('grp.setupHint')}</p>${errorLine()}`;

  const talkBody = () => {
    const qs = questions();
    const bubbles = [];
    for (let k = 0; k <= Math.min(step, qs.length - 1); k++) {
      bubbles.push(html`<div class="gp-say is-member"><span class="gp-say-who">${d.name}</span><p>${qs[k].text}</p></div>`);
      if (k < step) bubbles.push(html`<div class="gp-say is-you"><p data-empty="${!said[k]}">${said[k] || t('grp.ask.skipped')}</p></div>`);
    }
    if (step >= qs.length) bubbles.push(html`<div class="gp-say is-member"><span class="gp-say-who">${d.name}</span><p>${t('grp.ask.ready')}</p></div>`);
    const q = qs[step];
    const reply = !q
      ? ''
      : q.choices
        ? html`<div class="gp-reply gp-choices">${q.choices.map(([v, label]) => html`<button type="button" class="pp-ghost gp-choice" data-choice="${v}">${label}</button>`)}</div>`
        : html`<div class="gp-reply">
            <textarea class="pp-input pp-area gp-answer" data-f="answer" rows="2" placeholder="${q.ph}" spellcheck="false"></textarea>
            <div class="gp-reply-acts">
              ${q.skip ? html`<button type="button" class="pp-ghost" data-skip>${t('grp.ask.skip')}</button>` : ''}
              <button type="submit" class="pp-ink is-sm" data-testid="group-member-answer">${t('grp.ask.send')}<kbd class="pr-sp-key">↵</kbd></button>
            </div>
          </div>`;
    return html`<div class="gp-talk" data-testid="group-member-talk">${bubbles}</div>${reply}${errorLine()}`;
  };

  const formBody = () => {
    const chat = d.kind === 'chat';
    return html`
      ${nameField()}
      ${colorField()}
      <label class="pp-field"><span class="pp-label">${t('grp.f.title')}</span><input class="pp-input" data-f="title" type="text" value="${d.title || ''}" maxlength="60" placeholder="${chat ? t('grp.ask.titlePh') : t('grp.ask.titleImagePh')}" spellcheck="false" autocomplete="off" /></label>
      <label class="pp-field"><span class="pp-label">${chat ? t('grp.f.persona') : t('grp.f.style')} <em>${t('proj.optional')}</em></span><textarea class="pp-input pp-area gp-persona" data-f="persona" rows="3" placeholder="${chat ? t('grp.f.personaPh') : t('grp.f.stylePh')}">${d.persona}</textarea></label>
      ${kindField()}
      ${modelField()}
      ${chat
        ? html`<label class="gp-check"><input type="checkbox" data-f="write" ${d.permission === 'writer' ? 'checked' : ''} /><span><b>${t('grp.canWrite')}</b><small>${t('grp.canWriteDesc')}</small></span></label>
          ${wasLead
            ? html`<p class="gp-mdlg-note">${icon('info', 13)}<span>${t('grp.isLead')}</span></p>`
            : html`<label class="gp-check"><input type="checkbox" data-f="lead" ${makeLead ? 'checked' : ''} /><span><b>${t('grp.makeLead')}</b><small>${t('grp.makeLeadDesc')}</small></span></label>`}`
        : html`<p class="pp-hint">${t('grp.role.image')}</p>`}
      ${errorLine()}`;
  };

  const paint = () => {
    const title = stage === 'form' ? t('grp.editMember') : stage === 'talk' ? d.name : asLead ? t('grp.setupLead') : t('grp.addMember');
    const foot = stage === 'setup'
      ? html`<span class="gp-grow"></span><button type="button" class="pp-ghost" data-close>${t('common.cancel')}</button><button type="submit" class="pp-ink" data-testid="group-member-next"><span>${t('grp.next')}</span>${icon('chevron-right', 14)}</button>`
      : stage === 'talk'
        ? html`<button type="button" class="pp-ghost" data-back>${icon('arrow-left', 13)}<span>${t('grp.ask.back')}</span></button><span class="gp-grow"></span>
            ${step >= questions().length ? html`<button type="button" class="pp-ink" data-finish data-testid="group-member-save" ${busy ? 'disabled' : ''}>${t('grp.ask.finish')}</button>` : ''}`
        : html`<button type="button" class="pp-ghost gp-delete" data-remove ${g.members.length < 2 ? 'disabled' : ''}>${icon('trash', 13)}<span>${t('grp.removeMember')}</span></button>
            <span class="gp-grow"></span><button type="button" class="pp-ghost" data-close>${t('common.cancel')}</button>
            <button type="submit" class="pp-ink" data-testid="group-member-save" ${busy ? 'disabled' : ''}>${t('proj.save')}</button>`;
    morph(el, html`<div class="pr-modal-scrim" data-close></div>
      <form class="pr-modal gp-mdlg" role="dialog" aria-modal="true" aria-labelledby="gp-mdlg-title" novalidate data-stage="${stage}" data-testid="group-member-dialog">
        <header class="gp-mdlg-head">
          ${stage === 'talk' ? faceHtml(d, { size: 26 }) : ''}
          <h2 id="gp-mdlg-title">${title}</h2>
          ${stage === 'talk' ? html`<span class="gp-mdlg-sub">${modelLabel(d.provider, d.model)}</span>` : ''}
          <button type="button" class="pp-ghost is-icon gp-mdlg-x" data-close aria-label="${t('common.close')}">${icon('x', 14)}</button>
        </header>
        <div class="gp-mdlg-body">${stage === 'setup' ? setupBody() : stage === 'talk' ? talkBody() : formBody()}</div>
        <footer class="gp-mdlg-foot">${foot}</footer>
      </form>`);
    const body = $('.gp-mdlg-body', el);
    if (stage === 'talk' && body) body.scrollTop = body.scrollHeight;
  };
  const focusFirst = () => requestAnimationFrame(() => ($('[data-f="answer"]', el) || $('[data-f="name"]', el) || $('.gp-choice', el) || $('[data-finish]', el))?.focus());
  const read = () => {
    const v = (f) => $(`[data-f="${f}"]`, el);
    if (v('name')) d.name = v('name').value;
    if (v('title')) d.title = v('title').value;
    if (v('persona')) d.persona = v('persona').value;
    if (v('lead')) makeLead = v('lead').checked;
    if (v('write')) d.permission = v('write').checked ? 'writer' : d.permission === 'writer' ? 'reviewer' : d.permission;
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    el.dataset.closing = '1';
    setTimeout(() => el.remove(), 150);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
    // Enter sends an answer (Shift+Enter is a new line; not while composing).
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && e.target.matches?.('[data-f="answer"]')) {
      e.preventDefault();
      el.querySelector('form').requestSubmit();
    }
  };
  const commit = async (next) => {
    busy = true;
    error = '';
    paint();
    try {
      const saved = await saveGroup(next);
      close();
      if (opts.onSaved) opts.onSaved(saved);
      else render();
    } catch (err) {
      busy = false;
      error = err.message || String(err);
      paint();
    }
  };
  const answer = (value) => {
    const q = questions()[step];
    if (!q) return;
    const text = String(value ?? '').trim();
    if (q.need && !text) {
      error = t('grp.ask.need');
      paint();
      focusFirst();
      return;
    }
    error = '';
    if (q.key === 'permission') {
      d.permission = text;
      said[step] = q.choices.find(([v]) => v === text)?.[1] || text;
    } else {
      d[q.key] = text;
      said[step] = text;
    }
    step++;
    paint();
    focusFirst();
  };
  const finish = () => {
    const next = structuredClone(g);
    if (isNew) next.members.push(d);
    else next.members[i] = d;
    // A new lead is named by its name; the backend turns names into ids.
    if (makeLead && d.kind === 'chat' && !wasLead) next.lead = d.id || d.name;
    else if (wasLead && d.kind !== 'chat') next.lead = '';
    commit(next);
  };

  // The colour swatches show the initial as the name is typed.
  el.addEventListener('input', (e) => {
    if (e.target.dataset.f !== 'name') return;
    const v = e.target.value.trim();
    for (const i of el.querySelectorAll('.gp-color .gf-i')) i.textContent = v ? initial(v) : '';
  });
  el.addEventListener('change', (e) => {
    const f = e.target.name || e.target.dataset.f;
    if (f !== 'kind' && f !== 'model' && f !== 'color') return;
    read();
    if (f === 'color') d.color = e.target.value;
    else if (f === 'kind') {
      const fresh = newMember(d.name, d.title, d.persona, d.permission, e.target.value);
      Object.assign(d, { kind: fresh.kind, provider: fresh.provider, model: fresh.model });
      if (d.kind === 'image') d.permission = 'writer';
    } else if (e.target.value) [d.provider, d.model] = JSON.parse(e.target.value);
    paint();
  });
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return close();
    const choice = e.target.closest('[data-choice]');
    if (choice) return answer(choice.dataset.choice);
    if (e.target.closest('[data-skip]')) return answer('');
    if (e.target.closest('[data-finish]')) return finish();
    if (e.target.closest('[data-back]')) {
      // One question back (or to the first page from the first question).
      error = '';
      if (step === 0) stage = 'setup';
      else step--;
      paint();
      focusFirst();
      return;
    }
    if (e.target.closest('[data-remove]')) {
      if (wasLead) { error = t('grp.leadCantGo'); return paint(); }
      const next = structuredClone(g);
      next.members.splice(i, 1);
      commit(next);
    }
  });
  el.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) return;
    if (stage === 'talk') return answer($('[data-f="answer"]', el)?.value);
    read();
    d.name = d.name.trim();
    if (!d.name) {
      error = t('grp.memberNameNeeded');
      paint();
      $('[data-f="name"]', el)?.focus();
      return;
    }
    if (g.members.some((m, k) => k !== i && m.name.trim() === d.name)) {
      error = t('grp.nameTaken', { name: d.name });
      paint();
      return;
    }
    error = '';
    if (stage === 'setup') {
      stage = 'talk';
      paint();
      focusFirst();
      return;
    }
    finish();
  });
  document.addEventListener('keydown', onKey, true);
  paint();
  focusFirst();
}

/** Sends what was typed into the room's conversation (a new one when there is none). */
async function start(f) {
  const g = byId(f?.dataset.id);
  const ta = $('.pp-start-input', f);
  const text = ta?.value.trim();
  if (!g || !text) return;
  ta.value = '';
  ta.style.height = '';
  drafts[g.id] = '';
  closeMenu();
  syncMirror(ta, g);
  const id = curConvOf(g);
  if (id) {
    syncActive(id);
    await acts.send(text);
  } else {
    await acts.startGroup(g, text, {
      stay: true,
      created: (nid) => {
        convPick[g.id] = nid;
        saveConvPick();
      },
    });
  }
  schedule();
  $('.pp-start-input', root)?.focus();
}

async function onClick(e) {
  const a = e.target.closest('[data-gp]');
  if (!a) return;
  const id = a.dataset.id;
  switch (a.dataset.gp) {
    case 'new':
      showGroups({ mode: 'create' });
      break;
    case 'open':
      showGroups({ mode: 'detail', id });
      break;
    case 'back':
      showGroups({ mode: 'list' });
      break;
    case 'back-detail':
      showGroups(byId(id) ? { mode: 'detail', id } : { mode: 'list' });
      break;
    case 'edit':
      showGroups({ mode: 'edit', id });
      break;
    case 'folder':
      folderOpen = !folderOpen;
      render();
      if (folderOpen) $('.gp-fm .pr-fm-item', root)?.focus();
      break;
    case 'fm-pick':
      setGroupFolder(id, a.dataset.path);
      break;
    case 'fm-none':
      setGroupFolder(id, '');
      break;
    case 'fm-open':
      pickOtherFolder(id);
      break;
    case 'panel': {
      const open = !panelOpen();
      localStorage.setItem('prism.groupPanel', String(open));
      render();
      break;
    }
    case 'new-conv':
      convPick[id] = 'new';
      saveConvPick();
      historyOpen = false;
      render();
      $('.pp-start-input', root)?.focus();
      break;
    case 'history':
      historyOpen = !historyOpen;
      render();
      if (historyOpen) $('.gp-hm .pr-fm-item', root)?.focus();
      break;
    case 'pick-conv':
      convPick[id] = a.dataset.thread;
      saveConvPick();
      historyOpen = false;
      render();
      break;
    case 'full':
      historyOpen = false;
      acts.openThread?.(a.dataset.thread, { full: true });
      break;
    case 'stop':
      acts.stop?.();
      break;

    case 'fresh-done':
      page.fresh = false;
      render();
      $('.pp-start-input', root)?.focus();
      break;
    case 'member': {
      const g = byId(id);
      if (g) memberDialog(g, +a.dataset.i);
      break;
    }
    case 'add-member': {
      const g = byId(id);
      if (g && g.members.length < 12) memberDialog(g, null);
      break;
    }
    case 'delete': {
      const g = byId(id);
      const ok = await confirmDialog({ title: t('grp.delete'), body: t('grp.deleteConfirm', { name: g?.name || '' }), confirm: t('grp.delete'), danger: true });
      if (!ok) return;
      try {
        await transport.call('delete_group', { id });
        await loadGroups();
        showGroups({ mode: 'list' });
      } catch (err) {
        emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
      }
      break;
    }
  }
}
