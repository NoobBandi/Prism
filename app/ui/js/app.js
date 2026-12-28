// Prism desktop UI bootstrap: wires transport events into state and renderers.

import { swapTitle } from './title-swap.js';
import { transport } from './transport.js';
import './errlog.js';
import { state, on, emit, getView, activeView, applyEvent, addUserBlock, loadRecord } from './state.js';
import { html, raw, setHtml, morph, $, basename, fmtUsd, debounce, prefersReducedMotion, deepActive, pace, curve } from './util.js';
import { icon } from './icons.js';
import { t, setLang, onLang } from './i18n.js';
import { plainLinks, noteTitle } from './docs/names.js';
import { applyTheme, applyMotion, applySerif, loadUserThemes } from './theme.js';
import { initChat, scrollToBottom, renderPlanDock, stepTurn } from './chat.js';
import { initComposer, focusComposer, setComposerText, askUsage } from './composer.js';
import { hasPart } from './parts.js';
import { initSidebar } from './sidebar.js';
import { initSettings, openSettingsModal, closeSettingsModal } from './settings.js';
import { initInspector, setInspectorOpen, inspectorShown, inspectorOffered, paneOffered } from './inspector.js';
import { initApproval, syncApproval } from './approval.js';
import { initMascot } from './mascot.js';
import { initRipple, rippleInvalidate, rippleBurst } from './ripple.js';
import { promptDialog, toast } from './dialogs.js';
import { resetDraftFromConfig, normalizeEffort, rederiveDraft } from './session.js';
import { closePicker, togglePicker } from './picker.js';
import { loadJobs, loadAllJobs, backgroundCount } from './background.js';
import { errorLine, errorDetailText, refreshChangedModels, keyChanged } from './providers/core.js';
import { loadChatgpt, maybeWelcome } from './providers/chatgpt.js';
import { openAddPalette } from './providers/palette.js';
import './providers/onboard.js';
import { closeVial } from './vial.js';
import { featureOn } from './features.js';
import { loadProjects, currentProject, draftFolder, projectFor } from './projects.js';
import { loadHosts, draftHosts, onSshEvent } from './hosts.js';
import { initGlide } from './motion.js';
import { initUpdater } from './updater.js';
import { initPower } from './power.js';
import { initNotify } from './notify.js';
import { initPersist, cameBackFrom, setAway } from './persist.js';
import { initContextMenu } from './contextmenu.js';
import { initTooltips } from './tooltip.js';
import { initTables } from './tables.js';
import { initExport } from './export.js';
import { initWorkbench, toggleWorkbench } from './workbench.js';
import { initImages, openImageSession, newImageSession, openImageWorks, loadImageSessions, currentImageTitle } from './images.js';
import { initProjectsView, showProjects, projectsTitle, leaveProjectPage } from './projects-view.js';
import { initGroupsView, showGroups, groupsTitle, loadGroups, groupFolder } from './groups-view.js';
import { initDocsView, showDocs } from './docs-view.js';
import { initNotes } from './docs/chat.js';
import { groupStatusOf } from './state.js';
import { openSearch } from './search.js';
import { partChips } from './part-controls.js';
import { initThemeHooks, describe, redraw } from './theme-hooks.js';
import { attachReplies, syncReplies } from './regen.js';
import { revealFind } from './chat.js';
import { initPreviewFrame } from './preview-frame.js';
import { openThemePreview } from './theme-preview.js';
import { initScrollBar } from './scrollbar.js';

const stage = document.getElementById('stage');
if (transport.kind === 'tauri') document.documentElement.dataset.shell = 'tauri';

// No composer carries the old pointer-following prism rim any more (one calm
// box, composer-box.css), so nothing tracks the pointer for it.

initScrollBar();
initGlide();
initContextMenu();
initThemeHooks();
initTooltips();
initTables();
applyTheme();
// Not waited for: only a theme of the person's own needs it, and that one is kept from last time.
loadUserThemes().catch((e) => console.error('[prism] themes', e));
applyMotion();
initPower();
applySerif();

// ── External links → the system browser ─────────────────────────────────────
// Inside the Tauri window a plain <a target=_blank> goes nowhere, so every
// http(s)/mailto link anywhere in the UI is handed to the OS (tauri-plugin-opener).
async function openExternal(url) {
  try {
    if (window.__TAURI__?.opener?.openUrl) await window.__TAURI__.opener.openUrl(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  } catch (err) {
    toast({ level: 'error', text: t('err.openLink', { e: err?.message || String(err) }) });
  }
}
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href]');
  if (!a) return;
  const url = a.getAttribute('href') || '';
  if (!/^(https?:|mailto:)/i.test(url)) return;
  e.preventDefault();
  openExternal(url);
});
document.addEventListener('auxclick', (e) => {
  const a = e.button === 1 && e.target.closest?.('a[href]');
  if (a && /^(https?:|mailto:)/i.test(a.getAttribute('href') || '')) {
    e.preventDefault();
    openExternal(a.getAttribute('href'));
  }
});

// ── Layout ──────────────────────────────────────────────────────────────────
const main = $('.ag-v2-main', stage);
initComposer($('#composer-dock'), { onSend: send, onStop: stop });
initChat({ scroll: $('#conversation'), stream: $('#stream'), planDock: $('#plan-dock') });
initWorkbench($('#workbench'), $('#stage'));
initSidebar($('#sidebar'), { newChat: newLooseChat, startChat: startChatIn, openThread, deleteThread, deleteThreads, openSettings, newImage, openImage, openWorks, deleteImage });
initImages($('#view-images'));
initProjectsView($('#view-projects'), { openThread, startChat: startChatIn, focusComposer });
initGroupsView($('#view-groups'), { startGroup, openThread, send: (text, images, meta) => send(text, images, meta), stop: () => stop(), loadThread });
initDocsView($('#view-docs'), { ask: (text) => {
  newLooseChat();
  setComposerText(text);
} });
initExport({ loadThread });
initNotes();
initSettings($('#settings-layer'), { reloadConfig });
initInspector($('#inspector'));
initApproval();
initMascot($('#mascot-stage'));
initRipple($('#ripple-backdrop'), main);
initUpdater();
initNotify({ openThread: (id) => openThread(id) });
initPersist();

on('toast', toast);
on('models', () => normalizeEffort());
on('theme', rippleInvalidate);
on('active', () => normalizeEffort());
on('pick-folder', pickFolder);
on('set-folder', setFolder);
on('set-no-folder', () => {
  state.noFolder = true;
  emit('cwd');
  if (state.activeId) newChat();
  else setView('home');
});
on('suggest', (text) => setComposerText(text));
on('new-chat', () => newLooseChat());
// A feature switched off while its place is open (behind Settings): home.
on('features', (id) => {
  if (id === 'workbench' && !featureOn(id)) toggleWorkbench(false);
  if (id === 'workbench' || id.startsWith('inspector')) return renderTitlebar();
  if (featureOn(id) || state.view !== id) return;
  state.activeId = null;
  resetDraftFromConfig();
  emit('active');
  emit('session');
  stage.dataset.running = 'false';
  setView('home');
});
on('open-projects', (next) => openProjectsView(next));
on('open-groups', (next) => openGroupsView(next));
on('open-docs', (at) => {
  state.activeId = null;
  emit('active');
  if (state.settingsOpen) closeSettingsModal();
  setView('docs');
  showDocs(at?.path, at?.part);
});
on('groups-title', () => renderTitlebar());
on('open-settings', (tab) => openSettings(tab));
on('projects-title', () => renderTitlebar());
on('close-settings', () => closeSettingsModal());
on('reload-config', (done) => reloadConfig().then(done, done));

// The image studio's empty state shares the home backdrop; generating lights the aura.
let imagesEmpty = true;
on('image-empty', (empty) => {
  imagesEmpty = empty;
  if (state.view === 'images') {
    $('#ripple-backdrop').dataset.dormant = String(!empty || !state.prefs.ripple);
    if (empty) rippleInvalidate();
  }
});
on('image-busy', (busy) => (stage.dataset.igBusy = String(busy)));

const placeOf = (v) => (v === 'home' || v === 'chat' ? 'chat' : v);

/** The input box stands under the greeting on a new conversation and at the
    bottom in one: it travels between the two instead of jumping. */
function glideComposer(box, before) {
  if (!box || state.prefs.motion === 'off' || prefersReducedMotion()) return;
  const now = box.getBoundingClientRect();
  const by = before.top - now.top;
  const dx = before.left + before.width / 2 - (now.left + now.width / 2);
  if (Math.abs(by) <= 2) return;
  // Held at its end until it is let go: WebKit now and then showed the first frame again there.
  const glide = box.animate([{ transform: `translate(${dx}px, ${by}px)` }, { transform: 'none' }], { duration: pace(560), easing: curve('--motion-open-ease', 'cubic-bezier(.45, .05, .15, 1)'), fill: 'forwards' });
  glide.onfinish = () => glide.cancel();
}

/** Shows a place. `sent`: a message goes there from the box, which glides along. */
function setView(v, { sent = false } = {}) {
  // Going somewhere (⌘N, a search result …) closes Settings, which sits over the view.
  closeSettingsModal();
  const from = state.view;
  const box = $('#composer-wrap');
  const boxAt = sent || (from === 'home' && v === 'chat') || (from === 'chat' && v === 'home') ? box?.getBoundingClientRect() : null;
  state.view = v;
  if (v !== 'projects') leaveProjectPage();
  if (from && placeOf(from) !== placeOf(v)) {
    const el = document.getElementById(`view-${placeOf(v)}`);
    if (el) {
      el.classList.remove('pr-view-in');
      void el.offsetWidth;
      el.classList.add('pr-view-in');
      const done = (e) => { if (e.target !== el) return; el.classList.remove('pr-view-in'); el.removeEventListener('animationend', done); };
      el.addEventListener('animationend', done);
    }
  }
  stage.dataset.view = v;
  if (boxAt) glideComposer(box, boxAt);
  const lit = v === 'home' || (v === 'images' && imagesEmpty);
  $('#ripple-backdrop').dataset.dormant = String(!lit || !state.prefs.ripple);
  if (lit) rippleInvalidate();
  closePicker();
  closeVial();
  emit('view', v);
  renderTitlebar();
  renderPlanDock();
  syncApproval();
}

// ── Titlebar ────────────────────────────────────────────────────────────────
const titlebar = $('#titlebar');
titlebar.addEventListener('click', (e) => {
  // Read the action once: a handler re-renders the titlebar, and the morph may
  // reuse this very button for another one (a chip appearing before it).
  const act = e.target.closest('[data-action]')?.dataset.action;
  if (!act) return;
  if (act === 'sidebar-toggle') emit('sidebar-toggle');
  else if (act === 'tb-project') {
    const p = currentProject();
    if (p) openProjectsView({ mode: 'detail', pid: p.id });
  } else if (act === 'tb-search') openSearch({ openThread, openImage });
  else if (panelsOff() && (act === 'inspector' || act === 'workbench' || act === 'usage')) return;
  else if (act === 'inspector') setInspectorOpen(!inspectorShown());
  else if (act === 'workbench') toggleWorkbench();
  else if (act === 'usage') {
    if (!usageInPanel()) return askUsage();
    state.prefs.inspectorTab = 'usage';
    setInspectorOpen(true);
  }
});

// What a conversation used: in the inspector, or (`inspector.usage` left out) in the theme's own message box.
const usageInPanel = () => inspectorOffered() && paneOffered('usage');
const usageOffered = () => usageInPanel() || hasPart('composer');

/** The groups and the documents show neither the inspector nor the workbench (nor open them). */
function panelsOff() {
  return state.view === 'groups' || state.view === 'docs';
}

/** Running processes + subagents of the open conversation (see syncBgCount). */
let bgRunning = 0;
/** The title bar's last markup (renderTitlebar skips a patch that changes nothing). */
let titlebarHtml = '';

on('parts', () => renderTitlebar());
function renderTitlebar() {
  const v = activeView();
  const title = state.view === 'images' ? currentImageTitle() : state.view === 'projects' ? projectsTitle() : state.view === 'groups' ? groupsTitle() : state.view === 'docs' ? t('dv.nav') : v ? v.title || state.threads.find((x) => x.id === v.id)?.title || t('sidebar.untitled') : t('sidebar.new');
  const project = currentProject();
  const conn = transport.status;
  // A group's room has no inspector or workbench: its people and work are in the room.
  const panels = !panelsOff();
  const tpl = html`
      <div class="pr-tb-lead" data-tauri-drag-region>
        <button type="button" class="pr-tb-btn" data-action="sidebar-toggle" data-testid="sidebar-toggle" aria-label="${state.prefs.sidebarCollapsed ? t('sidebar.expand') : t('sidebar.collapse')}" title="${state.prefs.sidebarCollapsed ? t('sidebar.expand') : t('sidebar.collapse')}">${icon('panel-left', 15)}</button>
        <button type="button" class="pr-tb-btn" data-action="tb-search" data-testid="search-open" aria-label="${t('sidebar.search')}" title="${t('search.title')} ⌘K">${icon('search', 15)}</button>
      </div>
      <div class="ag-v2-titlebar-left" data-tauri-drag-region>
        <span class="pr-tb-title" data-tauri-drag-region>
          ${project ? html`<button type="button" class="pr-tb-proj" data-action="tb-project" data-testid="title-project" title="${t('pp.openPage')}">${icon('folder', 13)}<span>${project.name}</span></button><span class="pr-tb-slash" aria-hidden="true">/</span>` : ''}
          <span class="ag-v2-session-title" data-tauri-drag-region data-title-of="${state.view === 'chat' && v ? v.id : ''}">${state.view === 'chat' ? noteTitle(title, v) : title}</span>
          ${v?.running ? html`<span class="pr-run-chip" data-testid="title-running"><span class="ag-v2-live-dot" data-tone="live"></span>${t('tb.running')}</span>` : ''}
        </span>
      </div>
      <div class="ag-v2-titlebar-actions">
        ${state.mock ? html`<span class="pr-pill is-warn" title="prism-devserver --mock">${t('conn.mock')}</span>` : ''}
        ${conn !== 'open' ? html`<span class="pr-pill is-danger">${conn === 'closed' ? t('conn.closed') : t('conn.connecting')}</span>` : ''}
        <span class="pr-tb-panels" data-hide="${!panels}" ${panels ? '' : raw('inert')}>
        ${v?.usage && usageOffered() ? html`<button type="button" class="ag-v2-icon-btn" data-action="usage">${icon('coins', 12)}<span>${fmtUsd(v.usage.cost_usd)}</span></button>` : ''}
        ${featureOn('workbench') ? html`<button type="button" class="ag-v2-icon-btn pr-tb-wb" data-action="workbench" data-testid="workbench-toggle" data-active="${$('#stage')?.dataset.wb === 'open' || $('#stage')?.dataset.wb === 'max'}" data-tip="${t('wb.toggle')}" data-tip-desc="${t('wb.toggleDesc')}">${icon('panel-split', 12)}<span>${t('wb.title')}</span></button>` : ''}
        ${inspectorOffered() ? html`<button type="button" class="ag-v2-icon-btn" data-action="inspector" data-testid="inspector-toggle" data-active="${inspectorShown()}" title="${bgRunning ? t('bg.badgeTip', { n: bgRunning }) : t('inspector.toggle')}">${icon('panel-right', 12)}<span>${t('inspector.toggle')}</span>${bgRunning ? html`<em class="pr-tb-count" data-testid="background-count">${bgRunning}</em>` : ''}</button>` : ''}
        </span>
      </div>`;
  // Many events ask for this; most change nothing, so nothing is patched then.
  if (tpl.s === titlebarHtml) return;
  titlebarHtml = tpl.s;
  morph(titlebar, tpl);
  redraw('title-bar');
}

// A theme's title bar (part `title-bar`): what is said above, as plain data.
// It drags the window where its own elements carry `data-tauri-drag-region`.
function titlebarModel() {
  const q = (s) => titlebar.querySelector(s);
  const control = (action, iconName) => {
    const b = q(`[data-action="${action}"]`);
    return b && { label: b.getAttribute('aria-label') || b.querySelector('span')?.textContent || b.dataset.tip || '', tip: b.title || b.dataset.tip || '', icon: icon(iconName, 15).s, active: b.dataset.active === 'true' };
  };
  const v = activeView();
  return {
    collapsed: !!state.prefs.sidebarCollapsed,
    toggleSidebar: control('sidebar-toggle', 'panel-left'),
    search: control('tb-search', 'search'),
    project: q('.pr-tb-proj') && { label: q('.pr-tb-proj').textContent.trim(), tip: q('.pr-tb-proj').title, icon: icon('folder', 13).s },
    title: q('.ag-v2-session-title')?.textContent || '',
    conversationId: q('.ag-v2-session-title')?.dataset.titleOf || '',
    running: q('.pr-run-chip') ? t('tb.running') : '',
    pills: [...titlebar.querySelectorAll('.pr-pill')].map((p) => ({ text: p.textContent, tip: p.title, level: p.classList.contains('is-danger') ? 'danger' : 'warning' })),
    panels: !q('.pr-tb-panels[inert]'),
    cost: v?.usage ? { text: fmtUsd(v.usage.cost_usd), icon: icon('coins', 12).s } : null,
    workbench: control('workbench', 'panel-split'),
    inspector: control('inspector', 'panel-right') && { ...control('inspector', 'panel-right'), badge: q('.pr-tb-count')?.textContent || '' },
  };
}

const pressTitle = (action) => () => titlebar.querySelector(`[data-action="${action}"]`)?.click();
const titlebarActs = {
  toggleSidebar: pressTitle('sidebar-toggle'),
  search: pressTitle('tb-search'),
  project: pressTitle('tb-project'),
  usage: pressTitle('usage'),
  workbench: pressTitle('workbench'),
  inspector: pressTitle('inspector'),
};
describe('title-bar', () => ({ props: titlebarModel(), act: titlebarActs }));
on('active', renderTitlebar);
// The inspector button counts the conversation's running processes and
// subagents; it re-renders only when that number changes.
const syncBgCount = () => {
  const n = backgroundCount();
  if (n !== bgRunning) {
    const first = !n !== !bgRunning;
    bgRunning = n;
    if (first) emit('features', 'inspector'); // (left out by the theme, it is there while something runs)
    renderTitlebar();
  }
};
on('background', syncBgCount);
// The title links to a note once the conversation has it: a row more can bring one.
let rows = 0;
on('blocks', (id) => {
  if (id !== state.activeId) return;
  syncBgCount();
  const n = activeView()?.blocks.length;
  if (n !== rows) renderTitlebar();
  rows = n;
});
on('notes', renderTitlebar);
on('active', syncBgCount);
on('image-active', renderTitlebar);
on('open-works', openWorks);
on('open-image', (id) => openImage(id));
on('inspector', renderTitlebar);
on('workbench', renderTitlebar);
on('sidebar-collapsed', renderTitlebar);
on('threads', renderTitlebar);
on('projects', renderTitlebar);
on('cwd', renderTitlebar);
onLang(renderTitlebar);
transport.onStatus((s) => {
  renderTitlebar();
  if (s === 'open') boot();
});

// ── Engine events ───────────────────────────────────────────────────────────
const refreshThreads = debounce(loadThreads, 300);

/** A provider error as the chat notice words it: one line + the details
 *  dropdown. Live `error` events and errors saved in a thread record alike. */
function errorText(info, provider) {
  const ctx = { provider: info.provider || provider };
  return { text: errorLine(info, ctx), more: errorDetailText(info, ctx) };
}

// Config events (thread_id null): re-read the config, fetch again the model
// lists whose settings changed and re-derive the draft model when it became
// invalid.
const applyConfigChange = debounce(async () => {
  await reloadConfig().catch(() => {});
  refreshChangedModels();
  if (!state.activeId && rederiveDraft()) emit('session');
  normalizeEffort();
}, 120);

function onConfigEvent(ev) {
  if (ev.change === 'key') keyChanged(ev.provider_id);
  applyConfigChange();
}

transport.on((payload) => {
  if (payload && !payload.thread_id && payload.event?.type === 'mcp_changed') {
    emit('mcp-changed');
    return;
  }
  // Keep working across groups: the groups list, Pause all.
  if (payload && !payload.thread_id && payload.event?.type === 'persistent_summary') {
    state.persist = payload.event.summary || null;
    emit('persist-summary');
    return;
  }
  if (payload && !payload.thread_id && String(payload.event?.type || '').startsWith('ssh_')) {
    onSshEvent(payload.event);
    return;
  }
  if (payload && !payload.thread_id && payload.event?.type === 'update_progress') {
    emit('update-progress', payload.event);
    return;
  }
  if (payload && !payload.thread_id && payload.event?.type === 'config_changed') {
    onConfigEvent(payload.event);
    return;
  }
  if (!payload || !payload.thread_id || !payload.event) return;
  const id = payload.thread_id;
  let ev = payload.event;
  // Provider failures carry a plain-language code: show that, not the raw text.
  if (ev.type === 'error' && ev.error?.code) {
    const words = errorText(ev.error, getView(id).session?.provider);
    ev = { ...ev, message: words.text, detail: words.more };
    // The error line already says the provider was deleted; just offer another model.
    if (ev.error.code === 'provider_deleted' && id === state.activeId) {
      setTimeout(() => $('[data-action="open-picker"]')?.click(), 0);
    }
  }
  const view = getView(id);
  const hint = applyEvent(view, ev);
  const isActive = id === state.activeId;
  if (hint.blocks) emit('blocks', id);
  if (ev.type === 'background') loadAllJobs();
  if (hint.session) emit('session', id);
  if (hint.plan) emit('plan', id);
  if (hint.usage) emit('usage', id);
  if (hint.checkpoints) emit('checkpoints', id);
  if (hint.group) emit('group', id);
  if (hint.persist) emit('persist', id);
  if (ev.type === 'persistent_notify') emit('persist-notify', { id, kind: ev.kind, group: ev.group, text: ev.text });
  if (hint.running) {
    emit('running', id);
    if (isActive) {
      stage.dataset.running = String(view.running);
      renderTitlebar();
    }
  }
  if (hint.approval && isActive) syncApproval();
  // Work that waits for the person (notify.js tells them if they look elsewhere).
  if (ev.type === 'approval_request') emit('attention', { id, kind: 'approve' });
  if (ev.type === 'question') emit('attention', { id, kind: 'answer' });
  if (hint.title) {
    const th = state.threads.find((x) => x.id === id);
    if (th) th.title = ev.title;
    swapTitle(id, () => {
      emit('threads');
      if (isActive) renderTitlebar();
    });
  }
  if (ev.type === 'turn_started' && isActive) emit('mascot', { event: 'send' });
  if (hint.turnComplete) {
    emit('turn-complete', { id, reason: hint.turnComplete });
    refreshThreads();
    // An answer made again: its prompt's kept answers, as the engine numbered them.
    if (view.regenFor) syncReplies(view, { errorText });
  }
  // A note was changed, by whoever in whichever conversation.
  const inner = ev.type === 'subagent' || ev.type === 'group_member' ? ev.event : ev;
  if (inner?.type === 'file_changes' && inner.changes?.some((c) => c.note)) emit('notes-changed');
  if (ev.type === 'tool_call_end' && !ev.is_error && isActive) {
    const b = view.blocks.find((x) => x.kind === 'tool' && x.call_id === ev.call_id);
    if (b && !b.name.startsWith('notes_') && (/write|patch|edit/.test(b.name) || b.changes?.length)) emit('files-changed', { cwd: view.session?.cwd || '', paths: (b.changes || []).map((c) => c.path) });
  }
  // A subagent wrote files: refresh the workbench like for the main agent.
  if (inner !== ev && inner?.type === 'file_changes' && !inner.changes?.every((c) => c.note) && isActive) {
    emit('files-changed', { cwd: view.session?.cwd || '', paths: (ev.event.changes || []).map((c) => c.path) });
  }
  if (ev.type === 'session_configured' && !ev.context_window) fillContextWindow(view);
});

async function fillContextWindow(view) {
  const s = view.session;
  if (!s || s.context_window) return;
  try {
    const info = await transport.call('model_info', { provider_id: s.provider, model: s.model });
    if (info?.context_window && view.session === s) {
      s.context_window = info.context_window;
      if (view.usage && !view.usage.context_window) view.usage.context_window = info.context_window;
      emit('usage', view.id);
    }
  } catch {}
}

// ── Boot ────────────────────────────────────────────────────────────────────
let booted = false;
async function boot() {
  try {
    const ping = await transport.call('ping').catch(() => ({}));
    state.mock = !!ping?.mock;
    if (ping?.app_version) state.appVersion = ping.app_version;
    emit('config'); // the About panel shows the version
    await reloadConfig();
    if (!booted) {
      const [cwd, paths] = await Promise.all([transport.call('default_cwd').catch(() => ''), transport.call('app_paths').catch(() => null), loadProjects()]);
      state.cwd = cwd;
      state.paths = paths;
      state.noFolder = !!paths?.no_folder;
      leaveProject(); // the last conversation's project isn't this one's
      emit('cwd');
      resetDraftFromConfig();
      emit('session');
      setView(state.activeId ? 'chat' : 'home');
    }
    await Promise.all([loadThreads(), loadPins(), booted && loadProjects(), loadImageSessions(), loadChatgpt(), loadAllJobs(), loadGroups(), loadHosts()]);
    booted = true;
    maybeWelcome();
    renderTitlebar();
  } catch (e) {
    toast({ level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

async function reloadConfig() {
  state.config = await transport.call('get_config');
  if (state.config?.language) setLang(state.config.language);
  emit('config');
}

async function loadThreads() {
  try {
    state.threads = (await transport.call('list_threads')) || [];
  } catch (e) {
    state.threads = [];
  }
  emit('threads');
}

/** Pinned conversations (the sidebar's 「釘選」), most recently pinned first. */
async function loadPins() {
  try {
    state.pins = (await transport.call('list_pins')) || [];
  } catch {
    state.pins = [];
  }
  emit('threads');
}

// ── Actions ─────────────────────────────────────────────────────────────────
function newImage() {
  state.activeId = null;
  emit('active');
  newImageSession();
  setView('images');
}

function openProjectsView(next = { mode: 'list' }) {
  state.activeId = null;
  emit('active');
  setView('projects');
  showProjects(next);
}

function openGroupsView(next = { mode: 'list' }) {
  const was = state.activeId;
  state.activeId = null;
  setView('groups');
  showGroups(next);
  // The room makes its conversation the active one (and says so); 'active'
  // only once, not first for nothing and then again for the room.
  if (state.activeId === null && was !== null) emit('active');
}

/**
 * A new conversation handed to a group (its lead answers), starting with
 * `text` (and opts.images / opts.meta, as for send). opts.stay keeps it in
 * the group's room (opts.created(id) first).
 */
async function startGroup(group, text, opts = {}) {
  try {
    // The group's own folder, else the folder the app has open ('' = scratch).
    const folder = groupFolder(group).path;
    const noFolder = !folder;
    const res = await transport.call('create_group_thread', { group_id: group.id, ...(noFolder ? { scratch: true } : { cwd: folder }) });
    const id = res.thread_id;
    const view = getView(id);
    view.loaded = true;
    view.title = (opts.meta?.title || text).slice(0, 48);
    view.group = groupStatusOf({ group, assignments: [], run: { index: 0 }, plan_revision: 0 });
    const lead = group.members.find((m) => m.id === group.lead) || group.members[0];
    opts.created?.(id);
    state.activeId = id;
    stage.dataset.running = 'false';
    if (!opts.stay) setView('chat');
    state.threads.unshift({ id, title: view.title, cwd: res.cwd || (noFolder ? '' : folder), provider: lead?.provider, model: lead?.model, group: group.name, group_id: group.id, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), message_count: 0 });
    emit('active');
    emit('threads');
    await send(text, opts.images || [], opts.meta || {});
    return id;
  } catch (e) {
    toast({ level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

/** New chat in a project's folder; sends `text` right away when given. */
function startChatIn(cwd, text) {
  state.cwd = cwd;
  state.noFolder = false;
  emit('cwd');
  newChat();
  if (text) send(text);
}

function openImage(id) {
  state.activeId = null;
  emit('active');
  openImageSession(id);
  setView('images');
}

function openWorks() {
  state.activeId = null;
  emit('active');
  openImageWorks();
  setView('images');
}

async function deleteImage(id) {
  try {
    await transport.call('delete_image_session', { id });
    if (state.view === 'images' && state.activeImage === id) newImage();
    await loadImageSessions();
  } catch (e) {
    toast({ level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

/** "New chat" (sidebar, ⌘N, /new): outside any project. One in a project starts
 *  from the project; a folder that isn't a project's stays picked. */
function newLooseChat() {
  if (leaveProject()) emit('cwd');
  newChat();
}

/** The next new chat's folder is no project's. True when that changed it. */
function leaveProject() {
  if (state.noFolder || !projectFor(state.cwd)) return false;
  state.noFolder = true;
  return true;
}

function newChat() {
  state.activeId = null;
  resetDraftFromConfig();
  emit('active');
  emit('session');
  stage.dataset.running = 'false';
  setView('home');
  rippleBurst();
  focusComposer();
}

/**
 * Opens a conversation. A group's conversations open in the group's room
 * unless opts.full asks for the ordinary view (every step of the work);
 * opts.reveal (a block id, with opts.member for a hand-off) shows that step.
 */
async function openThread(id, opts = {}) {
  const th = state.threads.find((x) => x.id === id);
  if (!opts.full && th?.group_id && (state.groups || []).some((g) => g.id === th.group_id)) {
    openGroupsView({ mode: 'detail', id: th.group_id, conv: id });
    return;
  }
  state.activeId = id;
  const view = getView(id);
  stage.dataset.running = String(view.running);
  setView('chat');
  emit('active');
  await loadThread(id);
  scrollToBottom();
  focusComposer();
  // A message search result: that message, scrolled to and marked.
  if (opts.find) revealFind(view, opts.find);
  if (opts.reveal != null) {
    const b = view.blocks.find((x) => x.id === opts.reveal);
    if (b && opts.member) {
      b.ghOpen = { ...(b.ghOpen || {}), [opts.member]: true };
      b.rev++;
    }
    emit('reveal-block', opts.reveal);
  }
}

/** Fetches a conversation's record the first time it is shown. */
async function loadThread(id) {
  const view = getView(id);
  if (!view.loaded) {
    try {
      const rec = await transport.call('get_thread', { thread_id: id });
      // Live events may already have arrived for a running thread; keep them.
      if (!view.blocks.length) {
        loadRecord(view, rec, { errorText });
        attachReplies(view, rec, { errorText });
      } else view.loaded = true;
      emit('active');
      emit('session', id);
      fillContextWindow(view);
      loadJobs(id);
    } catch (e) {
      // A brand-new thread is only persisted after its first message.
      view.loaded = true;
      if (!view.blocks.length && !view.session) toast({ level: 'error', text: t('err.generic', { e: e.message }) });
    }
  }
}

async function deleteThread(id) {
  try {
    await transport.call('delete_thread', { thread_id: id });
    state.views.delete(id);
    state.pins = (state.pins || []).filter((x) => x !== id);
    if (state.activeId === id) newChat();
    await loadThreads();
  } catch (e) {
    toast({ level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

/** Delete several conversations (select mode); the ones that failed, with why. */
async function deleteThreads(ids) {
  const failed = [];
  for (const id of ids) {
    try {
      await transport.call('delete_thread', { thread_id: id });
      state.views.delete(id);
      state.pins = (state.pins || []).filter((x) => x !== id);
    } catch (e) {
      failed.push({ id, error: e.message || String(e) });
    }
  }
  if (ids.includes(state.activeId) && !failed.some((f) => f.id === state.activeId)) newChat();
  await loadThreads();
  return failed;
}

function openSettings(tab) {
  openSettingsModal(tab);
}

async function pickFolder() {
  let path = null;
  if (transport.pickFolder) {
    path = await transport.pickFolder().catch(() => null);
  } else {
    path = await promptDialog({ title: t('folder.title'), body: t('folder.browserHint'), value: state.cwd, placeholder: t('folder.placeholder'), confirm: t('folder.apply') });
  }
  if (!path) return;
  setFolder(path);
}

function setFolder(path) {
  if (!path) return;
  state.cwd = path;
  state.noFolder = false;
  emit('cwd');
  if (state.activeId) newChat();
  else setView('home');
}

async function send(text, images = [], meta = {}) {
  try {
    if (!state.activeId) {
      const d = state.draft;
      if (!d.provider || !d.model) {
        // Stay on the main screen: keep the text, offer the add palette / picker.
        setComposerText(text);
        if (!d.provider) openAddPalette();
        else togglePicker($('#composer-wrap'));
        return;
      }
      const { cwd, none: noFolder, project } = draftFolder();
      const hosts = draftHosts();
      const res = await transport.call('create_thread', {
        ...(noFolder ? { scratch: true } : { cwd }),
        provider: d.provider,
        model: d.model,
        effort: d.effort,
        mode: d.mode,
        approval_policy: d.approval_policy,
        ssh_hosts: hosts,
        extra_prompt: d.extra_prompt || null,
      });
      // Hosts are per conversation: the next new one starts from its project's again.
      d.ssh_hosts = null;
      const extraPrompt = d.extra_prompt || null;
      // So is the extra prompt picked for it: the next one starts with the model's own.
      d.extra_prompt = null;
      const id = res.thread_id;
      const view = getView(id);
      view.loaded = true;
      view.title = plainLinks(meta.title || text).slice(0, 48);
      state.activeId = id;
      stage.dataset.running = 'false';
      if (project) {
        state.cwd = cwd;
        state.noFolder = false;
      }
      setView('chat', { sent: true });
      emit('active');
      state.threads.unshift({ id, title: view.title, cwd: res.cwd || (noFolder ? '' : state.cwd), provider: d.provider, model: d.model, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), message_count: 0, ssh_hosts: hosts });
      view.session = view.session || { provider: d.provider, model: d.model, cwd: res.cwd || state.cwd, effort: d.effort, mode: d.mode, approval_policy: d.approval_policy, ssh_hosts: hosts, extra_prompt: extraPrompt };
      emit('threads');
    }
    const view = activeView();
    addUserBlock(view, text, meta);
    emit('blocks', view.id);
    scrollToBottom();
    // Keep working: the message is the standing order (a run already going hears it as a message).
    const op = meta.persistent ? { type: 'persistent', action: startAction(text, images, meta.persistent) } : { type: 'user_message', text, images };
    await transport.call('submit', { thread_id: view.id, op });
  } catch (e) {
    toast({ level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

/** Keep working's start: the order, the done-when and the run's own limits,
 *  per run (or 無上限: `no_spend_limit`, only ever when chosen) and how long
 *  (each left out keeps the engine's default). */
function startAction(order, images, kw) {
  const a = { action: 'start', order, images };
  if (kw.done_when) a.done_when = kw.done_when;
  if (kw.no_spend_limit === true) a.no_spend_limit = true;
  else if (Number.isFinite(+kw.max_cost_usd) && +kw.max_cost_usd > 0) a.max_cost_usd = +kw.max_cost_usd;
  if (+kw.deadline_hours > 0) a.deadline_hours = Math.round(+kw.deadline_hours);
  return a;
}

async function stop() {
  const v = activeView();
  if (!v) return;
  try {
    await transport.call('submit', { thread_id: v.id, op: { type: 'interrupt' } });
  } catch (e) {
    toast({ level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

// File chips, wherever they are drawn.
partChips(document.getElementById('stage'));

// ── Keyboard shortcuts ──────────────────────────────────────────────────────
document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  // Alt with an arrow: between one's own messages (not while something is typed: there it moves the caret).
  if (e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && state.view === 'chat' && !state.settingsOpen && !e.composedPath()[0].closest?.('textarea, input, select, [contenteditable="true"], [role="menu"], [role="listbox"]')) {
    e.preventDefault();
    stepTurn(e.key === 'ArrowUp' ? -1 : 1);
    return;
  }
  if (!mod) return;
  if ((e.key === 'k' || e.key === 'K') && !e.shiftKey && !e.altKey && !state.settingsOpen) {
    // ⌘K searches chats; in Settings it stays "Add provider" (palette.js).
    if (document.querySelector('.pr-modal-layer:not(.pr-search-layer):not([hidden])')) return;
    e.preventDefault();
    openSearch({ openThread, openImage });
  } else if (e.key === 'n') {
    e.preventDefault();
    newLooseChat();
  } else if (e.key === ',') {
    e.preventDefault();
    openSettings();
  } else if (e.key === 'i') {
    e.preventDefault();
    if (!panelsOff() && inspectorOffered()) setInspectorOpen(!inspectorShown());
  } else if (e.key === '.') {
    e.preventDefault();
    stop();
  } else if ((e.key === 'a' || e.key === 'A' || e.code === 'KeyA') && !e.shiftKey && !e.altKey) {
    selectAllScoped(e);
  }
});

// ⌘A selects inside the focused field, or the content you are reading (the
// conversation, the image thread, …) — never the whole app chrome.
const SELECT_SCOPES = '#stream, #view-images, #view-settings, #view-projects, #view-groups, #view-docs, #inspector';
function selectAllScoped(e) {
  const el = deepActive();
  if (el?.matches?.('input, textarea, [contenteditable="true"], [contenteditable=""]')) return;
  e.preventDefault();
  const sel = window.getSelection();
  if (state.view === 'home') {
    sel?.removeAllRanges();
    return;
  }
  const anchor = sel?.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
  let scope = anchor?.closest?.(SELECT_SCOPES);
  if (!scope && state.settingsOpen) scope = $('#view-settings');
  if (!scope && state.view === 'chat') scope = $('#stream');
  if (!scope && state.view === 'images') scope = $('#view-images');
  if (!scope || !scope.textContent.trim()) {
    sel?.removeAllRanges();
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(scope);
  sel.removeAllRanges();
  sel.addRange(range);
}

// Debug / test hook.
window.__prismApp = { state, newChat, openThread, openSettings, send, setView, persist: { cameBackFrom, setAway } };

// The theme preview: a frame of it, or (`?theme-preview`, `=<theme>&compare=<theme>`) the page.
const asked = new URLSearchParams(location.search);
if (window.__prismPreview) initPreviewFrame();
else if (asked.has('theme-preview')) openThemePreview({ id: asked.get('theme-preview') || undefined, compare: asked.get('compare') || undefined });
