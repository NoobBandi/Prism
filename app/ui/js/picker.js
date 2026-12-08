// Model picker — "Facets" (three panes, like light split by a prism):
//   rail   ★ favourites · ⟲ recent · one tab per model family (with its logo);
//          a spectral indicator slides to the active tab
//   list   the family's models (search spans every model); ☆ to favourite
//   sheet  the hovered / focused model compared with the current one:
//          meters with a dashed tick for the current model and ×ratios
//          (green = better for you, rose = worse)
// The reasoning-effort slider sits underneath, unchanged.
// Keys: type to search · ↑↓ move · ←→ switch family · Enter choose · Esc close.
// Modified for the Prism desktop app (changed from the Obsidian Prism original): 2026-11-28 to 2026-12-05.

import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, morph, $, fmtTokens, modelBrand, lsGet, lsSet } from './util.js';
import { icon, modelLogo, modelFamily, FAMILY_NAME } from './icons.js';
import { t } from './i18n.js';
import { current, setModel, setEffort } from './session.js';
import { mountEffortSlider, effortLabel, reasoningMode } from './effort.js';
import { levelsFor, GENERIC_LEVELS, modelInfo as modelInfoOf } from './reasoning.js';
import { glideTo } from './motion.js';
import { loadModels as loadProviderModels, enabledOf, isSelfHosted, hostOf, providerLabel, hasProviders, picon, ctxText } from './providers/core.js';
import { openAddPalette } from './providers/palette.js';

let pop = null;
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
  return m?.name || modelId;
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

function listHtml(models, fams) {
  const cur = current();
  const favs = favKeys();
  const q = query.trim().toLowerCase();
  const st = providerStatus();
  if (st.none) return html`<div class="pr-picker-empty">${t('err.noProvider')}</div>`;
  let groups;
  if (q) {
    const words = q.split(/\s+/);
    const hits = models.filter((m) => words.every((w) => `${m.id} ${m.name || ''} ${m.provider_id} ${FAMILY_NAME[m.family] || ''}`.toLowerCase().includes(w)));
    groups = fams.map((f) => [FAMILY_NAME[f] || f, hits.filter((m) => m.family === f)]).filter(([, l]) => l.length);
    if (!groups.length) return html`<div class="pr-picker-empty">${t('picker.empty')}</div>`;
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
        ${m.supports_images ? html`<span data-cap="vision">${icon('palette', 11)}${t('pk.vision')}</span>` : ''}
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
  if (!tab || (!['fav', 'recent', 'self'].includes(tab) && !fams.includes(tab)) || (tab === 'self' && !selfProviders().length)) {
    const cur = current();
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

// ── Popover ─────────────────────────────────────────────────────────────────

export function togglePicker(anchorWrap) {
  if (pop) return closePicker();
  // Nothing configured yet: the model chip reads 「選擇模型」 and opens the add palette.
  if (!hasProviders()) {
    openAddPalette();
    return;
  }
  query = '';
  hoverKey = null;
  tab = null;
  showOther = false;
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
  const input = $('input', pop);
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
    pop?.querySelector('.pr-mrow[data-selected="true"]')?.scrollIntoView({ block: 'center' });
  });
  for (const pid of Object.keys(state.config?.providers || {})) loadModels(pid).then(() => render());
  emit('picker-toggle', true);
}

// A provider added, edited or deleted elsewhere (config_changed): the open
// picker follows without being reopened.
on('config', () => pop && render());
on('models', () => pop && render());

export function closePicker() {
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

export function isPickerOpen() {
  return !!pop;
}
