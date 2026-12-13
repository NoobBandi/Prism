// Settings page: general (default model, approvals, effort, mode, language,
// translator), providers (two-column page in providers/page.js), appearance
// (themes, motion, mascot) and about (attribution).

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, morph, $, debounce, lsSet } from './util.js';
import { icon, brandMark } from './icons.js';
import { t, onLang, LANGUAGES, setLang, getLang } from './i18n.js';
import { THEMES, MOTION_TIERS, applyTheme, applyMotion, applySerif } from './theme.js';
import { EFFORTS } from './effort.js';
import { setEnabled as setMascot, setPresence } from './mascot.js';
import { rippleInvalidate } from './ripple.js';
import { applyPowerSaver } from './power.js';
import { parseErr, errorLine, enabledOf, defaultRef, providerLabel, loadModels } from './providers/core.js';
import {
  initProvidersPage, providersPageHtml, onProvidersOpen, onProvidersClick, onProvidersInput, onProvidersChange, onProvidersKey,
} from './providers/page.js';
import { initSkillsPage, loadSkills, skillsPageHtml, onSkillsClick } from './skills-page.js';
import { initMcpPage, loadMcp, mcpPageHtml, onMcpClick } from './mcp-page.js';
import { updateState, checkForUpdate, installUpdate } from './updater.js';

const POLICIES = ['always_ask', 'dangerous_only', 'full_auto'];

let root;
let tab = 'general';

/** Settings sections; the sidebar shows them as its child level while Settings is open. */
export const SETTINGS_TABS = [
  { id: 'general', icon: 'sliders-tune' },
  { id: 'providers', icon: 'plug' },
  { id: 'mcp', icon: 'hammer' },
  { id: 'skills', icon: 'sparkle' },
  { id: 'appearance', icon: 'palette' },
  { id: 'about', icon: 'info' },
];

export function settingsTab() {
  return tab;
}

function setTab(id) {
  tab = id;
  emit('settings-tab', id);
}

export function initSettings(el, { reloadConfig }) {
  root = el;
  root.addEventListener('click', async (e) => {
    if (tab === 'providers' && (await onProvidersClick(e))) return;
    if (tab === 'skills' && (await onSkillsClick(e))) return;
    if (tab === 'mcp' && (await onMcpClick(e))) return;
    const up = e.target.closest('[data-action^="about-update"]');
    if (up) {
      if (up.dataset.action === 'about-update-install') installUpdate();
      else checkForUpdate({ manual: true });
      return;
    }
    onClick(e, reloadConfig);
  });
  root.addEventListener('input', (e) => tab === 'providers' && onProvidersInput(e));
  root.addEventListener('change', (e) => {
    if (tab === 'providers') {
      onProvidersChange(e);
      return;
    }
    onChange(e, reloadConfig);
  });
  root.addEventListener('keydown', (e) => tab === 'providers' && onProvidersKey(e));
  initProvidersPage(() => render());
  initSkillsPage(() => render());
  initMcpPage(() => render());
  on('config', render);
  on('models', render);
  on('update', () => tab === 'about' && render());
  on('view', (v) => {
    // Custom subagent types depend on the open conversation's folder: read them again.
    if (v === 'settings') {
      agentList = null;
      agentListErr = '';
    }
    if (v === 'settings' && tab === 'providers') onProvidersOpen();
    if (v === 'settings' && tab === 'skills') loadSkills();
    if (v === 'settings' && tab === 'mcp') loadMcp();
    render();
  });
  onLang(render);
}

export function openSettingsTab(id) {
  setTab(id);
  if (id === 'providers' && state.view === 'settings') onProvidersOpen();
  if (id === 'skills') loadSkills();
  if (id === 'mcp') loadMcp();
  render();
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
    const warns = res?.warnings || [];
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
  const field = el.dataset.field;
  if (!field) return;
  const next = structuredClone(cfg());
  switch (field) {
    case 'default_provider': {
      if (!el.value) return;
      const p = next.providers?.[el.value];
      const model = enabledOf(p)[0] || state.models.get(el.value)?.models?.[0]?.id;
      if (!model) {
        loadModels(el.value).then(() => render());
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
    case 'agents_max_parallel':
      next.agents = { ...agentsCfg(next), max_parallel: Math.max(1, Math.min(8, Math.round(+el.value) || 4)) };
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
    case 'toggle-web-search': {
      const next = structuredClone(cfg());
      next.web = { ...(next.web || {}), native_search: !webSearchOn(next) };
      state.config = next;
      render();
      saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'theme':
      applyTheme(a.dataset.value);
      rippleInvalidate();
      render();
      break;
    case 'motion':
      applyMotion(a.dataset.value);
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
    default:
  }
}

// ── Templates ───────────────────────────────────────────────────────────────

const webSearchOn = (c) => c?.web?.native_search !== false;
/** `[agents]` with its defaults (the bridge leaves the section out while it is default). */
const agentsCfg = (c) => ({ enabled: c?.agents?.enabled !== false, max_parallel: c?.agents?.max_parallel ?? 4 });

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
      ${a.enabled ? row(t('agents.parallel'), t('agents.parallelDesc'), html`<input class="pr-input-field is-num" type="number" min="1" max="8" data-field="agents_max_parallel" value="${a.max_parallel}" />`) : ''}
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

function select(field, value, options) {
  return html`<select class="pr-select" data-field="${field}">${options.map(
    (o) => html`<option value="${o.value}" ${o.value === (value ?? '') ? 'selected' : ''}>${o.label}</option>`,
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
  return [...(none ? [{ value: '', label: t('gen.none') }] : []), ...Array.from(ids).map((id) => ({ value: id, label: label(id) }))];
}

function row(label, desc, control) {
  return html`<div class="pr-set-row"><div class="pr-set-copy"><div class="pr-set-label">${label}</div>${desc ? html`<div class="pr-set-desc">${desc}</div>` : ''}</div><div class="pr-set-ctrl">${control}</div></div>`;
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
      ${row(t('gen.provider'), t('gen.defaultModelDesc'), select('default_provider', d.provider || '', provOpts))}
      ${row(t('gen.model'), '', select('default_model', d.model || '', modelOptions(d.provider, d.model, { none: !d.model })))}
      ${row(t('gen.effort'), '', select('effort', c.effort || 'medium', EFFORTS.map((e) => ({ value: e, label: t(`effort.${e}`) }))))}
      ${row(t('gen.mode'), '', select('mode', c.mode || 'build', [{ value: 'build', label: `${t('mode.build')} — ${t('mode.buildDesc')}` }, { value: 'plan', label: `${t('mode.plan')} — ${t('mode.planDesc')}` }]))}
      ${row(t('gen.maxSteps'), '', html`<input class="pr-input-field is-num" type="number" min="1" max="500" data-field="max_steps" value="${c.max_steps ?? 50}" />`)}
    </section>
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('shield', 14)}<span>${t('gen.policy')}</span><span class="pr-set-card-sub">${t('gen.policyDesc')}</span></div>
      <div class="pr-policy-grid">
        ${POLICIES.map(
          (p) => html`<button type="button" class="pr-policy-card" data-action="policy" data-value="${p}" data-selected="${(c.approval_policy || 'always_ask') === p}">
            <span class="pr-policy-ico" data-policy="${p}">${icon(p === 'always_ask' ? 'shield-check' : p === 'dangerous_only' ? 'shield-alert' : 'bolt', 16)}</span>
            <span class="pr-policy-title">${t(`policy.${p}`)}</span>
            <span class="pr-policy-desc">${t(`policy.${p}Desc`)}</span>
          </button>`,
        )}
      </div>
    </section>
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('globe', 14)}<span>${t('gen.web')}</span></div>
      ${row(t('gen.webSearch'), t('gen.webSearchDesc'), switchBtn('toggle-web-search', webSearchOn(c)))}
    </section>
    ${agentsCardHtml(c)}
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('languages', 14)}<span>${t('gen.language')} · ${t('gen.translator')}</span></div>
      ${row(t('gen.language'), '', select('language', getLang(), LANGUAGES.map((l) => ({ value: l.id, label: l.label }))))}
      ${row(t('gen.translator'), t('gen.translatorDesc'), select('translator_provider', tr.provider || '', provOpts))}
      ${tr.provider ? row(t('gen.model'), '', select('translator_model', tr.model, modelOptions(tr.provider, tr.model))) : ''}
      ${tr.provider ? row(t('gen.translatorTarget'), '', select('translator_target', tr.target_language || 'zh-TW', [{ value: 'zh-TW', label: '繁體中文' }, { value: 'en', label: 'English' }, { value: 'ja', label: '日本語' }, { value: 'zh-CN', label: '简体中文' }])) : ''}
    </section>`;
}

function appearanceHtml() {
  const p = state.prefs;
  const toggle = (action, on) => html`<button type="button" class="ag-v2-switch pr-switch" data-action="${action}" data-on="${!!on}" aria-pressed="${!!on}"></button>`;
  return html`
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('palette', 14)}<span>${t('app.theme')}</span></div>
      <div class="pr-theme-grid">
        ${THEMES.map(
          (th) => html`<button type="button" class="pr-theme-card" data-action="theme" data-value="${th.id}" data-selected="${p.theme === th.id}">
            <span class="pr-theme-preview" style="background:${th.swatch[0]}">
              <i style="background:${th.swatch[1]}"></i><i style="background:${th.swatch[1]}"></i><b style="background:${th.swatch[2]}"></b>
            </span>
            <span class="pr-theme-name">${t(`theme.${th.id}`)}</span>
          </button>`,
        )}
      </div>
    </section>
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('sparkle', 14)}<span>${t('app.motion')}</span><span class="pr-set-card-sub">${t('app.motionDesc')}</span></div>
      <div class="pr-seg is-wide">${MOTION_TIERS.map((m) => html`<button type="button" data-action="motion" data-value="${m}" data-active="${p.motion === m}">${t(`motion.${m}`)}</button>`)}</div>
      ${row(t('app.mascot'), t('app.mascotDesc'), toggle('toggle-mascot', p.mascot))}
      ${p.mascot ? row(t('garden.presence'), t('garden.presenceDesc'), html`<div class="pr-seg is-wide">${['garden', 'composer', 'roam'].map((m) => html`<button type="button" data-action="presence" data-value="${m}" data-active="${p.petPresence === m}">${t(`garden.presence.${m}`)}</button>`)}</div>`) : ''}
      ${row(t('app.ripple'), '', toggle('toggle-ripple', p.ripple))}
      ${row(t('power.saver'), t('power.saverDesc'), toggle('toggle-power', p.powerSaver))}
      ${row(t('app.serif'), '', toggle('toggle-serif', p.serif))}
    </section>`;
}

/** `text` with its `{link}` placeholder turned into a link labelled `label`. */
function withLink(text, label, href) {
  const [before, after = ''] = text.split('{link}');
  return html`${before}<a class="pr-about-link" href="${href}" title="${href}">${label}</a>${after}`;
}

// Settings › About: version, and "Check for updates" (the sidebar card does
// the installing).
function updateLine() {
  const u = updateState();
  if (u.status === 'checking') return t('upd.checking');
  if (u.checkError) return t('upd.checkFailed', { e: u.checkError });
  if (u.info) return t('upd.available', { v: u.info.version });
  if (u.status === 'latest') return t('upd.latest');
  return '';
}

function updateButton() {
  const u = updateState();
  const busy = ['checking', 'downloading', 'installing', 'restarting'].includes(u.status);
  const install = u.info && ['available', 'error'].includes(u.status);
  return html`<span class="pr-upd-about">
    <span class="pr-mono">v${state.appVersion}</span>
    <button type="button" class="pr-btn-ghost" data-action="${install ? 'about-update-install' : 'about-update-check'}" data-testid="about-update" ${busy ? 'disabled' : ''}>${install ? t('upd.install') : t('upd.check')}</button>
  </span>`;
}

function aboutHtml() {
  return html`
    <section class="pr-set-card pr-about">
      <div class="pr-about-hero">${brandMark(44)}<div><div class="pr-about-name">Prism</div><div class="pr-set-desc">${t('app.tagline')} · v${state.appVersion}</div></div></div>
      ${row(t('upd.version'), updateLine(), updateButton())}
      ${row(t('about.license'), '', html`<span class="pr-mono">GPL-3.0-only</span>`)}
      ${row(t('about.transport'), '', html`<span class="pr-mono">${transport.kind}${state.mock ? ' · mock' : ''}</span>`)}
    </section>
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('star', 14)}<span>${t('about.credits')}</span></div>
      <p class="pr-about-p">${withLink(t('about.creditsBody'), 'Obsidian Prism', 'https://github.com/RMvdesi/obsidian-prism')}</p>
      <p class="pr-about-p pr-mono pr-dim">Obsidian Prism — Copyright (C) 2026 RMvdesi</p>
      <p class="pr-about-p">${t('about.thirdParty')}</p>
    </section>`;
}

export function render() {
  if (!root || state.view !== 'settings') return;
  // The section list lives in the main sidebar (sidebar.js), not in this view.
  if (tab === 'providers') {
    // Morph (not innerHTML) so typing, focus and scroll survive status updates.
    const tpl = html`<div class="pr-settings" data-testid="settings-view" data-tab="providers"><div class="pr-set-main pv-main">${providersPageHtml()}</div></div>`;
    if ($('.pr-settings[data-tab="providers"]', root)) morph(root, tpl);
    else setHtml(root, tpl);
    return;
  }
  const body = tab === 'appearance' ? appearanceHtml() : tab === 'about' ? aboutHtml() : tab === 'skills' ? skillsPageHtml() : tab === 'mcp' ? mcpPageHtml() : generalHtml();
  const scrollEl = $('.pr-set-main', root);
  const scroll = scrollEl ? scrollEl.scrollTop : 0;
  setHtml(
    root,
    html`
      <div class="pr-settings" data-testid="settings-view" data-tab="${tab}">
        <div class="pr-set-main ag-v2-scroll">
          <div class="pr-set-inner">
            <h2 class="pr-set-h">${t(`settings.${tab}`)}</h2>
            ${body}
          </div>
        </div>
      </div>`,
  );
  const ns = $('.pr-set-main', root);
  if (ns) ns.scrollTop = scroll;
}
