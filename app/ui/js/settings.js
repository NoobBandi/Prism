// Settings, in a dialog over the app (after Claude's): a section list with a
// search box on the left, the section on the right. Sections: general
// (default model, approvals, checkpoints, effort, mode, web, subagents,
// language, translator), providers (two-column page in providers/page.js), MCP,
// hosts (SSH, hosts-page.js), skills, appearance (themes, motion, mascot) and
// about (attribution).

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, morph, $, debounce, lsSet, settleIn, deepActive, raw, esc } from './util.js';
import { icon } from './icons.js';
import { brandMark } from './brand.js';
import { t, onLang, LANGUAGES, setLang, getLang } from './i18n.js';
import { MOTION_TIERS, applyMotion, applySerif } from './theme.js';
import { lookHtml, mountLook, onLookClick, onLookInput, onLookKey } from './look-page.js';
import { EFFORTS } from './effort.js';
import { toggleFeature, featuresPageHtml } from './features.js';
import { setEnabled as setMascot, setPresence } from './mascot.js';
import { rippleInvalidate } from './ripple.js';
import { applyPowerSaver } from './power.js';
import { parseErr, errorLine, enabledOf, defaultRef, providerLabel, loadModels } from './providers/core.js';
import {
  initProvidersPage, providersPageHtml, onProvidersOpen, onProvidersClick, onProvidersInput, onProvidersChange, onProvidersKey,
} from './providers/page.js';
import { initSkillsPage, loadSkills, skillsPageHtml, onSkillsClick } from './skills-page.js';
import { initThemesPage, loadThemes, onThemesClick } from './themes-page.js';
import { connectorsPageHtml, onConnectorsClick, resetConnectors } from './connectors-page.js';
import { initMcpPage, loadMcp, mcpPageHtml, onMcpClick } from './mcp-page.js';
import { initHostsPage, loadHostsPage, hostsPageHtml, onHostsClick, onHostsChange } from './hosts-page.js';
import { updateState, checkForUpdate, installUpdate } from './updater.js';
import { confirmDialog } from './dialogs.js';
import { notifyOn, setNotify } from './notify.js';
import { partControls } from './part-controls.js';
import { describe, redraw } from './theme-hooks.js';
import { hasPart } from './parts.js';
import { zhOn, setZhOn } from './zh.js';
import { promptsCardHtml, promptChange, promptClick } from './prompts.js';

const POLICIES = ['always_ask', 'dangerous_only', 'full_auto'];

let layer; // #settings-layer: scrim + dialog
let root; // the dialog's content pane (#view-settings)
let navEl;
let tab = 'general';
let query = ''; // the section list's search
let lastFocus = null;
let closeTimer = 0;

/** Settings sections, with their icons in the section list. */
export const SETTINGS_TABS = [
  { id: 'general', icon: 'sliders-tune' },
  { id: 'features', icon: 'blocks' },
  { id: 'providers', icon: 'plug' },
  { id: 'hosts', icon: 'server' },
  { id: 'connectors', icon: 'link' },
  { id: 'mcp', icon: 'hammer' },
  { id: 'skills', icon: 'sparkle' },
  { id: 'appearance', icon: 'palette' },
  { id: 'about', icon: 'info' },
];

export function settingsTab() {
  return tab;
}

/** Sections as the list groups them (a thin rule between groups). */
const NAV_GROUPS = [['general', 'appearance', 'features'], ['providers', 'hosts', 'connectors', 'mcp', 'skills'], ['about']];
const DOCS_URL = 'https://github.com/NoobBandi/Prism/tree/main/docs';
const ISSUES_URL = 'https://github.com/NoobBandi/Prism/issues';

function setTab(id) {
  tab = id;
  emit('settings-tab', id);
}

export function initSettings(el, { reloadConfig }) {
  layer = el;
  setHtml(
    layer,
    html`<div class="pr-set-scrim" data-set-close></div>
      <div class="pr-set-drag" data-tauri-drag-region></div>
      <div class="pr-set-dialog" role="dialog" aria-modal="true" aria-labelledby="pr-set-title" data-testid="settings-dialog">
        <header class="pr-set-dhead">
          <h2 class="pr-set-dtitle" id="pr-set-title"></h2>
          <button type="button" class="pr-set-x" data-set-close data-testid="settings-close"></button>
        </header>
        <div class="pr-set-dbody">
          <nav class="pr-set-nav" data-testid="settings-nav"></nav>
          <div class="pr-set-pane" id="view-settings"></div>
        </div>
      </div>`,
  );
  root = layer.querySelector('#view-settings');
  navEl = layer.querySelector('.pr-set-nav');
  partControls(root);
  describe('settings-nav', () => ({ props: navModel(), act: navActs }));
  describe('about-hero', () => ({ props: aboutModel(), act: aboutActs }));
  describe('settings-dialog', () => ({
    props: { title: t('settings.title'), open: !!state.settingsOpen, tab, tabLabel: t(`settings.${tab}`), closeLabel: t('settings.close'), clearLabel: t('sidebar.clear'), nav: navModel() },
    act: { close: closeSettingsModal, ...navActs },
  }));
  layer.addEventListener('click', (e) => {
    if (e.target.closest('[data-set-close]')) return closeSettingsModal();
    const item = e.target.closest('[data-set-tab]');
    if (item) selectTab(item.dataset.setTab);
  });
  navEl.addEventListener('input', (e) => {
    if (e.target.matches('[data-set-search]')) onSearch(e.target.value);
  });
  navEl.addEventListener('keydown', (e) => {
    // Enter in the search box opens the first matching section.
    if (e.key === 'Enter' && e.target.matches('[data-set-search]') && !e.isComposing) {
      const first = navEl.querySelector('[data-set-tab]');
      if (first) selectTab(first.dataset.setTab);
    }
  });
  // Capture: Esc closes Settings before the composer (which would stop the agent) sees it.
  document.addEventListener('keydown', onEscape, true);
  // A file opened from Settings (a skill, a config file) shows in the workbench behind it.
  on('open-file', () => closeSettingsModal());
  on('open-diff', () => closeSettingsModal());
  root.addEventListener('click', async (e) => {
    if (tab === 'providers' && (await onProvidersClick(e))) return;
    if (tab === 'skills' && (await onSkillsClick(e))) return;
    if (tab === 'appearance') {
      if (onLookClick(e)) return render();
      if (await onThemesClick(e)) return;
    }
    if (tab === 'connectors' && (await onConnectorsClick(e))) return;
    if (tab === 'mcp' && (await onMcpClick(e))) return;
    if (tab === 'hosts' && (await onHostsClick(e, cfg()))) return;
    const up = e.target.closest('[data-action^="about-update"]');
    if (up) {
      if (up.dataset.action === 'about-update-install') installUpdate();
      else checkForUpdate({ manual: true });
      return;
    }
    if (e.target.closest('[data-action="about-reveal"]')) return revealData();
    if (e.target.closest('[data-action="about-logs"]')) return revealData(state.paths?.logs);
    onClick(e, reloadConfig);
  });
  root.addEventListener('input', (e) => {
    if (tab === 'providers') onProvidersInput(e);
    else if (tab === 'appearance') onLookInput(e);
  });
  root.addEventListener('change', (e) => {
    if (tab === 'providers') {
      onProvidersChange(e);
      return;
    }
    if (tab === 'hosts' && onHostsChange(e, cfg())) return;
    onChange(e, reloadConfig);
  });
  root.addEventListener('keydown', (e) => {
    if (tab === 'providers') onProvidersKey(e);
    else if (tab === 'appearance') onLookKey(e);
  });
  initProvidersPage(() => render());
  initSkillsPage(() => render());
  initThemesPage(() => render());
  initMcpPage(() => render());
  initHostsPage(() => render());
  on('config', render);
  on('models', render);
  on('update', () => {
    if (tab !== 'about') return;
    render();
    redraw('about-hero');
  });
  // The theme now on screen (also after the system went light or dark), and its parts.
  on('theme', () => tab === 'appearance' && render());
  const all = () => {
    renderChrome();
    renderNav();
    render();
  };
  on('parts', () => queueMicrotask(all)); // (the icons may be the theme's; after its parts have gone)
  onLang(all);
}

/** Load what a section shows when it is opened. */
function onTabOpen(id) {
  if (id === 'providers') onProvidersOpen();
  if (id === 'skills') loadSkills();
  if (id === 'appearance') loadThemes();
  if (id === 'mcp' || id === 'connectors') loadMcp();
  if (id === 'connectors') resetConnectors();
  if (id === 'hosts') loadHostsPage();
}

function selectTab(id) {
  if (!SETTINGS_TABS.some((x) => x.id === id)) return;
  const changed = id !== tab;
  setTab(id);
  onTabOpen(id);
  renderNav();
  render();
  if (changed) {
    const sc = $('.pr-set-main', root);
    if (sc) sc.scrollTop = 0;
  }
  markHits(true);
}

export function openSettingsTab(id) {
  setTab(id);
  if (!state.settingsOpen) return;
  onTabOpen(id);
  renderNav();
  render();
}

// Everything but Settings (and what opens over it) is inert while it is open.
const BEHIND = ['#titlebar', '#sidebar', '.ag-v2-main', '#workbench', '#inspector'];
function setInert(on) {
  for (const sel of BEHIND) document.querySelector(`#stage > ${sel}`)?.toggleAttribute('inert', on);
}

/** Open Settings (at section `id`, or where it was last). */
export function openSettingsModal(id) {
  if (id) setTab(id);
  if (state.settingsOpen) {
    if (id) selectTab(id);
    return;
  }
  state.settingsOpen = true;
  lastFocus = deepActive();
  // Custom subagent types depend on the open conversation's folder: read them again.
  agentList = null;
  agentListErr = '';
  // Checkpoint space changes as conversations run: measure it again.
  cpUsage = null;
  cpErr = '';
  query = '';
  clearTimeout(closeTimer);
  delete layer.dataset.closing;
  layer.hidden = false;
  setInert(true);
  onTabOpen(tab);
  // Themes are read again whichever section opens (onTabOpen did for Appearance).
  if (tab !== 'appearance') loadThemes();
  renderChrome();
  renderNav();
  render();
  emit('settings-open', true);
  requestAnimationFrame(() => navEl.querySelector('[data-set-search]')?.focus({ preventScroll: true }));
}

export function closeSettingsModal() {
  if (!state.settingsOpen) return;
  state.settingsOpen = false;
  query = '';
  setInert(false);
  layer.dataset.closing = '1';
  closeTimer = setTimeout(() => {
    layer.hidden = true;
    delete layer.dataset.closing;
    root.replaceChildren();
  }, 160);
  emit('settings-open', false);
  if (lastFocus?.isConnected && lastFocus !== document.body) lastFocus.focus({ preventScroll: true });
  lastFocus = null;
}

function onEscape(e) {
  if (!state.settingsOpen || e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
  // A dialog, the add-provider palette or a menu over Settings closes first.
  if (document.querySelector('.pr-modal-layer:not([hidden]), .pr-ctx, .pr-ctx-part, .pr-qo-layer, .pr-lightbox, .ig-lightbox')) return;
  // So does an open list of a theme's control (inside its shadow root).
  const path = e.composedPath();
  if (path.some((n) => n.dataset?.partControl) && path[0].getAttribute?.('aria-expanded') === 'true') return;
  e.preventDefault();
  e.stopPropagation();
  const input = e.target.closest?.('[data-set-search]');
  if (input && input.value) {
    input.value = '';
    onSearch('');
    return;
  }
  closeSettingsModal();
}

// ── Dialog chrome: title, section list, search ──────────────────────────────

function renderChrome() {
  if (!layer) return;
  layer.querySelector('.pr-set-dtitle').textContent = t('settings.title');
  layer.querySelector('.pr-set-dialog').setAttribute('aria-label', t('settings.title'));
  const x = layer.querySelector('.pr-set-x');
  x.setAttribute('aria-label', t('settings.close'));
  x.title = `${t('settings.close')} (Esc)`;
  setHtml(x, icon('x', 16));
}

/** Plain text of a template, lower case (for the search). */
const plain = (tpl) => {
  const el = document.createElement('template');
  el.innerHTML = tpl?.s ?? String(tpl ?? '');
  return el.content.textContent.replace(/\s+/g, ' ').toLowerCase();
};

/** What a section can be found by: its name and the text it shows. */
function tabText(id) {
  const name = `${t(`settings.${id}`)} ${id}`.toLowerCase();
  try {
    switch (id) {
      case 'general': return `${name} ${plain(generalHtml())}`;
      case 'appearance': return `${name} ${plain(appearanceHtml())}`;
      case 'features': return `${name} ${plain(featuresPageHtml())}`;
      case 'about': return `${name} ${plain(aboutHtml())}`;
      case 'skills': return `${name} ${plain(skillsPageHtml())}`;
      case 'connectors': return `${name} ${plain(connectorsPageHtml())}`;
      case 'mcp': return `${name} ${plain(mcpPageHtml())}`;
      case 'hosts': return `${name} ssh ${plain(hostsPageHtml(cfg()))}`;
      case 'providers': {
        const ps = Object.entries(cfg().providers || {}).map(([pid, p]) => `${pid} ${p.name || ''} ${(p.enabled_models || []).join(' ')}`);
        return `${name} ${ps.join(' ')}`.toLowerCase();
      }
      default: return name;
    }
  } catch {
    return name;
  }
}

function matchingTabs(q) {
  return SETTINGS_TABS.map((x) => x.id).filter((id) => tabText(id).includes(q));
}

function onSearch(value) {
  query = value;
  const q = query.trim().toLowerCase();
  if (q) {
    const hits = matchingTabs(q);
    if (hits.length && !hits.includes(tab)) {
      setTab(hits[0]);
      onTabOpen(hits[0]);
    }
  }
  renderNav();
  render();
  markHits(true);
}

function navHtml() {
  const q = query.trim().toLowerCase();
  const hits = q ? matchingTabs(q) : null;
  const groups = NAV_GROUPS.map((g) => g.filter((id) => !hits || hits.includes(id))).filter((g) => g.length);
  const item = (id) => {
    const def = SETTINGS_TABS.find((x) => x.id === id);
    return html`<button type="button" class="pr-set-nav-item" data-set-tab="${id}" data-active="${tab === id}" aria-current="${tab === id ? 'page' : 'false'}">${icon(def.icon, 15)}<span>${t(`settings.${id}`)}</span></button>`;
  };
  return html`
    <label class="pr-set-search">${icon('search', 14)}<input type="text" data-set-search spellcheck="false" autocomplete="off" placeholder="${t('settings.search')}" aria-label="${t('settings.search')}" value="${query}" /></label>
    <div class="pr-set-nav-list">
      ${groups.length
        ? groups.map((g, i) => html`${i ? html`<div class="pr-set-nav-sep" role="separator"></div>` : ''}${g.map(item)}`)
        : html`<div class="pr-set-nav-empty">${t('settings.noMatch', { q: query.trim() })}</div>`}
    </div>
    <div class="pr-set-nav-foot">
      <a class="pr-set-nav-link" href="${DOCS_URL}"><span>${t('settings.docs')}</span>${icon('external', 12)}</a>
      <a class="pr-set-nav-link" href="${ISSUES_URL}"><span>${t('settings.issues')}</span>${icon('external', 12)}</a>
    </div>`;
}

// A theme's section list (part `settings-nav`): the same, as data.
function navModel() {
  const q = query.trim().toLowerCase();
  const hits = q ? matchingTabs(q) : null;
  return {
    query,
    groups: NAV_GROUPS.map((g) => g.filter((id) => !hits || hits.includes(id))
      .map((id) => ({ id, label: t(`settings.${id}`), icon: icon(SETTINGS_TABS.find((x) => x.id === id).icon, 15).s, active: tab === id })))
      .filter((g) => g.length),
    empty: hits && !hits.length ? t('settings.noMatch', { q: query.trim() }) : '',
    links: [{ label: t('settings.docs'), url: DOCS_URL }, { label: t('settings.issues'), url: ISSUES_URL }],
    labels: { search: t('settings.search') },
  };
}

const navActs = {
  select: (id) => selectTab(id),
  search: (text) => onSearch(text),
  // Enter in the search box.
  first: () => {
    const first = navEl.querySelector('[data-set-tab]');
    if (first) selectTab(first.dataset.setTab);
  },
  link: (url) => navEl.querySelector(`a[href="${CSS.escape(url)}"]`)?.click(),
};

function renderNav() {
  if (navEl && state.settingsOpen) morph(navEl, navHtml());
}

/** Outline what matches the search in the open section; scroll to the first. */
function markHits(scroll = false) {
  if (!root) return;
  root.querySelectorAll('.is-hit').forEach((el) => el.classList.remove('is-hit'));
  const q = query.trim().toLowerCase();
  if (!q) return;
  let first = null;
  for (const el of root.querySelectorAll('.pr-set-row, .pr-set-card-title, .pr-host-row, .pr-agent-type-row, .pr-theme-card, .pr-policy-card, .pv-row')) {
    if (el.textContent.toLowerCase().includes(q)) {
      el.classList.add('is-hit');
      first ||= el;
    }
  }
  if (first && scroll) first.scrollIntoView({ block: 'nearest' });
}

function cfg() {
  return state.config || { providers: {} };
}

/** save_config with the v0.2 result: {warnings, changed}. */
const saveConfig = async (next, reloadConfig, { quiet = false } = {}) => {
  try {
    const clean = structuredClone(next);
    delete clean.has_key;
    delete clean.key_source;
    const res = await transport.call('save_config', { config: clean });
    await reloadConfig();
    // A note about a provider's address is on its own page, not at every change here.
    const warns = (res?.warnings || []).filter((w) => !w.provider || w.field === 'default' || w.field === 'translator');
    if (warns.length) emit('toast', { level: 'warning', text: warns.map((w) => (t(`pwarn.${w.code}`) !== `pwarn.${w.code}` ? t(`pwarn.${w.code}`) : w.message)).join(' ') });
    else if (!quiet) emit('toast', { level: 'success', text: t('settings.saved') });
    return true;
  } catch (e) {
    emit('toast', { level: 'error', text: errorLine(parseErr(e)) });
    await reloadConfig().catch(() => {});
    return false;
  }
};

const saveDebounced = debounce((next, reloadConfig) => saveConfig(next, reloadConfig), 350);

async function setDefault(provider, model, reloadConfig) {
  try {
    await transport.call('set_default_model', { provider, model });
    await reloadConfig();
    emit('toast', { level: 'success', text: t('settings.saved') });
  } catch (e) {
    emit('toast', { level: 'error', text: errorLine(parseErr(e), { provider }) });
  }
}

async function onChange(e, reloadConfig) {
  const el = e.target;
  const prompts = promptChange(cfg(), el);
  if (prompts) {
    state.config = prompts;
    render();
    saveConfig(prompts, reloadConfig, { quiet: true });
    return;
  }
  const field = el.dataset.field;
  if (!field) return;
  const next = structuredClone(cfg());
  switch (field) {
    case 'default_provider': {
      if (!el.value) return;
      const p = next.providers?.[el.value];
      // Its models may not have been asked for yet.
      const model = enabledOf(p)[0] || (await loadModels(el.value))?.models?.[0]?.id;
      if (!model) {
        render();
        emit('toast', { level: 'info', text: t('gen.pickModelFirst') });
        return;
      }
      await setDefault(el.value, model, reloadConfig);
      return;
    }
    case 'default_model': {
      const d = defaultRef(next);
      if (d?.provider && el.value) await setDefault(d.provider, el.value, reloadConfig);
      return;
    }
    case 'effort':
      next.effort = el.value;
      break;
    case 'mode':
      next.mode = el.value;
      break;
    case 'max_steps':
      next.max_steps = Math.max(1, Math.min(500, +el.value || 50));
      break;
    case 'kw_battery':
      next.persistent = { ...(next.persistent || {}), on_battery: el.value };
      break;
    case 'language':
      next.language = el.value;
      setLang(el.value);
      break;
    case 'translator_provider':
      if (!el.value) delete next.translator;
      else next.translator = { provider: el.value, model: next.translator?.model || enabledOf(next.providers?.[el.value])[0] || '', target_language: next.translator?.target_language || getLang() };
      break;
    case 'translator_model':
      if (next.translator) next.translator.model = el.value;
      break;
    case 'translator_target':
      if (next.translator) next.translator.target_language = el.value;
      break;
    default:
      return;
  }
  state.config = next;
  render();
  saveDebounced(next, reloadConfig);
}

async function onClick(e, reloadConfig) {
  const a = e.target.closest('[data-action]');
  if (!a) return;
  const act = a.dataset.action;
  switch (act) {
    case 'tab':
      setTab(a.dataset.tab);
      if (tab === 'providers') onProvidersOpen();
      render();
      break;
    case 'back':
      emit('close-settings');
      break;
    case 'policy': {
      const next = structuredClone(cfg());
      next.approval_policy = a.dataset.value;
      state.config = next;
      render();
      saveConfig(next, reloadConfig);
      break;
    }
    case 'toggle-agents': {
      const next = structuredClone(cfg());
      next.agents = { ...agentsCfg(next), enabled: !agentsCfg(next).enabled };
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'toggle-checkpoints': {
      const next = structuredClone(cfg());
      next.checkpoints = { ...(next.checkpoints || {}), enabled: !checkpointsOn(next) };
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'toggle-sandbox': {
      const next = structuredClone(cfg());
      const sb = sandboxCfg(next);
      next.sandbox = { ...sb, mode: sb.mode === 'off' ? 'workspace_write' : 'off' };
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'cp-clean':
      clearCheckpoints(false);
      break;
    case 'cp-clear-all':
      clearCheckpoints(true);
      break;
    case 'toggle-sandbox-network': {
      const next = structuredClone(cfg());
      const sb = sandboxCfg(next);
      next.sandbox = { ...sb, network: !sb.network };
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'toggle-auto-title': {
      const next = structuredClone(cfg());
      next.auto_title = next.auto_title === false;
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'toggle-repo-map': {
      const next = structuredClone(cfg());
      next.repo_map = { ...(next.repo_map || {}), auto: !repoMapOn(next) };
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'toggle-web-search': {
      const next = structuredClone(cfg());
      next.web = { ...(next.web || {}), native_search: !webSearchOn(next) };
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'motion':
      applyMotion(a.dataset.value);
      render();
      break;
    case 'toggle-feature':
      await toggleFeature(a.dataset.value);
      render();
      break;
    case 'toggle-mascot':
      setMascot(!state.prefs.mascot);
      lsSet('mascot', state.prefs.mascot);
      render();
      break;
    case 'presence':
      setPresence(a.dataset.value);
      render();
      break;
    case 'toggle-ripple':
      state.prefs.ripple = !state.prefs.ripple;
      lsSet('ripple', state.prefs.ripple);
      rippleInvalidate();
      render();
      break;
    case 'toggle-power':
      applyPowerSaver(!state.prefs.powerSaver);
      rippleInvalidate();
      render();
      break;
    case 'toggle-serif':
      applySerif(!state.prefs.serif);
      render();
      break;
    case 'toggle-reply-stats':
      state.prefs.replyStats = state.prefs.replyStats === false;
      lsSet('replyStats', state.prefs.replyStats);
      render();
      emit('session', state.activeId);
      emit('group', state.activeId);
      break;
    case 'prompt-add':
    case 'prompt-delete': {
      const next = promptClick(cfg(), a);
      if (!next) break;
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      if (act === 'prompt-add') requestAnimationFrame(() => root.querySelector('.pr-prompt:last-child .pr-prompt-name')?.select());
      break;
    }
    case 'toggle-notify':
      setNotify(!notifyOn());
      render();
      break;
    case 'toggle-zh':
      setZhOn(!zhOn());
      render();
      break;
    case 'toggle-kw-closed':
    case 'toggle-kw-awake':
    case 'toggle-kw-login': {
      const key = { 'toggle-kw-closed': 'keep_running_when_closed', 'toggle-kw-awake': 'keep_awake_while_working', 'toggle-kw-login': 'launch_at_login' }[a.dataset.action];
      const next = structuredClone(cfg());
      const on = !kwCfg(next)[key];
      // Only what changed: the engine fills in the rest with its defaults.
      next.persistent = { ...(next.persistent || {}), [key]: on };
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      // The login item lives with the OS (the desktop app installs or removes it).
      if (key === 'launch_at_login' && transport.kind === 'tauri') transport.call('app_autostart', { on }).catch((e) => emit('toast', { level: 'error', text: String(e?.message || e) }));
      break;
    }
    default:
  }
}

// ── Templates ───────────────────────────────────────────────────────────────

const webSearchOn = (c) => c?.web?.native_search !== false;
/** `[repo_map] auto` (the bridge leaves the section out while it is default). */
const repoMapOn = (c) => c?.repo_map?.auto !== false;
/** `[agents]` with its defaults (the bridge leaves the section out while it is default).
 *  How many run at once (`max_parallel`) stays in config.toml: the model decides how many
 *  to start, and the default limit only keeps servers and rate limits from being swamped. */
const agentsCfg = (c) => ({ ...(c?.agents || {}), enabled: c?.agents?.enabled !== false });

const checkpointsOn = (c) => c?.checkpoints?.enabled !== false;

/** The `[persistent]` switches shown here, with their defaults (the section is
 *  left out of the file while default). A run's limits are chosen as it starts
 *  (a chat's in the Keep working chip's popover, a group's in its panel). */
const KW_DEFAULTS = { keep_running_when_closed: true, launch_at_login: false, keep_awake_while_working: false, on_battery: 'local_models_pause' };
const kwCfg = (c) => ({ ...KW_DEFAULTS, ...(c?.persistent || {}) });

/** Keep working: what happens when the window closes, sleep, login, battery. */
function keepCardHtml(c) {
  const p = kwCfg(c);
  const mac = /Mac/i.test(navigator.platform || navigator.userAgent || '');
  return html`<section class="pr-set-card" data-card="keep">
      <div class="pr-set-card-title">${icon('infinity', 14)}<span>${t('kw.set.title')}</span></div>
      ${row(t('kw.set.closed'), t('kw.set.closedDesc'), switchBtn('toggle-kw-closed', p.keep_running_when_closed))}
      ${mac ? row(t('kw.set.awake'), t('kw.set.awakeDesc'), switchBtn('toggle-kw-awake', p.keep_awake_while_working)) : ''}
      ${row(t('kw.set.login'), t('kw.set.loginDesc'), switchBtn('toggle-kw-login', p.launch_at_login))}
      ${row(t('kw.set.battery'), '', select('kw_battery', p.on_battery, ['local_models_pause', 'run', 'pause_all'].map((v) => ({ value: v, label: t(`kw.set.battery.${v}`) }))))}
    </section>`;
}

// Space the checkpoint stores use (checkpoint_usage), measured by the bridge
// off the UI thread when the card is shown; the card says 「計算中…」 meanwhile.
let cpUsage = null;
let cpErr = '';
let cpLoading = false;
let cpBusy = false;

const fmtSize = (n) => {
  if (n < 1024 * 1024) return `${Math.max(0, Math.round(n / 1024))} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
};

async function loadCheckpointUsage() {
  if (cpLoading) return;
  cpLoading = true;
  try {
    cpUsage = await transport.call('checkpoint_usage', {});
    cpErr = '';
  } catch (e) {
    cpErr = String(e?.message || e);
  }
  cpLoading = false;
  render();
}

/** Free the stores of conversations that are gone, or (`all`, after asking) every store. */
async function clearCheckpoints(all) {
  if (cpBusy || !cpUsage) return;
  if (all) {
    const ok = await confirmDialog({ title: t('cps.clearTitle'), body: t('cps.clearBody', { size: fmtSize(cpUsage.bytes) }), confirm: t('cps.clearAll'), danger: true });
    if (!ok) return;
  }
  cpBusy = true;
  render();
  try {
    const res = await transport.call('clear_checkpoints', { all });
    cpUsage = res.usage;
    // No restore point is left: open conversations stop offering them.
    if (all) {
      for (const [id, v] of state.views) {
        if (!v.checkpoints?.length && !v.blocks?.some((b) => b.kind === 'checkpoint')) continue;
        v.checkpoints = [];
        v.blocks = v.blocks.filter((b) => b.kind !== 'checkpoint');
        emit('checkpoints', id);
        emit('blocks', id);
      }
    }
    emit('toast', { level: 'success', text: t('cps.cleaned', { size: fmtSize(res.removed?.bytes || 0) }) });
  } catch (e) {
    emit('toast', { level: 'error', text: t('cps.cleanFail', { e: e?.message || e }) });
  }
  cpBusy = false;
  render();
}

function checkpointsCardHtml(c) {
  if (!cpUsage && !cpErr) loadCheckpointUsage();
  const u = cpUsage;
  let desc;
  if (cpErr) desc = t('cps.loadFail', { e: cpErr });
  else if (!u) desc = html`<span class="pr-spin is-xs"></span> ${t('cps.calculating')}`;
  else if (!u.stores) desc = t('cps.none');
  else {
    const parts = [t(u.stores === 1 ? 'cps.usage.one' : 'cps.usage', { size: fmtSize(u.bytes), n: u.stores })];
    if (u.orphan_bytes) parts.push(t('cps.usageOrphans', { size: fmtSize(u.orphan_bytes) }));
    desc = parts.join(getLang() === 'en' ? ' ' : '');
  }
  const idle = !!u && !cpBusy;
  return html`
    <section class="pr-set-card" data-card="checkpoints">
      <div class="pr-set-card-title">${icon('history', 14)}<span>${t('cps.title')}</span></div>
      ${row(t('cps.enable'), t('cps.enableDesc'), switchBtn('toggle-checkpoints', checkpointsOn(c)))}
      ${row(t('cps.space'), html`<span data-testid="cp-usage">${desc}</span>`, html`<span class="pr-cp-actions">
        <button type="button" class="pr-btn" data-action="cp-clean" data-tip="${t('cps.cleanTip')}" ${idle && u.orphan_stores ? '' : 'disabled'}>${t('cps.clean')}</button>
        <button type="button" class="pr-btn is-danger-ghost" data-action="cp-clear-all" ${idle && u.stores ? '' : 'disabled'}>${t('cps.clearAll')}</button>
      </span>`)}
    </section>`;
}

/** `[sandbox]` with its defaults (the bridge leaves the section out while it is default). */
const sandboxCfg = (c) => ({ ...(c?.sandbox || {}), mode: c?.sandbox?.mode || 'workspace_write', network: c?.sandbox?.network !== false });

// Whether this system has a sandbox (sandbox_status), asked once when the card is first shown.
let sandboxStatus = null;
let sandboxStatusLoading = false;

async function loadSandboxStatus() {
  if (sandboxStatusLoading) return;
  sandboxStatusLoading = true;
  try {
    sandboxStatus = await transport.call('sandbox_status');
  } catch {
    sandboxStatus = { available: false };
  }
  render();
}

function sandboxCardHtml(c) {
  if (!sandboxStatus) loadSandboxStatus();
  const sb = sandboxCfg(c);
  const on = sb.mode !== 'off';
  const body = !sandboxStatus
    ? ''
    : sandboxStatus.available
      ? html`${row(t('sandbox.enable'), t('sandbox.enableDesc'), switchBtn('toggle-sandbox', on))}
          ${revealRow(on, t('sandbox.network'), t('sandbox.networkDesc'), switchBtn('toggle-sandbox-network', sb.network))}`
      : row(t('sandbox.enable'), t('sandbox.unavailableDesc'), html`<span class="pr-mtag">${t('sandbox.unavailable')}</span>`);
  return html`
    <section class="pr-set-card" data-card="sandbox">
      <div class="pr-set-card-title">${icon('shield', 14)}<span>${t('sandbox.title')}</span><span class="pr-set-card-sub">${t('sandbox.sub')}</span></div>
      ${body}
    </section>`;
}

// Subagent types for Settings › General (list_agents), loaded when the card is shown.
let agentList = null;
let agentListErr = '';
let agentListLoading = false;
const tilde = (p) => String(p || '').replace(/^\/(Users|home)\/[^/]+/, '~');

async function loadAgentList() {
  if (agentListLoading) return;
  agentListLoading = true;
  try {
    const cwd = state.views?.get?.(state.activeId)?.session?.cwd || state.cwd || '';
    agentList = await transport.call('list_agents', { cwd });
    agentListErr = '';
  } catch (e) {
    agentListErr = String(e?.message || e);
  }
  agentListLoading = false;
  render();
}

function agentsCardHtml(c) {
  const a = agentsCfg(c);
  if (a.enabled && !agentList && !agentListErr) loadAgentList();
  const list = agentList?.agents || [];
  return html`
    <section class="pr-set-card" data-card="agents">
      <div class="pr-set-card-title">${icon('agents', 14)}<span>${t('agents.title')}</span></div>
      ${row(t('agents.enable'), t('agents.enableDesc'), switchBtn('toggle-agents', a.enabled))}
      ${a.enabled
        ? html`<div class="pr-agent-types">
            <div class="pr-set-label">${t('agents.list')}</div>
            ${agentListErr ? html`<div class="pr-set-desc">${t('agents.loadFail', { e: agentListErr })}</div>` : ''}
            ${list.map((d) => html`<div class="pr-agent-type-row">
              <div class="pr-agent-type-name"><span class="pr-mono">${d.name}</span>
                <span class="pr-mtag">${d.path ? t('agents.custom') : t('agents.builtin')}</span>
                ${d.read_only ? html`<span class="pr-mtag">${t('agents.readOnly')}</span>` : ''}
                ${d.model ? html`<span class="pr-mtag pr-mono">${d.model}</span>` : ''}
              </div>
              <div class="pr-set-desc">${d.description}</div>
              ${d.path ? html`<div class="pr-agent-type-path pr-mono">${tilde(d.path)}</div>` : ''}
            </div>`)}
            <p class="pr-set-desc pr-agent-types-hint">${t('agents.customHint', { dir: tilde(agentList?.user_dir || '~/.prism/agents') + '/' })}</p>
          </div>`
        : ''}
    </section>`;
}
const switchBtn = (action, on) => html`<button type="button" class="ag-v2-switch pr-switch" data-action="${action}" data-on="${!!on}" aria-pressed="${!!on}"></button>`;

/** `kind` ('provider', 'model', 'language') tells a theme what is listed (part-controls.js). */
function select(field, value, options, { kind = '', provider = '' } = {}) {
  return html`<select class="pr-select" data-field="${field}" ${kind ? html`data-kind="${kind}"` : ''} ${provider ? html`data-provider="${provider}"` : ''}>${options.map(
    (o) => html`<option value="${o.value}" ${o.detail ? html`data-name="${o.name}" data-detail="${o.detail}"` : ''} ${o.value === (value ?? '') ? 'selected' : ''}>${o.label}</option>`,
  )}</select>`;
}

function modelOptions(pid, cur, { none = true } = {}) {
  const p = cfg().providers?.[pid];
  const fetched = state.models.get(pid)?.models || [];
  const ids = new Set(enabledOf(p));
  // Any model the provider serves can be the default (not only enabled ones).
  for (const m of fetched) ids.add(m.id);
  if (cur) ids.add(cur);
  const name = (id) => fetched.find((m) => m.id === id)?.name;
  const label = (id) => (name(id) && name(id) !== id ? `${name(id)} · ${id}` : id);
  return [...(none ? [{ value: '', label: t('gen.none') }] : []), ...Array.from(ids).map((id) => ({ value: id, label: label(id), ...(name(id) && name(id) !== id ? { name: name(id), detail: id } : {}) }))];
}

/** A row's switch or select is called what the row says. */
const named = (label, control) => (/^\s*<(?:button[^>]*\bpr-switch\b|select\b)(?![^>]*aria-label)/.test(control?.s ?? '')
  ? raw(control.s.replace(/<(button|select)/, (tag) => `${tag} aria-label="${esc(label)}"`))
  : control);

function row(label, desc, control) {
  return html`<div class="pr-set-row"><div class="pr-set-copy"><div class="pr-set-label">${label}</div>${desc ? html`<div class="pr-set-desc">${desc}</div>` : ''}</div><div class="pr-set-ctrl">${named(label, control)}</div></div>`;
}

/** A row that depends on another setting: always in the page, folding open or
 *  shut with it (instead of popping in) and out of the tab order while shut. */
function revealRow(open, label, desc, control) {
  return html`<div class="pr-set-reveal" data-open="${!!open}" ${open ? '' : 'inert'}><div class="pr-set-reveal-in">${row(label, desc, control)}</div></div>`;
}

function generalHtml() {
  const c = cfg();
  const providers = Object.keys(c.providers || {});
  const provOpts = [{ value: '', label: t('gen.none') }, ...providers.map((p) => ({ value: p, label: providerLabel(p) }))];
  const tr = c.translator || {};
  const d = defaultRef(c) || {};
  if (d.provider && !state.models.get(d.provider)) loadModels(d.provider);
  return html`
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('cpu', 14)}<span>${t('gen.defaultModel')}</span></div>
      ${row(t('gen.provider'), t('gen.defaultModelDesc'), select('default_provider', d.provider || '', d.provider ? provOpts.slice(1) : provOpts, { kind: 'provider' }))}
      ${row(t('gen.model'), '', select('default_model', d.model || '', modelOptions(d.provider, d.model, { none: !d.model }), { kind: 'model', provider: d.provider }))}
      ${row(t('gen.effort'), '', select('effort', c.effort || 'medium', EFFORTS.map((e) => ({ value: e, label: t(`effort.${e}`) }))))}
      ${row(t('gen.mode'), '', select('mode', c.mode || 'build', [...['build', 'plan'].map((m) => ({ value: m, name: t(`mode.${m}`), detail: t(`mode.${m}Desc`), label: `${t(`mode.${m}`)} — ${t(`mode.${m}Desc`)}` }))]))}
      ${row(t('gen.maxSteps'), '', html`<input class="pr-input-field is-num" type="number" min="1" max="500" data-field="max_steps" value="${c.max_steps ?? 50}" />`)}
    </section>
    ${promptsCardHtml(c)}
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('shield', 14)}<span>${t('gen.policy')}</span><span class="pr-set-card-sub">${t('gen.policyDesc')}</span></div>
      <div class="pr-policy-grid">
        ${POLICIES.map(
          (p) => html`<button type="button" class="pr-policy-card" data-action="policy" data-value="${p}" data-selected="${(c.approval_policy || 'always_ask') === p}">
            <span class="pr-policy-ico" data-policy="${p}">${icon(p === 'always_ask' ? 'shield-check' : p === 'dangerous_only' ? 'shield-alert' : 'bolt', 18)}</span>
            <span class="pr-policy-title">${t(`policy.${p}`)}</span>
            <span class="pr-policy-desc">${t(`policy.${p}Desc`)}</span>
          </button>`,
        )}
      </div>
    </section>
    ${checkpointsCardHtml(c)}
    ${sandboxCardHtml(c)}
    <section class="pr-set-card" data-card="titles">
      <div class="pr-set-card-title">${icon('message', 14)}<span>${t('title.card')}</span></div>
      ${row(t('title.auto'), t('title.autoDesc'), switchBtn('toggle-auto-title', c.auto_title !== false))}
    </section>
    <section class="pr-set-card" data-card="notify">
      <div class="pr-set-card-title">${icon('bell', 14)}<span>${t('notify.title')}</span></div>
      ${row(t('notify.setting'), t('notify.settingDesc'), switchBtn('toggle-notify', notifyOn()))}
    </section>
    ${keepCardHtml(c)}
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('globe', 14)}<span>${t('gen.web')}</span></div>
      ${row(t('gen.webSearch'), t('gen.webSearchDesc'), switchBtn('toggle-web-search', webSearchOn(c)))}
    </section>
    ${agentsCardHtml(c)}
    <section class="pr-set-card" data-card="repomap">
      <div class="pr-set-card-title">${icon('compass', 14)}<span>${t('repomap.title')}</span></div>
      ${row(t('repomap.auto'), t('repomap.autoDesc'), switchBtn('toggle-repo-map', repoMapOn(c)))}
    </section>
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('languages', 14)}<span>${t('gen.language')} · ${t('gen.translator')}</span></div>
      ${row(t('gen.language'), '', select('language', getLang(), LANGUAGES.map((l) => ({ value: l.id, label: l.label })), { kind: 'language' }))}
      ${row(t('zh.setting'), t('zh.settingDesc'), switchBtn('toggle-zh', zhOn()))}
      ${row(t('gen.translator'), t('gen.translatorDesc'), select('translator_provider', tr.provider || '', provOpts, { kind: 'provider' }))}
      ${revealRow(tr.provider, t('gen.model'), '', select('translator_model', tr.model, modelOptions(tr.provider, tr.model), { kind: 'model', provider: tr.provider }))}
      ${revealRow(tr.provider, t('gen.translatorTarget'), '', select('translator_target', tr.target_language || 'zh-TW', [{ value: 'zh-TW', label: '繁體中文' }, { value: 'en', label: 'English' }, { value: 'ja', label: '日本語' }, { value: 'zh-CN', label: '简体中文' }], { kind: 'language' }))}
    </section>`;
}

function appearanceHtml() {
  const p = state.prefs;
  const toggle = (action, on) => html`<button type="button" class="ag-v2-switch pr-switch" data-action="${action}" data-on="${!!on}" aria-pressed="${!!on}"></button>`;
  return html`
    ${lookHtml()}
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('sparkle', 14)}<span>${t('app.motion')}</span><span class="pr-set-card-sub">${t('app.motionDesc')}</span></div>
      <div class="pr-set-wide"><div class="pr-seg is-wide">${MOTION_TIERS.map((m) => html`<button type="button" data-action="motion" data-value="${m}" data-active="${p.motion === m}">${t(`motion.${m}`)}</button>`)}</div></div>
      ${row(t('app.mascot'), t('app.mascotDesc'), toggle('toggle-mascot', p.mascot))}
      ${revealRow(p.mascot, t('pets.place'), t('pets.placeDesc'), html`<div class="pr-seg is-wide">${['composer', 'roam'].map((m) => html`<button type="button" data-action="presence" data-value="${m}" data-active="${p.petPresence === m}">${t(`pets.place.${m}`)}</button>`)}</div>`)}
      ${/* A theme that draws the home itself has no letter field behind it. */ hasPart('home') ? '' : row(t('app.ripple'), '', toggle('toggle-ripple', p.ripple))}
      ${row(t('power.saver'), t('power.saverDesc'), toggle('toggle-power', p.powerSaver))}
      ${row(t('app.serif'), '', toggle('toggle-serif', p.serif))}
      ${row(t('rs.setting'), t('rs.settingDesc'), toggle('toggle-reply-stats', p.replyStats !== false))}
    </section>`;
}

/** `text` with its `{link}` placeholder turned into a link labelled `label`. */
function withLink(text, label, href) {
  const [before, after = ''] = text.split('{link}');
  return html`${before}<a class="pr-about-link" href="${href}" title="${href}">${label}</a>${after}`;
}

// Settings › About: the app, its version and updates (the sidebar card does
// the installing), where its data lives, and the credit to Obsidian Prism.
const REPO_URL = 'https://github.com/NoobBandi/Prism';
const RELEASES_URL = `${REPO_URL}/releases`;

/** The update status under the version: tone + words (nothing before the first check). */
function updateStatus() {
  const u = updateState();
  if (u.status === 'checking') return { tone: 'busy', text: t('upd.checking') };
  if (u.checkError) return { tone: 'warn', text: t('upd.checkFailed', { e: u.checkError }) };
  if (u.status === 'error' && u.error) return { tone: 'warn', text: t('upd.installFailed', { e: u.error }) };
  if (u.info) return { tone: 'new', text: t('upd.available', { v: u.info.version }) };
  if (u.status === 'latest') return { tone: 'ok', text: t('upd.latest') };
  return null;
}

function updateButton() {
  const u = updateState();
  const busy = ['checking', 'downloading', 'installing', 'restarting'].includes(u.status);
  const install = u.info && ['available', 'error'].includes(u.status);
  return html`<button type="button" class="pr-btn ${install ? 'is-primary' : ''}" data-action="${install ? 'about-update-install' : 'about-update-check'}" data-testid="about-update" ${busy ? 'disabled' : ''}>${busy ? html`<span class="pr-spin is-xs"></span>` : icon(install ? 'download' : 'refresh', 13)}<span>${install ? t('upd.install') : t('upd.check')}</span></button>`;
}

/** The About page's top, as data for a theme's part. */
function aboutModel() {
  const u = updateState();
  const button = root.querySelector('[data-testid="about-update"]');
  return {
    app: 'Prism',
    tagline: t('app.tagline'),
    logo: brandMark(136).s,
    version: `v${state.appVersion}`,
    status: updateStatus(),
    update: {
      label: button?.textContent.trim() || '',
      busy: ['checking', 'downloading', 'installing', 'restarting'].includes(u.status),
      install: button?.dataset.action === 'about-update-install',
    },
    releases: t('about.releases'),
  };
}
const aboutActs = {
  update: () => root.querySelector('[data-testid="about-update"]')?.click(),
  releases: () => root.querySelector('.pr-ab-link')?.click(),
};

async function revealData(dir = state.paths?.home) {
  if (!dir) return;
  try {
    if (window.__TAURI__?.opener?.revealItemInDir) await window.__TAURI__.opener.revealItemInDir(dir);
    else emit('toast', { level: 'info', text: tilde(dir) });
  } catch (err) {
    emit('toast', { level: 'error', text: String(err?.message || err) });
  }
}

function aboutHtml() {
  const st = updateStatus();
  const home = state.paths?.home;
  const logs = state.paths?.logs;
  return html`
    <section class="pr-ab-hero" data-testid="about-hero">
      <span class="pr-ab-icon">${brandMark(136)}</span>
      <div class="pr-ab-main">
        <h3 class="pr-ab-name">Prism</h3>
        <p class="pr-ab-tag">${t('app.tagline')}</p>
        <div class="pr-ab-ver">
          <span class="pr-ab-chip pr-mono">v${state.appVersion}</span>
          ${st ? html`<span class="pr-ab-status" data-tone="${st.tone}" title="${st.text}"><i></i><span>${st.text}</span></span>` : ''}
        </div>
        <div class="pr-ab-actions">
          ${updateButton()}
          <a class="pr-btn pr-ab-link" href="${RELEASES_URL}">${t('about.releases')}${icon('external', 12)}</a>
        </div>
      </div>
    </section>
    <section class="pr-set-card">
      <div class="pr-set-card-title"><span>${t('about.info')}</span></div>
      ${row(t('about.license'), '', html`<span class="pr-mono pr-ab-val">GPL-3.0-only</span>`)}
      ${row(t('about.source'), '', html`<a class="pr-ab-ext" href="${REPO_URL}"><span class="pr-mono">github.com/NoobBandi/Prism</span>${icon('external', 12)}</a>`)}
      ${home
        ? row(t('about.data'), t('about.dataDesc'), html`<span class="pr-ab-data"><span class="pr-mono pr-ab-val" title="${home}">${tilde(home)}</span><button type="button" class="pr-btn-ghost" data-action="about-reveal">${t('about.reveal')}</button></span>`)
        : ''}
      ${logs
        ? row(t('about.logs'), t('about.logsDesc'), html`<span class="pr-ab-data" data-testid="about-logs"><span class="pr-mono pr-ab-val" title="${logs}">${tilde(logs)}</span><button type="button" class="pr-btn-ghost" data-action="about-logs">${t('about.reveal')}</button></span>`)
        : ''}
      ${row(t('about.transport'), '', html`<span class="pr-mono pr-ab-val">${transport.kind}${state.mock ? ' · mock' : ''}</span>`)}
    </section>
    <section class="pr-set-card">
      <div class="pr-set-card-title"><span>${t('about.credits')}</span></div>
      <p class="pr-about-p">${withLink(t('about.creditsBody'), 'Obsidian Prism', 'https://github.com/RMvdesi/obsidian-prism')}</p>
      <p class="pr-about-p pr-mono pr-dim">Obsidian Prism — Copyright (C) 2026 RMvdesi</p>
    </section>`;
}

export function render() {
  if (!root || !state.settingsOpen) return;
  // The section list is the dialog's (navHtml); this is the section itself.
  if (tab === 'providers') {
    // Morph (not innerHTML) so typing, focus and scroll survive status updates.
    const tpl = html`<div class="pr-settings" data-testid="settings-view" data-tab="providers"><div class="pr-set-main pv-main">${providersPageHtml()}</div></div>`;
    if ($('.pr-settings[data-tab="providers"]', root)) morph(root, tpl);
    else {
      const switching = !!$('.pr-settings', root);
      setHtml(root, tpl);
      if (switching) settleIn($('.pv-main', root));
    }
    markHits();
    return;
  }
  const body = tab === 'appearance' ? appearanceHtml() : tab === 'about' ? aboutHtml() : tab === 'features' ? featuresPageHtml() : tab === 'skills' ? skillsPageHtml() : tab === 'connectors' ? connectorsPageHtml() : tab === 'mcp' ? mcpPageHtml() : tab === 'hosts' ? hostsPageHtml(cfg()) : generalHtml();
  const tpl = html`
      <div class="pr-settings" data-testid="settings-view" data-tab="${tab}">
        <div class="pr-set-main ag-v2-scroll">
          <div class="pr-set-inner">${body}</div>
        </div>
      </div>`;
  // Same section: morph, so switches slide, dependent rows fold (revealRow)
  // and scroll and focus stay put. A new section is built fresh.
  if ($(`.pr-settings[data-tab="${tab}"]`, root)) morph(root, tpl);
  else {
    // Another section: it settles in like a place does (not on opening,
    // where the dialog itself animates).
    const switching = !!$('.pr-settings', root);
    setHtml(root, tpl);
    if (switching) settleIn($('.pr-set-inner', root));
  }
  markHits();
  if (tab === 'appearance' && !mountLook(root)) render();
}
