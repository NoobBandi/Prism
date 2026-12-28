// Model picker. Opens as a compact menu (v0.2.5): the ChatGPT-plan models,
// recent / favourite models, 「推理等級 ›」 (a flyout with the levels) and
// 「更多模型 ›」, which opens the full "Facets" panel described below.
// Typing in the compact menu opens Facets with the search filled in.
//
// Full picker — "Facets" (three panes, like light split by a prism):
//   rail   ★ favourites · ⟲ recent · one tab per model family (with its logo);
//          a spectral indicator slides to the active tab
//   list   the family's models (search spans every model); ☆ to favourite
//   sheet  the hovered / focused model compared with the current one:
//          meters with a dashed tick for the current model and ×ratios
//          (green = better for you, rose = worse)
// The reasoning-effort slider sits underneath, unchanged.
// Keys: type to search · ↑↓ move · ←→ switch family · Enter choose · Esc close.
// Modified for the Prism desktop app (changed from the Obsidian Prism original): 2026-11-28 to 2026-12-26.

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, raw, setHtml, morph, $, fmtTokens, modelBrand, lsGet, lsSet } from './util.js';
import { icon, modelLogo, modelFamily, FAMILY_NAME, shortModelName } from './icons.js';
import { t } from './i18n.js';
import { current, setModel, setEffort, setExtraPrompt } from './session.js';
import { presets as promptPresets, modelPrompt, choiceLabel } from './prompts.js';
import { mountEffortSlider, effortLabel, reasoningMode } from './effort.js';
import { levelsFor, GENERIC_LEVELS, modelInfo as modelInfoOf } from './reasoning.js';
import { glideTo } from './motion.js';
import { loadModels as loadProviderModels, enabledOf, isSelfHosted, hostOf, providerLabel, hasProviders, picon, ctxText } from './providers/core.js';
import { openAddPalette } from './providers/palette.js';
import { floating, hasPart, drawPart, updatePart, dropPart, partQuery } from './parts.js';
import { planProviderId, isPlanProvider, USAGE_URL } from './providers/chatgpt.js';

let pop = null;
let mini = null; // compact menu
let sub = null; // its flyout (effort levels or extra prompts)
let subKind = null; // 'effort' | 'prompt'
let miniAnchor = null;
let slider = null;
let query = '';
let hoverKey = null;
let tab = null; // 'fav' | 'recent' | family key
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
 *  fetched); a provider with nothing enabled offers everything it lists. */
function allModels() {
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

const blended = (m) => (m.input_price_per_mtok == null ? null : (m.input_price_per_mtok * 3 + (m.output_price_per_mtok ?? 0)) / 4);
const lg = (v, a, b) => (v == null || v <= 0 ? 0 : Math.max(0.02, Math.min(1, (Math.log(v) - Math.log(a)) / (Math.log(b) - Math.log(a)))));

// ── Templates ───────────────────────────────────────────────────────────────

function railHtml(fams, models) {
  const cur = current();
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
      <span class="pr-mrow-check">${sel ? icon('check', 13) : ''}</span>
    </button>`;
}

/** What the list shows: a message (`empty`), groups, or the self-hosted
 *  connections; then what is still loading and which lists failed. */
function listData(models, fams) {
  const q = query.trim().toLowerCase();
  const st = providerStatus();
  if (st.none) return { empty: t('err.noProvider') };
  let groups;
  let more = null;
  if (q) {
    const words = q.split(/\s+/);
    const hits = models.filter((m) => words.every((w) => `${m.id} ${m.name || ''} ${m.provider_id} ${FAMILY_NAME[m.family] || ''}`.toLowerCase().includes(w)));
    groups = fams.map((f) => [FAMILY_NAME[f] || f, hits.filter((m) => m.family === f)]).filter(([, l]) => l.length);
    if (!groups.length) return { empty: t('picker.empty') };
  } else if (tab === 'fav') {
    const l = favKeys().map((k) => models.find((m) => m.key === k)).filter(Boolean);
    if (!l.length) return { empty: t('pk.favEmpty'), star: true };
    groups = [[t('pk.fav'), l]];
  } else if (tab === 'self') {
    const conns = selfProviders().map(([pid, p]) => {
      const rows = models.filter((m) => m.provider_id === pid);
      const e = state.models.get(pid);
      // The connection name usually carries the host already (「Ollama · 192.168.1.20」).
      const name = providerLabel(pid);
      const host = hostOf(p);
      const showHost = host && !name.includes(host.replace(/:\d+$/, ''));
      const note = rows.length ? null : e?.loading ? { text: t('picker.loading') } : e?.error ? { text: e.error, error: true } : { text: t('pk.connEmpty') };
      return { pid, name, host: showHost ? host : '', rows, note };
    });
    return { conns };
  } else if (tab === 'recent') {
    const l = recentKeys().map((k) => models.find((m) => m.key === k)).filter(Boolean);
    if (!l.length) return { empty: t('pk.recentEmpty') };
    groups = [[t('picker.recent'), l]];
  } else {
    const fam = models.filter((m) => m.family === tab);
    const usable = fam.filter(agentReady);
    const rest = fam.filter((m) => !agentReady(m));
    groups = [[FAMILY_NAME[tab] || tab, showOther ? usable.concat(rest) : usable]];
    if (rest.length) more = { label: showOther ? t('pk.hideOther') : t('pk.showOther', { n: rest.length }), open: showOther };
  }
  return { groups, more, loading: !more && st.loading, errors: more ? [] : st.errors };
}

const errorText = (pid, e) => t('picker.failed', { p: providerLabel(pid), e: e.slice(0, 120) });

function listHtml(models, fams) {
  const cur = current();
  const favs = favKeys();
  const d = listData(models, fams);
  if (d.empty) return html`<div class="pr-picker-empty">${d.star ? html`${icon('star', 14)}<span>${d.empty}</span>` : d.empty}</div>`;
  if (d.conns) {
    return html`
      ${d.conns.map((c) => html`<div class="pr-mgroup-label is-conn" data-pid="${c.pid}"><span>${c.name}</span>${c.host ? html`<span class="pr-mgroup-host">${c.host}</span>` : ''}</div>${c.rows.length ? c.rows.map((m) => rowHtml(m, cur, favs)) : html`<div class="pr-picker-empty is-inline">${c.note.error ? html`${icon('alert-triangle', 12)}<span>${c.note.text}</span>` : c.note.text}</div>`}`)}`;
  }
  const rows = d.groups.map(([label, l]) => html`<div class="pr-mgroup-label">${label}</div>${l.map((m) => rowHtml(m, cur, favs))}`);
  if (d.more) {
    return html`
      ${rows}
      <button type="button" class="pr-fk-more" data-more="1">${icon(d.more.open ? 'chevron-up' : 'chevron-down', 12)}<span>${d.more.label}</span></button>`;
  }
  return html`
    ${rows}
    ${d.loading ? html`<div class="pr-period-err is-muted"><span class="pr-spin is-sm"></span>${t('picker.loading')}</div>` : ''}
    ${d.errors.map(([pid, e]) => html`<div class="pr-period-err" title="${e}">${icon('alert-triangle', 12)}<span>${errorText(pid, e)}</span></div>`)}`;
}

const price = (v) => (v == null ? '—' : `$${+v.toFixed(v < 1 ? 3 : 2)}`);

/** The numbers the sheet compares: where each sits on its own (log) scale. */
const METERS = [
  ['picker.ctx', (m) => m.context_window, 8e3, 2.1e6, (m) => (m.context_window ? ctxText(m) : '—'), true],
  ['picker.maxOut', (m) => m.max_output_tokens, 4e3, 1.1e6, (m) => (m.max_output_tokens ? fmtTokens(m.max_output_tokens) : '—'), true],
  ['pk.inPrice', (m) => m.input_price_per_mtok, 0.05, 15, (m) => price(m.input_price_per_mtok), false],
  ['pk.outPrice', (m) => m.output_price_per_mtok, 0.2, 75, (m) => price(m.output_price_per_mtok), false],
];

function sheetHtml(m, curM) {
  if (!m) return html`<div class="pr-fk-sheet is-empty">${t('picker.hoverHint')}</div>`;
  const isCur = curM && curM.key === m.key;
  const meter = ([key, of, a, b, text, higherIsBetter], i) => {
    const v = of(m);
    const cv = curM && of(curM);
    const r = !isCur && v && cv ? v / cv : null;
    const good = r != null && (higherIsBetter ? r >= 1 : r <= 1);
    return html`
      <div class="pr-fk-m ${['is-ctx', 'is-out', 'is-cost', 'is-cost'][i]}">
        <div class="pr-fk-mh"><span>${t(key)}</span><b>${text(m)}${r != null && Math.abs(r - 1) > 0.005 ? html`<i data-good="${good}">×${r >= 10 ? r.toFixed(0) : r.toFixed(2)}</i>` : ''}</b></div>
        <div class="pr-fk-tr"><span class="pr-fk-fill" data-keep-style style="width:${(lg(v, a, b) * 100).toFixed(1)}%"></span>${!isCur && cv ? html`<span class="pr-fk-tick" style="left:${(lg(cv, a, b) * 100).toFixed(1)}%"></span>` : ''}</div>
      </div>`;
  };
  return html`
    <div class="pr-fk-sheet">
      <div class="pr-fk-title">${modelLogo(m.provider_id, m.id, 20)}<span>${m.name || m.id}</span></div>
      <div class="pr-fk-id pr-mono">${m.conn || providerLabel(m.provider_id)} / ${m.id}</div>
      <div class="pr-fk-desc">${describe(m)}</div>
      <div class="pr-fk-caps">
        ${m.supports_reasoning ? html`<span data-cap="reason">${icon('sparkle', 11)}${t('picker.reasoning')}</span>` : ''}
        ${m.supports_tools ? html`<span data-cap="tools">${icon('hammer', 11)}${t('picker.tools')}</span>` : ''}
        ${m.supports_images ? html`<span data-cap="vision">${icon('palette', 11)}${t('pk.vision')}</span>` : ''}
        ${m.input_price_per_mtok === 0 && m.output_price_per_mtok === 0 ? html`<span data-cap="free">${t('picker.free')}</span>` : ''}
        ${m.loaded ? html`<span data-cap="loaded">${t('pk.loaded')}</span>` : ''}
        ${m.verified === false ? html`<span data-cap="unverified">${t('pv.unverified')}</span>` : ''}
      </div>
      ${METERS.map(meter)}
      <div class="pr-fk-legend">${isCur ? html`${icon('check', 11)}<span>${t('pk.inUse')}</span>` : html`<i></i><span>${t('pk.vsCurrent', { m: curM?.name || curM?.id || '—' })}</span>`}</div>
    </div>`;
}

/** The tab shown: kept, or the current model's. */
function settleTab(fams) {
  if (!tab || (!['fav', 'recent', 'self'].includes(tab) && !fams.includes(tab)) || (tab === 'self' && !selfProviders().length)) {
    const cur = current();
    const curFam = modelFamily(cur.model);
    tab = isSelfHosted(state.config?.providers?.[cur.provider]) ? 'self' : fams.includes(curFam) ? curFam : fams[0] || 'recent';
  }
}

function render() {
  if (hosted) return hosted();
  if (!pop) return;
  if (parted) {
    updatePart(parted, pickerProps(), pickerAct);
    return;
  }
  const models = allModels();
  const fams = families(models);
  settleTab(fams);
  morph($('.pr-fk-rail', pop), railHtml(fams, models));
  morph($('.pr-fk-list', pop), listHtml(models, fams));
  renderSheet(models);
  placeIndicator();
}

function renderSheet(models = allModels()) {
  if (!pop) return;
  const cur = current();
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

// ── The theme's full picker (the `modelPicker` part) ────────────────────────

let parted = null; // its element, inside `pop`

/** The full picker as data. */
function pickerProps() {
  const models = allModels();
  const fams = families(models);
  settleTab(fams);
  const cur = current();
  const favs = favKeys();
  const curM = models.find((m) => m.provider_id === cur.provider && m.id === cur.model);
  const logo = (m, size) => String(modelLogo(m?.provider_id, m?.id, size).s);
  const numbers = (m) => METERS.map(([, of, a, b, text]) => ({ value: of(m) ?? null, pos: lg(of(m), a, b), text: text(m) }));
  const row = (m) => ({
    key: m.key,
    name: m.name || m.id,
    id: m.id,
    icon: logo(m, 15),
    title: `${m.conn || m.provider_id} / ${m.id}`,
    conn: (m.dup || (m.self && tab !== 'self')) && m.conn ? m.conn : '',
    from: `${m.conn || providerLabel(m.provider_id)} / ${m.id}`,
    ctx: m.context_window ? (m.context_max && m.context_max > m.context_window ? ctxText(m).replace(' / ', '/') : fmtTokens(m.context_window)) : '',
    unverified: m.verified === false ? t('pv.unverifiedTip') : '',
    selected: m === curM,
    fav: favs.includes(m.key),
    desc: describe(m),
    caps: [
      m.supports_reasoning && { cap: 'thinking', label: t('picker.reasoning') },
      m.supports_tools && { cap: 'function_calling', label: t('picker.tools') },
      m.supports_images && { cap: 'vision', label: t('pk.vision') },
      m.input_price_per_mtok === 0 && m.output_price_per_mtok === 0 && { label: t('picker.free'), tone: 'success' },
      m.loaded && { label: t('pk.loaded'), tone: 'success' },
      m.verified === false && { label: t('pv.unverified'), tone: 'warning' },
    ].filter(Boolean),
    meters: numbers(m),
  });
  const d = listData(models, fams);
  const sections = d.conns
    ? d.conns.map((c) => ({ key: c.pid, label: c.name, sub: c.host, note: c.note, rows: c.rows.map(row) }))
    : (d.groups || []).map(([label, l]) => ({ key: label, label, sub: '', note: null, rows: l.map(row) }));
  const curFam = modelFamily(cur.model);
  const tabs = [
    { key: 'fav', label: t('pk.fav'), icon: icon('star', 15).s },
    { key: 'recent', label: t('picker.recent'), icon: icon('history', 15).s },
    ...(selfProviders().length ? [{ key: 'self', label: t('pk.self'), icon: String(picon('server', 16).s) }] : []),
    ...fams.map((f) => ({ key: f, label: FAMILY_NAME[f] || f, icon: logo(models.find((m) => m.family === f), 17), current: f === curFam, family: true })),
  ];
  const mode = reasoningMode(levelsFor(cur.provider, cur.model), modelInfoOf(cur.provider, cur.model));
  let effort = null;
  if (mode !== 'none') {
    const levels = levelsFor(cur.provider, cur.model);
    const lv = levels || GENERIC_LEVELS;
    const value = lv.includes(cur.effort || 'medium') ? cur.effort || 'medium' : lv[0];
    const toggle = lv.length === 2 && lv[0] === 'off' && value !== 'off';
    effort = mode === 'fixed'
      ? { fixed: true, label: t('effort.title'), valueText: t('effort.fixedOn'), desc: t('effort.d.fixedOn'), steps: [], value: '' }
      : { fixed: false, label: levels && !levels.includes('off') ? `${t('effort.title')} · ${t('effort.fixedOn')}` : t('effort.title'), steps: lv.map((e) => ({ value: e, label: effortLabel(e, lv) })), value, desc: t(toggle ? 'effort.d.toggleOn' : `effort.d.${value}`) };
  }
  return {
    tab,
    query,
    tabs,
    sections,
    empty: d.empty || '',
    more: d.more || null,
    loadingText: d.loading ? t('picker.loading') : '',
    errors: (d.errors || []).map(([pid, e]) => ({ key: pid, text: errorText(pid, e), full: e })),
    current: curM ? row(curM) : null,
    meterLabels: METERS.map(([key, , , , , higher]) => ({ label: t(key), higher })),
    effort,
    texts: { search: t('pk.search'), fav: t('pk.addFav'), unfav: t('pk.unfav'), inUse: t('pk.inUse'), hover: t('picker.hoverHint'), versus: t('pk.vsCurrent', { m: curM?.name || curM?.id || '—' }), clear: t('common.close') },
  };
}

const pickerAct = {
  tab(key) {
    tab = key;
    query = '';
    render();
  },
  query(q) {
    query = q;
    render();
  },
  star(key) {
    toggleFav(key);
    render();
  },
  other() {
    showOther = !showOther;
    render();
  },
  choose: (key) => chooseKey(key),
  effort: (e) => setEffort(e).then(render),
};

function openParted(initialQuery) {
  if (!hasPart('modelPicker')) return false;
  query = initialQuery;
  const el = drawPart('modelPicker', pickerProps(), pickerAct);
  if (!el) return false;
  parted = el;
  pop.appendChild(el);
  return true;
}

// ── Popover ─────────────────────────────────────────────────────────────────

export function togglePicker(anchorWrap) {
  if (pop || mini) return closePicker();
  // Nothing configured yet: the model chip reads 「選擇模型」 and opens the add palette.
  if (!hasProviders()) {
    openAddPalette();
    return;
  }
  openMini(anchorWrap);
}

// ── For a theme's box (the `composer` part) ─────────────────────────────────

/** Every model for a list of its own: favourites first, then by provider. */
export function modelChoices() {
  const cur = current();
  modelLabel(cur.provider, cur.model); // (asks for its provider's list, where its name is)
  const favs = favKeys();
  const models = allModels().filter((m) => agentReady(m) || (m.provider_id === cur.provider && m.id === cur.model));
  const item = (m, group, groupLabel) => ({
    id: m.key,
    label: m.name || m.id,
    group,
    groupLabel,
    icon: String(modelLogo(m.provider_id, m.id, 15).s),
    meta: m.context_window ? fmtTokens(m.context_window) : '',
    marks: [
      m.supports_reasoning && { kind: 'reasoning', label: t('picker.reasoning') },
      m.supports_tools && { kind: 'tools', label: t('picker.tools') },
      m.supports_images && { kind: 'vision', label: t('pk.vision') },
    ].filter(Boolean),
  });
  // The one in use and the recent ones first, as the compact menu has them; each model once.
  const recent = [...new Set([tileKey(cur.provider, cur.model), ...recentKeys()])].map((k) => models.find((m) => m.key === k)).filter(Boolean).slice(0, 5);
  const starred = models.filter((m) => favs.includes(m.key) && !recent.includes(m));
  const rest = models.filter((m) => !favs.includes(m.key) && !recent.includes(m));
  return {
    selected: tileKey(cur.provider, cur.model),
    items: [
      ...recent.map((m) => item(m, 'recent', t('picker.recent'))),
      ...starred.map((m) => item(m, 'fav', t('pk.fav'))),
      ...rest.map((m) => item(m, m.provider_id, m.conn || providerLabel(m.provider_id))),
    ],
    prompt: choiceLabel(cur.extra_prompt, cur.provider, cur.model).name,
    plan: isPlanProvider(cur.provider) ? { text: t('cg.usingPlanChip'), link: t('cg.manageUsage') } : null,
  };
}

/** The reasoning levels of the current model; null when it has none to choose. */
export function effortChoices() {
  const e = effortInfo();
  if (e.mode === 'none' || e.mode === 'fixed') return null;
  return { value: e.cur, label: t('effort.title'), options: e.levels.map((value) => ({ value, label: effortLabel(value, e.levels) })) };
}

export { chooseKey as chooseModel };
export const openUsagePage = () => miniAct.usage();

/** The full picker, without the compact menu first. */
export function openFullPicker(anchorWrap) {
  closePicker();
  if (!hasProviders()) return openAddPalette();
  openFull(anchorWrap);
}

// A box that shows the full picker itself: `host(anchorWrap)` gives its
// redraw, and it asks for the data with `hostedPicker()`.
let host = null;
let hosted = null;
export const setPickerHost = (fn) => (host = fn);
export const hostedPicker = () => (hosted ? pickerProps() : null);
export const hostedPickerAct = () => pickerAct;

// ── Compact menu ────────────────────────────────────────────────────────────

/** Models for the compact menu: [plan models, quick models]. */
function miniGroups() {
  const cur = current();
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
    <span class="pr-mini-check">${sel ? icon('check', 13) : ''}</span>
  </button>`;
}

function effortInfo() {
  const cur = current();
  const levels = levelsFor(cur.provider, cur.model);
  const mode = reasoningMode(levels, modelInfoOf(cur.provider, cur.model));
  const lv = levels || GENERIC_LEVELS;
  return { mode, levels: lv, value: mode === 'fixed' ? t('effort.fixedOn') : effortLabel(cur.effort || 'medium', lv), cur: cur.effort || 'medium' };
}

function miniHtml() {
  const { plan, quick, curKey } = miniGroups();
  const st = providerStatus();
  const eff = effortInfo();
  const cur = current();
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
    ${promptRowHtml(cur)}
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
  const cur = current();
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
  if (mini.floats) {
    mini.update();
    return;
  }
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
/** Prism's model chip; a theme's box has none of its own, so its model key. */
const triggerOf = (wrap) => wrap?.querySelector('[data-action="open-picker"]') || (wrap && partQuery(wrap, '[data-composer-model]')[0]);

function dockToTrigger(el, anchorWrap) {
  const trig = triggerOf(anchorWrap);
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

/** The compact menu as data, for a theme that draws it (the `modelMenu` part). */
function miniProps() {
  const { plan, quick, curKey } = miniGroups();
  const st = providerStatus();
  const eff = effortInfo();
  const cur = current();
  const chip = triggerOf(miniAnchor)?.getBoundingClientRect();
  const row = (m) => ({
    key: m.key,
    name: m.name || m.id,
    icon: String(modelLogo(m.provider_id, m.id, 15).s),
    caption: isPlanProvider(m.provider_id) ? '' : m.conn || providerLabel(m.provider_id),
    checked: m.key === curKey,
  });
  const ch = cur.extra_prompt || null;
  const own = modelPrompt(cur.provider, cur.model);
  const gone = ch?.type === 'preset' && !promptPresets().some((p) => p.id === ch.id);
  return {
    box: chip ? { x: chip.left, y: chip.top, width: chip.width, height: chip.height } : { x: 0, y: 0, width: 0, height: 0 },
    groups: [
      plan.length && { label: t('pk.planGroup'), rows: plan.map(row) },
      quick.length && { label: plan.length ? t('pk.otherModels') : t('picker.recent'), rows: quick.map(row) },
    ].filter(Boolean),
    empty: st.loading ? t('picker.loading') : t('picker.empty'),
    loading: st.loading,
    effort: eff.mode === 'none' ? null : {
      label: t('effort.title'),
      value: eff.value,
      fixed: eff.mode === 'fixed',
      levels: eff.levels.map((lv) => ({ value: lv, label: effortLabel(lv, eff.levels), desc: t(`effort.d.${lv}`), checked: lv === eff.cur })),
    },
    prompt: {
      label: t('pk.prompt'),
      value: choiceLabel(cur.extra_prompt, cur.provider, cur.model).name,
      items: [
        { value: 'model', label: t('pk.promptModel'), desc: gone ? t('pk.promptGone') : own ? firstLine(own) : t('pk.promptModelNone'), checked: !ch || gone },
        { value: 'off', label: t('pk.promptOff'), desc: t('pk.promptOffDesc'), checked: ch?.type === 'off' },
        ...promptPresets().map((p) => ({ value: `preset:${p.id}`, label: p.name, desc: firstLine(p.text) || '—', checked: ch?.type === 'preset' && ch.id === p.id })),
      ],
      manage: t('pk.promptManage'),
    },
    moreText: t('pk.more'),
    plan: isPlanProvider(cur.provider) ? { icon: String(modelLogo(cur.provider, 'gpt', 14).s), text: t('cg.usingPlanChip'), link: t('cg.manageUsage') } : null,
  };
}

const miniAct = {
  choose: (key) => chooseKey(key),
  effort(level) {
    setEffort(level).then(renderMini);
  },
  prompt(v) {
    setExtraPrompt(v === 'model' ? null : v === 'off' ? { type: 'off' } : { type: 'preset', id: v.slice('preset:'.length) });
    renderMini();
  },
  manage() {
    closePicker();
    emit('open-settings', 'general');
  },
  more: (q = '') => showFull(q),
  usage() {
    // A link in the page, so it is opened as every link here is.
    const a = document.createElement('a');
    a.href = USAGE_URL;
    document.getElementById('stage').append(a);
    a.click();
    a.remove();
  },
  close: () => closePicker(),
};

/** The compact menu is the theme's: it is outside the composer and closes itself. */
export const pickerFloats = () => !!mini?.floats || !!hosted;

function openMini(anchorWrap) {
  miniAnchor = anchorWrap;
  const theirs = floating('modelMenu', miniProps, miniAct);
  if (theirs) {
    mini = theirs;
    mini.floats = true;
    for (const pid of Object.keys(state.config?.providers || {})) loadModels(pid).then(() => renderMini());
    emit('picker-toggle', true);
    return;
  }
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
      if (b.dataset.level) setEffort(b.dataset.level);
      else if (b.dataset.prompt === 'manage') {
        closePicker();
        emit('open-settings', 'general');
        return;
      } else {
        const v = b.dataset.prompt;
        setExtraPrompt(v === 'model' ? null : v === 'off' ? { type: 'off' } : { type: 'preset', id: v.slice('preset:'.length) });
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
  rememberRecent(key);
  const m = allModels().find((x) => x.key === key);
  let info = m && m.context_window ? m : null;
  if (!info) info = await transport.call('model_info', { provider_id: pid, model: mid }).catch(() => null);
  try {
    await setModel(pid, mid, info);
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
  if (mini?.floats) mini.close();
  else if (mini) mini.remove();
  mini = null;
}

// ── Full picker ─────────────────────────────────────────────────────────────

function openFull(anchorWrap, initialQuery = '') {
  query = '';
  hoverKey = null;
  tab = null;
  showOther = false;
  const redraw = host?.(anchorWrap);
  if (redraw) {
    hosted = redraw;
    query = initialQuery;
    for (const pid of Object.keys(state.config?.providers || {})) loadModels(pid).then(() => render());
    redraw();
    emit('picker-toggle', true);
    return;
  }
  pop = document.createElement('div');
  pop.className = 'ag-v2-popover ag-v2-popover-docked is-left pr-picker pr-fk';
  pop.dataset.testid = 'model-selector-panel';
  const cur = current();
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
  if (openParted(initialQuery)) {
    pop.querySelector('.pr-picker-inner').remove();
    dockToTrigger(pop, anchorWrap);
    for (const pid of Object.keys(state.config?.providers || {})) loadModels(pid).then(() => render());
    emit('picker-toggle', true);
    return;
  }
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
    if (e.target.closest('[data-more]')) {
      showOther = !showOther;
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
    rememberRecent(key);
    const m = allModels().find((x) => x.key === key);
    let info = m && m.context_window ? m : null;
    if (!info) info = await transport.call('model_info', { provider_id: pid, model: mid }).catch(() => null);
    try {
      await setModel(pid, mid, info);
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
    const lv = levelsFor(current().provider, current().model) || GENERIC_LEVELS;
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
      get: () => current().effort || 'medium',
      set: (e) => {
        setEffort(e);
        const v = $('.pr-effort-value', pop);
        if (v) v.textContent = effortLabel(e, curLevels || GENERIC_LEVELS);
        describeEffort(e);
      },
      brand: () => modelBrand(current().provider, current().model),
      name: () => current().model || '',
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

// Another theme: what is open was the old one's.
on('parts', () => closePicker());

export function closePicker() {
  if (mini?.floats) {
    const m = mini;
    mini = null;
    m.close();
    // Keys were in the menu: back to the chip.
    if (document.activeElement === document.body || document.activeElement?.shadowRoot) miniAnchor?.querySelector('[data-action="open-picker"]')?.focus({ preventScroll: true });
    emit('picker-toggle', false);
  }
  if (mini) {
    closeSub();
    const el = mini;
    mini = null;
    el.classList.add('is-closing');
    setTimeout(() => el.remove(), 140);
    emit('picker-toggle', false);
  }
  if (hosted) {
    const redraw = hosted;
    hosted = null;
    redraw();
    emit('picker-toggle', false);
  }
  if (!pop) return;
  try {
    slider?.unmount();
  } catch {}
  slider = null;
  const el = pop;
  pop = null;
  const was = parted;
  parted = null;
  el.classList.add('is-closing');
  setTimeout(() => {
    dropPart(was);
    el.remove();
  }, 160);
  emit('picker-toggle', false);
}

export function isPickerOpen() {
  return !!pop || !!mini || !!hosted;
}
