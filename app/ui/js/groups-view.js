// Groups page: the teams a conversation can be handed to. A group is a lead
// and up to eleven members, each on its own model with its own persona;
// writers change files, reviewers and advisors only look, image members draw.
// Pages: list → create (step 1: a name, the work folder and where to start
// from) → detail(id) (step 2 the first time: set up the members, each in one
// form; then the group's room: one continuous conversation). The info panel
// beside the room edits the group in place; edit(id) just opens it.
// With no groups yet the page is the create form.
// Same building blocks as the Projects page (pp-* styles in projects.css).

import { partControls, choicesOf } from './part-controls.js';
import { describe, redraw as redrawPlace, pressOn } from './theme-hooks.js';
import { state, emit, on, getView } from './state.js';
import { transport } from './transport.js';
import { html, morph, morphElement, toNode, $, basename, fmtDate, prefersReducedMotion, still, pace, curve } from './util.js';
import { icon, modelLogo } from './icons.js';
import { t, onLang, getLang } from './i18n.js';
import { chooseGroupIcon } from './group-icon.js';
import { initGroupIcons, withIcons, iconCommand, drawIcon, redraw, takeIcon, keepPath } from './group-icon-chat.js';
import { faceHtml, facesHtml, clusterHtml, COLORS, memberColor, initial } from './faces.js';
import { confirmDialog } from './dialogs.js';
import { enabledOf, providerLabel } from './providers/core.js';
import { modelLabel } from './picker.js';
import { folderLabel, projectFor, recentFolders, shortPath, isScratch } from './projects.js';
import { roomRows, roomFeedHtml, fillRoom, WINDOW, toggleOpen } from './group-room.js';

import { exportGroup } from './export.js';
import { KW_ICON, kwMenuHtml, kwEntries, keepRowHtml, rowRunOf, reviewPending } from './persist-rows.js';
import { plusKeyHtml, sendKeyHtml } from './composer-parts.js';
import { runOf, isActive, statusOf, pauseAll, openPending, awaySummary, dismissAway, anyActive, groupRun, kwAct as sharedKwAct, answerReq } from './persist.js';
import { pending, readFile, readPath, compose, fileChipHtml, imageChipHtml, openLightbox, clipIcon, MAX_FILES } from './attachments.js';
import { togglePlusMenu, ATTACH_KEYS } from './plus-menu.js';
import { keepChipHtml, openKeepPop, closeKeepPop, isKeepPopOpen, syncKeepPop, hoursLabel } from './keep-chip.js';
import { syncMirror, syncNotes, updateMenu, closeMenu, menuKey, callable } from './group-mention.js';
import { bindQuestions } from './groups.js';
import { closestOf, drawPart, updatePart, hasPart, partQuery } from './parts.js';
import { roomProps, keepData, loadConnectors, setServer } from './composer-part.js';
import { syncApproval, approvalHint } from './approval.js';
import { openMenuAt } from './contextmenu.js';
import { isFocused } from './power.js';

let root;
let acts;
let page = { mode: 'list', id: null };
let form = null; // { group, error, busy, from }
let imageModels = null;
let folderOpen = false; // the work-folder menu on a group's page
let roomEl = null; // the room's box, when the theme draws it (the `composer` part)
let keepAsked = 0; // counts openings of Keep working's pop-over there
let dragging = false; // files are being dragged over the window
let tick = 0; // a second's timer while the room's conversation runs
let rafPending = false;
let need = 0; // what the next frame repaints: 1 = the room's live thread only, 2 = the whole page
let pageHtml = ''; // the page's last markup: a render that changes nothing patches nothing
let rowsSig = ''; // the room's rows at the last full render (a new row needs one: jump count, list)
// When the page last changed place (the Groups page shown, another room):
// the box's parts (the run's row, the chip, the files) come in with the room,
// still, for a moment; after that they open and fold their room (data-reveal).
let shownAt = 0;
let shownId = null;
const drafts = {}; // what is typed in each room's box, kept across renders
// Keep working: on or off per room (unset: the group's "always on"), the
// done-when typed in its chip's popover, and the open status menu ('pill' | 'row').
const keepOn = new Map();
const keepDone = {};
let kwPop = null;
const roomFiles = new Map(); // group id → files attached in its box (in memory only)
// Each room's timeline: the oldest thread loaded, the first row on the page
// and which rows came in as history (no entrance for those).
const rooms = new Map(); // group id → { from, startKey, seen: Map<key, true | ms first shown>, missed, typingAt }
// A new message's entrance (ppIn) is over by then; after that it is history
// too, so showing the room again (display: none → flex restarts every CSS
// animation) doesn't replay it.
const ENTER_MS = 400;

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
  bindQuestions(root, (card, a) => answerReq(card.dataset.thread, card.dataset.request, a ? { text: a.note, picks: a.picks } : {}));
  describeGroups();
  partControls(root);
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
    if (e.target.matches?.('.gp-composer .pp-start-input')) syncMirror(e.target, byId(e.target.closest('form')?.dataset.id), true);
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
    if (kwPop && e.key === 'Escape') {
      e.stopPropagation();
      kwPop = null;
      render();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (folderOpen && !e.target.closest('.gp-fm, [data-gp="folder"]')) {
      folderOpen = false;
      render();
    }
    if (kwPop && !closestOf(e, '.gp-kw-menu, [data-gp="kw-pop"]')) {
      kwPop = null;
      render();
    }
  });
  // A question that waits as a pending request: answered from the room.
  root.addEventListener('submit', (e) => {
    const f = e.target.closest('[data-kw-answer]');
    if (!f) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const text = f.querySelector('input')?.value.trim();
    answerReq(f.dataset.thread, f.dataset.kwAnswer, { text: text || null });
  }, true);
  root.addEventListener('keydown', (e) => {
    if (folderOpen && e.key === 'Escape') {
      e.stopPropagation();
      folderOpen = false;
      render();
      $('[data-gp="folder"]', root)?.focus();
    }
  });
  initRoomInput();
  initGroupIcons({ onChange: () => state.view === 'groups' && !form && schedule(), isShown: (id) => state.view === 'groups' && page.id === id && isFocused() });
  const rerender = () => state.view === 'groups' && !form && render();
  on('groups', rerender);
  // The notes' names came, or are others now.
  on('notes', () => state.view === 'groups' && syncNotes($('.gp-composer .pp-start-input', root), true));
  on('cwd', rerender);
  on('projects', rerender);
  on('threads', rerender);
  on('turn-complete', rerender);
  on('attention', rerender);
  addEventListener('focus', () => state.view === 'groups' && !form && schedule());
  on('group', (id) => state.view === 'groups' && !form && schedule());
  on('parts', () => {
    // The old theme's box was let go of: its element goes too.
    roomEl?.remove();
    roomEl = null;
    if (state.view === 'groups' && !form) schedule();
  });
  on('mcp-changed', () => roomEl?.isConnected && loadConnectors().then(drawRoomBox));
  // The room's conversation streams in like a chat: one paint per frame, and
  // only its live thread (the list, header, panel and composer stay).
  on('blocks', (id) => state.view === 'groups' && !form && id === state.activeId && schedule(1));
  on('running', (id) => state.view === 'groups' && !form && schedule());
  on('approval-hint', (id) => state.view === 'groups' && !form && id === state.activeId && schedule());
  on('config', rerender);
  // Keep working: the run's state (pill, row, list) and the person coming back.
  on('persist', () => state.view === 'groups' && !form && schedule());
  on('persist-summary', () => state.view === 'groups' && !form && schedule());
  on('persist-away', () => state.view === 'groups' && !form && schedule());
  on('models', () => state.view === 'groups' && render());
  // 台灣繁體 display: the setting changed or the converter arrived.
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
  shownAt = performance.now();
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
  const img = imageModels?.find((x) => !x.caps?.refs.min) || imageModels?.[0];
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

/** Projects, recent folders, a scratch folder or another folder. `ns`
 *  'pp': the same menu under a row of the info panel or the create form. */
function folderMenuHtml(g, ns = 'gp') {
  const { path } = groupFolder(g);
  const cur = path && !isScratch(path) ? path : null;
  const seen = new Set();
  const item = (p, name, sub, ico) => {
    seen.add(p);
    return html`<button type="button" class="pr-fm-item" role="menuitem" data-${ns}="fm-pick" data-gid="${g.id}" data-path="${p}" data-current="${p === cur}" title="${p}">
      <span class="pr-fm-ico">${icon(ico, 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${name}</span><span class="pr-fm-path">${sub}</span></span>
      ${p === cur ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>`;
  };
  const projects = (state.projects || []).map((pr) => item(pr.cwd, pr.name, `${shortPath(pr.cwd)}/${basename(pr.cwd)}`, 'folder'));
  const recent = recentFolders().filter((r) => !seen.has(r.path)).map((r) => item(r.path, basename(r.path) || r.path, shortPath(r.path), 'history'));
  const extra = cur && !seen.has(cur) ? item(cur, basename(cur) || cur, shortPath(cur), 'folder') : '';
  return html`<div class="pr-fm ${ns === 'pp' ? 'gp-pop' : 'gp-fm'}" role="menu" ${ns === 'pp' ? html`data-exit data-key="pop-folder" data-up="${popUp}"` : ''}>
    <button type="button" class="pr-fm-item" role="menuitem" data-${ns}="fm-none" data-gid="${g.id}" data-current="${!cur}">
      <span class="pr-fm-ico">${icon('message', 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${t('grp.scratch')}</span><span class="pr-fm-path">${t('grp.scratchSub')}</span></span>
      ${!cur ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>
    <div class="pr-fm-sep"></div>
    ${extra}
    ${projects.length ? html`<div class="pr-fm-label">${t('folder.projects')}</div>${projects}` : ''}
    ${recent.length ? html`<div class="pr-fm-label">${t('folder.recent')}</div>${recent}` : ''}
    <div class="pr-fm-sep"></div>
    <button type="button" class="pr-fm-item is-action" role="menuitem" data-${ns}="fm-open" data-gid="${g.id}"><span class="pr-fm-ico">${icon('folder-plus', 14)}</span><span class="pr-fm-name">${t('folder.open')}</span></button>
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

function schedule(level = 2) {
  // Not shown (another place, or the window away): no clock; back here renders anew.
  if (tick && (state.view !== 'groups' || !isFocused())) {
    clearInterval(tick);
    tick = 0;
  }
  need = Math.max(need, level);
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    const l = need;
    need = 0;
    if (state.view !== 'groups' || form) return;
    if (l === 1 && renderThread()) return;
    render();
  });
}

/** The room's rows, as far as the rest of the page cares (count, window, the newest). */
const sigOf = (tl) => `${tl.from}|${tl.earlier}|${tl.rows.length}|${tl.rows.at(-1)?.key || ''}`;

/**
 * Patches only the room's live thread: streaming answers, the typing line and
 * its clock. False when the whole page needs to render instead (a row came or
 * went, another room, a form).
 */
function renderThread() {
  threadsMemo.map.clear();
  const g = page.mode === 'detail' && !page.fresh ? byId(page.id) : null;
  const latest = g ? latestOf(g) : null;
  const sc = latest && state.activeId === latest.id ? $('.gp-feed', root) : null;
  const th = sc && sc._room === g.id ? $(`.gp-thread[data-thread="${latest.id}"]`, sc) : null;
  if (!th) return false;
  const view = getView(latest.id);
  const tl = timeline(g, view);
  if (sigOf(tl) !== rowsSig) return false;
  const stick = gapOf(sc) < 90;
  // Most events change nothing here (members' tools and thinking are not
  // shown); streaming text goes into the bubbles, outside the markup.
  const run = runOf(view);
  const away = run ? awaySummary(g.id, run, view) : null;
  const tpl = roomFeedHtml(tl.rows, tl.from, { g, models: imageModels, active: feedActive(view), earlier: tl.earlier, only: latest.id, quietTyping: quietTyping(g), away });
  if (th._html !== tpl.s) {
    th._html = tpl.s;
    pageHtml = '';
    morphElement(th, toNode(tpl));
  }
  fillRoom(th, tl.rows.slice(tl.from), g, (id) => state.views.get(id));
  noteTyping(g, th);
  if (stick) sc.scrollTop = sc.scrollHeight;
  syncJump();
  // The pill's "Working · 4 min" (the header isn't repainted while streaming).
  const pill = $('.gp-kw-pill [data-kw-text]', root);
  const st = statusOf(runOf(view));
  if (pill && st && pill.textContent !== st.text) pill.textContent = st.text;
  return true;
}

/** The view the feed treats as live (its typing line, its questions). */
const feedActive = (view) => (view?.loaded || view?.blocks.length ? view : null);

/** The typing line was already up before this paint: no entrance for it again. */
const quietTyping = (g) => {
  const at = rooms.get(g.id)?.typingAt || 0;
  return !!at && performance.now() - at > ENTER_MS;
};
function noteTyping(g, node) {
  const st = rooms.get(g.id);
  if (!st) return;
  const up = !!$('[data-key="typing"]', node);
  if (up && !st.typingAt) st.typingAt = performance.now();
  else if (!up) st.typingAt = 0;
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
  threadsMemo.map.clear();
  const groups = state.groups || [];
  const sel = page.mode === 'detail' || page.mode === 'edit' ? byId(page.id) : null;
  const room = !form && sel && page.mode === 'detail' ? sel : null;
  const latest = room ? latestOf(room) : null;
  syncActive(latest?.id || null);
  const view = latest ? getView(latest.id) : null;
  const tl = room ? timeline(room, view) : null;
  const sc0 = $('.gp-feed', root);
  const stick = !sc0 || sc0._room !== room?.id || gapOf(sc0) < 90;
  let main;
  if (form) main = html`<div class="pp-scroll ag-v2-scroll gp-formscroll"><div class="pp-page gp-page" data-mode="create">${createHtml()}</div></div>`;
  else if (sel) main = roomHtml(sel, view, tl, stick);
  else main = pickHtml(groups);
  // No groups yet: the create form alone, without an empty list beside it.
  const lone = !groups.length;
  const tpl = html`<div class="gp-shell" data-lone="${lone}" data-mode="${form ? (form.group.id ? 'edit' : 'create') : page.mode}">
    ${lone ? '' : listHtml(groups, sel?.id || (form?.group.id ?? ''))}
    <section class="gp-main">${main}</section>
  </div>`;
  if ((room?.id || null) !== shownId) {
    shownId = room?.id || null;
    shownAt = performance.now();
  }
  if (tpl.s !== pageHtml) {
    pageHtml = tpl.s;
    if (performance.now() - shownAt < 500) still(() => morph(root, tpl));
    else morph(root, tpl);
    for (const th of root.querySelectorAll('.gp-thread')) th._html = '';
  }
  rowsSig = tl ? sigOf(tl) : '';
  emit('groups-title');
  if (room) {
    const sc = $('.gp-feed', root);
    fillRoom(sc, tl.rows.slice(tl.from), room, (id) => state.views.get(id));
    if (sc) noteTyping(room, sc);
    watchEarlier(room);
    drawRoomBox();
    const ta = $('.gp-composer .pp-start-input', root);
    if (ta) {
      syncMirror(ta, room);
      syncNotes(ta);
    }
    // A property, not an attribute: the morph drops attributes its markup
    // lacks, which scrolled a reader back to the bottom on every render.
    if (sc && (sc._room !== room.id || stick)) {
      sc._room = room.id;
      sc.scrollTop = sc.scrollHeight;
      rooms.get(room.id).missed = null;
    }
    syncJump();
  }
  // The approval box docks above the room's composer (a new room has a new one).
  syncApproval();
  for (const name of ['groups-list', 'room-header', 'room-rail', 'group-create']) redrawPlace(name);
  // Keep working's popover follows its chip (and closes with it).
  syncKeepPop('group', room ? $('.gp-composer .pr-kw-chip', root) : null);
  // The typing line's clock (the live thread alone), while the room can be seen.
  const live = !!view?.running && isFocused();
  if (live && !tick) tick = setInterval(() => schedule(1), 1000);
  else if (!live && tick) {
    clearInterval(tick);
    tick = 0;
  }
}

// ── data for the list and the room ──────────────────────────────────────────

/** The group's saved threads, oldest first: together they are its one conversation. */
function threadsOf(g) {
  // Filtered and sorted once per render (the list row, header, timeline and
  // status all ask): render() clears it, and so does a different thread list.
  const src = state.threads || [];
  if (threadsMemo.src !== src || threadsMemo.n !== src.length) {
    threadsMemo.src = src;
    threadsMemo.n = src.length;
    threadsMemo.map.clear();
  }
  let out = threadsMemo.map.get(g);
  if (!out) {
    out = src
      .filter((th) => (th.group_id ? th.group_id === g.id : th.group === g.name))
      .sort((a, b) => Date.parse(a.created_at || a.updated_at) - Date.parse(b.created_at || b.updated_at));
    threadsMemo.map.set(g, out);
  }
  return out;
}
const threadsMemo = { src: null, n: -1, map: new Map() };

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
  return fmtDate(d, getLang(), today ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric' });
}

// ── the list of groups (left) ───────────────────────────────────────────────

// ── A theme's list, room header and rail (parts of those names) ─────────────

/** What Prism's own click handler is asked for, without its button. */
const press = (data) => pressOn(root, data);

const current = () => byId(page.id);
const faceOf = (m, lead, state = '') => ({ id: m.id, name: m.name, color: memberColor(m), role: kindLabel(m), lead: m.id === lead, working: state === 'working', face: faceHtml(m, { size: 32, lead: m.id === lead, state }).s });

/** What a group's row says under its name: who needs you, works, or spoke last. */
function previewOf(g, last) {
  const need = needOf(g, last);
  if (need) return { kind: 'need', need, text: t(`notify.${need}`) };
  const run = groupRun(threadsOf(g)).run;
  const st = run && !['stopped', 'expired', 'done'].includes(run.status) ? statusOf(run) : null;
  if (st && st.state !== 'working') return { kind: 'keep', state: st.state, text: st.text, icon: icon(KW_ICON[st.state], 11).s };
  const work = workingOf(g);
  const who = work.ids.size ? g.members.find((m) => work.ids.has(m.id)) : null;
  if (who) return { kind: 'working', text: t('grp.isWorking', { name: who.name }) };
  const said = last ? lastSaid(g, last.id) : null;
  if (said) return { kind: 'said', from: said.name, text: said.text };
  if (last) return { kind: 'said', from: t('grp.you'), text: last.title };
  return { kind: 'about', text: g.description || t('grp.nMembers', { n: g.members.length }) };
}

function listModel() {
  const stopped = !!state.persist?.stopped;
  return {
    title: t('grp.section'),
    groups: (state.groups || []).map((g) => {
      const last = latestOf(g);
      return {
        id: g.id,
        name: g.name,
        description: g.description || '',
        active: g.id === page.id,
        time: last ? when(last.updated_at || last.created_at) : '',
        preview: previewOf(g, last),
        avatar: clusterHtml(g.members, { size: 40, lead: g.lead, icon: g.icon }).s,
        members: g.members.length,
        // The members, lead first, for a theme that draws faces of its own.
        faces: [...g.members].sort((a, b) => (b.id === g.lead) - (a.id === g.lead)).map((m) => ({ id: m.id, name: m.name, color: memberColor(m) })),
      };
    }),
    pauseAll: anyActive() || stopped ? { stopped, label: t(stopped ? 'kw.resumeAll' : 'kw.pauseAll'), tip: t(stopped ? 'kw.resumeAllTip' : 'kw.pauseAllTip') } : null,
    labels: { new: t('grp.new') },
  };
}

const listActs = {
  open: (id) => press({ gp: 'open', id }),
  create: () => press({ gp: 'new' }),
  pauseAll: () => press({ gp: 'kw-all', stopped: String(!!state.persist?.stopped) }),
};

function headerModel(g) {
  const work = workingOf(g);
  const who = work.ids.size ? g.members.find((m) => work.ids.has(m.id)) : null;
  const latest = latestOf(g);
  const run = latest ? runOf(getView(latest.id)) : null;
  const st = run && statusOf(run);
  return {
    title: g.name,
    sub: who ? t('grp.isWorking', { name: who.name }) : g.description || t('grp.nMembers', { n: g.members.length }),
    live: !!who,
    avatar: g.icon ? clusterHtml(g.members, { size: 30, icon: g.icon }).s : '',
    members: g.members.map((m) => faceOf(m, g.lead, work.ids.has(m.id) ? 'working' : '')),
    keep: st ? { state: st.state, text: st.text, icon: icon(KW_ICON[st.state], 12).s } : null,
    panelOpen: panelOpen(),
    canExport: !!latest,
    labels: { info: t('grp.info'), export: t('exp.conversation'), settings: t('grp.settings'), members: t('grp.nMembers', { n: g.members.length }) },
  };
}

const headerActs = (g) => ({
  panel: () => press({ gp: 'panel' }),
  export: () => press({ gp: 'export', gid: g.id }),
  settings: () => press({ gp: 'edit', gid: g.id }),
  keep: () => press({ gp: 'kw-pop', which: 'pill' }),
});

/** The rail's "how it works" rows, each with what can be picked. */
function settingsOf(g) {
  const b = g.budgets || {};
  const { path } = groupFolder(g);
  const none = !path || isScratch(path);
  const cur = none ? '' : path;
  const reply = g.reply || 'auto';
  const keep = { always_on: false, max_cost_usd: 10, deadline_hours: 24, ...(g.persistent || {}) };
  const folders = new Map([['', { value: '', label: t('grp.scratch'), sub: t('grp.scratchSub') }]]);
  for (const pr of state.projects || []) folders.set(pr.cwd, { value: pr.cwd, label: pr.name, sub: pr.cwd });
  for (const r of recentFolders()) if (!folders.has(r.path)) folders.set(r.path, { value: r.path, label: basename(r.path) || r.path, sub: r.path });
  if (cur && !folders.has(cur)) folders.set(cur, { value: cur, label: basename(cur) || cur, sub: cur });
  const row = (id, iconName, label, value, text, options, extra) => ({ id, icon: icon(iconName, 13).s, label, value, text, options, saved: saved === id, asked: pop === id, ...extra });
  return [
    row('folder', 'folder', t('grp.folderRow'), cur, none ? t('grp.scratch') : folderLabel(path), [...folders.values()], { other: t('folder.open'), tip: none ? t('grp.scratchSub') : path }),
    groupFree(g) ? null : row('cost', 'coins', t('grp.costRow'), +b.max_cost_usd || 0, money(b.max_cost_usd), COST_PRESETS.map((n) => ({ value: n, label: money(n) })), { hint: t('grp.costHint'), custom: { label: t('grp.p.customCost'), set: t('grp.p.set'), min: 0.01 } }),
    row('reply', 'message', t('grp.reply.label'), reply, t(`grp.reply.${reply}`), REPLY_MODES.map((v) => ({ value: v, label: t(`grp.reply.${v}`), sub: t(`grp.reply.${v}Desc`) })), { hint: t('grp.reply.atAlways') }),
    row('approval', 'shield', t('grp.approvals'), g.approval_policy, t(`policy.${g.approval_policy}`), POLICIES.map((v) => ({ value: v, label: t(`policy.${v}`), sub: t(`policy.${v}Desc`) })), { hint: t('grp.approvalsHint') }),
    row('keep', 'infinity', t('kw.p.row'), keep.always_on ? 'always' : 'manual', t(keep.always_on ? 'kw.p.always' : 'kw.p.manual'), [
      { value: 'always', label: t('kw.p.always'), sub: t('kw.p.alwaysDesc') },
      { value: 'manual', label: t('kw.p.manual'), sub: t('kw.p.manualDesc') },
    ], {
      limits: [
        groupFree(g) ? null : { id: 'keep-cost', label: t('kw.p.cost'), value: +keep.max_cost_usd, options: KW_COST.map((v) => ({ value: v, label: money(v) })) },
        { id: 'keep-deadline', label: t('kw.lim.time'), value: +keep.deadline_hours, options: KW_HOURS.map((v) => ({ value: v, label: hoursLabel(v) })) },
      ].filter(Boolean),
      hint: t(groupFree(g) ? 'kw.lim.free' : 'kw.p.foot'),
    }),
  ].filter(Boolean);
}

function modelsFor(m) {
  const list = m.kind === 'image' ? (imageModels || []).map((x) => [x.provider, x.id, x.name]) : chatModels();
  return list.map(([provider, id, name]) => ({ value: JSON.stringify([provider, id]), label: name || modelLabel(provider, id), icon: modelLogo(provider, id, 16).s, group: providerLabel(provider), current: provider === m.provider && id === m.model }));
}

function railModel(g) {
  const work = workingOf(g);
  return {
    title: g.name,
    description: g.description || '',
    avatar: clusterHtml(g.members, { size: 64, lead: g.lead, icon: g.icon }).s,
    hasIcon: !!g.icon,
    peek,
    canAdd: g.members.length < 12,
    members: g.members.map((m, i) => ({ index: i, ...faceOf(m, g.lead, work.ids.has(m.id) ? 'working' : ''), model: modelLabel(m.provider, m.model), modelTip: `${t('grp.p.changeModel')} · ${m.provider} · ${m.model}`, models: modelsFor(m) })),
    settings: settingsOf(g),
    labels: {
      info: t('grp.info'), close: t('common.close'), rename: t('grp.p.rename'), editDesc: t('grp.p.editDesc'), addDesc: t('grp.p.addDesc'), name: t('grp.f.groupName'), desc: t('grp.f.desc'),
      count: t('grp.nMembers', { n: g.members.length }), members: t('grp.members'), addMember: t('grp.addMember'), editMember: t('grp.editMember'), lead: t('grp.lead'), changeModel: t('grp.p.changeModel'),
      how: t('grp.howItWorks'), note: t('grp.autoLimits'), delete: t('grp.delete'),
      icon: t('grp.icon.change'), iconPick: t('grp.icon.other'), iconAi: t('grp.icon.aiItem'), iconFaces: t('grp.icon.faces'),
    },
  };
}

const railActs = (g) => {
  const rename = (which, value) => {
    const v = String(value).trim();
    const now = current();
    if (!now || (which === 'name' ? !v || v === now.name : v === (now.description || ''))) return;
    if (which === 'name') patch(now.id, 'name', (n) => (n.name = v), t('grp.f.groupName'), v);
    else patch(now.id, 'desc', (n) => (n.description = v), t('grp.f.desc'), v);
  };
  return {
    close: () => press({ pp: 'peek-close' }),
    setName: (v) => rename('name', v),
    setDescription: (v) => rename('desc', v),
    // `id` of a settings row (or of one of its limits), or `model:<index>`.
    pick: (id, value) => (id === 'folder' ? folderPicked(String(value), false) : pick(id, String(value))),
    chooseFolder: folderOther,
    icon: (how) => pick('icon', how),
    addMember: () => press({ gp: 'add-member', gid: g.id }),
    editMember: (i) => press({ gp: 'member', gid: g.id, i: String(i) }),
    delete: () => press({ gp: 'delete', gid: g.id }),
  };
};

function describeGroups() {
  describe('groups-list', () => ({ props: listModel(), act: listActs }));
  describe('room-header', () => {
    const g = current();
    return g && { props: headerModel(g), act: headerActs(g) };
  });
  describe('room-rail', () => {
    const g = current();
    return g && { props: railModel(g), act: railActs(g) };
  });
  describe('group-create', () => form && { props: createModel(), act: createActs });
  describe('group-member', () => memberPart && { props: memberPart.props(), act: memberPart.act });
}

// ── the forms as data (theme parts) ─────────────────────────────────────────
// The page's own fields stay the truth: an action writes into them and they
// answer as they would to a hand.

/** The open member dialog's, while there is one. */
let memberPart = null;

const OTHER_FOLDER = '\u0001open';

function createModel() {
  const g = form.group;
  const first = !(state.groups || []).length;
  const path = form.folder && !isScratch(form.folder) ? form.folder : '';
  const seen = new Set();
  const option = (value, label, sub, group) => {
    seen.add(value);
    return { value, label, sub, group };
  };
  const projects = (state.projects || []).map((pr) => option(pr.cwd, pr.name, `${shortPath(pr.cwd)}/${basename(pr.cwd)}`, t('folder.projects')));
  const recent = recentFolders().filter((r) => !seen.has(r.path)).map((r) => option(r.path, basename(r.path) || r.path, shortPath(r.path), t('folder.recent')));
  const extra = path && !seen.has(path) ? [option(path, folderLabel(path), shortPath(path))] : [];
  return {
    step: t('grp.step', { n: 1 }),
    steps: [t('grp.create'), t('grp.step2Title')],
    current: 0,
    title: first ? t('grp.firstTitle') : t('grp.createTitle'),
    sub: t('grp.c.step1Sub'),
    groupName: { label: t('grp.f.groupName'), value: g.name, placeholder: t('grp.namePh') },
    description: { label: t('grp.f.desc'), note: t('proj.optional'), value: g.description, placeholder: t('grp.descPh') },
    folder: {
      label: t('grp.folderRow'),
      hint: t('grp.c.folderHint'),
      value: path,
      options: [{ value: '', label: t('grp.scratch'), sub: t('grp.scratchSub') }, ...extra, ...projects, ...recent, { value: OTHER_FOLDER, label: t('folder.open') }],
    },
    from: { label: t('grp.startFrom'), value: form.from, options: ['team', 'lead'].map((v) => ({ value: v, title: t(`grp.from.${v}`), desc: t(`grp.from.${v}Desc`) })) },
    error: form.error,
    cancel: first ? '' : t('common.cancel'),
    next: t('grp.next'),
    busy: !!form.busy,
  };
}

const createActs = {
  set(name, value) {
    const input = $(`.gp-form [name="${name}"]`, root);
    if (input) input.value = value;
    if (form) form.group[name] = value;
  },
  from: (value) => $(`.gp-form input[name="from"][value="${value}"]`, root)?.click(),
  folder(value) {
    capture();
    if (value === OTHER_FOLDER) {
      pop = 'create-folder';
      folderOther();
    } else folderPicked(value, true);
    render();
  },
  next: () => $('.gp-form', root)?.requestSubmit(),
  back: () => $('.gp-form [data-gp="back"]', root)?.click(),
};

function listHtml(groups, selId) {
  return html`<nav class="gp-list" aria-label="${t('grp.section')}">
    <div class="gp-list-head">
      <h1 class="gp-list-title">${t('grp.section')}</h1>
      ${anyActive() || state.persist?.stopped
        ? html`<button type="button" class="gp-icon-btn gp-kw-all" data-gp="kw-all" data-stopped="${!!state.persist?.stopped}" data-testid="kw-pause-all" title="${t(state.persist?.stopped ? 'kw.resumeAllTip' : 'kw.pauseAllTip')}" aria-label="${t(state.persist?.stopped ? 'kw.resumeAll' : 'kw.pauseAll')}">${icon(state.persist?.stopped ? 'play' : 'pause', 15)}</button>`
        : ''}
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
  const need = needOf(g, last);
  const kw = groupRun(threadsOf(g)).run;
  const kst = kw && kw.status !== 'stopped' && kw.status !== 'expired' && kw.status !== 'done' ? statusOf(kw) : null;
  if (need) preview = html`<span class="gp-row-live" data-need="${need}">${t(`notify.${need}`)}</span>`;
  else if (kst && kst.state !== 'working') preview = html`<span class="gp-row-live gp-kw-rowst" data-kw="${kst.state}">${icon(KW_ICON[kst.state], 11)}${kst.text}</span>`;
  else if (who) preview = html`<span class="gp-row-live">${t('grp.isWorking', { name: who.name })}</span>`;
  else if (said) preview = html`<span class="gp-row-from">${said.name}：</span>${said.text}`;
  else if (last) preview = html`<span class="gp-row-from">${t('grp.you')}：</span>${last.title}`;
  else preview = g.description || t('grp.nMembers', { n: g.members.length });
  return html`<button type="button" class="gp-row" data-gp="open" data-id="${g.id}" data-on="${on}" aria-current="${on ? 'true' : 'false'}" data-key="gr-${g.id}" data-testid="group-card">
    ${clusterHtml(g.members, { size: 40, lead: g.lead, icon: g.icon })}
    <span class="gp-row-text">
      <span class="gp-row-top"><b>${g.name}</b><time>${last ? when(last.updated_at || last.created_at) : ''}</time></span>
      <span class="gp-row-sub">${preview}</span>
    </span>
  </button>`;
}

/** What the group waits on you for: 'approve' | 'answer', or 'failed' when its last run broke. */
function needOf(g, last) {
  for (const th of threadsOf(g)) {
    const v = state.views.get(th.id);
    if (v?.approvals?.length) return 'approve';
    if (v?.questions?.length) return 'answer';
    const pend = openPending(v?.persistent);
    if (pend.length) return pend.some((p) => p.kind === 'approval') ? 'approve' : 'answer';
  }
  const v = last && state.views.get(last.id);
  const end = v && !v.running ? v.blocks[v.blocks.length - 1] : null;
  return end?.kind === 'notice' && (end.key === 'turn.error' || end.key === 'turn.max_steps') ? 'failed' : null;
}

/** The last thing said in a loaded conversation: {name, text}. */
function lastSaid(g, id) {
  const v = state.views.get(id);
  if (!v?.loaded) return null;
  const plain = (s) => s.replace(/^\s*(?:[-*•]|\d+\.)\s+/gm, '').replace(/[#*`>_]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const said = (s) => s?.trim() && !/^\s*[(（]?\s*pass\s*[)）]?[.。]?\s*$/i.test(s);
  // Forward, so the lead's work notes inside a Keep-working wake (folded in
  // the room) are skipped; its posts and its finish count.
  let last = null;
  let inWake = false;
  const lead = leadOf(g)?.name || '';
  for (const b of v.blocks) {
    if (b.kind === 'user') {
      inWake = false;
      last = { name: t('grp.you'), text: b.text.slice(0, 80) };
    } else if (b.kind === 'wake') inWake = true;
    else if (b.kind === 'text' && !inWake && said(b.text)) last = { name: lead, text: plain(b.text) };
    else if (b.kind === 'tool' && (b.name === 'post' || b.name === 'finish') && said(b.args?.text || b.args?.summary)) last = { name: lead, text: plain(b.args.text || b.args.summary) };
    else if (b.kind === 'tool' && b.name === 'rest') inWake = false;
    else if (b.kind === 'tool' && b.call_id) {
      // A member's reply in the room.
      const a = [...(v.assignments?.values?.() || [])].reverse().find((x) => x.call_id === b.call_id && x.room && said(x.result));
      if (a) last = { name: g.members.find((m) => m.id === a.member)?.name || a.member, text: plain(a.result) };
    }
  }
  return last;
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
  const run = runOf(view);
  const away = view && run ? awaySummary(g.id, run, view) : null;
  return html`<div class="gp-room" data-panel="${panel}" data-key="room-${g.id}">
    <div class="gp-room-main" data-keep-style>
      <header class="gp-rhead">
        ${g.icon ? clusterHtml(g.members, { size: 30, icon: g.icon }) : ''}
        <button type="button" class="gp-rname" data-gp="panel" aria-expanded="${panel}" title="${t('grp.info')}">
          <b>${g.name}</b>
          <small data-live="${!!who}">${who ? t('grp.isWorking', { name: who.name }) : g.description || t('grp.nMembers', { n: g.members.length })}</small>
        </button>
        ${run ? pillHtml(run, view, g) : ''}
        <span class="gp-grow"></span>
        <button type="button" class="gp-rfaces" data-gp="panel" aria-expanded="${panel}" aria-label="${t('grp.nMembers', { n: g.members.length })}" title="${t('grp.info')}" data-testid="group-faces">
          ${facesHtml(g.members, { max: 4, size: 24, lead: g.lead, working: work.ids })}
        </button>
        ${view ? html`<button type="button" class="gp-icon-btn" data-gp="export" data-gid="${g.id}" data-tip="${t('exp.conversation')}" aria-label="${t('exp.conversation')}" data-testid="group-export">${icon('download', 15)}</button>` : ''}
        <button type="button" class="gp-icon-btn" data-gp="edit" data-gid="${g.id}" title="${t('grp.settings')}" aria-label="${t('grp.settings')}" data-testid="group-edit">${icon('settings-gear', 15)}</button>
      </header>
      <div class="gp-feed ag-v2-scroll" data-testid="group-feed">
        <div class="gp-feed-in">
          ${tl.earlier ? '' : introHtml(g)}
          ${page.fresh ? step2Html() : ''}
          ${roomFeedHtml(tl.rows, tl.from, { g, models: imageModels, active: feedActive(view), earlier: tl.earlier, quietTyping: quietTyping(g), away })}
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
  return html`<div class="gp-msg is-member" data-quiet="true" data-testid="group-intro">
    ${faceHtml(lead, { size: 30, lead: true })}
    <div class="gp-msg-body">
      <div class="gp-msg-who"><b>${lead.name}</b>${lead.title ? html`<span>${lead.title}</span>` : ''}</div>
      <p class="gp-bubble">${text}</p>
      ${others.length
        ? html`<div class="gp-team">${others.map((m) => html`<button type="button" class="gp-team-chip" data-face="${m.id}" data-tint="${m.color || ''}" data-gp="member" data-gid="${g.id}" data-i="${g.members.indexOf(m)}" title="${modelLabel(m.provider, m.model)}">
            ${faceHtml(m, { size: 18 })}<span>${m.name}</span>${m.title ? html`<small>${m.title}</small>` : ''}
          </button>`)}</div>`
        : ''}
    </div>
  </div>`;
}

function step2Html() {
  return html`<div class="gp-step2" data-testid="group-step2" data-first="${t('grp.create')}">
    <div class="gp-step2-text">
      <span class="gp-step">${t('grp.step', { n: 2 })}</span>
      <b>${t('grp.step2Title')}</b>
      <p>${t('grp.c.step2Sub')}</p>
    </div>
    <button type="button" class="pp-ink is-sm gp-step2-done" data-gp="fresh-done" data-testid="group-step2-done">${t('grp.done')}</button>
  </div>`;
}

function composerHtml(g, view, tl, stick) {
  const running = !!view?.running;
  const run = runOf(view);
  const going = isActive(run) || run?.status === 'paused';
  // The run's row: while it goes or is paused, and its ✓ for a moment once it finishes.
  const rowRun = rowRunOf(run, () => schedule());
  const keep = !going && keepWanted(g);
  // After "拒絕，告訴 Prism 怎麼做" in the room: what to tell it, until the next message.
  const ph = approvalHint(view?.id) || (keep ? t('kw.orderPh', { name: g.name }) : t(view ? 'grp.room.replyPh' : 'grp.startPh', { name: g.name }));
  const files = roomFiles.get(g.id) || [];
  const st = rooms.get(g.id);
  const missed = st?.missed != null ? Math.max(0, countSaid(tl.rows) - st.missed) : 0;
  // While Keep working is on, its chip says so (the limits are in its popover).
  const hint = going ? t('kw.hintRun') : keep ? '' : running ? t('grp.room.interjectHint') : t(`grp.reply.hint.${g.reply || 'auto'}`);
  const jump = html`<button type="button" class="pr-jump gp-jump" data-gp="jump" data-key="jump" data-show="${!stick}" data-fresh="${missed > 0}" data-testid="group-jump" aria-label="${t('chat.jump')}">${icon('chevron-down', 13)}<span>${t('chat.jump')}</span>${missed ? html`<span class="pr-jump-n">${missed}</span>` : ''}</button>`;
  const fileInput = html`<input type="file" class="gp-file" multiple hidden tabindex="-1" aria-hidden="true" data-morph="skip" />`;
  if (hasPart('composer')) {
    return html`<form class="gp-composer pr-composer-own" data-gp-start data-id="${g.id}" data-running="${running}" data-keep="${keep}" data-run="${run?.status || ''}" data-testid="group-composer">
      ${rowRun ? keepRowHtml(view, rowRun, kwPop, { free: groupFree(g) }) : ''}
      ${jump}
      <div class="pr-drop-veil gp-drop-veil" aria-hidden="true"><span>${clipIcon(15)}${t('att.drop')}</span></div>
      <div class="gp-box" data-key="box" data-morph="skip"></div>
      ${fileInput}
    </form>`;
  }
  return html`<form class="gp-composer pr-composer" data-gp-start data-id="${g.id}" data-running="${running}" data-busy="${running}" data-keep="${keep}" data-run="${run?.status || ''}" data-files="${files.some((f) => f.status === 'ready')}" data-testid="group-composer">
    ${rowRun ? keepRowHtml(view, rowRun, kwPop, { free: groupFree(g) }) : ''}
    ${jump}
    <div class="pr-drop-veil gp-drop-veil" aria-hidden="true"><span>${clipIcon(15)}${t('att.drop')}</span></div>
    ${files.length
      ? html`<div class="pr-attach-row gp-attach-row" data-key="attach" data-reveal data-testid="group-attach-row">${files.map((f) => (f.cat === 'image' ? imageChipHtml(f, { removable: true }) : fileChipHtml(f, { removable: true })))}</div>`
      : ''}
    <div class="gp-inwrap">
      <div class="gp-mirror" data-morph="skip" aria-hidden="true"></div>
      <textarea class="pp-start-input pr-composer__input pr-selectable" rows="1" placeholder="${ph}" spellcheck="false" data-keep-style data-testid="group-start-input">${drafts[g.id] || ''}</textarea>
      <div class="pr-note-mirror" data-morph="skip" aria-hidden="true"></div>
    </div>
    <div class="gp-composer-foot pr-composer__bar">
      ${plusKeyHtml({ hook: 'data-gp="plus"', testid: 'group-plus', label: t('plus.label'), title: `${t('plus.label')} · ${ATTACH_KEYS}`, cls: 'gp-plus' })}
      ${keep ? keepChipHtml(keepDone[g.id], isKeepPopOpen('group')) : ''}
      ${hint ? html`<span class="pp-start-hint pr-composer__hint"><span>${hint}</span>${callable(g).length > 1 ? html`<span class="pp-dot">·</span><span>${t(running && !going ? 'grp.room.atHintLive' : 'grp.room.atHint')}</span>` : ''}</span>` : ''}
      ${running
        // A Keep-working run's wake: stopping it pauses the run; the key says so.
        ? sendKeyHtml({ face: going ? 'pause' : 'stop', hook: `data-gp="stop" data-pauses="${going}"`, testid: 'group-stop', label: t(going ? 'kw.act.pause' : 'composer.stop'), title: t(going ? 'kw.foot.pauseHint' : 'composer.stop'), cls: 'gp-send is-stop' })
        : sendKeyHtml({ type: 'submit', hook: '', testid: 'group-start', label: t('composer.send'), cls: 'gp-send' })}
    </div>
    ${fileInput}
  </form>`;
}

// ── The theme's box ───────────────────────────────────────────────────────

/** Draws it into the room's form (nothing when Prism's own is there). */
function drawRoomBox() {
  const slot = $('.gp-composer .gp-box', root);
  const g = shownRoom();
  if (!slot || !g) return;
  const props = roomBoxProps(g);
  if (!roomEl || !updatePart(roomEl, props, roomAct)) {
    roomEl = drawPart('composer', props, roomAct);
    if (!roomEl) return schedule(); // it failed: Prism's own from now on
    loadConnectors().then(drawRoomBox);
  }
  if (roomEl.parentElement !== slot) slot.append(roomEl);
}

function roomBoxProps(g) {
  const latest = latestOf(g);
  const view = latest ? getView(latest.id) : null;
  const running = !!view?.running;
  const run = runOf(view);
  const going = isActive(run) || run?.status === 'paused';
  const keep = !going && keepWanted(g);
  // What stands beside Prism's own send key: the same words.
  const said = going ? t('kw.hintRun') : keep ? '' : running ? t('grp.room.interjectHint') : t(`grp.reply.hint.${g.reply || 'auto'}`);
  const hint = said && callable(g).length > 1 ? `${said} · ${t(running && !going ? 'grp.room.atHintLive' : 'grp.room.atHint')}` : said;
  const command = (id, ico, label) => ({ id, label: `/${id}`, description: t(label), icon: icon(ico, 14).s, insertText: id === 'icon' ? '/icon ' : '' });
  return roomProps({
    value: drafts[g.id] || '',
    placeholder: approvalHint(view?.id) || (keep ? t('kw.orderPh', { name: g.name }) : t(view ? 'grp.room.replyPh' : 'grp.startPh', { name: g.name })),
    running,
    pauses: running && going,
    files: filesOf(g),
    hint,
    mentions: callable(g).length > 1 ? [{ id: t('grp.at.all'), desc: t('grp.at.allSub') }, ...callable(g).map((m) => ({ id: m.name, desc: [m.title, modelLabel(m.provider, m.model)].filter(Boolean).join(' · ') }))] : [],
    commands: [command('icon', 'palette', 'grp.icon.cmd'), command('skills', 'sparkle', 'cmp.cmd.roomSkills')],
    keepOffered: !runGoing(g) && !keepWanted(g),
    keep: keep ? keepData({ done: keepDone[g.id], hint: groupLimits(g), edit: true, asked: keepAsked }) : null,
    dragging,
  });
}

const roomTextarea = () => partQuery($('.gp-composer', root) || root, 'textarea')[0];
const focusRoomBox = () => roomTextarea()?.focus({ preventScroll: true });

const roomAct = {
  type(v) {
    const g = shownRoom();
    if (!g) return;
    drafts[g.id] = v;
    drawRoomBox();
  },
  send: () => start($('.gp-composer', root)),
  stop: () => acts.stop?.(),
  focus: focusRoomBox,
  recall() {},
  files(list) {
    const g = shownRoom();
    if (g) addFiles(g, list);
  },
  remove(id) {
    const g = shownRoom();
    if (!g) return;
    roomFiles.set(g.id, filesOf(g).filter((f) => f.id !== id));
    render();
  },
  open(id) {
    const g = shownRoom();
    const f = g && filesOf(g).find((x) => x.id === id);
    if (f?.data) openLightbox(`data:${f.mime};base64,${f.data}`, f.name);
  },
  command(id) {
    if (id !== 'skills') return;
    // Once the box has taken the "/word" away and given the focus back.
    setTimeout(() => togglePlusMenu(roomEl, { onAttach: () => $('.gp-composer .gp-file', root)?.click(), hosts: false }), 0);
  },
  tool() {
    const g = shownRoom();
    // Its pop-over takes the focus: after the menu has given it back.
    if (g) setTimeout(() => setKeep(g, true), 250);
  },
  async connector(id, on) {
    const name = id.slice(id.indexOf(':') + 1);
    setServer(name, on);
    drawRoomBox();
    try {
      await transport.call('mcp_set_enabled', { name, enabled: on });
    } catch (e) {
      emit('toast', { level: 'error', text: t('err.generic', { e: e?.message || e }) });
    }
    emit('mcp-changed');
  },
  connect: () => emit('open-settings', 'mcp'),
  manage: () => emit('open-settings', 'mcp'),
  keepDone(v) {
    const g = shownRoom();
    if (!g) return;
    keepDone[g.id] = v;
    drawRoomBox();
  },
  keepOff() {
    const g = shownRoom();
    if (g) setKeep(g, false);
  },
  keepEdit() {
    const g = shownRoom();
    if (g) openKeepRow(g);
  },
};

// ── Keep working: the chip, the pill, the row above the box ───────────────
// Calm on purpose: one quiet chip in the box while it is on, then a small pill
// in the header and one quiet row in the box. Like Codex's Goal row and its
// "Resting" state; nothing animates while resting.

/** Whether the next message starts Keep working (the + menu's switch, else the group's "always on"). */
function keepWanted(g) {
  return keepOn.has(g.id) ? keepOn.get(g.id) : !!g.persistent?.always_on;
}

/** The room's conversation has a run going (or paused): no new order then. */
function runGoing(g) {
  const latest = latestOf(g);
  const run = runOf(latest ? getView(latest.id) : null);
  return isActive(run) || run?.status === 'paused';
}

/** Every member (the lead, the others, image members too) runs on a model
 *  served from this computer, the LAN or a tailnet (the bridge asks the
 *  engine): nothing is paid, so only time bounds the group's runs, as the
 *  engine has it. One priced member and the money limits stay. (Not the run's
 *  `local`, which means some member is unpriced.) */
const groupFree = (g) => !!g?.members?.length && g.members.every((m) => !!state.config?.runs_locally?.[m.provider]);

/** "Up to 24 h · $10 a run": the group's own limits ("Up to 24 h ·
 *  self-hosted, free" when every member runs locally). */
const groupLimits = (g) => {
  const lim = g.persistent || {};
  const hours = hoursLabel(+lim.deadline_hours || 24);
  if (groupFree(g)) return t('kw.hintFree', { hours });
  return t('kw.hint', { hours, cost: money(+lim.max_cost_usd || 10) });
};

/** Keep working on or off for the room's next message (the + menu's switch,
 *  the chip's ×: off is for this message, as an "always on" group starts on). */
function setKeep(g, on) {
  keepOn.set(g.id, on);
  if (!on) closeKeepPop();
  render();
  if (on) openDonePop(g);
  else if (roomEl?.isConnected) focusRoomBox();
  else $('.gp-composer .pp-start-input', root)?.focus();
}

/** The chip's popover: done-when (optional), the group's limits (set in its
 *  panel, the way there below them), "Turn off". */
function openDonePop(g) {
  if (roomEl?.isConnected) {
    keepAsked++;
    return drawRoomBox();
  }
  const chip = $('.gp-composer .pr-kw-chip', root);
  if (!chip) return;
  openKeepPop(chip, {
    owner: 'group',
    value: keepDone[g.id] || '',
    hint: groupLimits(g),
    edit: { label: t('kw.lim.groupEdit'), run: () => openKeepRow(g) },
    onInput: (v) => {
      keepDone[g.id] = v;
    },
    onOff: () => setKeep(g, false),
    onDone: () => $('.gp-composer .pp-start-input', root)?.focus(),
  });
}

/** The group's info panel, its Keep working row open (from the chip's popover). */
function openKeepRow(g) {
  if (page.mode !== 'detail' || page.id !== g.id) return;
  const was = panelOpen();
  localStorage.setItem('prism.groupPanel', 'true');
  // Only a narrow window hides the panel; there it opens over the room.
  peek = !!window.matchMedia?.('(max-width: 980px)').matches;
  if (!was) slidePanel(() => render(), true);
  else if (peek) {
    render();
    panelIn();
  }
  openPop('keep');
  rowOf('keep')?.scrollIntoView({ block: 'nearest' });
}

/** The header's pill: "Working · 4 min", "Resting until 15:00", "Needs you · 2"… */
function pillHtml(run, view, g) {
  const st = statusOf(run);
  if (!st) return '';
  const menu = kwPop === 'pill' && kwMenuHtml(run, view.id, kwPop, { free: groupFree(g) });
  return html`<span class="gp-kw-pillwrap" data-key="kw-pill">
    <button type="button" class="gp-kw-pill" data-gp="kw-pop" data-which="pill" data-state="${st.state}" aria-haspopup="menu" aria-expanded="${kwPop === 'pill'}" data-testid="kw-pill">
      ${icon(KW_ICON[st.state], 12)}<span data-kw-text>${st.text}</span>
    </button>
    ${menu || ''}
  </span>`;
}

/** A Keep-working control from the pill, the row or the menu. */
async function kwAct(threadId, act) {
  await sharedKwAct(threadId, act, byId(page.id)?.name || '');
  render();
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
    st = { from: Math.max(0, threads.length - 1), startKey: null, seen: new Map(), missed: null, shown: false, quietNext: false, typingAt: 0 };
    rooms.set(g.id, st);
  }
  // A new thread comes after the ones on the page; the first one of all starts the timeline.
  if (st.from >= threads.length) st.from = Math.max(0, threads.length - 1);
  const segs = threads.slice(st.from).map((th) => ({ th, view: th.id === view?.id ? view : ensureLoaded(th.id) }));
  // Icons drawn before the oldest thread on the page come with the threads above it.
  const rows = withIcons(roomRows(segs, g), g, st.from > 0 ? Date.parse(threads[st.from].created_at || '') || 0 : 0);
  // History (the first paint, earlier rows) comes in still; new messages
  // enter once, and are history from then on.
  const now = performance.now();
  for (const r of rows) {
    if (!st.seen.has(r.key)) st.seen.set(r.key, !st.shown || st.quietNext ? true : now);
    const v = st.seen.get(r.key);
    r.quiet = v === true || now - v > ENTER_MS;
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
    if (e.defaultPrevented || !g || !e.target.closest?.('.gp-composer')) return;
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
    if (dragging === !!on) return;
    dragging = !!on;
    if (roomEl?.isConnected) drawRoomBox();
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
    const taken = e.defaultPrevented && roomEl && e.composedPath().includes(roomEl);
    e.preventDefault();
    depth = 0;
    veil(false);
    if (taken) return;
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
  const was = panelOpen() && page.mode === 'detail' && page.id === id && state.view === 'groups';
  localStorage.setItem('prism.groupPanel', 'true');
  await showGroups(byId(id) ? { mode: 'detail', id } : { mode: 'list' });
  // Only a narrow window hides the panel; there it opens over the room.
  peek = !!window.matchMedia?.('(max-width: 980px)').matches;
  render();
  if (!was || peek) panelIn();
  $('.gp-panel .gp-p-name', root)?.focus();
}

const motionOff = () => prefersReducedMotion() || document.getElementById('stage')?.dataset.motion === 'off';

/** The panel's entrance, played once when it is opened (not on every showing). */
function panelIn() {
  const el = $('.gp-panel:not([data-leaving])', root);
  if (!el?.animate || motionOff()) return;
  el.animate([{ opacity: 0, transform: 'translateX(10px)' }, { opacity: 1, transform: 'none' }], { duration: pace(220), easing: curve('--pr-ease-out', 'cubic-bezier(0.23, 1, 0.32, 1)') });
}

/**
 * Opening or shutting the panel: the column slides (groups.css), the panel
 * enters or leaves, and a feed that was at its newest message stays there
 * while its width changes under it.
 */
function slidePanel(paint, open) {
  const sc = $('.gp-feed', root);
  const stuck = !!sc && gapOf(sc) < 90;
  paint();
  if (open) panelIn();
  if (!stuck || motionOff()) return;
  const until = performance.now() + 320;
  const pin = () => {
    const f = $('.gp-feed', root);
    if (!f) return;
    f.scrollTop = f.scrollHeight;
    if (performance.now() < until) requestAnimationFrame(pin);
  };
  requestAnimationFrame(pin);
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
  return html`<aside class="gp-panel ag-v2-scroll" data-peek="${peek}" data-exit data-testid="group-panel" aria-label="${t('grp.info')}">
    <button type="button" class="gp-icon-btn gp-p-x" data-pp="peek-close" aria-label="${t('common.close')}" title="${t('common.close')}">${icon('x', 14)}</button>
    <div class="gp-p-top">
      <div class="gp-p-rwrap gp-p-iconwrap" data-key="pr-icon">
        <button type="button" class="gp-p-icon" data-pp="pop" data-which="icon" aria-haspopup="menu" aria-expanded="${pop === 'icon'}" data-saved="${saved === 'icon'}" title="${t('grp.icon.change')}" aria-label="${t('grp.icon.change')}" data-testid="group-icon">
          ${clusterHtml(g.members, { size: 64, lead: g.lead, icon: g.icon })}<span class="gp-p-iconpen" aria-hidden="true">${icon(saved === 'icon' ? 'check' : 'image', 13)}</span>
        </button>
        ${pop === 'icon' ? popHtml('icon', t('grp.icon.change'), html`${choiceHtml('icon', 'pick', false, 'image', t('grp.icon.other'))}${choiceHtml('icon', 'ai', false, 'sparkle', t('grp.icon.aiItem'))}${g.icon ? choiceHtml('icon', 'faces', false, 'agents', t('grp.icon.faces')) : ''}`) : ''}
      </div>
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
        <button type="button" class="gp-p-add" data-gp="add-member" data-gid="${g.id}" data-testid="group-add-member" ${g.members.length >= 12 ? 'disabled' : ''}>${icon('plus', 12)}<span>${t('grp.addMember')}</span></button>
      </div>
      ${g.members.map((m, i) => html`<div class="gp-p-member" data-key="pm-${m.id}" data-pop="${pop === `model:${i}`}" data-testid="group-member-row">
        <button type="button" class="gp-p-mmain" data-gp="member" data-gid="${g.id}" data-i="${i}" title="${t('grp.editMember')}">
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
      ${groupFree(g) ? '' : row('cost', 'coins', t('grp.costRow'), money(b.max_cost_usd), () => costMenuHtml(g))}
      ${row('reply', 'message', t('grp.reply.label'), t(`grp.reply.${reply}`), () => replyMenuHtml(g))}
      ${row('approval', 'shield', t('grp.approvals'), t(`policy.${g.approval_policy}`), () => approvalMenuHtml(g))}
      ${row('keep', 'infinity', t('kw.p.row'), g.persistent?.always_on ? t('kw.p.always') : t('kw.p.manual'), () => keepMenuHtml(g))}
      <p class="gp-p-note">${t('grp.autoLimits')}</p>
    </div>
    <div class="gp-p-foot">
      <button type="button" class="gp-p-delete" data-gp="delete" data-gid="${g.id}" data-testid="group-delete">${icon('trash', 13)}<span>${t('grp.delete')}</span></button>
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

const KW_COST = [5, 10, 20, 50];
const KW_HOURS = [6, 12, 24, 72, 168];

/** Always on or not, and the limits a run starts with (choices in a row
 *  each): per run and how long (a per-day cap is only config.toml's). Every
 *  member running locally: how long only, and that it costs nothing. */
function keepMenuHtml(g) {
  const p = { always_on: false, max_cost_usd: 10, deadline_hours: 24, ...(g.persistent || {}) };
  const free = groupFree(g);
  const seg = (which, list, cur, fmt, label = t(`kw.p.${which}`)) => html`<div class="gp-kw-seg" role="group" aria-label="${label}" data-testid="group-kw-${which}">
      <span class="gp-kw-seg-l">${label}</span>
      <span class="gp-kw-seg-opts">${list.map((v) => html`<button type="button" class="gp-kw-seg-b" role="menuitemradio" aria-checked="${+cur === v}" data-pp="pick" data-which="keep-${which}" data-v="${v}">${fmt(v)}</button>`)}</span>
    </div>`;
  return popHtml('keep', t('kw.p.row'), html`
    ${choiceHtml('keep', 'always', !!p.always_on, 'infinity', t('kw.p.always'), t('kw.p.alwaysDesc'))}
    ${choiceHtml('keep', 'manual', !p.always_on, 'circle', t('kw.p.manual'), t('kw.p.manualDesc'))}
    <div class="pr-fm-sep"></div>
    ${free ? '' : seg('cost', KW_COST, p.max_cost_usd, (v) => money(v))}
    ${seg('deadline', KW_HOURS, p.deadline_hours, hoursLabel, t('kw.lim.time'))}`, free ? t('kw.lim.free') : t('kw.p.foot'));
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

const setIcon = (id, data, path = null) => {
  keepPath(id, path);
  return patch(id, 'icon', (n) => (n.icon = data), t('grp.icon.label'), t(data ? 'grp.icon.own' : 'grp.icon.faces'));
};

/** Puts `/icon ` in the room's box, to be finished in words. */
function askIcon(id) {
  page.fresh = false;
  peek = false;
  drafts[id] = '/icon ';
  render();
  const ta = $('.gp-composer .pp-start-input', root);
  if (!ta) return focusRoomBox();
  ta.value = drafts[id];
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

function pickIcon(id, by) {
  if (by === 'ai') askIcon(id);
  else chooseGroupIcon((data) => setIcon(id, data), () => emit('toast', { level: 'error', text: t('grp.icon.bad') }));
}

function pick(which, v) {
  const g = byId(page.id);
  closePop();
  if (!g) return;
  if (which === 'icon') v !== 'faces' ? pickIcon(g.id, v) : setIcon(g.id, '');
  else if (which === 'reply' && v !== (g.reply || 'auto')) patch(g.id, which, (n) => (n.reply = v), t('grp.reply.label'), t(`grp.reply.${v}`));
  else if (which === 'approval' && v !== g.approval_policy) patch(g.id, which, (n) => (n.approval_policy = v), t('grp.approvals'), t(`policy.${v}`));
  else if (which === 'cost' && +v !== +g.budgets.max_cost_usd) patch(g.id, which, (n) => (n.budgets.max_cost_usd = +v), t('grp.costRow'), money(v));
  else if (which === 'keep' || which.startsWith('keep-')) {
    const base = { always_on: false, max_cost_usd: 10, deadline_hours: 24, ...(g.persistent || {}) };
    // A per-day value saved by an older Prism isn't a setting any more.
    delete base.max_cost_per_day_usd;
    const next = { ...base };
    if (which === 'keep') next.always_on = v === 'always';
    else if (which === 'keep-cost') next.max_cost_usd = +v;
    else if (which === 'keep-deadline') next.deadline_hours = +v;
    if (JSON.stringify(next) !== JSON.stringify(base)) {
      if (which === 'keep') keepOn.delete(g.id);
      const label = which === 'keep' ? (next.always_on ? t('kw.p.always') : t('kw.p.manual')) : which === 'keep-deadline' ? hoursLabel(+v) : money(v);
      patch(g.id, 'keep', (n) => (n.persistent = next), t('kw.p.row'), label);
    }
  }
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
    ${!known && m.model ? html`<option value="${cur}" data-provider="${m.provider}" data-model="${m.model}" selected>${providerLabel(m.provider)} · ${m.model}</option>` : ''}
    ${!m.model ? html`<option value="" selected disabled>${t('grp.pickModel')}</option>` : ''}
    ${[...groups].map(([pid, ids]) => html`<optgroup label="${providerLabel(pid)}">${ids.map(
      ([id, name]) => html`<option value="${JSON.stringify([pid, id])}" data-provider="${pid}" data-model="${id}" ${pid === m.provider && id === m.model ? 'selected' : ''}>${name || modelLabel(pid, id)}</option>`,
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
        <span class="gp-cfolder-ico">${icon(none ? 'message' : 'folder', 16)}</span>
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
    <span class="gp-from-ico">${icon(v === 'team' ? 'agents' : 'pencil', 16)}</span>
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
  if (e.target.matches('.gp-ic-model select')) {
    scrollDown();
    redraw(page.id, e.target.dataset.ask, { model: e.target.value });
    return;
  }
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
  // The group's open conversations pick the edit up at once (approvals,
  // members' permissions and models), also while they run.
  const gid = saved?.id || g.id;
  for (const th of (state.threads || []).filter((x) => x.group_id && x.group_id === gid)) {
    if (state.views.get(th.id)) transport.call('submit', { thread_id: th.id, op: { type: 'reload_group' } }).catch(() => {});
  }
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
    // The lead is set up first (everything about it in one form); the group
    // is made when that form is saved.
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

// ── member form ─────────────────────────────────────────────────────────────

/** Role starters in the member form: one click fills in the rest. */
const ROLES = [
  { key: 'dev', icon: 'code', kind: 'chat', permission: 'writer' },
  { key: 'rev', icon: 'shield-check', kind: 'chat', permission: 'reviewer' },
  { key: 'res', icon: 'search', kind: 'chat', permission: 'reviewer' },
  { key: 'art', icon: 'palette', kind: 'image', permission: 'writer' },
];
const roleFill = (key) => ({ name: t(`grp.tpl.${key}Name`), title: t(`grp.tpl.${key}Title`), persona: t(`grp.tpl.${key}Persona`) });

/** The member form: everything about a member at once (name and colour,
 *  position, model, way of working, expertise) and saved with one button.
 *  A new member gets role starters; an existing one can be removed or made
 *  the lead; `opts.lead` sets up a new group's lead, and saving it makes
 *  the group. Saves the group. */
function memberDialog(g, i, opts = {}) {
  const isNew = i == null;
  const asLead = !!opts.lead; // setting up a new group's lead
  const d = isNew ? newMember() : structuredClone(g.members[i]);
  // A new member gets a colour nobody in the group has yet.
  if (isNew && !d.color) {
    const used = new Set(g.members.map(memberColor));
    d.color = asLead ? 'violet' : COLORS.find((c) => !used.has(c)) || COLORS[g.members.length % COLORS.length];
  }
  if (asLead) Object.assign(d, { title: t('grp.tpl.leadTitle'), persona: t('grp.tpl.leadPersona') });
  const wasLead = !isNew && d.id === g.lead;
  let makeLead = wasLead || asLead;
  let role = ''; // the role starter picked last
  let error = '';
  let busy = false;
  const el = document.createElement('div');
  el.className = 'pr-modal-layer gp-mlayer';
  document.getElementById('stage').appendChild(el);

  const seg = (name, value, options, label) => html`<div class="gp-seg" role="radiogroup" aria-label="${label}">${options.map(([v, text]) => html`<label class="gp-seg-opt" data-on="${value === v}"><input type="radio" name="${name}" value="${v}" ${value === v ? 'checked' : ''} /><span>${text}</span></label>`)}</div>`;
  const errorLine = () => (error ? html`<div class="pp-error">${icon('info', 13)}<span>${error}</span></div>` : '');

  const body = () => {
    const chat = d.kind === 'chat';
    const perm = d.permission === 'writer' ? 'writer' : 'reviewer';
    return html`
      ${asLead ? html`<p class="pp-sub gp-mdlg-intro">${t('grp.m.leadIntro', { group: g.name })}</p>` : ''}
      <div class="gp-mf-who">
        <span class="gp-mf-face">${faceHtml(d, { size: 44, lead: makeLead && chat })}</span>
        <div class="gp-mf-namecol">
          <label class="pp-field"><span class="pp-label">${t('grp.f.name')}</span><input class="pp-input" data-f="name" type="text" value="${d.name}" maxlength="40" placeholder="${t('grp.f.namePh')}" spellcheck="false" autocomplete="off" data-testid="group-member-name" /></label>
          <div class="gp-colors is-dots" role="radiogroup" aria-label="${t('grp.color')}">${COLORS.map((c) => html`<label class="gp-color" data-on="${memberColor(d) === c}"><input type="radio" name="color" value="${c}" ${memberColor(d) === c ? 'checked' : ''} aria-label="${c}" /><span class="gf" data-c="${c}" style="--gf:18px" aria-hidden="true"></span></label>`)}</div>
        </div>
      </div>
      ${isNew && !asLead
        ? html`<div class="pp-field"><span class="pp-label">${t('grp.m.starter')} <em>${t('proj.optional')}</em></span>
            <div class="gp-roles">${ROLES.map((r) => html`<button type="button" class="gp-role" data-role="${r.key}" data-on="${role === r.key}" aria-pressed="${role === r.key}" data-testid="group-role-${r.key}">${icon(r.icon, 13)}<span>${t(`grp.tpl.${r.key}Name`)}</span></button>`)}</div></div>`
        : ''}
      <label class="pp-field"><span class="pp-label">${t('grp.f.title')}</span><input class="pp-input" data-f="title" type="text" value="${d.title || ''}" maxlength="60" placeholder="${chat ? t('grp.ask.titlePh') : t('grp.ask.titleImagePh')}" spellcheck="false" autocomplete="off" data-testid="group-member-title" />
        ${chat ? html`<span class="pp-hint">${t('grp.m.titleHint')}</span>` : ''}</label>
      <div class="pp-field"><span class="pp-label">${t('grp.f.model')}</span>
        <div class="gp-mf-model">${asLead ? '' : seg('kind', d.kind, [['chat', t('grp.kind.chat')], ['image', t('grp.kind.image')]], t('grp.f.kind'))}<select class="pp-input gp-select gp-model" data-f="model" data-kind="model" aria-label="${t('grp.f.model')}" data-testid="group-member-modelsel">${modelOptions(d)}</select></div>
      </div>
      ${chat
        ? html`<div class="pp-field"><span class="pp-label">${t('grp.m.work')}</span>
            ${seg('perm', perm, [['writer', t('grp.canEdit')], ['reviewer', t('grp.readOnly')]], t('grp.m.work'))}
            <span class="pp-hint">${t(perm === 'writer' ? 'grp.m.canEditDesc' : 'grp.m.readOnlyDesc')}</span></div>`
        : ''}
      <label class="pp-field"><span class="pp-label">${chat ? t('grp.m.expertise') : t('grp.f.style')} <em>${t('proj.optional')}</em></span><textarea class="pp-input pp-area gp-persona" data-f="persona" rows="3" placeholder="${chat ? t('grp.f.personaPh') : t('grp.f.stylePh')}" data-testid="group-member-persona">${d.persona}</textarea>
        ${chat ? '' : html`<span class="pp-hint">${t('grp.role.image')}</span>`}</label>
      ${chat && !asLead
        ? wasLead
          ? html`<p class="gp-mdlg-note">${icon('info', 13)}<span>${t('grp.isLead')}</span></p>`
          : html`<label class="gp-check"><input type="checkbox" data-f="lead" ${makeLead ? 'checked' : ''} /><span><b>${t('grp.makeLead')}</b><small>${t('grp.makeLeadDesc')}</small></span></label>`
        : ''}
      ${errorLine()}`;
  };

  const paint = () => {
    const title = asLead ? t('grp.setupLead') : isNew ? t('grp.addMember') : t('grp.editMember');
    morph(el, html`<div class="pr-modal-scrim" data-close></div>
      <form class="pr-modal gp-mdlg" role="dialog" aria-modal="true" aria-labelledby="gp-mdlg-title" novalidate data-stage="${isNew ? 'new' : 'form'}" data-testid="group-member-dialog">
        <header class="gp-mdlg-head">
          <h2 id="gp-mdlg-title">${title}</h2>
          <button type="button" class="gp-icon-btn gp-mdlg-x" data-close aria-label="${t('common.close')}">${icon('x', 14)}</button>
        </header>
        <div class="gp-mdlg-body">${body()}</div>
        <footer class="gp-mdlg-foot">
          ${isNew ? '' : html`<button type="button" class="pp-ghost gp-delete" data-remove ${g.members.length < 2 ? 'disabled' : ''}>${icon('trash', 13)}<span>${t('grp.removeMember')}</span></button>`}
          <span class="gp-grow"></span><button type="button" class="pp-ghost" data-close>${t('common.cancel')}</button>
          <button type="submit" class="pp-ink" data-testid="group-member-save" ${busy ? 'disabled' : ''}>${asLead ? t('grp.create') : isNew ? t('grp.m.add') : t('proj.save')}</button>
        </footer>
      </form>`);
    // No name yet: an empty face, not a question mark.
    const f = $('.gp-mf-face .gf-i', el);
    if (f && !d.name.trim()) f.textContent = '';
  };
  const read = () => {
    const v = (f) => $(`[data-f="${f}"]`, el);
    if (v('name')) d.name = v('name').value;
    if (v('title')) d.title = v('title').value;
    if (v('persona')) d.persona = v('persona').value;
    if (v('lead')) makeLead = v('lead').checked;
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    memberPart = null;
    el.dataset.closing = '1';
    setTimeout(() => el.remove(), 150);
  };
  const onKey = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    // An open list of a theme's takes its own Escape.
    if (e.composedPath().some((n) => ['listbox', 'menu'].includes(n.getAttribute?.('role')))) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
    // ⌘↩ saves from the expertise box too.
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && el.contains(e.target)) {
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
  /** A role starter fills what is empty or still the last starter's. */
  const applyRole = (key) => {
    const r = ROLES.find((x) => x.key === key);
    if (!r) return;
    read();
    const prev = role ? roleFill(role) : null;
    const fill = roleFill(key);
    const free = (f) => !String(d[f] || '').trim() || (prev && d[f] === prev[f]);
    if (free('name') && !g.members.some((m, k) => k !== i && m.name.trim() === fill.name)) d.name = fill.name;
    if (free('title')) d.title = fill.title;
    if (free('persona')) d.persona = fill.persona;
    d.permission = r.permission;
    if (d.kind !== r.kind) {
      const fresh = newMember('', '', '', r.permission, r.kind);
      Object.assign(d, { kind: fresh.kind, provider: fresh.provider, model: fresh.model });
    }
    role = key;
    paint();
    $('[data-f="title"]', el)?.focus();
  };

  // The face shows the initial as the name is typed.
  el.addEventListener('input', (e) => {
    if (e.target.dataset.f !== 'name') return;
    const f = $('.gp-mf-face .gf-i', el);
    if (f) f.textContent = e.target.value.trim() ? initial(e.target.value) : '';
  });
  el.addEventListener('change', (e) => {
    const f = e.target.name || e.target.dataset.f;
    if (!['kind', 'model', 'color', 'perm', 'lead'].includes(f)) return;
    read();
    if (f === 'color') d.color = e.target.value;
    else if (f === 'perm') d.permission = e.target.value === 'writer' ? 'writer' : d.permission === 'advisor' ? 'advisor' : 'reviewer';
    else if (f === 'kind') {
      const fresh = newMember(d.name, d.title, d.persona, d.permission, e.target.value);
      Object.assign(d, { kind: fresh.kind, provider: fresh.provider, model: fresh.model });
      if (d.kind === 'image') d.permission = 'writer';
    } else if (f === 'model' && e.target.value) [d.provider, d.model] = JSON.parse(e.target.value);
    paint();
  });
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return close();
    const r = e.target.closest('[data-role]');
    if (r) return applyRole(r.dataset.role);
    if (e.target.closest('[data-remove]')) {
      if (wasLead) {
        error = t('grp.leadCantGo');
        return paint();
      }
      const next = structuredClone(g);
      next.members.splice(i, 1);
      commit(next);
    }
  });
  el.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) return;
    read();
    d.name = d.name.trim();
    d.title = (d.title || '').trim();
    if (!d.name) {
      error = t('grp.memberNameNeeded');
      paint();
      $('[data-f="name"]', el)?.focus();
      return;
    }
    if (g.members.some((m, k) => k !== i && m.name.trim() === d.name)) {
      error = t('grp.nameTaken', { name: d.name });
      paint();
      $('[data-f="name"]', el)?.focus();
      return;
    }
    if (!d.model) {
      error = t('grp.pickModel');
      paint();
      return;
    }
    error = '';
    const next = structuredClone(g);
    if (isNew) next.members.push(d);
    else next.members[i] = d;
    // A new lead is named by its name; the backend turns names into ids.
    if (makeLead && d.kind === 'chat' && !wasLead) next.lead = d.id || d.name;
    else if (wasLead && d.kind !== 'chat') next.lead = '';
    commit(next);
  });
  memberPart = {
    props() {
      const chat = d.kind === 'chat';
      const select = $('[data-f="model"]', el);
      const lead = chat && !asLead;
      return {
        title: asLead ? t('grp.setupLead') : isNew ? t('grp.addMember') : t('grp.editMember'),
        intro: asLead ? t('grp.m.leadIntro', { group: g.name }) : '',
        seed: d.id || d.name || '?',
        member: { label: t('grp.f.name'), value: d.name, placeholder: t('grp.f.namePh') },
        color: { label: t('grp.color'), value: memberColor(d), options: COLORS },
        roles: isNew && !asLead ? { label: t('grp.m.starter'), note: t('proj.optional'), value: role, options: ROLES.map((r) => ({ value: r.key, label: t(`grp.tpl.${r.key}Name`) })) } : null,
        position: { label: t('grp.f.title'), value: d.title || '', placeholder: chat ? t('grp.ask.titlePh') : t('grp.ask.titleImagePh'), hint: chat ? t('grp.m.titleHint') : '' },
        kind: asLead ? null : { label: t('grp.f.kind'), value: d.kind, options: [{ value: 'chat', label: t('grp.kind.chat') }, { value: 'image', label: t('grp.kind.image') }] },
        model: {
          label: t('grp.f.model'),
          value: select?.value || '',
          options: select ? choicesOf(select) : [],
        },
        perm: chat ? {
          label: t('grp.m.work'),
          value: d.permission === 'writer' ? 'writer' : 'reviewer',
          options: [{ value: 'writer', label: t('grp.canEdit') }, { value: 'reviewer', label: t('grp.readOnly') }],
          hint: t(d.permission === 'writer' ? 'grp.m.canEditDesc' : 'grp.m.readOnlyDesc'),
        } : null,
        persona: { label: chat ? t('grp.m.expertise') : t('grp.f.style'), note: t('proj.optional'), value: d.persona, placeholder: chat ? t('grp.f.personaPh') : t('grp.f.stylePh'), hint: chat ? '' : t('grp.role.image') },
        lead: lead && !wasLead ? { label: t('grp.makeLead'), desc: t('grp.makeLeadDesc'), checked: makeLead } : null,
        leadNote: lead && wasLead ? t('grp.isLead') : '',
        error,
        busy,
        remove: isNew ? null : { label: t('grp.removeMember'), disabled: g.members.length < 2 },
        cancel: t('common.cancel'),
        close: t('common.close'),
        save: asLead ? t('grp.create') : isNew ? t('grp.m.add') : t('proj.save'),
      };
    },
    act: {
      set(field, value) {
        const at = field === 'lead' || field === 'model' || ['name', 'title', 'persona'].includes(field) ? $(`[data-f="${field}"]`, el) : $(`input[name="${field}"][value="${value}"]`, el);
        if (!at) return;
        if (at.type === 'radio') return void at.click();
        if (at.type === 'checkbox') return void (at.checked !== value && at.click());
        at.value = value;
        at.dispatchEvent(new Event(field === 'model' ? 'change' : 'input', { bubbles: true }));
      },
      role: (key) => $(`[data-role="${key}"]`, el)?.click(),
      remove: () => $('[data-remove]', el)?.click(),
      close: () => $('.pr-modal-scrim', el)?.click(),
      save: () => el.querySelector('form')?.requestSubmit(),
    },
  };
  document.addEventListener('keydown', onKey, true);
  paint();
  // Not away from a field someone is in already (a busy computer draws late).
  requestAnimationFrame(() => el.contains(document.activeElement) || $('[data-f="name"]', el)?.focus());
}

/** The group's own folder differs from where its conversation runs: a new thread there. */
/** The group's folder changed to a scratch folder while its conversation
 *  works in a real one: that alone starts a new part (a scratch folder is
 *  made for a new conversation). A move to another real folder keeps the
 *  conversation: the engine moves it there at the next message. */
function folderMoved(g, th) {
  if (typeof g.folder !== 'string') return false;
  return !g.folder && !isScratch(th.cwd || '');
}

function clearBox(g, ta) {
  drafts[g.id] = '';
  closeMenu();
  if (!ta) return drawRoomBox();
  ta.value = '';
  ta.style.height = '';
  syncMirror(ta, g);
  syncNotes(ta);
}

/** Sending brings the view back to the newest message, at the next paint. */
function scrollDown() {
  const sc = $('.gp-feed', root);
  if (sc) sc._room = '';
}

/** Sends what was typed (and attached) into the room's conversation. */
async function start(f) {
  const g = byId(f?.dataset.id);
  const ta = $('.pp-start-input', f);
  if (!g || (!ta && !f.querySelector('.gp-box'))) return;
  const prompt = (ta ? ta.value : drafts[g.id] || '').trim();
  const files = filesOf(g);
  if (files.some((x) => x.status === 'loading')) return;
  const ready = files.filter((x) => x.status === 'ready');
  if (!prompt && !ready.length) return;
  // `/icon …` goes to an image model, not to the group.
  const wish = iconCommand(prompt);
  if (wish !== null) {
    clearBox(g, ta);
    scrollDown();
    await drawIcon(g.id, wish);
    return;
  }
  const msg = compose(prompt, files);
  const meta = { title: prompt || ready[0]?.name || '', images: msg.images, imageMeta: msg.imageMeta };
  // Keep working: the message is the standing order (a run already going hears it as a message).
  const run = runOf(latestOf(g) ? getView(latestOf(g).id) : null);
  if (keepWanted(g) && !isActive(run) && run?.status !== 'paused') {
    meta.persistent = { done_when: (keepDone[g.id] || '').trim() || null };
    keepDone[g.id] = '';
    // Keep working goes back to the group's default for the next order.
    keepOn.delete(g.id);
    closeKeepPop();
  }
  clearBox(g, ta);
  roomFiles.set(g.id, []);
  scrollDown();
  const latest = latestOf(g);
  if (latest && !folderMoved(g, latest)) {
    syncActive(latest.id);
    await acts.send(msg.text, msg.images, meta);
  } else {
    await acts.startGroup(g, msg.text, { stay: true, images: msg.images, meta });
  }
  schedule();
  if (roomEl?.isConnected) focusRoomBox();
  else $('.pp-start-input', root)?.focus();
}

async function onClick(e) {
  const a = closestOf(e, '[data-gp]');
  if (!a) return;
  // data-gid: buttons that act on a group (several per group, so not a key);
  // data-id: a group's own row.
  const id = a.dataset.gid ?? a.dataset.id;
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
    case 'export':
      exportGroup(id);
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
      slidePanel(() => render(), open);
      break;
    }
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
    case 'plus': {
      // A group's room has no SSH hosts (yet): files, Keep working, Skills and MCP.
      const g = byId(a.closest('form')?.dataset.id);
      const keep = g && !runGoing(g) ? { on: () => keepWanted(g), set: (v) => setKeep(g, v), tip: t('kw.toggleTip') } : null;
      togglePlusMenu(a, { onAttach: () => $('.gp-composer .gp-file', root)?.click(), hosts: false, keep });
      break;
    }
    case 'stop':
      acts.stop?.();
      break;
    // ── Keep working ──
    case 'kw-chip': {
      const g = byId(a.closest('form')?.dataset.id);
      if (!g) break;
      if (isKeepPopOpen('group')) closeKeepPop({ refocus: true });
      else openDonePop(g);
      break;
    }
    case 'kw-off': {
      const g = byId(a.closest('form')?.dataset.id);
      if (g) setKeep(g, false);
      break;
    }
    case 'kw-pop': {
      // The theme's own menu, where it has one.
      const g = current();
      const view = g && latestOf(g) && getView(latestOf(g).id);
      if (view && runOf(view) && hasPart('menu')) {
        openMenuAt(a, kwEntries(runOf(view), { free: groupFree(g) }, (act) => kwAct(view.id, act)), { focus: true });
        break;
      }
      kwPop = kwPop === a.dataset.which ? null : a.dataset.which;
      render();
      $('.gp-kw-menu [role="menuitem"]', root)?.focus({ preventScroll: true });
      break;
    }
    case 'kw-act':
      // The menu closes as the choice is made (End asks first, over a closed menu).
      kwPop = null;
      render();
      kwAct(a.dataset.thread, a.dataset.act);
      break;
    case 'kw-review':
      reviewPending($(`.gp-thread[data-thread="${a.dataset.thread}"]`, root) || $('#view-groups', document) || root);
      break;
    case 'kw-wake':
      toggleOpen('wake', a.dataset.k);
      render();
      break;
    case 'kw-quiet':
      toggleOpen('quiet', a.dataset.k);
      render();
      break;
    case 'kw-approve':
    case 'kw-deny':
      answerReq(a.dataset.thread, a.dataset.req, { approve: a.dataset.gp === 'kw-approve' });
      break;
    case 'kw-default':
      answerReq(a.dataset.thread, a.dataset.req, { text: a.dataset.default || null });
      break;
    case 'kw-away-ok':
      dismissAway(id);
      break;
    case 'kw-undo': {
      const ok = await confirmDialog({ title: t('kw.away.undoTitle'), body: t('kw.away.undoBody'), confirm: t('kw.away.undo') });
      if (!ok) break;
      try {
        await transport.call('submit', { thread_id: a.dataset.thread, op: { type: 'restore_checkpoint', checkpoint_id: a.dataset.cp } });
        emit('toast', { level: 'success', text: t('kw.away.undone') });
        const gid = byId(page.id)?.id;
        if (gid) dismissAway(gid);
      } catch (err) {
        emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
      }
      break;
    }
    case 'kw-all':
      try {
        await pauseAll(!state.persist?.stopped);
      } catch (err) {
        emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
      }
      break;

    // ── the group's icon, drawn in the room ──
    case 'icon-take': {
      const gid = page.id;
      try {
        await setIcon(gid, await takeIcon(a.dataset.path), a.dataset.path);
      } catch {
        emit('toast', { level: 'error', text: t('grp.icon.bad') });
      }
      break;
    }
    case 'icon-again':
      scrollDown();
      redraw(page.id, a.dataset.ask, { style: a.dataset.style });
      break;
    case 'icon-setup':
      emit('open-settings', 'providers');
      break;
    case 'icon-upload':
      pickIcon(page.id);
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
