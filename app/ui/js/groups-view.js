// Groups page: the teams a conversation can be handed to. A group is a lead
// and up to eleven members, each on its own model with its own persona;
// writers change files, reviewers and advisors only look, image members draw.
// Pages: list → create (step 1: a name and where to start from) → detail(id)
// (step 2 the first time: set up the members, each in its own dialog; then
// the group's room: one continuous conversation) → edit(id) (name, approvals,
// limits).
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
import { roomRows, roomFeedHtml, fillRoom, WINDOW } from './group-room.js';
import { pending, readFile, readPath, compose, fileChipHtml, imageChipHtml, openLightbox, clipIcon, MAX_FILES } from './attachments.js';
import { togglePlusMenu, ATTACH_KEYS } from './plus-menu.js';
import { syncMirror, updateMenu, closeMenu, menuKey, callable } from './group-mention.js';
import { bindQuestions } from './groups.js';
import { syncApproval } from './approval.js';

let root;
let acts;
let page = { mode: 'list', id: null };
let form = null; // { group, error, busy, from }
let imageModels = null;
let folderOpen = false; // the work-folder menu on a group's page
let tick = 0; // a second's timer while the room's conversation runs
let rafPending = false;
const drafts = {}; // what is typed in each room's box, kept across renders
const roomFiles = new Map(); // group id → files attached in its box (in memory only)
// Each room's timeline: the oldest thread loaded, the first row on the page
// and which rows came in as history (no entrance for those).
const rooms = new Map(); // group id → { from, startKey, seen: Map<key, quiet>, missed }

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
    if (folderOpen && !e.target.closest('.gp-fm, [data-gp="folder"]')) {
      folderOpen = false;
      render();
    }
  });
  root.addEventListener('keydown', (e) => {
    if (folderOpen && e.key === 'Escape') {
      e.stopPropagation();
      folderOpen = false;
      render();
      $('[data-gp="folder"]', root)?.focus();
    }
  });
  initRoomInput();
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

/** The thread the room's conversation goes on in: the group's newest (null: none yet). */
const latestOf = (g) => threadsOf(g).at(-1) || null;

/** Load a thread's record the first time it is needed. */
function ensureLoaded(id) {
  const v = getView(id);
  if (!v.loaded && !v.loading) {
    v.loading = true;
    Promise.resolve(acts.loadThread?.(id)).finally(() => {
      v.loading = false;
      schedule();
    });
  }
  return v;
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
  if (id) ensureLoaded(id);
}

function render() {
  if (!root) return;
  const groups = state.groups || [];
  const sel = page.mode === 'detail' || page.mode === 'edit' ? byId(page.id) : null;
  const room = !form && sel && page.mode === 'detail' ? sel : null;
  const latest = room ? latestOf(room) : null;
  syncActive(latest?.id || null);
  const view = latest ? getView(latest.id) : null;
  const tl = room ? timeline(room, view) : null;
  const sc0 = $('.gp-feed', root);
  const stick = !sc0 || sc0.dataset.room !== room?.id || gapOf(sc0) < 90;
  let main;
  if (form) main = html`<div class="pp-scroll ag-v2-scroll gp-formscroll"><div class="pp-page gp-page" data-mode="${form.group.id ? 'edit' : 'create'}">${form.group.id ? settingsHtml() : createHtml()}</div></div>`;
  else if (sel) main = roomHtml(sel, view, tl, stick);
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
    fillRoom(sc, tl.rows.slice(tl.from), room, (id) => state.views.get(id));
    watchEarlier(room);
    const ta = $('.gp-composer .pp-start-input', root);
    if (ta) syncMirror(ta, room);
    if (sc && (sc.dataset.room !== room.id || stick)) {
      sc.dataset.room = room.id;
      sc.scrollTop = sc.scrollHeight;
      rooms.get(room.id).missed = null;
    }
    syncJump();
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

/** The group's saved threads, oldest first: together they are its one conversation. */
function threadsOf(g) {
  return (state.threads || [])
    .filter((th) => (th.group_id ? th.group_id === g.id : th.group === g.name))
    .sort((a, b) => Date.parse(a.created_at || a.updated_at) - Date.parse(b.created_at || b.updated_at));
}

/** Ids of the group's members at work in a running conversation, and that conversation. */
function workingOf(g) {
  for (const th of threadsOf(g)) {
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
  const last = latestOf(g);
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

function roomHtml(g, view, tl, stick) {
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
        <button type="button" class="gp-icon-btn" data-gp="edit" data-id="${g.id}" title="${t('grp.settings')}" aria-label="${t('grp.settings')}" data-testid="group-edit">${icon('settings-gear', 15)}</button>
      </header>
      <div class="gp-feed ag-v2-scroll" data-testid="group-feed">
        <div class="gp-feed-in">
          ${tl.earlier ? '' : introHtml(g)}
          ${page.fresh ? step2Html() : ''}
          ${roomFeedHtml(tl.rows, tl.from, { g, active: view?.loaded || view?.blocks.length ? view : null, earlier: tl.earlier })}
        </div>
      </div>
      ${page.fresh ? '' : composerHtml(g, view, tl, stick)}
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

function composerHtml(g, view, tl, stick) {
  const running = !!view?.running;
  const ph = t(view ? 'grp.room.replyPh' : 'grp.startPh', { name: g.name });
  const files = roomFiles.get(g.id) || [];
  const st = rooms.get(g.id);
  const missed = st?.missed != null ? Math.max(0, countSaid(tl.rows) - st.missed) : 0;
  return html`<form class="gp-composer" data-gp-start data-id="${g.id}" data-running="${running}" data-files="${files.some((f) => f.status === 'ready')}" data-testid="group-composer">
    <button type="button" class="pr-jump gp-jump" data-gp="jump" data-key="jump" data-show="${!stick}" data-fresh="${missed > 0}" data-testid="group-jump" aria-label="${t('chat.jump')}">${icon('chevron-down', 13)}<span>${t('chat.jump')}</span>${missed ? html`<span class="pr-jump-n">${missed}</span>` : ''}</button>
    <div class="pr-drop-veil gp-drop-veil" aria-hidden="true"><span>${clipIcon(15)}${t('att.drop')}</span></div>
    ${files.length
      ? html`<div class="pr-attach-row gp-attach-row" data-testid="group-attach-row">${files.map((f) => (f.cat === 'image' ? imageChipHtml(f, { removable: true }) : fileChipHtml(f, { removable: true })))}</div>`
      : ''}
    <div class="gp-inwrap">
      <div class="gp-mirror" data-morph="skip" aria-hidden="true"></div>
      <textarea class="pp-start-input pr-selectable" rows="1" placeholder="${ph}" spellcheck="false" data-testid="group-start-input">${drafts[g.id] || ''}</textarea>
    </div>
    <div class="gp-composer-foot">
      <button type="button" class="gp-plus" data-gp="plus" data-testid="group-plus" aria-haspopup="menu" aria-expanded="false" aria-label="${t('plus.label')}" title="${t('plus.label')} · ${ATTACH_KEYS}">${icon('plus', 16)}</button>
      <span class="pp-start-hint"><span>${running ? t('grp.room.interjectHint') : t(`grp.reply.hint.${g.reply || 'auto'}`)}</span>${callable(g).length > 1 ? html`<span class="pp-dot">·</span><span>${t('grp.room.atHint')}</span>` : ''}</span>
      ${running
        ? html`<button type="button" class="gp-send is-stop" data-gp="stop" data-testid="group-stop" title="${t('composer.stop')}" aria-label="${t('composer.stop')}"><span class="gp-stop-sq" aria-hidden="true"></span></button>`
        : html`<button type="submit" class="gp-send" data-testid="group-start" title="${t('composer.send')}" aria-label="${t('composer.send')}">${icon('arrow-up', 15)}</button>`}
    </div>
    <input type="file" class="gp-file" multiple hidden tabindex="-1" aria-hidden="true" data-morph="skip" />
  </form>`;
}

// ── the room's timeline: one conversation, the newest part on the page ─────

/** Messages said in the room so far (for the "new" count on the jump pill). */
const countSaid = (rows) => rows.reduce((n, r) => n + (r.me || r.say ? 1 : 0), 0);
const gapOf = (sc) => sc.scrollHeight - sc.scrollTop - sc.clientHeight;

/**
 * The rows of the room's conversation and the window on the page. The
 * newest thread is always loaded; older ones load as the view scrolls up.
 */
function timeline(g, view) {
  const threads = threadsOf(g);
  let st = rooms.get(g.id);
  if (!st) {
    st = { from: Math.max(0, threads.length - 1), startKey: null, seen: new Map(), missed: null, shown: false, quietNext: false };
    rooms.set(g.id, st);
  }
  // A new thread comes after the ones on the page; the first one of all starts the timeline.
  if (st.from >= threads.length) st.from = Math.max(0, threads.length - 1);
  const segs = threads.slice(st.from).map((th) => ({ th, view: th.id === view?.id ? view : ensureLoaded(th.id) }));
  const rows = roomRows(segs, g);
  // History (the first paint, earlier rows) comes in still; new messages enter.
  for (const r of rows) {
    if (!st.seen.has(r.key)) st.seen.set(r.key, !st.shown || st.quietNext);
    r.quiet = st.seen.get(r.key);
  }
  st.quietNext = false;
  st.said = countSaid(rows);
  if (rows.length && segs.every((x) => x.view.loaded)) st.shown = true;
  const at = st.startKey == null ? -1 : rows.findIndex((r) => r.key === st.startKey);
  const from = at >= 0 ? at : Math.max(0, rows.length - WINDOW);
  st.startKey = rows[from]?.key ?? null;
  return { rows, from, earlier: from > 0 || st.from > 0 };
}

let earlierIO = null;
let earlierBusy = false;

/** The "earlier" line at the top loads more when it comes near the view. */
function watchEarlier(g) {
  const el = $('[data-gp="earlier"]', root);
  const sc = $('.gp-feed', root);
  if (!el || !sc || el._watched) return;
  el._watched = true;
  earlierIO?.disconnect();
  earlierIO = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && requestAnimationFrame(() => loadEarlier(g.id)), { root: sc, rootMargin: '600px 0px 0px 0px' });
  earlierIO.observe(el);
}

/** Older rows above the window: from the threads loaded, else the next older thread. */
async function loadEarlier(id) {
  const g = byId(id);
  const st = rooms.get(id);
  const sc = $('.gp-feed', root);
  if (!g || !st || !sc || earlierBusy || state.view !== 'groups' || page.id !== id) return;
  earlierBusy = true;
  try {
    const latest = latestOf(g);
    let tl = timeline(g, latest ? getView(latest.id) : null);
    if (tl.from === 0 && st.from > 0) {
      st.from--;
      const th = threadsOf(g)[st.from];
      ensureLoaded(th.id);
      await waitLoaded(th.id);
      st.quietNext = true;
      tl = timeline(g, latest ? getView(latest.id) : null);
    }
    if (tl.from > 0) st.startKey = tl.rows[Math.max(0, tl.from - WINDOW)].key;
    st.quietNext = true;
    // WebKit has no scroll anchoring: keep the view where it was by hand.
    const before = sc.scrollHeight;
    const top = sc.scrollTop;
    render();
    sc.scrollTop = top + (sc.scrollHeight - before);
  } finally {
    earlierBusy = false;
  }
  // Still near the top (short rows): keep going.
  requestAnimationFrame(() => {
    const el = $('[data-gp="earlier"]', root);
    if (el && el.getBoundingClientRect().bottom > sc.getBoundingClientRect().top - 600) loadEarlier(id);
  });
}

function waitLoaded(id) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const check = () => (getView(id).loaded || Date.now() - t0 > 8000 ? resolve() : setTimeout(check, 40));
    check();
  });
}

/** The jump pill shows once the view has left the newest message. */
function syncJump() {
  const sc = $('.gp-feed', root);
  const pill = $('[data-gp="jump"]', root);
  if (!sc || !pill) return;
  const away = gapOf(sc) > 32;
  pill.dataset.show = String(away);
  const st = rooms.get(page.id);
  if (st && !away) st.missed = null;
  else if (st && st.missed == null) st.missed = st.said || 0;
}

// ── the room's box: text, @, files and pictures ─────────────────────────────

const filesOf = (g) => {
  if (!roomFiles.has(g.id)) roomFiles.set(g.id, []);
  return roomFiles.get(g.id);
};

/** Attach DOM files (picker, drop, paste) to the room's box. */
function addFiles(g, list) {
  const files = filesOf(g);
  const room = MAX_FILES - files.length;
  if (room <= 0 || list.length > room) emit('toast', { level: 'warning', text: t('att.tooMany', { n: MAX_FILES }) });
  for (const file of list.slice(0, Math.max(0, room))) attachWith(g, pending(file.name, file.size, file.type), () => readFile(file));
}

/** Attach files by path (the Tauri window's drag-drop). */
function addPaths(g, paths) {
  const files = filesOf(g);
  const room = MAX_FILES - files.length;
  if (paths.length > room) emit('toast', { level: 'warning', text: t('att.tooMany', { n: MAX_FILES }) });
  for (const p of paths.slice(0, Math.max(0, room))) attachWith(g, pending(String(p).split(/[\\/]/).pop(), null), () => readPath(p));
}

function attachWith(g, item, read) {
  const files = filesOf(g);
  // The same file again is read again in place.
  const same = files.find((f) => f.name === item.name && (item.size == null || f.size == null || f.size === item.size));
  if (same) {
    Object.assign(same, { status: 'loading', error: null });
    item = same;
  } else files.push(item);
  render();
  read()
    .then((res) => Object.assign(item, res, { status: 'ready' }))
    .catch((e) => Object.assign(item, { status: 'error', error: e?.code || 'read_failed' }))
    .finally(() => state.view === 'groups' && render());
}

/** The room shown now (its box takes drops and pastes). */
const shownRoom = () => (state.view === 'groups' && !form && page.mode === 'detail' && !page.fresh ? byId(page.id) : null);

function initRoomInput() {
  root.addEventListener('paste', (e) => {
    const g = shownRoom();
    if (!g || !e.target.closest?.('.gp-composer')) return;
    const list = [...(e.clipboardData?.files || [])];
    if (!list.length) return;
    e.preventDefault();
    addFiles(g, list);
  });
  root.addEventListener('change', (e) => {
    if (!e.target.matches?.('.gp-file')) return;
    const g = byId(e.target.closest('form')?.dataset.id);
    const list = [...e.target.files];
    e.target.value = '';
    if (g && list.length) addFiles(g, list);
    $('.gp-composer .pp-start-input', root)?.focus();
  });
  root.addEventListener('scroll', (e) => {
    if (e.target.matches?.('.gp-feed')) syncJump();
  }, true);
  root.addEventListener('click', (e) => {
    const img = e.target.closest('[data-att="view"]');
    if (img) return openLightbox(img.getAttribute('src'), img.getAttribute('alt') || '');
    const x = e.target.closest('.gp-composer [data-att="remove"]');
    if (x) {
      const g = byId(x.closest('form')?.dataset.id);
      if (!g) return;
      roomFiles.set(g.id, filesOf(g).filter((f) => f.id !== x.dataset.id));
      render();
      $('.gp-composer .pp-start-input', root)?.focus();
    }
  });
  // ⌘U attaches here too.
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || (e.key !== 'u' && e.key !== 'U') || !shownRoom()) return;
    e.preventDefault();
    $('.gp-composer .gp-file', root)?.click();
  }, true);
  // Drop anywhere on the room: the box shows it takes files.
  const veil = (on) => {
    const f = $('.gp-composer', root);
    if (f) f.dataset.drop = String(!!on);
  };
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let depth = 0;
  root.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || !shownRoom()) return;
    e.preventDefault();
    depth++;
    veil(true);
  });
  root.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !shownRoom()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  root.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth || !e.relatedTarget) {
      depth = 0;
      veil(false);
    }
  });
  root.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    veil(false);
    const g = shownRoom();
    if (g) addFiles(g, [...e.dataTransfer.files]);
  });
  const ev = window.__TAURI__?.event;
  if (ev?.listen) {
    ev.listen('tauri://drag-enter', () => shownRoom() && veil(true)).catch(() => {});
    ev.listen('tauri://drag-leave', () => veil(false)).catch(() => {});
    ev.listen('tauri://drag-drop', (e) => {
      veil(false);
      const g = shownRoom();
      const paths = e.payload?.paths || [];
      if (g && paths.length) addPaths(g, paths);
    }).catch(() => {});
  }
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

/** The group's own folder differs from where its conversation runs: a new thread there. */
function folderMoved(g, th) {
  if (typeof g.folder !== 'string') return false;
  if (!g.folder) return !isScratch(th.cwd || '');
  return g.folder.replace(/\/+$/, '') !== String(th.cwd || '').replace(/\/+$/, '');
}

/** Sends what was typed (and attached) into the room's conversation. */
async function start(f) {
  const g = byId(f?.dataset.id);
  const ta = $('.pp-start-input', f);
  if (!g || !ta) return;
  const prompt = ta.value.trim();
  const files = filesOf(g);
  if (files.some((x) => x.status === 'loading')) return;
  const ready = files.filter((x) => x.status === 'ready');
  if (!prompt && !ready.length) return;
  const msg = compose(prompt, files);
  const meta = { title: prompt || ready[0]?.name || '', images: msg.images, imageMeta: msg.imageMeta };
  ta.value = '';
  ta.style.height = '';
  drafts[g.id] = '';
  roomFiles.set(g.id, []);
  closeMenu();
  syncMirror(ta, g);
  // Sending brings the view back to the newest message.
  const sc = $('.gp-feed', root);
  if (sc) sc.dataset.room = '';
  const latest = latestOf(g);
  if (latest && !folderMoved(g, latest)) {
    syncActive(latest.id);
    await acts.send(msg.text, msg.images, meta);
  } else {
    await acts.startGroup(g, msg.text, { stay: true, images: msg.images, meta });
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
    case 'full':
      // The steps behind a message: the full conversation view, that message shown.
      acts.openThread?.(a.dataset.thread, { full: true, reveal: a.dataset.block ? +a.dataset.block : null, member: a.dataset.member || null });
      break;
    case 'earlier':
      loadEarlier(page.id);
      break;
    case 'jump': {
      const sc = $('.gp-feed', root);
      if (!sc) break;
      const top = sc.scrollHeight - sc.clientHeight;
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';
      if (still) sc.scrollTop = top;
      else sc.scrollTo({ top, behavior: 'smooth' });
      break;
    }
    case 'plus':
      togglePlusMenu(a, { onAttach: () => $('.gp-composer .gp-file', root)?.click() });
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
