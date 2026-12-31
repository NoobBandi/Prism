// Model picker. Opens as a compact menu (v0.2.5): the ChatGPT-plan models,
// recent / favourite models, 「推理等級 ›」 (a flyout with the levels) and
// 「更多模型 ›」, which opens the full "Facets" panel described below.
// Typing in the compact menu opens Facets with the search filled in.
//
// Full picker — "Facets" (three panes, like light split by a prism):
//   rail   ★ favourites · ⟲ recent · models that see pictures · one tab per
//          model family (with its logo);
//          a spectral indicator slides to the active tab
//   list   the family's models (search spans every model); ☆ to favourite
//   sheet  the hovered / focused model compared with the current one:
//          meters with a dashed tick for the current model and ×ratios
//          (green = better for you, rose = worse)
// The reasoning-effort slider sits underneath, unchanged.
// Keys: type to search · ↑↓ move · ←→ switch family · Enter choose · Esc close.
// Modified for the Prism desktop app (changed from the Obsidian Prism original): 2026-11-28 to 2026-12-29.

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, raw, setHtml, morph, $, fmtTokens, modelBrand, lsGet, lsSet } from './util.js';
import { icon, modelLogo, modelFamily, FAMILY_NAME, shortModelName } from './icons.js';
import { t } from './i18n.js';
import { current, setModel, setEffort, setExtraPrompt } from './session.js';
import { presets as promptPresets, modelPrompt, choiceLabel } from './prompts.js';
import { mountEffortSlider, effortLabel, reasoningMode } from './effort.js';
import { levelsFor, nearest, GENERIC_LEVELS, modelInfo as modelInfoOf } from './reasoning.js';
import { glideTo } from './motion.js';
import { loadModels as loadProviderModels, enabledOf, isSelfHosted, hostOf, providerLabel, hasProviders, picon, ctxText, chats } from './providers/core.js';
import { openAddPalette } from './providers/palette.js';
import { planProviderId, isPlanProvider, USAGE_URL } from './providers/chatgpt.js';

/** Whose model is chosen: the conversation's, or another one with the same
 *  three functions (a place without `setExtraPrompt` offers no prompts). */
const chat = { current, setModel, setEffort, setExtraPrompt };
let who = chat;
let pop = null;
let mini = null; // compact menu
let sub = null; // its flyout (effort levels or extra prompts)
let subKind = null; // 'effort' | 'prompt'
let miniAnchor = null;
let slider = null;
let query = '';
let hoverKey = null;
let tab = null; // 'fav' | 'recent' | 'see' | 'self' | family key
let showUnsure = false; // in 'see': models nobody said anything about
let showOther = false; // models that can't call tools (image / audio / unknown)

/** list_models into state.models (cached; `force` bypasses the engine cache too). */
export function loadModels(providerId, force = false) {
  return loadProviderModels(providerId, force);
}

/** Human-readable model name from the catalog (falls back to the id). Kicks
 *  off a catalog fetch for the provider the first time it is asked. */
export function modelLabel(providerId, modelId) {
  if (!modelId) return '';
  const entry = providerId ? state.models.get(providerId) : null;
  if (!entry && providerId) loadModels(providerId);
  const m = entry?.models?.find((x) => x.id === modelId);
  // Without the maker ("deepseek/…", "DeepSeek: …"): the logo beside it says that.
  return shortModelName(modelId, m?.name);
}

// Key: JSON [provider_id, model_id]. (A NUL separator would be turned into
// U+FFFD by the HTML parser when stored in a data- attribute.)
const tileKey = (pid, mid) => JSON.stringify([pid ?? null, mid ?? null]);

/** Every usable model: a provider's enabled models (with catalog info when
 *  fetched); a provider with nothing enabled offers everything it lists.
 *  Only those that can hold a conversation (`others`: only those that can't). */
function allModels({ others = false } = {}) {
  const providers = state.config?.providers || {};
  const out = [];
  const seen = new Map();
  for (const [pid, p] of Object.entries(providers)) {
    const entry = state.models.get(pid) || { models: [] };
    const enabled = enabledOf(p);
    const info = new Map(entry.models.map((m) => [m.id, m]));
    const ids = enabled.length ? enabled : entry.models.map((m) => m.id);
    const self = isSelfHosted(p);
    for (const id of ids) {
      const m = { id, ...(info.get(id) || {}), provider_id: pid, self, conn: self ? providerLabel(pid) : null };
      if (chats(m) === others) continue;
      out.push({ ...m, family: modelFamily(id), key: tileKey(pid, id) });
      seen.set(id, (seen.get(id) || 0) + 1);
    }
  }
  // The same id on two connections (two Ollama hosts): show which one.
  for (const m of out) m.dup = seen.get(m.id) > 1;
  return out;
}

const selfProviders = () => Object.entries(state.config?.providers || {}).filter(([, p]) => isSelfHosted(p));

function providerStatus() {
  const providers = Object.keys(state.config?.providers || {});
  const loading = providers.some((pid) => state.models.get(pid)?.loading);
  const errors = providers.map((pid) => [pid, state.models.get(pid)?.error]).filter(([, e]) => e);
  return { loading, errors, none: !providers.length };
}

// Favourites and recents (local, per machine)
const listOf = (k) => {
  const v = lsGet(k, []);
  return Array.isArray(v) ? v : [];
};
const favKeys = () => listOf('favModels');
const recentKeys = () => listOf('recentModels');
function toggleFav(key) {
  const f = favKeys();
  lsSet('favModels', f.includes(key) ? f.filter((k) => k !== key) : [...f, key]);
}
function rememberRecent(key) {
  lsSet('recentModels', [key, ...recentKeys().filter((k) => k !== key)].slice(0, 6));
}

function families(models) {
  const order = [];
  for (const m of models) if (!order.includes(m.family)) order.push(m.family);
  // known families first in catalog order, "other" last
  return order.filter((f) => f !== 'other').concat(order.includes('other') ? ['other'] : []);
}

/** One-line purpose, derived from the id and the numbers (no invented scores). */
function describe(m) {
  const id = m.id.toLowerCase();
  if (id === 'auto' || /router/.test(id)) return t('pk.d.auto');
  if (m.supports_tools === false && /image|wan|video|audio|tts|asr/.test(id)) return t('pk.d.media');
  if (/max|opus|ultra/.test(id)) return t('pk.d.flagship');
  if (/pro/.test(id)) return t('pk.d.deep');
  if (/flash|mini|haiku|lite|nano|small|turbo/.test(id)) return t('pk.d.fast');
  return t('pk.d.balanced');
}

/** Usable as a coding agent: anything not known to lack tools. Unverified
 *  models are listed normally (marked with a faint dot). */
const agentReady = (m) => m.supports_tools !== false;

/** The eye beside a model that takes pictures. One that doesn't, or that nobody
 *  knows about, has none; the sheet says which of the two it is. */
export const seesHtml = (m) => (m?.supports_images ? html`<span class="pr-sees" role="img" aria-label="${t('pk.sees')}" title="${t('pk.sees')}">${icon('eye', 13)}</span>` : '');

const blended = (m) => (m.input_price_per_mtok == null ? null : (m.input_price_per_mtok * 3 + (m.output_price_per_mtok ?? 0)) / 4);
const lg = (v, a, b) => (v == null || v <= 0 ? 0 : Math.max(0.02, Math.min(1, (Math.log(v) - Math.log(a)) / (Math.log(b) - Math.log(a)))));

// ── Templates ───────────────────────────────────────────────────────────────

function railHtml(fams, models) {
  const cur = who.current();
  const curFam = modelFamily(cur.model);
  const tabBtn = (key, inner, label, extra = '') =>
    html`<button type="button" class="pr-fk-tab ${extra}" data-tab="${key}" data-on="${tab === key && !query.trim()}" title="${label}" aria-label="${label}">${inner}</button>`;
  const famTab = (f) => {
    const sample = models.find((m) => m.family === f);
    const inner = modelLogo(sample?.provider_id, sample?.id, 17);
    return tabBtn(f, html`${inner}${f === curFam ? html`<i class="pr-fk-cur" aria-hidden="true"></i>` : ''}`, FAMILY_NAME[f] || f);
  };
  return html`
    <span class="pr-fk-ind" aria-hidden="true" data-keep-style></span>
    ${tabBtn('fav', icon('star', 15), t('pk.fav'))}
    ${tabBtn('recent', icon('history', 15), t('picker.recent'))}
    ${tab === 'see' || models.some((m) => m.supports_images && agentReady(m)) ? tabBtn('see', icon('eye', 16), t('pk.sees')) : ''}
    ${selfProviders().length ? tabBtn('self', picon('server', 16), t('pk.self'), 'is-self') : ''}
    <span class="pr-fk-sep"></span>
    ${fams.map(famTab)}`;
}

function rowHtml(m, cur, favs) {
  const sel = cur.provider === m.provider_id && cur.model === m.id;
  const fav = favs.includes(m.key);
  return html`
    <button type="button" class="pr-mrow" data-glide-row data-key="${m.key}" data-selected="${sel}" data-hover="${m.key === hoverKey}" title="${m.conn || m.provider_id} / ${m.id}">
      <span class="pr-mrow-glyph">${modelLogo(m.provider_id, m.id, 15)}</span>
      <span class="pr-mrow-name"><span class="pr-mrow-label">${m.name || m.id}</span>${m.verified === false ? html`<i class="pv-unv-dot" title="${t('pv.unverifiedTip')}"></i>` : ''}${(m.dup || (m.self && tab !== 'self')) && m.conn ? html`<small class="pr-mrow-conn">${m.conn}</small>` : ''}</span>
      <span class="pr-mrow-ctx">${m.context_window ? (m.context_max && m.context_max > m.context_window ? ctxText(m).replace(' / ', '/') : fmtTokens(m.context_window)) : ''}</span>
      <span class="pr-mrow-fav" data-fav="${fav}" data-star="${m.key}" role="button" title="${fav ? t('pk.unfav') : t('pk.addFav')}">${icon('star', 12)}</span>
      <span class="pr-mrow-see">${seesHtml(m)}</span>
      <span class="pr-mrow-check">${sel ? icon('check', 13) : ''}</span>
    </button>`;
}

function listHtml(models, fams) {
  const cur = who.current();
  const favs = favKeys();
  const q = query.trim().toLowerCase();
  const st = providerStatus();
  if (st.none) return html`<div class="pr-picker-empty">${t('err.noProvider')}</div>`;
  let groups;
  if (q) {
    const words = q.split(/\s+/);
    const match = (m) => words.every((w) => `${m.id} ${m.name || ''} ${m.provider_id} ${FAMILY_NAME[m.family] || ''}`.toLowerCase().includes(w));
    const hits = models.filter(match);
    groups = fams.map((f) => [FAMILY_NAME[f] || f, hits.filter((m) => m.family === f)]).filter(([, l]) => l.length);
    if (!groups.length) {
      const other = allModels({ others: true }).find(match);
      return html`<div class="pr-picker-empty" data-testid="picker-none">${other ? html`<span>${t('pk.notChat', { model: other.name || other.id, kind: t(`pv.kind.${other.kind}`) })}</span><small>${t('pk.notChatHint')}</small>` : t('picker.empty')}</div>`;
    }
  } else if (tab === 'fav') {
    const l = favs.map((k) => models.find((m) => m.key === k)).filter(Boolean);
    if (!l.length) return html`<div class="pr-picker-empty">${icon('star', 14)}<span>${t('pk.favEmpty')}</span></div>`;
    groups = [[t('pk.fav'), l]];
  } else if (tab === 'self') {
    const conns = selfProviders();
    return html`
      ${conns.map(([pid, p]) => {
        const l = models.filter((m) => m.provider_id === pid);
        const e = state.models.get(pid);
        // The connection name usually carries the host already (「Ollama · 192.168.1.20」).
        const name = providerLabel(pid);
        const host = hostOf(p);
        const showHost = host && !name.includes(host.replace(/:\d+$/, ''));
        return html`<div class="pr-mgroup-label is-conn" data-pid="${pid}"><span>${name}</span>${showHost ? html`<span class="pr-mgroup-host">${host}</span>` : ''}</div>${l.length ? l.map((m) => rowHtml(m, cur, favs)) : html`<div class="pr-picker-empty is-inline">${e?.loading ? t('picker.loading') : e?.error ? html`${icon('alert-triangle', 12)}<span>${e.error}</span>` : t('pk.connEmpty')}</div>`}`;
      })}`;
  } else if (tab === 'see') {
    const byFam = (l) => fams.map((f) => [FAMILY_NAME[f] || f, l.filter((m) => m.family === f)]).filter(([, x]) => x.length);
    const usable = models.filter(agentReady);
    const unsure = usable.filter((m) => m.supports_images == null);
    groups = byFam(usable.filter((m) => m.supports_images));
    if (!st.loading && (unsure.length || !groups.length)) {
      return html`
        ${groups.length ? groups.map(([label, l]) => html`<div class="pr-mgroup-label">${label}</div>${l.map((m) => rowHtml(m, cur, favs))}`) : html`<div class="pr-picker-empty">${icon('eye', 14)}<span>${t('pk.seesEmpty')}</span></div>`}
        ${unsure.length ? html`<button type="button" class="pr-fk-more" data-more="unsure">${icon(showUnsure ? 'chevron-up' : 'chevron-down', 12)}<span>${t(showUnsure ? 'pk.hideUnsure' : 'pk.showUnsure', { n: unsure.length })}</span></button>` : ''}
        ${showUnsure ? unsure.map((m) => rowHtml(m, cur, favs)) : ''}`;
    }
  } else if (tab === 'recent') {
    const l = recentKeys().map((k) => models.find((m) => m.key === k)).filter(Boolean);
    if (!l.length) return html`<div class="pr-picker-empty">${t('pk.recentEmpty')}</div>`;
    groups = [[t('picker.recent'), l]];
  } else {
    const fam = models.filter((m) => m.family === tab);
    const usable = fam.filter(agentReady);
    const rest = fam.filter((m) => !agentReady(m));
    groups = [[FAMILY_NAME[tab] || tab, showOther ? usable.concat(rest) : usable]];
    if (rest.length) {
      return html`
        ${groups.map(([label, l]) => html`<div class="pr-mgroup-label">${label}</div>${l.map((m) => rowHtml(m, cur, favs))}`)}
        <button type="button" class="pr-fk-more" data-more="1">${icon(showOther ? 'chevron-up' : 'chevron-down', 12)}<span>${showOther ? t('pk.hideOther') : t('pk.showOther', { n: rest.length })}</span></button>`;
    }
  }
  return html`
    ${groups.map(([label, l]) => html`<div class="pr-mgroup-label">${label}</div>${l.map((m) => rowHtml(m, cur, favs))}`)}
    ${st.loading ? html`<div class="pr-period-err is-muted"><span class="pr-spin is-sm"></span>${t('picker.loading')}</div>` : ''}
    ${st.errors.map(([pid, e]) => html`<div class="pr-period-err" title="${e}">${icon('alert-triangle', 12)}<span>${t('picker.failed', { p: providerLabel(pid), e: e.slice(0, 120) })}</span></div>`)}`;
}

function sheetHtml(m, curM) {
  if (!m) return html`<div class="pr-fk-sheet is-empty">${t('picker.hoverHint')}</div>`;
  const isCur = curM && curM.key === m.key;
  const meter = (label, v, a, b, cv, cls, txt, higherIsBetter) => {
    const r = !isCur && v && cv ? v / cv : null;
    const good = r != null && (higherIsBetter ? r >= 1 : r <= 1);
    return html`
      <div class="pr-fk-m ${cls}">
        <div class="pr-fk-mh"><span>${label}</span><b>${txt}${r != null && Math.abs(r - 1) > 0.005 ? html`<i data-good="${good}">×${r >= 10 ? r.toFixed(0) : r.toFixed(2)}</i>` : ''}</b></div>
        <div class="pr-fk-tr"><span class="pr-fk-fill" data-keep-style style="width:${(lg(v, a, b) * 100).toFixed(1)}%"></span>${!isCur && cv ? html`<span class="pr-fk-tick" style="left:${(lg(cv, a, b) * 100).toFixed(1)}%"></span>` : ''}</div>
      </div>`;
  };
  const price = (v) => (v == null ? '—' : `$${+v.toFixed(v < 1 ? 3 : 2)}`);
  return html`
    <div class="pr-fk-sheet">
      <div class="pr-fk-title">${modelLogo(m.provider_id, m.id, 20)}<span>${m.name || m.id}</span></div>
      <div class="pr-fk-id pr-mono">${m.conn || providerLabel(m.provider_id)} / ${m.id}</div>
      <div class="pr-fk-desc">${describe(m)}</div>
      <div class="pr-fk-caps">
        ${m.supports_reasoning ? html`<span data-cap="reason">${icon('sparkle', 11)}${t('picker.reasoning')}</span>` : ''}
        ${m.supports_tools ? html`<span data-cap="tools">${icon('hammer', 11)}${t('picker.tools')}</span>` : ''}
        <span data-cap="${m.supports_images ? 'vision' : 'text'}" title="${m.supports_images == null ? t('pk.visionUnsureTip') : ''}">${m.supports_images ? icon('eye', 12) : ''}${t(m.supports_images ? 'pk.vision' : m.supports_images === false ? 'pk.textOnly' : 'pk.visionUnsure')}</span>
        ${m.input_price_per_mtok === 0 && m.output_price_per_mtok === 0 ? html`<span data-cap="free">${t('picker.free')}</span>` : ''}
        ${m.loaded ? html`<span data-cap="loaded">${t('pk.loaded')}</span>` : ''}
        ${m.verified === false ? html`<span data-cap="unverified">${t('pv.unverified')}</span>` : ''}
      </div>
      ${meter(t('picker.ctx'), m.context_window, 8e3, 2.1e6, curM?.context_window, 'is-ctx', m.context_window ? ctxText(m) : '—', true)}
      ${meter(t('picker.maxOut'), m.max_output_tokens, 4e3, 1.1e6, curM?.max_output_tokens, 'is-out', m.max_output_tokens ? fmtTokens(m.max_output_tokens) : '—', true)}
      ${meter(t('pk.inPrice'), m.input_price_per_mtok, 0.05, 15, curM?.input_price_per_mtok, 'is-cost', price(m.input_price_per_mtok), false)}
      ${meter(t('pk.outPrice'), m.output_price_per_mtok, 0.2, 75, curM?.output_price_per_mtok, 'is-cost', price(m.output_price_per_mtok), false)}
      <div class="pr-fk-legend">${isCur ? html`${icon('check', 11)}<span>${t('pk.inUse')}</span>` : html`<i></i><span>${t('pk.vsCurrent', { m: curM?.name || curM?.id || '—' })}</span>`}</div>
    </div>`;
}

function render() {
  if (!pop) return;
  const models = allModels();
  const fams = families(models);
  if (!tab || (!['fav', 'recent', 'see', 'self'].includes(tab) && !fams.includes(tab)) || (tab === 'self' && !selfProviders().length)) {
    const cur = who.current();
    const curFam = modelFamily(cur.model);
    tab = isSelfHosted(state.config?.providers?.[cur.provider]) ? 'self' : fams.includes(curFam) ? curFam : fams[0] || 'recent';
  }
  morph($('.pr-fk-rail', pop), railHtml(fams, models));
  morph($('.pr-fk-list', pop), listHtml(models, fams));
  renderSheet(models);
  placeIndicator();
}

function renderSheet(models = allModels()) {
  if (!pop) return;
  const cur = who.current();
  const curM = models.find((m) => m.provider_id === cur.provider && m.id === cur.model);
  const m = (hoverKey && models.find((x) => x.key === hoverKey)) || curM;
  morph($('.pr-fk-side', pop), sheetHtml(m, curM));
}

function placeIndicator() {
  const rail = pop && $('.pr-fk-rail', pop);
  const ind = rail && $('.pr-fk-ind', rail);
  const on = rail && rail.querySelector('.pr-fk-tab[data-on="true"]');
  if (!ind) return;
  if (!on) {
    ind.style.opacity = '0';
    return;
  }
  const first = ind.dataset.placed !== '1';
  if (first) ind.style.transition = 'none';
  ind.style.opacity = '1';
  ind.style.transform = `translateY(${on.offsetTop + on.offsetHeight / 2 - 9}px)`;
  if (first) {
    ind.getBoundingClientRect();
    ind.style.transition = '';
    ind.dataset.placed = '1';
  }
}

// ── Popover ─────────────────────────────────────────────────────────────────

/** `see`: straight to the models that see pictures (one is waiting to be sent);
 *  `of`: whose model it is, see `chat`. `anchorWrap` holds the chip. */
export function togglePicker(anchorWrap, { see = false, of = chat } = {}) {
  if (pop || mini) return closePicker();
  who = of;
  // Nothing configured yet: the model chip reads 「選擇模型」 and opens the add palette.
  if (!hasProviders()) {
    openAddPalette();
    return;
  }
  if (see) openFull(anchorWrap, '', 'see');
  else openMini(anchorWrap);
}

// ── Compact menu ────────────────────────────────────────────────────────────

/** Models for the compact menu: [plan models, quick models]. */
function miniGroups() {
  const cur = who.current();
  const models = allModels();
  const planPid = planProviderId();
  const plan = planPid ? models.filter((m) => m.provider_id === planPid && agentReady(m)).slice(0, 5) : [];
  const curKey = tileKey(cur.provider, cur.model);
  const seen = new Set(plan.map((m) => m.key));
  const quick = [];
  const add = (m) => {
    if (m && !seen.has(m.key) && quick.length < 5) {
      seen.add(m.key);
      quick.push(m);
    }
  };
  // The current model first (unless it is a plan model already shown).
  add(models.find((m) => m.key === curKey));
  for (const k of [...recentKeys(), ...favKeys()]) add(models.find((m) => m.key === k));
  if (quick.length < 3) for (const m of models.filter((x) => !isPlanProvider(x.provider_id) && agentReady(x))) add(m);
  return { plan, quick, curKey };
}

function miniRowHtml(m, curKey) {
  const sel = m.key === curKey;
  const caption = isPlanProvider(m.provider_id) ? '' : m.conn || providerLabel(m.provider_id);
  return html`<button type="button" class="pr-mini-row" data-mini="model" data-key="${m.key}" data-selected="${sel}" role="menuitemradio" aria-checked="${sel}">
    <span class="pr-mini-ico">${modelLogo(m.provider_id, m.id, 15)}</span>
    <span class="pr-mini-name">${m.name || m.id}</span>
    ${caption ? html`<span class="pr-mini-cap">${caption}</span>` : ''}
    ${seesHtml(m)}
    <span class="pr-mini-check">${sel ? icon('check', 13) : ''}</span>
  </button>`;
}

function effortInfo() {
  const cur = who.current();
  const levels = levelsFor(cur.provider, cur.model);
  const mode = reasoningMode(levels, modelInfoOf(cur.provider, cur.model));
  const lv = levels || GENERIC_LEVELS;
  return { mode, levels: lv, value: mode === 'fixed' ? t('effort.fixedOn') : effortLabel(cur.effort || 'medium', lv), cur: cur.effort || 'medium' };
}

function miniHtml() {
  const { plan, quick, curKey } = miniGroups();
  const st = providerStatus();
  const eff = effortInfo();
  const cur = who.current();
  return html`<div class="ag-v2-popover-inner pr-mini-inner" role="menu">
    ${plan.length ? html`<div class="pr-mini-label">${t('pk.planGroup')}</div>${plan.map((m) => miniRowHtml(m, curKey))}` : ''}
    ${quick.length ? html`<div class="pr-mini-label">${plan.length ? t('pk.otherModels') : t('picker.recent')}</div>${quick.map((m) => miniRowHtml(m, curKey))}` : ''}
    ${!plan.length && !quick.length ? html`<div class="pr-mini-empty">${st.loading ? html`<span class="pr-spin is-sm"></span>${t('picker.loading')}` : t('picker.empty')}</div>` : ''}
    <div class="pr-mini-sep"></div>
    ${eff.mode === 'none'
      ? ''
      : html`<button type="button" class="pr-mini-row is-nav" data-mini="effort" ${eff.mode === 'fixed' ? raw('aria-disabled="true"') : raw('aria-haspopup="menu"')} aria-expanded="${!!sub}">
          <span class="pr-mini-ico">${icon('gauge', 14)}</span>
          <span class="pr-mini-name">${t('effort.title')}</span>
          <span class="pr-mini-val">${eff.value}</span>
          <span class="pr-mini-chev">${eff.mode === 'fixed' ? '' : icon('chevron-right', 13)}</span>
        </button>`}
    ${who.setExtraPrompt ? promptRowHtml(cur) : ''}
    <button type="button" class="pr-mini-row is-nav" data-mini="more" aria-haspopup="dialog">
      <span class="pr-mini-ico">${icon('list', 14)}</span>
      <span class="pr-mini-name">${t('pk.more')}</span>
      <span class="pr-mini-val"></span>
      <span class="pr-mini-chev">${icon('chevron-right', 13)}</span>
    </button>
    ${isPlanProvider(cur.provider)
      ? html`<div class="pr-mini-plan" data-testid="plan-in-use"><span class="pr-mini-ico">${modelLogo(cur.provider, 'gpt', 14)}</span><span>${t('cg.usingPlanChip')}</span><a href="${USAGE_URL}">${t('cg.manageUsage')}</a></div>`
      : ''}
  </div>`;
}

/** 「系統提示詞 ›」: the conversation's extra system prompt (a flyout of choices). */
function promptRowHtml(cur) {
  const lb = choiceLabel(cur.extra_prompt, cur.provider, cur.model);
  return html`<button type="button" class="pr-mini-row is-nav" data-mini="prompt" aria-haspopup="menu" aria-expanded="${subKind === 'prompt'}" data-testid="prompt-row">
    <span class="pr-mini-ico">${icon('message', 14)}</span>
    <span class="pr-mini-name">${t('pk.prompt')}</span>
    <span class="pr-mini-val" data-testid="prompt-value">${lb.name}</span>
    <span class="pr-mini-chev">${icon('chevron-right', 13)}</span>
  </button>`;
}

/** One line of a prompt, for the flyout. */
const firstLine = (s, n = 46) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

function promptSubHtml() {
  const cur = who.current();
  const ch = cur.extra_prompt || null;
  const own = modelPrompt(cur.provider, cur.model);
  const item = (key, name, desc, sel) => html`<button type="button" class="pr-mini-row pr-mini-level" role="menuitemradio" data-prompt="${key}" data-selected="${sel}" aria-checked="${sel}">
      <span class="pr-mini-lv"><span class="pr-mini-name">${name}</span><span class="pr-mini-desc">${desc}</span></span>
      <span class="pr-mini-check">${sel ? icon('check', 13) : ''}</span>
    </button>`;
  const gone = ch?.type === 'preset' && !promptPresets().some((p) => p.id === ch.id);
  return html`<div class="ag-v2-popover-inner" data-testid="prompt-sub">
    <div class="pr-mini-label">${t('pk.prompt')}</div>
    ${item('model', t('pk.promptModel'), gone ? t('pk.promptGone') : own ? firstLine(own) : t('pk.promptModelNone'), !ch || gone)}
    ${item('off', t('pk.promptOff'), t('pk.promptOffDesc'), ch?.type === 'off')}
    ${promptPresets().map((p) => item(`preset:${p.id}`, p.name, firstLine(p.text) || '—', ch?.type === 'preset' && ch.id === p.id))}
    <div class="pr-mini-sep"></div>
    <button type="button" class="pr-mini-row" data-prompt="manage"><span class="pr-mini-ico">${icon('sliders-tune', 13)}</span><span class="pr-mini-name">${t('pk.promptManage')}</span></button>
  </div>`;
}

function renderMini() {
  if (!mini) return;
  const focusedKey = document.activeElement?.closest?.('.pr-mini-row')?.dataset;
  const fk = focusedKey ? `${focusedKey.mini}:${focusedKey.key || ''}` : null;
  morph(mini, miniHtml());
  if (fk) {
    const [kind, key] = [fk.slice(0, fk.indexOf(':')), fk.slice(fk.indexOf(':') + 1)];
    const el = [...mini.querySelectorAll('.pr-mini-row')].find((r) => r.dataset.mini === kind && (r.dataset.key || '') === key);
    el?.focus({ preventScroll: true });
  }
}

// Open just above the model chip, right edges lined up (the chip sits at the
// right of the row under the input box), and never past the window's left edge.
function dockToTrigger(el, anchorWrap) {
  const trig = anchorWrap.querySelector('[data-action="open-picker"]');
  if (!trig) return;
  const a = anchorWrap.getBoundingClientRect();
  const r = trig.getBoundingClientRect();
  el.classList.remove('is-left');
  el.classList.add('is-right');
  let right = Math.max(0, a.right - r.right);
  el.style.right = `${right}px`;
  el.style.bottom = `${a.bottom - r.top + 6}px`;
  const overflow = 8 - el.getBoundingClientRect().left;
  if (overflow > 0) el.style.right = `${Math.max(-(window.innerWidth - a.right) + 8, right - overflow)}px`;
}

function openMini(anchorWrap) {
  miniAnchor = anchorWrap;
  mini = document.createElement('div');
  mini.className = 'ag-v2-popover ag-v2-popover-docked is-left pr-picker pr-mini';
  mini.dataset.testid = 'model-selector-panel';
  mini.dataset.kind = 'mini';
  setHtml(mini, miniHtml());
  anchorWrap.appendChild(mini);
  dockToTrigger(mini, anchorWrap);
  const el = mini;
  const rows = () => [...el.querySelectorAll('.pr-mini-row:not([aria-disabled="true"])')];
  const focusRow = (i) => {
    const r = rows();
    if (!r.length) return;
    r[(i + r.length) % r.length].focus();
  };
  mini.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const r = rows();
    const i = r.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      closeSub();
      focusRow(i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'ArrowRight' && document.activeElement?.dataset.mini === 'effort') {
      e.preventDefault();
      openSub(true);
    } else if (e.key === 'ArrowRight' && document.activeElement?.dataset.mini === 'prompt') {
      e.preventDefault();
      openSub(true, 'prompt');
    } else if (e.key === 'ArrowRight' && document.activeElement?.dataset.mini === 'more') {
      e.preventDefault();
      showFull();
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && /\S/.test(e.key)) {
      // Type to search: the full picker with the query.
      e.preventDefault();
      showFull(e.key);
    }
  });
  mini.addEventListener('click', (e) => {
    const row = e.target.closest('.pr-mini-row');
    if (!row) return;
    const k = row.dataset.mini;
    if (k === 'model') chooseKey(row.dataset.key);
    else if (k === 'more') showFull();
    else if (k === 'effort' && row.getAttribute('aria-disabled') !== 'true') (sub && subKind === 'effort' ? closeSub() : openSub(e.detail === 0, 'effort'));
    else if (k === 'prompt') (sub && subKind === 'prompt' ? closeSub() : openSub(e.detail === 0, 'prompt'));
  });
  let hoverT = 0;
  mini.addEventListener('pointerover', (e) => {
    const row = e.target.closest('.pr-mini-row');
    if (!row) return;
    clearTimeout(hoverT);
    if (row.dataset.mini === 'effort' && row.getAttribute('aria-disabled') !== 'true') hoverT = setTimeout(() => openSub(false, 'effort'), 90);
    else if (row.dataset.mini === 'prompt') hoverT = setTimeout(() => openSub(false, 'prompt'), 90);
    else if (sub) hoverT = setTimeout(closeSub, 160);
  });
  requestAnimationFrame(() => {
    if (mini !== el) return; // closed before the first frame
    const selRow = el.querySelector('.pr-mini-row[data-selected="true"]') || rows()[0];
    selRow?.focus({ preventScroll: true });
  });
  for (const pid of Object.keys(state.config?.providers || {})) loadModels(pid).then(() => renderMini());
  emit('picker-toggle', true);
}

function openSub(focus, kind = 'effort') {
  if (!mini || !miniAnchor) return;
  const eff = effortInfo();
  if (kind === 'effort' && eff.mode !== 'levels') return;
  const row = mini.querySelector(`.pr-mini-row[data-mini="${kind}"]`);
  if (!row) return;
  if (sub && subKind !== kind) closeSub({ fade: false });
  subKind = kind;
  if (!sub) {
    sub = document.createElement('div');
    sub.className = 'ag-v2-popover pr-picker pr-mini-sub';
    sub.setAttribute('role', 'menu');
    miniAnchor.appendChild(sub);
    sub.addEventListener('click', (e) => {
      const b = e.target.closest('[data-level], [data-prompt]');
      if (!b) return;
      const back = subKind;
      if (b.dataset.level) who.setEffort(b.dataset.level);
      else if (b.dataset.prompt === 'manage') {
        closePicker();
        emit('open-settings', 'general');
        return;
      } else {
        const v = b.dataset.prompt;
        who.setExtraPrompt(v === 'model' ? null : v === 'off' ? { type: 'off' } : { type: 'preset', id: v.slice('preset:'.length) });
      }
      closeSub();
      renderMini();
      mini?.querySelector(`.pr-mini-row[data-mini="${back}"]`)?.focus();
    });
    sub.addEventListener('keydown', (e) => {
      const items = [...sub.querySelectorAll('[data-level], [data-prompt]')];
      const i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
      } else if (e.key === 'ArrowLeft' || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        const back = subKind;
        closeSub();
        mini?.querySelector(`.pr-mini-row[data-mini="${back}"]`)?.focus();
      }
    });
  }
  setHtml(sub, kind === 'prompt' ? promptSubHtml() : html`<div class="ag-v2-popover-inner">
    <div class="pr-mini-label">${t('effort.title')}</div>
    ${eff.levels.map((lv) => html`<button type="button" class="pr-mini-row pr-mini-level" role="menuitemradio" data-level="${lv}" data-selected="${lv === eff.cur}" aria-checked="${lv === eff.cur}">
      <span class="pr-mini-lv"><span class="pr-mini-name">${effortLabel(lv, eff.levels)}</span><span class="pr-mini-desc">${t(`effort.d.${lv}`)}</span></span>
      <span class="pr-mini-check">${lv === eff.cur ? icon('check', 13) : ''}</span>
    </button>`)}
  </div>`);
  sub.dataset.kind = kind;
  // Beside the compact menu, bottom-aligned with its row (or on the
  // left when there's no room on the right).
  const a = miniAnchor.getBoundingClientRect();
  const m = mini.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  const w = sub.offsetWidth || 260;
  const right = m.right + 6 + w <= window.innerWidth - 8;
  sub.style.left = `${(right ? m.right + 6 : m.left - 6 - w) - a.left}px`;
  sub.style.bottom = `${a.bottom - r.bottom - 6}px`;
  row.setAttribute('aria-expanded', 'true');
  if (focus) requestAnimationFrame(() => (sub?.querySelector('[data-selected="true"]') || sub?.querySelector('[data-level], [data-prompt]'))?.focus());
}

// It leaves like the menu does (is-closing); `fade: false` when the whole
// menu goes at once (the full picker takes its place).
function closeSub({ fade = true } = {}) {
  if (!sub) return;
  const s = sub;
  if (fade) {
    s.classList.add('is-closing');
    setTimeout(() => s.remove(), 140);
  } else s.remove();
  sub = null;
  mini?.querySelector(`.pr-mini-row[data-mini="${subKind || 'effort'}"]`)?.setAttribute('aria-expanded', 'false');
  subKind = null;
}

async function chooseKey(key) {
  let pid, mid;
  try {
    [pid, mid] = JSON.parse(key);
  } catch {
    return;
  }
  if (!pid || !mid) return;
  const at = who;
  rememberRecent(key);
  const m = allModels().find((x) => x.key === key);
  let info = m && m.context_window ? m : null;
  if (!info) info = await transport.call('model_info', { provider_id: pid, model: mid }).catch(() => null);
  try {
    await at.setModel(pid, mid, info);
  } finally {
    closePicker();
  }
}

/** Compact menu → the full Facets picker (optionally with a search). */
function showFull(q = '') {
  const anchor = miniAnchor;
  closeMiniNow();
  if (anchor) openFull(anchor, q);
}

function closeMiniNow() {
  closeSub({ fade: false });
  if (mini) mini.remove();
  mini = null;
}

// ── Full picker ─────────────────────────────────────────────────────────────

function openFull(anchorWrap, initialQuery = '', first = null) {
  query = '';
  hoverKey = null;
  tab = first;
  showOther = false;
  showUnsure = false;
  pop = document.createElement('div');
  pop.className = 'ag-v2-popover ag-v2-popover-docked is-left pr-picker pr-fk';
  pop.dataset.testid = 'model-selector-panel';
  const cur = who.current();
  const curLevels = levelsFor(cur.provider, cur.model);
  setHtml(
    pop,
    html`
      <div class="ag-v2-popover-inner pr-picker-inner">
        <div class="pr-fk-grid">
          <div class="pr-fk-rail" role="tablist"></div>
          <div class="pr-fk-mid">
            <label class="pr-picker-search">${icon('search', 13)}<input type="text" placeholder="${t('pk.search')}" spellcheck="false" autocomplete="off" /><kbd>↑↓ ↵</kbd></label>
            <div class="pr-fk-list" data-glide-host></div>
          </div>
          <div class="pr-fk-side"></div>
        </div>
        <div class="ces-ag-section pr-picker-effort" data-effort-slot="true">
          <div class="ces-ag-effort-row pr-effort-row">
            <span class="pr-effort-label">${icon('gauge', 12)}<span>${t('effort.title')}</span></span>
            <span class="ces-ag-effort-value pr-effort-value">${effortLabel(cur.effort || 'medium', curLevels || GENERIC_LEVELS)}</span>
            <div class="pr-effort-mount"></div>
          </div>
          <div class="pr-effort-desc"></div>
        </div>
      </div>`,
  );
  anchorWrap.appendChild(pop);
  dockToTrigger(pop, anchorWrap);
  const input = $('input', pop);
  if (initialQuery) {
    input.value = initialQuery;
    query = initialQuery;
  }
  const visibleRows = () => [...pop.querySelectorAll('.pr-mrow')];
  let kb = -1;
  const markKb = (i) => {
    const list = visibleRows();
    for (const r of list) r.toggleAttribute('data-kb', false);
    kb = list.length ? (i + list.length) % list.length : -1;
    const row = list[kb];
    if (!row) return;
    row.toggleAttribute('data-kb', true);
    row.scrollIntoView({ block: 'nearest' });
    glideTo(row);
    if (row.dataset.key !== hoverKey) {
      hoverKey = row.dataset.key;
      renderSheet();
    }
  };
  const switchTab = (next) => {
    if (!next || next === tab) return;
    tab = next;
    query = '';
    input.value = '';
    kb = -1;
    render();
    requestAnimationFrame(() => markKb(0));
  };
  input.addEventListener('input', () => {
    query = input.value;
    kb = -1;
    render();
    if (query.trim()) requestAnimationFrame(() => markKb(0));
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      markKb(kb < 0 ? (step > 0 ? 0 : -1) : kb + step);
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !input.value) {
      e.preventDefault();
      const tabs = [...pop.querySelectorAll('.pr-fk-tab')].map((b) => b.dataset.tab);
      const i = tabs.indexOf(tab);
      switchTab(tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]);
    } else if (e.key === 'Enter') {
      const row = visibleRows()[kb < 0 ? 0 : kb];
      if (row) {
        e.preventDefault();
        choose(row.dataset.key);
      }
    }
  });
  // Select on pointerup when it lands on the same row as pointerdown (compared by
  // key, so a re-render between press and release can't swallow the selection);
  // keyboard activation still arrives as a click with detail === 0.
  let downKey = null;
  pop.addEventListener('pointerdown', (e) => {
    if (e.target.closest('[data-star]')) {
      downKey = null;
      return;
    }
    downKey = e.button === 0 ? e.target.closest('.pr-mrow')?.dataset.key ?? null : null;
  });
  pop.addEventListener('pointerup', (e) => {
    const key = e.target.closest('.pr-mrow')?.dataset.key ?? null;
    const ok = key && key === downKey;
    downKey = null;
    if (ok) choose(key);
  });
  pop.addEventListener('click', (e) => {
    const more = e.target.closest('[data-more]');
    if (more) {
      if (more.dataset.more === 'unsure') showUnsure = !showUnsure;
      else showOther = !showOther;
      render();
      return;
    }
    const star = e.target.closest('[data-star]');
    if (star) {
      e.stopPropagation();
      toggleFav(star.dataset.star);
      render();
      return;
    }
    const tb = e.target.closest('.pr-fk-tab');
    if (tb) {
      switchTab(tb.dataset.tab);
      input.focus();
      return;
    }
    const row = e.target.closest('.pr-mrow');
    if (row && e.detail === 0) choose(row.dataset.key);
  });
  pop.addEventListener('mouseover', (e) => {
    const row = e.target.closest('.pr-mrow');
    if (row && row.dataset.key !== hoverKey) {
      hoverKey = row.dataset.key;
      renderSheet();
    }
  });
  let choosing = false;
  async function choose(key) {
    if (choosing) return;
    let pid, mid;
    try {
      [pid, mid] = JSON.parse(key);
    } catch {
      return;
    }
    if (!pid || !mid) return;
    choosing = true;
    const at = who;
    rememberRecent(key);
    const m = allModels().find((x) => x.key === key);
    let info = m && m.context_window ? m : null;
    if (!info) info = await transport.call('model_info', { provider_id: pid, model: mid }).catch(() => null);
    try {
      await at.setModel(pid, mid, info);
    } finally {
      choosing = false;
      closePicker();
    }
  }
  const mount = $('.pr-effort-mount', pop);
  const effortSlot = $('.pr-picker-effort', pop);
  const desc = $('.pr-effort-desc', pop);
  const describeEffort = (e) => {
    if (!desc) return;
    const lv = levelsFor(who.current().provider, who.current().model) || GENERIC_LEVELS;
    desc.textContent = lv.length === 2 && lv[0] === 'off' && e !== 'off' ? t('effort.d.toggleOn') : t(`effort.d.${e}`);
  };
  const rmode = reasoningMode(curLevels, modelInfoOf(cur.provider, cur.model));
  if (rmode === 'none') {
    // The model has no reasoning (e.g. image models): no section at all.
    effortSlot.remove();
  } else if (rmode === 'fixed') {
    // Thinks every time and can't be tuned or switched off.
    mount.remove();
    const v = $('.pr-effort-value', pop);
    if (v) v.textContent = t('effort.fixedOn');
    effortSlot.dataset.fixed = 'true';
    if (desc) desc.textContent = t('effort.d.fixedOn');
  } else {
    if (curLevels && !curLevels.includes('off')) {
      const lab = $('.pr-effort-label', pop);
      lab?.insertAdjacentHTML('beforeend', `<span class="pr-effort-fixed">${t('effort.fixedOn')}</span>`);
    }
    slider = mountEffortSlider(mount, {
      get: () => who.current().effort || 'medium',
      set: (e) => {
        who.setEffort(e);
        const v = $('.pr-effort-value', pop);
        if (v) v.textContent = effortLabel(e, curLevels || GENERIC_LEVELS);
        describeEffort(e);
      },
      brand: () => modelBrand(who.current().provider, who.current().model),
      name: () => who.current().model || '',
      levels: () => curLevels || GENERIC_LEVELS,
    });
    describeEffort(cur.effort || 'medium');
  }
  render();
  requestAnimationFrame(() => {
    input.focus();
    if (query) markKb(0);
    else pop?.querySelector('.pr-mrow[data-selected="true"]')?.scrollIntoView({ block: 'center' });
  });
  for (const pid of Object.keys(state.config?.providers || {})) loadModels(pid).then(() => render());
  emit('picker-toggle', true);
}

// A provider added, edited or deleted elsewhere (config_changed): the open
// picker follows without being reopened.
on('config', () => { if (pop) render(); renderMini(); });
on('models', () => { if (pop) render(); renderMini(); });
on('chatgpt', () => renderMini());

export function closePicker() {
  if (mini) {
    closeSub();
    const el = mini;
    mini = null;
    el.classList.add('is-closing');
    setTimeout(() => el.remove(), 140);
    emit('picker-toggle', false);
  }
  if (!pop) return;
  try {
    slider?.unmount();
  } catch {}
  slider = null;
  const el = pop;
  pop = null;
  el.classList.add('is-closing');
  setTimeout(() => el.remove(), 160);
  emit('picker-toggle', false);
}

/** `of`: only when it is that one's. */
export function isPickerOpen(of = null) {
  return (!!pop || !!mini) && (!of || of === who);
}

/** The chip that opens it: logo, name and reasoning effort. */
export function modelChipHtml({ of = chat, testid = 'model-selector-trigger' } = {}) {
  const cur = of.current();
  const levels = levelsFor(cur.provider, cur.model);
  const effort = levels && levels.length ? nearest(cur.effort || 'medium', levels) : cur.effort || 'medium';
  const noReasoning = Array.isArray(levels) && levels.length === 0;
  return html`<button type="button" class="pr-folder-chip pr-model-pill" data-testid="${testid}" data-action="open-picker" data-brand="${modelBrand(cur.provider, cur.model)}" aria-haspopup="menu" aria-expanded="${isPickerOpen(of)}" title="${t('composer.model')}">
    <span class="pr-model-glyph" data-tier="${effort}">${modelLogo(cur.provider, cur.model, 14)}</span>
    <span class="ag-v2-model-trigger-name">${cur.model ? modelLabel(cur.provider, cur.model) : t('composer.noModel')}</span>
    ${noReasoning ? '' : html`<span class="ag-v2-effort-tag pr-effort-tag" data-tier="${effort}" data-high="${['high', 'xhigh', 'max'].includes(effort)}">${effortLabel(effort, levels || GENERIC_LEVELS)}</span>`}
    ${icon('chevron-down', 12, 'pr-fc-chev')}
  </button>`;
}
