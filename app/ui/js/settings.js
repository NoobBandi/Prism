// Settings page: general (default model, approvals, effort, mode, language,
// translator), providers (CRUD, API key -> keyring, test, fetch models),
// appearance (themes, motion, mascot) and about (attribution).

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, $, $$, debounce, lsSet } from './util.js';
import { icon, brandMark } from './icons.js';
import { t, onLang, LANGUAGES, setLang, getLang } from './i18n.js';
import { THEMES, MOTION_TIERS, applyTheme, applyMotion, applySerif } from './theme.js';
import { confirmDialog } from './dialogs.js';
import { loadModels } from './picker.js';
import { EFFORTS } from './effort.js';
import { setEnabled as setMascot, setPresence } from './mascot.js';
import { rippleInvalidate } from './ripple.js';

const KINDS = ['openai_compat', 'anthropic', 'gemini', 'openai_responses'];
const POLICIES = ['always_ask', 'dangerous_only', 'full_auto'];

let root;
let tab = 'general';
/** provider id being edited, '__new' for a new one */
let editing = null;
let testResults = {};
let busy = {};

export function initSettings(el, { reloadConfig }) {
  root = el;
  root.addEventListener('click', (e) => onClick(e, reloadConfig));
  root.addEventListener('change', (e) => onChange(e, reloadConfig));
  root.addEventListener('keydown', (e) => {
    if (e.target.matches('[data-model-add]') && e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      addPinnedFromInput(e.target);
    }
  });
  on('config', render);
  on('models', () => { if (!editing) render(); });
  on('view', render);
  onLang(render);
}

export function openSettingsTab(id) {
  tab = id;
  render();
}

function cfg() {
  return state.config || { providers: {} };
}

const saveConfig = async (next, reloadConfig, { quiet = false } = {}) => {
  try {
    const clean = structuredClone(next);
    delete clean.has_key;
    await transport.call('save_config', { config: clean });
    await reloadConfig();
    if (!quiet) emit('toast', { level: 'success', text: t('settings.saved') });
    return true;
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
    return false;
  }
};

const saveDebounced = debounce((next, reloadConfig) => saveConfig(next, reloadConfig), 350);

async function onChange(e, reloadConfig) {
  const el = e.target;
  const field = el.dataset.field;
  if (!field) return;
  const next = structuredClone(cfg());
  switch (field) {
    case 'default_provider':
      next.default_provider = el.value || undefined;
      next.default_model = next.providers?.[el.value]?.models?.[0] || next.default_model;
      break;
    case 'default_model':
      next.default_model = el.value || undefined;
      break;
    case 'effort':
      next.effort = el.value;
      break;
    case 'mode':
      next.mode = el.value;
      break;
    case 'max_steps':
      next.max_steps = Math.max(1, Math.min(500, +el.value || 50));
      break;
    case 'language':
      next.language = el.value;
      setLang(el.value);
      break;
    case 'translator_provider':
      if (!el.value) delete next.translator;
      else next.translator = { provider: el.value, model: next.translator?.model || next.providers?.[el.value]?.models?.[0] || '', target_language: next.translator?.target_language || getLang() };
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
  const pid = a.dataset.pid;
  switch (act) {
    case 'tab':
      tab = a.dataset.tab;
      editing = null;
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
    case 'toggle-serif':
      applySerif(!state.prefs.serif);
      render();
      break;
    case 'add-provider':
      editing = '__new';
      render();
      requestAnimationFrame(() => $('[name="id"]', root)?.focus());
      break;
    case 'edit-provider':
      editing = pid;
      render();
      break;
    case 'cancel-edit':
      editing = null;
      render();
      break;
    case 'save-provider':
      await saveProvider(reloadConfig);
      break;
    case 'delete-provider': {
      const ok = await confirmDialog({ title: t('prov.delete'), body: t('prov.deleteConfirm', { id: pid }), confirm: t('prov.delete'), danger: true });
      if (!ok) return;
      const next = structuredClone(cfg());
      delete next.providers[pid];
      if (next.default_provider === pid) next.default_provider = Object.keys(next.providers)[0];
      await saveConfig(next, reloadConfig);
      break;
    }
    case 'default-provider': {
      const next = structuredClone(cfg());
      next.default_provider = pid;
      next.default_model = next.providers[pid]?.models?.[0] || next.default_model;
      await saveConfig(next, reloadConfig);
      break;
    }
    case 'test-provider':
      busy[`test:${pid}`] = true;
      render();
      try {
        testResults[pid] = await transport.call('test_provider', { provider_id: pid });
      } catch (err) {
        testResults[pid] = { ok: false, error: err.message };
      }
      busy[`test:${pid}`] = false;
      render();
      break;
    case 'fetch-models':
      busy[`fetch:${pid}`] = true;
      render();
      await loadModels(pid, true);
      busy[`fetch:${pid}`] = false;
      render();
      break;
    case 'pin-model': {
      const next = structuredClone(cfg());
      const p = next.providers[pid];
      p.models = p.models || [];
      const id = a.dataset.model;
      p.models = p.models.includes(id) ? p.models.filter((m) => m !== id) : [...p.models, id];
      await saveConfig(next, reloadConfig, { quiet: true });
      break;
    }
    case 'unpin-draft': {
      const chip = a.closest('.pr-chip');
      chip?.remove();
      break;
    }
    default:
  }
}

function addPinnedFromInput(input) {
  const id = input.value.trim();
  if (!id) return;
  const list = input.closest('.pr-chips-edit');
  const exists = $$('.pr-chip[data-model]', list).some((c) => c.dataset.model === id);
  if (!exists) {
    const tmp = document.createElement('div');
    setHtml(tmp, chipHtml(id, true));
    list.insertBefore(tmp.firstElementChild, input);
  }
  input.value = '';
}

function chipHtml(id, editable) {
  return html`<span class="pr-chip" data-model="${id}"><span class="pr-mono">${id}</span>${editable ? html`<button type="button" data-action="unpin-draft" aria-label="remove">${icon('x-close', 10)}</button>` : ''}</span>`;
}

async function saveProvider(reloadConfig) {
  const form = $('.pr-prov-form', root);
  if (!form) return;
  const val = (n) => ($(`[name="${n}"]`, form)?.value || '').trim();
  const isNew = editing === '__new';
  const id = isNew ? val('id') : editing;
  const err = $('.pr-form-err', form);
  if (isNew) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      err.textContent = t('prov.idInvalid');
      return;
    }
    if (cfg().providers?.[id]) {
      err.textContent = t('prov.idTaken');
      return;
    }
  }
  const pending = $('[data-model-add]', form);
  if (pending?.value.trim()) addPinnedFromInput(pending);
  const models = $$('.pr-chip[data-model]', form).map((c) => c.dataset.model);
  const next = structuredClone(cfg());
  next.providers = next.providers || {};
  const prev = next.providers[id] || {};
  const p = { ...prev, kind: val('kind') || 'openai_compat', base_url: val('base_url'), models };
  const name = val('name');
  if (name) p.name = name;
  else delete p.name;
  const env = val('api_key_env');
  if (env) p.api_key_env = env;
  else delete p.api_key_env;
  delete p.api_key;
  next.providers[id] = p;
  if (!next.default_provider) next.default_provider = id;
  if (!next.default_model && models[0]) next.default_model = models[0];
  const ok = await saveConfig(next, reloadConfig, { quiet: true });
  if (!ok) return;
  const key = val('api_key');
  if (key) {
    try {
      await transport.call('set_api_key', { provider_id: id, api_key: key });
      await reloadConfig();
    } catch (e) {
      emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
      return;
    }
  }
  editing = null;
  emit('toast', { level: 'success', text: t('settings.saved') });
  render();
}

// ── Templates ───────────────────────────────────────────────────────────────

function select(field, value, options) {
  return html`<select class="pr-select" data-field="${field}">${options.map(
    (o) => html`<option value="${o.value}" ${o.value === (value ?? '') ? 'selected' : ''}>${o.label}</option>`,
  )}</select>`;
}

function modelOptions(pid, cur) {
  const p = cfg().providers?.[pid];
  const ids = new Set(p?.models || []);
  for (const m of state.models.get(pid)?.models || []) ids.add(m.id);
  if (cur) ids.add(cur);
  return [{ value: '', label: t('gen.none') }, ...Array.from(ids).map((id) => ({ value: id, label: id }))];
}

function row(label, desc, control) {
  return html`<div class="pr-set-row"><div class="pr-set-copy"><div class="pr-set-label">${label}</div>${desc ? html`<div class="pr-set-desc">${desc}</div>` : ''}</div><div class="pr-set-ctrl">${control}</div></div>`;
}

function generalHtml() {
  const c = cfg();
  const providers = Object.keys(c.providers || {});
  const provOpts = [{ value: '', label: t('gen.none') }, ...providers.map((p) => ({ value: p, label: p }))];
  const tr = c.translator || {};
  return html`
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('cpu', 14)}<span>${t('gen.defaultModel')}</span></div>
      ${row(t('gen.provider'), t('gen.defaultModelDesc'), select('default_provider', c.default_provider, provOpts))}
      ${row(t('gen.model'), '', select('default_model', c.default_model, modelOptions(c.default_provider, c.default_model)))}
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
      <div class="pr-set-card-title">${icon('languages', 14)}<span>${t('gen.language')} · ${t('gen.translator')}</span></div>
      ${row(t('gen.language'), '', select('language', getLang(), LANGUAGES.map((l) => ({ value: l.id, label: l.label }))))}
      ${row(t('gen.translator'), t('gen.translatorDesc'), select('translator_provider', tr.provider || '', provOpts))}
      ${tr.provider ? row(t('gen.model'), '', select('translator_model', tr.model, modelOptions(tr.provider, tr.model))) : ''}
      ${tr.provider ? row(t('gen.translatorTarget'), '', select('translator_target', tr.target_language || 'zh-TW', [{ value: 'zh-TW', label: '繁體中文' }, { value: 'en', label: 'English' }, { value: 'ja', label: '日本語' }, { value: 'zh-CN', label: '简体中文' }])) : ''}
    </section>`;
}

function providerFormHtml(id) {
  const isNew = id === '__new';
  const p = isNew ? { kind: 'openai_compat', base_url: '', models: [] } : cfg().providers[id];
  const hasKey = !isNew && cfg().has_key?.[id];
  const kind = p.kind || 'openai_compat';
  return html`
    <div class="pr-prov-form">
      <div class="pr-form-grid">
        <label class="pr-field"><span>${t('prov.id')}</span>${isNew ? html`<input class="pr-input-field pr-mono" name="id" placeholder="openai" autocomplete="off" spellcheck="false" />` : html`<input class="pr-input-field pr-mono" value="${id}" disabled />`}<em>${t('prov.idHint')}</em></label>
        <label class="pr-field"><span>${t('prov.name')}</span><input class="pr-input-field" name="name" value="${p.name || ''}" placeholder="OpenAI" /></label>
        <label class="pr-field"><span>${t('prov.kind')}</span><select class="pr-select" name="kind" data-kind-select>${KINDS.map((k) => html`<option value="${k}" ${k === kind ? 'selected' : ''}>${t(`kind.${k}`)}</option>`)}</select></label>
        <label class="pr-field is-wide"><span>${t('prov.baseUrl')}</span><input class="pr-input-field pr-mono" name="base_url" value="${p.base_url || ''}" placeholder="https://api.example.com/v1" spellcheck="false" /><em>${t(`prov.urlHint.${kind}`)}</em></label>
        <label class="pr-field"><span>${icon('key', 11)} ${t('prov.apiKey')}</span><input class="pr-input-field pr-mono" name="api_key" type="password" autocomplete="off" placeholder="${hasKey ? t('prov.apiKeySet') : 'sk-…'}" /><em>${t('prov.apiKeyHint')}</em></label>
        <label class="pr-field"><span>${t('prov.apiKeyEnv')}</span><input class="pr-input-field pr-mono" name="api_key_env" value="${p.api_key_env || ''}" placeholder="OPENAI_API_KEY" spellcheck="false" /></label>
        <div class="pr-field is-wide"><span>${t('prov.models')}</span>
          <div class="pr-chips-edit">${(p.models || []).map((m) => chipHtml(m, true))}<input class="pr-chip-input pr-mono" data-model-add placeholder="${t('prov.addModel')}" spellcheck="false" /></div>
          <em>${t('prov.modelsHint')}</em>
        </div>
      </div>
      <div class="pr-form-foot">
        <span class="pr-form-err"></span>
        <button type="button" class="pr-btn" data-action="cancel-edit">${t('prov.cancel')}</button>
        <button type="button" class="pr-btn is-primary" data-action="save-provider">${t('prov.save')}</button>
      </div>
    </div>`;
}

function providerCardHtml(id, p) {
  const c = cfg();
  const hasKey = c.has_key?.[id];
  const isDefault = c.default_provider === id;
  const tr = testResults[id];
  const fetched = state.models.get(id);
  if (editing === id) return html`<div class="pr-prov-card is-editing">${providerFormHtml(id)}</div>`;
  return html`
    <div class="pr-prov-card" data-pid="${id}">
      <div class="pr-prov-head">
        <span class="pr-prov-avatar" data-kind="${p.kind}">${(p.name || id).slice(0, 1).toUpperCase()}</span>
        <div class="pr-prov-copy">
          <div class="pr-prov-name">${p.name || id} ${isDefault ? html`<span class="pr-pill is-primary">${t('prov.default')}</span>` : ''}</div>
          <div class="pr-prov-sub"><span class="pr-mono">${id}</span><span>·</span><span>${t(`kind.${p.kind || 'openai_compat'}`)}</span></div>
        </div>
        <span class="pr-key-state" data-ok="${!!hasKey}">${icon(hasKey ? 'check-circle' : 'key', 12)}<span>${hasKey ? t('prov.keyOk') : t('prov.keyMissing')}</span></span>
      </div>
      <div class="pr-prov-url pr-mono">${p.base_url}</div>
      <div class="pr-prov-models">${(p.models || []).map((m) => html`<span class="pr-chip is-pinned"><span class="pr-mono">${m}</span></span>`)}</div>
      ${tr ? html`<div class="pr-test-result" data-ok="${!!tr.ok}">${icon(tr.ok ? 'check-circle' : 'x-circle', 13)}<span>${tr.ok ? t('prov.testOk', { ms: tr.latency_ms, n: tr.model_count }) : t('prov.testFail', { e: tr.error || '?' })}</span></div>` : ''}
      ${fetched && (fetched.models.length || fetched.error) && !fetched.loading
        ? html`<div class="pr-fetched">
            ${fetched.error ? html`<div class="pr-test-result" data-ok="false">${icon('x-circle', 13)}<span>${fetched.error}</span></div>` : html`<div class="pr-fetched-head">${t('prov.fetched', { n: fetched.models.length })}</div>`}
            <div class="pr-fetched-list">${fetched.models.slice(0, 200).map(
              (m) => html`<button type="button" class="pr-chip is-btn" data-action="pin-model" data-pid="${id}" data-model="${m.id}" data-pinned="${(p.models || []).includes(m.id)}">${(p.models || []).includes(m.id) ? icon('check', 10) : icon('plus-spin', 10)}<span class="pr-mono">${m.id}</span></button>`,
            )}</div>
          </div>`
        : ''}
      <div class="pr-prov-actions">
        <button type="button" class="pr-mini-btn" data-action="test-provider" data-pid="${id}" ${busy[`test:${id}`] ? 'disabled' : ''}>${icon('plug', 12)}<span>${busy[`test:${id}`] ? t('prov.testing') : t('prov.test')}</span></button>
        <button type="button" class="pr-mini-btn" data-action="fetch-models" data-pid="${id}" ${busy[`fetch:${id}`] ? 'disabled' : ''}>${icon('refresh', 12)}<span>${busy[`fetch:${id}`] ? t('prov.fetching') : t('prov.fetch')}</span></button>
        ${isDefault ? '' : html`<button type="button" class="pr-mini-btn" data-action="default-provider" data-pid="${id}">${icon('star', 12)}<span>${t('prov.setDefault')}</span></button>`}
        <span class="pr-flex"></span>
        <button type="button" class="pr-mini-btn" data-action="edit-provider" data-pid="${id}">${icon('edit', 12)}<span>${t('prov.edit')}</span></button>
        <button type="button" class="pr-mini-btn is-danger" data-action="delete-provider" data-pid="${id}">${icon('trash', 12)}</button>
      </div>
    </div>`;
}

function providersHtml() {
  const entries = Object.entries(cfg().providers || {});
  return html`
    <div class="pr-prov-toolbar">
      <span class="pr-set-hint">${icon('info', 12)}<span>${t('prov.apiKeyHint')}</span></span>
      <button type="button" class="pr-btn is-primary" data-action="add-provider" ${editing === '__new' ? 'disabled' : ''}>${icon('plus-spin', 13)}<span>${t('prov.add')}</span></button>
    </div>
    ${editing === '__new' ? html`<div class="pr-prov-card is-editing is-new">${providerFormHtml('__new')}</div>` : ''}
    ${entries.length ? html`<div class="pr-prov-list">${entries.map(([id, p]) => providerCardHtml(id, p))}</div>` : html`<div class="pr-insp-empty">${t('prov.empty')}</div>`}`;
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
      ${row(t('app.serif'), '', toggle('toggle-serif', p.serif))}
    </section>`;
}

function aboutHtml() {
  return html`
    <section class="pr-set-card pr-about">
      <div class="pr-about-hero">${brandMark(44)}<div><div class="pr-about-name">Prism</div><div class="pr-set-desc">${t('app.tagline')} · v0.1.0</div></div></div>
      ${row(t('about.license'), '', html`<span class="pr-mono">GPL-3.0-only</span>`)}
      ${row(t('about.transport'), '', html`<span class="pr-mono">${transport.kind}${state.mock ? ' · mock' : ''}</span>`)}
    </section>
    <section class="pr-set-card">
      <div class="pr-set-card-title">${icon('star', 14)}<span>${t('about.credits')}</span></div>
      <p class="pr-about-p">${t('about.creditsBody')}</p>
      <p class="pr-about-p pr-mono pr-dim">Obsidian Prism — Copyright (C) 2026 RMvdesi — https://github.com/RMvdesi/obsidian-prism</p>
      <p class="pr-about-p">${t('about.thirdParty')}</p>
    </section>`;
}

export function render() {
  if (!root || state.view !== 'settings') return;
  const tabs = [
    { id: 'general', icon: 'sliders-tune' },
    { id: 'providers', icon: 'plug' },
    { id: 'appearance', icon: 'palette' },
    { id: 'about', icon: 'info' },
  ];
  const body = tab === 'providers' ? providersHtml() : tab === 'appearance' ? appearanceHtml() : tab === 'about' ? aboutHtml() : generalHtml();
  const scrollEl = $('.pr-set-main', root);
  const scroll = scrollEl ? scrollEl.scrollTop : 0;
  setHtml(
    root,
    html`
      <div class="pr-settings" data-testid="settings-view">
        <nav class="pr-set-nav">
          <button type="button" class="pr-set-back" data-action="back">${icon('arrow-left', 13)}<span>${t('settings.back')}</span></button>
          <div class="pr-set-nav-title">${t('settings.title')}</div>
          ${tabs.map((x) => html`<button type="button" class="pr-set-tab" data-action="tab" data-tab="${x.id}" data-active="${tab === x.id}">${icon(x.icon, 14)}<span>${t(`settings.${x.id}`)}</span></button>`)}
        </nav>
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
  // Kind changes update the base-URL hint live.
  const ks = $('[data-kind-select]', root);
  if (ks) {
    ks.addEventListener('change', () => {
      const em = ks.closest('.pr-form-grid').querySelector('[name="base_url"]')?.parentElement.querySelector('em');
      if (em) em.textContent = t(`prov.urlHint.${ks.value}`);
    });
  }
}
