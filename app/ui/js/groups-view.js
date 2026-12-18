// Groups page: the teams a conversation can be handed to. A group is a lead
// and up to eleven members, each on its own model with its own persona;
// writers change files, reviewers and advisors only look, image members draw.
// Pages: list → create (step 1: a name, the work folder and where to start
// from) → detail(id) (step 2 the first time: set up the members, each in its
// own dialog; then talk in the room). The info panel beside the room edits the
// group in place; edit(id) just opens it.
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
  initPanel();
}

/** Shows a page: {mode:'list'} | {mode:'create'} | {mode:'detail'|'edit', id, fresh?}. */
export async function showGroups(next = { mode: 'list' }) {
  // The group's settings live in its info panel now.
  if (next.mode === 'edit') return showSettings(next.id);
  resetPanel();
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
  if (page.mode === 'create' || (page.mode === 'list' && !state.groups.length)) form = { group: blank(), error: '', busy: false, from: 'team', folder: startFolder() };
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

/** Projects, recent folders, a scratch folder or another folder. `ns`
 *  'pp': the same menu under a row of the info panel or the create form. */
function folderMenuHtml(g, ns = 'gp') {
  const { path } = groupFolder(g);
  const cur = path && !isScratch(path) ? path : null;
  const seen = new Set();
  const item = (p, name, sub, ico) => {
    seen.add(p);
    return html`<button type="button" class="pr-fm-item" role="menuitem" data-${ns}="fm-pick" data-id="${g.id}" data-path="${p}" data-current="${p === cur}" title="${p}">
      <span class="pr-fm-ico">${icon(ico, 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${name}</span><span class="pr-fm-path">${sub}</span></span>
      ${p === cur ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>`;
  };
  const projects = (state.projects || []).map((pr) => item(pr.cwd, pr.name, `${shortPath(pr.cwd)}/${basename(pr.cwd)}`, 'folder'));
  const recent = recentFolders().filter((r) => !seen.has(r.path)).map((r) => item(r.path, basename(r.path) || r.path, shortPath(r.path), 'history'));
  const extra = cur && !seen.has(cur) ? item(cur, basename(cur) || cur, shortPath(cur), 'folder') : '';
  return html`<div class="pr-fm ${ns === 'pp' ? 'gp-pop' : 'gp-fm'}" role="menu" ${ns === 'pp' ? html`data-exit data-key="pop-folder" data-up="${popUp}"` : ''}>
    <button type="button" class="pr-fm-item" role="menuitem" data-${ns}="fm-none" data-id="${g.id}" data-current="${!cur}">
      <span class="pr-fm-ico">${icon('message', 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${t('grp.scratch')}</span><span class="pr-fm-path">${t('grp.scratchSub')}</span></span>
      ${!cur ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>
    <div class="pr-fm-sep"></div>
    ${extra}
    ${projects.length ? html`<div class="pr-fm-label">${t('folder.projects')}</div>${projects}` : ''}
    ${recent.length ? html`<div class="pr-fm-label">${t('folder.recent')}</div>${recent}` : ''}
    <div class="pr-fm-sep"></div>
    <button type="button" class="pr-fm-item is-action" role="menuitem" data-${ns}="fm-open" data-id="${g.id}"><span class="pr-fm-ico">${icon('folder-plus', 14)}</span><span class="pr-fm-name">${t('folder.open')}</span></button>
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
  if (form) main = html`<div class="pp-scroll ag-v2-scroll gp-formscroll"><div class="pp-page gp-page" data-mode="create">${createHtml()}</div></div>`;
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
// (g-profile) Everything about the group is edited here, where it is shown:
// the name and the line under it turn into fields, each "how it works" row
// opens a small menu under it, a member's model is a menu of its own, and a
// pick saves at once (a check fades in where the chevron was). Delete is at
// the foot. Like Linear's property rows and WhatsApp's group info; notes in
// v03-work/research/group-panel-design.md.

let pop = null; // the open menu: 'folder' | 'cost' | 'reply' | 'approval' | 'model:<i>' | 'create-folder'
let popUp = false; // it opens above its row (no room below)
let editing = null; // 'name' | 'desc': a field at the top of the panel
let saved = null; // the row that just saved: its check shows for a moment
let savedTimer = 0;
let announce = ''; // what a screen reader hears after a save
let peek = false; // narrow windows: the panel over the room (the header's gear)

const POLICY_ICON = { always_ask: 'shield-check', dangerous_only: 'shield', full_auto: 'bolt' };
const COST_PRESETS = [1, 2, 5, 10, 20];
const money = (n) => `$${+(+n || 0).toFixed(2)}`;

function panelOpen() {
  return localStorage.getItem('prism.groupPanel') !== 'false';
}

function resetPanel() {
  pop = null;
  popUp = false;
  editing = null;
  peek = false;
}

/** The header's gear: a group's settings are its info panel. */
async function showSettings(id) {
  localStorage.setItem('prism.groupPanel', 'true');
  await showGroups(byId(id) ? { mode: 'detail', id } : { mode: 'list' });
  // Only a narrow window hides the panel; there it opens over the room.
  peek = !!window.matchMedia?.('(max-width: 980px)').matches;
  render();
  $('.gp-panel .gp-p-name', root)?.focus();
}

function panelHtml(g, work) {
  const b = g.budgets || {};
  const { path } = groupFolder(g);
  const none = !path || isScratch(path);
  const reply = g.reply || 'auto';
  const row = (which, ico, label, value, menu, title = '') => html`<div class="gp-p-rwrap" data-key="pr-${which}">
      <button type="button" class="gp-p-row" data-pp="pop" data-which="${which}" aria-haspopup="menu" aria-expanded="${pop === which}" data-saved="${saved === which}" title="${title}" data-testid="group-row-${which}">
        ${icon(ico, 13)}<span class="gp-p-label">${label}</span><b class="gp-p-val">${value}</b><span class="gp-p-end" aria-hidden="true">${icon('chevron-down', 12)}${icon('check', 12)}</span>
      </button>
      ${pop === which ? menu() : ''}
    </div>`;
  return html`<aside class="gp-panel ag-v2-scroll" data-peek="${peek}" data-testid="group-panel" aria-label="${t('grp.info')}">
    <button type="button" class="gp-icon-btn gp-p-x" data-pp="peek-close" aria-label="${t('common.close')}" title="${t('common.close')}">${icon('x', 14)}</button>
    <div class="gp-p-top">
      ${facesHtml(g.members, { max: 5, size: 40, lead: g.lead, working: work.ids })}
      ${editing === 'name'
        ? html`<input class="gp-p-edit is-name" data-pp-edit="name" type="text" value="${g.name}" maxlength="60" aria-label="${t('grp.f.groupName')}" spellcheck="false" autocomplete="off" data-testid="group-name-edit" />`
        : html`<button type="button" class="gp-p-name" data-pp="edit" data-which="name" data-saved="${saved === 'name'}" title="${t('grp.p.rename')}" data-testid="group-name-btn"><h2>${g.name}</h2><span class="gp-p-pen" aria-hidden="true">${icon('pencil', 12)}${icon('check', 12)}</span></button>`}
      ${editing === 'desc'
        ? html`<input class="gp-p-edit is-desc" data-pp-edit="desc" type="text" value="${g.description || ''}" maxlength="140" placeholder="${t('grp.descPh')}" aria-label="${t('grp.f.desc')}" spellcheck="false" autocomplete="off" data-testid="group-desc-edit" />`
        : html`<button type="button" class="gp-p-desc" data-pp="edit" data-which="desc" data-empty="${!g.description}" data-saved="${saved === 'desc'}" title="${t('grp.p.editDesc')}" data-testid="group-desc-btn"><span>${g.description || t('grp.p.addDesc')}</span><span class="gp-p-pen" aria-hidden="true">${icon('pencil', 11)}${icon('check', 11)}</span></button>`}
      <span class="gp-p-count">${t('grp.nMembers', { n: g.members.length })}</span>
    </div>
    <div class="gp-p-sec" data-testid="group-members">
      <div class="gp-p-head"><span>${t('grp.members')}</span>
        <button type="button" class="gp-p-add" data-gp="add-member" data-id="${g.id}" data-testid="group-add-member" ${g.members.length >= 12 ? 'disabled' : ''}>${icon('plus', 12)}<span>${t('grp.addMember')}</span></button>
      </div>
      ${g.members.map((m, i) => html`<div class="gp-p-member" data-key="pm-${m.id}" data-pop="${pop === `model:${i}`}" data-testid="group-member-row">
        <button type="button" class="gp-p-mmain" data-gp="member" data-id="${g.id}" data-i="${i}" title="${t('grp.editMember')}">
          ${faceHtml(m, { size: 32, lead: m.id === g.lead, state: work.ids.has(m.id) ? 'working' : '' })}
          <span class="gp-p-mtext">
            <b>${m.name}${m.id === g.lead ? html`<em>${t('grp.lead')}</em>` : ''}</b>
            <small>${kindLabel(m)}</small>
          </span>
        </button>
        <button type="button" class="gp-p-model pr-mono" data-pp="pop" data-which="model:${i}" aria-haspopup="menu" aria-expanded="${pop === `model:${i}`}" data-saved="${saved === `model:${i}`}" title="${t('grp.p.changeModel')} · ${m.provider} · ${m.model}" data-testid="group-member-model">
          <span>${modelLabel(m.provider, m.model)}</span><span class="gp-p-end" aria-hidden="true">${icon('chevron-down', 11)}${icon('check', 11)}</span>
        </button>
        ${pop === `model:${i}` ? modelMenuHtml(g, i) : ''}
      </div>`)}
    </div>
    <div class="gp-p-sec">
      <div class="gp-p-head"><span>${t('grp.howItWorks')}</span></div>
      ${row('folder', 'folder', t('grp.folderRow'), none ? t('grp.scratch') : folderLabel(path), () => folderMenuHtml(g, 'pp'), none ? t('grp.scratchSub') : path)}
      ${row('cost', 'coins', t('grp.costRow'), money(b.max_cost_usd), () => costMenuHtml(g))}
      ${row('reply', 'message', t('grp.reply.label'), t(`grp.reply.${reply}`), () => replyMenuHtml(g))}
      ${row('approval', 'shield', t('grp.approvals'), t(`policy.${g.approval_policy}`), () => approvalMenuHtml(g))}
      <p class="gp-p-note">${t('grp.autoLimits')}</p>
    </div>
    <div class="gp-p-foot">
      <button type="button" class="gp-p-delete" data-gp="delete" data-id="${g.id}" data-testid="group-delete">${icon('trash', 13)}<span>${t('grp.delete')}</span></button>
    </div>
    <span class="gp-sr" role="status" aria-live="polite">${announce}</span>
  </aside>`;
}

/** A menu under a row: the rows' choices, a line about them at the foot. */
function popHtml(which, label, items, foot = '') {
  return html`<div class="pr-fm gp-pop" role="menu" aria-label="${label}" data-exit data-key="pop-${which}" data-up="${popUp}" data-testid="group-pop">
    ${items}${foot ? html`<p class="gp-pop-foot">${foot}</p>` : ''}
  </div>`;
}

function choiceHtml(which, v, on, ico, name, sub = '') {
  return html`<button type="button" class="pr-fm-item${sub ? '' : ' is-action'}" role="menuitemradio" aria-checked="${on}" data-current="${on}" data-pp="pick" data-which="${which}" data-v="${v}">
    ${ico ? html`<span class="pr-fm-ico">${icon(ico, 14)}</span>` : ''}
    <span class="pr-fm-text"><span class="pr-fm-name">${name}</span>${sub ? html`<span class="gp-pop-sub">${sub}</span>` : ''}</span>
    <span class="pr-fm-check">${on ? icon('check', 13) : ''}</span>
  </button>`;
}

function replyMenuHtml(g) {
  const cur = g.reply || 'auto';
  return popHtml('reply', t('grp.reply.label'), REPLY_MODES.map((v) => choiceHtml('reply', v, cur === v, REPLY_ICON[v], t(`grp.reply.${v}`), t(`grp.reply.${v}Desc`))), t('grp.reply.atAlways'));
}

function approvalMenuHtml(g) {
  return popHtml('approval', t('grp.approvals'), POLICIES.map((p) => choiceHtml('approval', p, g.approval_policy === p, POLICY_ICON[p], t(`policy.${p}`), t(`policy.${p}Desc`))), t('grp.approvalsHint'));
}

/** Amounts to pick, or one of your own. */
function costMenuHtml(g) {
  const cur = +g.budgets?.max_cost_usd || 5;
  const own = !COST_PRESETS.includes(cur);
  return popHtml('cost', t('grp.costRow'), html`
    ${COST_PRESETS.map((n) => choiceHtml('cost', n, cur === n, '', money(n)))}
    <div class="pr-fm-sep"></div>
    <div class="gp-pop-own" data-current="${own}">
      <span class="gp-pop-own-l">${t('grp.p.custom')}</span>
      <span class="gp-pop-money"><span>$</span><input type="number" min="0.01" step="0.5" inputmode="decimal" value="${cur}" data-pp-cost aria-label="${t('grp.p.customCost')}" data-testid="group-cost-in" /></span>
      <button type="button" class="pp-ghost is-sm gp-pop-set" data-pp="cost-set" data-testid="group-cost-set">${t('grp.p.set')}</button>
    </div>`, t('grp.costHint'));
}

/** A member's model, by provider (image models for an image member). */
function modelMenuHtml(g, i) {
  const m = g.members[i];
  const which = `model:${i}`;
  const list = m.kind === 'image' ? (imageModels || []).map((x) => [x.provider, x.id, x.name]) : chatModels();
  const byProvider = new Map();
  for (const [pid, id, name] of list) {
    if (!byProvider.has(pid)) byProvider.set(pid, []);
    byProvider.get(pid).push([id, name]);
  }
  const known = list.some(([pid, id]) => pid === m.provider && id === m.model);
  return popHtml(which, t('grp.p.changeModel'), html`
    ${!known && m.model ? choiceHtml(which, JSON.stringify([m.provider, m.model]), true, '', `${providerLabel(m.provider)} · ${m.model}`) : ''}
    ${[...byProvider].map(([pid, ids]) => html`<div class="pr-fm-label">${providerLabel(pid)}</div>${ids.map(([id, name]) => choiceHtml(which, JSON.stringify([pid, id]), pid === m.provider && id === m.model, '', name || modelLabel(pid, id)))}`)}`);
}

// ── panel behaviour ──

function initPanel() {
  root.addEventListener('click', onPanelClick);
  root.addEventListener('keydown', onPanelKey);
  root.addEventListener('focusout', (e) => {
    if (e.target.matches?.('[data-pp-edit]') && editing) commitEdit();
  });
  document.addEventListener('pointerdown', (e) => {
    if (pop && !e.target.closest('.gp-pop, [data-pp="pop"]')) {
      pop = null;
      render();
    }
    if (peek && !e.target.closest('.gp-panel, [data-gp="edit"], .pr-modal-layer')) {
      peek = false;
      render();
    }
  });
}

const rowOf = (which) => $(`[data-pp="pop"][data-which="${which}"]`, root);

function openPop(which) {
  capture(); // the create form: keep what is typed across the re-render
  pop = which;
  popUp = false;
  render();
  const menu = $('.gp-pop', root);
  if (!menu) return;
  // No room below: open above the row, else scroll the menu into view.
  const host = menu.closest('.gp-panel, .gp-formscroll');
  if (host) {
    const r = menu.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    const ar = menu.parentElement.getBoundingClientRect();
    if (r.bottom > hr.bottom - 8) {
      if (ar.top - hr.top > r.height + 12) {
        popUp = true;
        render();
      } else menu.scrollIntoView({ block: 'nearest' });
    }
  }
  ($('[aria-checked="true"], [data-current="true"]', menu) || $('[role^="menuitem"]', menu))?.focus({ preventScroll: true });
}

function closePop(refocus = true) {
  capture();
  const which = pop;
  pop = null;
  popUp = false;
  render();
  if (refocus && which) rowOf(which)?.focus();
}

/** Saves a change to the group; the row shows a check for a moment. */
async function patch(id, key, change, what = '', value = '') {
  const g = byId(id);
  if (!g) return;
  const next = structuredClone(g);
  change(next);
  try {
    await saveGroup(next);
    saved = key;
    announce = t('grp.p.savedAs', { what, v: value });
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => {
      saved = null;
      announce = '';
      if (state.view === 'groups' && !form) render();
    }, 1600);
  } catch (err) {
    emit('toast', { level: 'error', text: t('err.generic', { e: err.message || String(err) }) });
  }
  if (state.view === 'groups' && !form) render();
}

function pick(which, v) {
  const g = byId(page.id);
  closePop();
  if (!g) return;
  if (which === 'reply' && v !== (g.reply || 'auto')) patch(g.id, which, (n) => (n.reply = v), t('grp.reply.label'), t(`grp.reply.${v}`));
  else if (which === 'approval' && v !== g.approval_policy) patch(g.id, which, (n) => (n.approval_policy = v), t('grp.approvals'), t(`policy.${v}`));
  else if (which === 'cost' && +v !== +g.budgets.max_cost_usd) patch(g.id, which, (n) => (n.budgets.max_cost_usd = +v), t('grp.costRow'), money(v));
  else if (which.startsWith('model:')) {
    const i = +which.slice(6);
    const [p, m] = JSON.parse(v);
    const cur = g.members[i];
    if (cur && (cur.provider !== p || cur.model !== m)) {
      patch(g.id, which, (n) => Object.assign(n.members[i], { provider: p, model: m }), cur.name, modelLabel(p, m));
    }
  }
}

function setCost() {
  const g = byId(page.id);
  const v = parseFloat($('[data-pp-cost]', root)?.value);
  if (!g) return;
  if (!(v > 0)) {
    emit('toast', { level: 'error', text: t('grp.p.costBad') });
    $('[data-pp-cost]', root)?.focus();
    return;
  }
  const n = Math.round(v * 100) / 100;
  closePop();
  if (n !== +g.budgets.max_cost_usd) patch(g.id, 'cost', (x) => (x.budgets.max_cost_usd = n), t('grp.costRow'), money(n));
}

/** A folder from the menu: the group's (saved), or the new group's in the create form. */
function folderPicked(path, creating = pop === 'create-folder') {
  if (creating) {
    if (form) form.folder = path;
    closePop();
    return;
  }
  closePop();
  const g = byId(page.id);
  if (g && g.folder !== path) patch(g.id, 'folder', (n) => (n.folder = path), t('grp.folderRow'), path ? folderLabel(path) : t('grp.scratch'));
}

async function folderOther() {
  const creating = pop === 'create-folder';
  const cur = creating ? form?.folder : groupFolder(byId(page.id)).path;
  closePop(false);
  let path = null;
  if (transport.pickFolder) path = await transport.pickFolder().catch(() => null);
  else {
    const { promptDialog } = await import('./dialogs.js');
    path = await promptDialog({ title: t('folder.title'), body: t('folder.browserHint'), value: cur || '', placeholder: t('folder.placeholder'), confirm: t('folder.apply') });
  }
  if (path) folderPicked(path, creating);
  rowOf(creating ? 'create-folder' : 'folder')?.focus();
}

function startEdit(which) {
  editing = which;
  pop = null;
  render();
  const inp = $(`[data-pp-edit="${which}"]`, root);
  inp?.focus();
  inp?.select();
}

/** Enter or leaving the field saves it; Esc puts it back. An empty name is not saved. */
function commitEdit(keep = true) {
  const inp = $('[data-pp-edit]', root);
  const which = editing;
  editing = null;
  const g = byId(page.id);
  const v = inp?.value.trim() ?? '';
  const old = which === 'name' ? g?.name : g?.description || '';
  render();
  $(`.gp-panel [data-pp="edit"][data-which="${which}"]`, root)?.focus();
  if (!g || !keep || v === old || (which === 'name' && !v)) return;
  if (which === 'name') patch(g.id, 'name', (n) => (n.name = v), t('grp.f.groupName'), v);
  else patch(g.id, 'desc', (n) => (n.description = v), t('grp.f.desc'), v);
}

function onPanelClick(e) {
  const a = e.target.closest('[data-pp]');
  if (!a) return;
  switch (a.dataset.pp) {
    case 'pop':
      if (pop === a.dataset.which) closePop();
      else openPop(a.dataset.which);
      break;
    case 'pick':
      pick(a.dataset.which, a.dataset.v);
      break;
    case 'cost-set':
      setCost();
      break;
    case 'fm-pick':
      folderPicked(a.dataset.path);
      break;
    case 'fm-none':
      folderPicked('');
      break;
    case 'fm-open':
      folderOther();
      break;
    case 'edit':
      startEdit(a.dataset.which);
      break;
    case 'peek-close':
      peek = false;
      render();
      break;
  }
}

function onPanelKey(e) {
  if (e.isComposing || e.keyCode === 229) return;
  // The name and description fields.
  if (e.target.matches?.('[data-pp-edit]')) {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      commitEdit(false);
    }
    return;
  }
  const menu = e.target.closest?.('.gp-pop');
  if (!menu) {
    // Down on a row opens its menu, like a pop-up button.
    const row = e.target.closest?.('[data-pp="pop"]');
    if (row && !pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      openPop(row.dataset.which);
    } else if (e.key === 'Escape' && pop) {
      e.stopPropagation();
      closePop();
    } else if (e.key === 'Escape' && peek && e.target.closest?.('.gp-panel')) {
      e.stopPropagation();
      peek = false;
      render();
    }
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closePop();
    return;
  }
  if (e.key === 'Tab') return closePop(false);
  if (e.target.matches('[data-pp-cost]')) {
    if (e.key === 'Enter') {
      e.preventDefault();
      setCost();
    }
    return;
  }
  const items = [...menu.querySelectorAll('[role^="menuitem"]')];
  const k = items.indexOf(document.activeElement);
  let next = null;
  if (e.key === 'ArrowDown') next = items[(k + 1) % items.length];
  else if (e.key === 'ArrowUp') next = items[(k - 1 + items.length) % items.length];
  else if (e.key === 'Home') next = items[0];
  else if (e.key === 'End') next = items[items.length - 1];
  if (next) {
    e.preventDefault();
    next.focus();
  }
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

/** Where a new group works at first: the folder the app has open, unless
 *  that is none, a scratch folder or just the home folder. */
function startFolder() {
  const c = state.noFolder ? '' : state.cwd || '';
  if (!c || isScratch(c) || /^(\/(Users|home)\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)[\\/]?$/.test(c)) return '';
  return c;
}

/** The create form's work folder: a button with the folder menu under it. */
function createFolderHtml() {
  const path = form.folder || '';
  const none = !path || isScratch(path);
  return html`<div class="pp-field">
    <span class="pp-label">${t('grp.folderRow')}</span>
    <div class="gp-p-rwrap gp-cfolder" data-key="pr-create-folder">
      <button type="button" class="gp-cfolder-btn" data-pp="pop" data-which="create-folder" aria-haspopup="menu" aria-expanded="${pop === 'create-folder'}" title="${none ? '' : path}" data-testid="group-create-folder">
        <span class="gp-cfolder-ico">${icon(none ? 'message' : 'folder', 15)}</span>
        <span class="gp-cfolder-text"><b>${none ? t('grp.scratch') : folderLabel(path)}</b><small>${none ? t('grp.scratchSub') : `${shortPath(path)}/${basename(path)}`}</small></span>
        ${icon('chevron-down', 13)}
      </button>
      ${pop === 'create-folder' ? folderMenuHtml({ id: '', folder: path }, 'pp') : ''}
    </div>
    <span class="pp-hint">${t('grp.c.folderHint')}</span>
  </div>`;
}

/** Step 1: a name, a line about it, its work folder and what to start from. Members are step 2. */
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
        <p class="pp-sub">${t('grp.c.step1Sub')}</p>
      </header>
      <label class="pp-field">
        <span class="pp-label">${t('grp.f.groupName')}</span>
        <input class="pp-input" name="name" type="text" value="${g.name}" maxlength="60" placeholder="${t('grp.namePh')}" spellcheck="false" autocomplete="off" data-testid="group-name" />
      </label>
      <label class="pp-field">
        <span class="pp-label">${t('grp.f.desc')} <em>${t('proj.optional')}</em></span>
        <input class="pp-input" name="description" type="text" value="${g.description}" maxlength="140" placeholder="${t('grp.descPh')}" spellcheck="false" autocomplete="off" />
      </label>
      ${createFolderHtml()}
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

// ── behaviour ───────────────────────────────────────────────────────────────

/** Copies typed values into `form` before a re-render replaces the inputs. */
function capture() {
  if (!form) return;
  const g = form.group;
  const val = (n) => root.querySelector(`[name="${n}"]`)?.value;
  g.name = val('name') ?? g.name;
  g.description = val('description') ?? g.description;
  form.from = root.querySelector('input[name="from"]:checked')?.value || form.from;
}

function onChange(e) {
  if (!form || !e.target.matches('input[name="from"]')) return;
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
  g.folder = form.folder || '';
  if (!g.name) {
    form.error = t('grp.nameNeeded');
    render();
    $('[name="name"]', root)?.focus();
    return;
  }
  if (form.from === 'lead') {
    // The lead is set up first (name, model, then its questions); the group
    // is made when that dialog is finished.
    g.members = [];
    memberDialog(g, null, { lead: true, onSaved: (saved) => { form = null; showGroups({ mode: 'detail', id: saved.id, fresh: true }); } });
    return;
  }
  g.members = startingMembers(form.from);
  g.lead = g.members[0].name;
  form.busy = true;
  form.error = '';
  render();
  try {
    const saved = await saveGroup(g);
    form = null;
    showGroups({ mode: 'detail', id: saved.id, fresh: true });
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
