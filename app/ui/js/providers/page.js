// Settings › Provider: two columns (Zed / Cherry Studio style).
//   left   search · 雲端 / 自架 groups · logo, calm status dot, model count,
//          self-hosted rows carry their host · 「+ 新增 Provider ⌘K」
//   right  header (name, status, count, latency, 重新整理 / 完整測試),
//          connection (key for cloud; location · host · port for self-hosted,
//          with the resolved URL underneath), models (search, enable,
//          context 實際／上限, capability icons, sync with a preview) and a
//          collapsed 進階 section (name, headers, overrides, env var, delete).
// Status is refreshed when the page opens and on user action — never on a timer.

import { state, emit, on } from '../state.js';
import { transport } from '../transport.js';
import { html, $, debounce } from '../util.js';
import { icon, modelLogo, splitModelId, vendorName, shortModelName } from '../icons.js';
import { t } from '../i18n.js';
import { confirmDialog } from '../dialogs.js';
import {
  providersMap, presetFor, isSelfHosted, enabledOf, hostOf, hostPort, statusOf, dotHtml, logoHtml, picon, capsHtml,
  ctxText, ctxLow, loadModels, dropModels, refreshChangedModels, keyChanged, verifyResults, parseErr, describeError, errorBoxHtml, errorLine,
  warningsHtml, codeify, loadPresets, enableSuggested, reloadConfig, defaultRef, serverName, urlErrHtml,
} from './core.js';
import { openAddPalette } from './palette.js';
import { SUB_CHATGPT, initChatgpt, loadChatgpt, onChatgptAction, subscriptionRowsHtml, chatgptDetailHtml, planProviderId } from './chatgpt.js';

const isSub = (id) => id === SUB_CHATGPT;
const isPlan = (p) => p?.auth === 'chatgpt';

const FORMATS = ['openai_compat', 'anthropic', 'gemini', 'openai_responses'];
const MODEL_CAP = 80;

let sel = null;
let q = '';
let mq = '';
let showAll = false;
let adv = false;
let sync = null; // { pid, res, picks:Set, busy }
let rerender = () => {};
const drafts = {}; // pid → { loc, host, port, url, resolved, resolveErr }
const busy = {};
const keyState = {}; // pid → { busy, error, ok }
// `pid\nid` of models seen enabled this visit: past the cap they stay listed
// when unticked instead of vanishing under the cursor.
const keptRows = new Set();
// Opening the page fetches a list again once it is this old.
const MODELS_STALE_MS = 5 * 60_000;

export function initProvidersPage(onRender) {
  rerender = onRender;
  initChatgpt(() => rerender());
  on('chatgpt', () => rerender());
  on('presets', () => rerender());
  on('provider-added-select', (id) => {
    sel = id;
    rerender();
  });
}

/** Called when the Provider tab is shown: one status pass, no polling. */
export function onProvidersOpen() {
  loadPresets();
  loadChatgpt();
  const ids = Object.keys(providersMap());
  if (!sel || (!providersMap()[sel] && !isSub(sel)) || isPlan(providersMap()[sel])) sel = ids.find((id) => !isPlan(providersMap()[id])) || SUB_CHATGPT;
  keptRows.clear();
  for (const pid of ids) {
    const entry = state.models.get(pid);
    loadModels(pid, !!entry && !entry.loading && Date.now() - entry.at > MODELS_STALE_MS);
  }
  if (sel && !isSub(sel)) verify(sel, 'quick', { quiet: true });
}

export function selectProvider(pid) {
  sel = pid;
}

// ── Actions ─────────────────────────────────────────────────────────────────

async function upsert(pid, provider, { apiKey, quiet = true } = {}) {
  try {
    const args = { id: pid, provider };
    if (apiKey !== undefined) args.api_key = apiKey;
    const res = await transport.call('upsert_provider', args);
    if (apiKey !== undefined) keyChanged(pid);
    await reloadConfig();
    refreshChangedModels();
    if (res?.warnings?.length) emit('toast', { level: 'info', text: res.warnings.map((w) => w.message).join(' ') });
    else if (!quiet) emit('toast', { level: 'success', text: t('settings.saved') });
    return res;
  } catch (e) {
    emit('toast', { level: 'error', text: errorLine(parseErr(e), { provider: pid }) });
    return null;
  }
}

async function verify(pid, level = 'quick', { quiet = false } = {}) {
  const prev = verifyResults.get(pid);
  if (prev?.checking) return prev;
  verifyResults.set(pid, { ...(prev || {}), checking: true });
  rerender();
  let r;
  try {
    r = await transport.call('verify_provider', { provider_id: pid, level });
  } catch (e) {
    r = { ok: false, error: parseErr(e) };
  }
  const out = { ...r, checking: false, at: Date.now(), level };
  if (level === 'quick' && prev?.chat && r.ok) Object.assign(out, { chat: prev.chat, tools: prev.tools, badges: prev.badges });
  verifyResults.set(pid, out);
  if (r.ok && !quiet) {
    const entry = state.models.get(pid);
    if (!entry || entry.error) loadModels(pid, true);
  }
  rerender();
  return out;
}

async function refresh(pid) {
  await Promise.all([verify(pid, 'quick'), loadModels(pid, true)]);
}

/** Paste a key → store → quick verify → enable a starter set on success. */
async function saveKey(pid, key) {
  const ks = (keyState[pid] = { busy: true });
  rerender();
  const res = await upsert(pid, {}, { apiKey: key });
  if (!res) {
    ks.busy = false;
    return rerender();
  }
  const v = await verify(pid, 'quick');
  ks.busy = false;
  ks.ok = !!v.ok;
  if (v.ok) {
    await enableSuggested(pid).catch(() => {});
    await reloadConfig();
    loadModels(pid, true);
    emit('toast', { level: 'success', text: t('pv.keyVerified', { n: v.model_count ?? 0 }) });
  }
  rerender();
}

async function setLocation(pid, loc) {
  const p = providersMap()[pid];
  const d = draftOf(pid);
  if (loc === p.location && !d.loc) return;
  if (loc === 'lan') {
    d.loc = 'lan';
    d.host = p.location === 'lan' ? hostPort(p).host : '';
    d.port = String(presetFor(p)?.default_port || hostPort(p).port || '');
    d.resolved = null;
    rerender();
    requestAnimationFrame(() => $('[data-pv-f="host"]')?.focus());
    return;
  }
  delete drafts[pid];
  const res = await upsert(pid, { location: loc });
  if (res) verify(pid, 'quick');
}

function hostArgOf(d) {
  const h = (d.host || '').trim();
  if (!h) return '';
  if (/^[a-z]+:\/\//i.test(h) || /\/|^[^:]+:\d+$/.test(h)) return h;
  return d.port ? `${h}:${d.port}` : h;
}

async function applyHost(pid) {
  const d = drafts[pid];
  if (!d) return;
  const p = providersMap()[pid];
  const loc = d.loc || p.location || 'local';
  const host = hostArgOf(d);
  if (!host) return;
  if (host === hostOf(p) && loc === p.location) {
    delete drafts[pid];
    return rerender();
  }
  const res = await upsert(pid, { location: loc, host });
  if (res) {
    delete drafts[pid];
    verify(pid, 'quick');
  }
}

function draftOf(pid) {
  if (!drafts[pid]) {
    const p = providersMap()[pid];
    const hp = hostPort(p, presetFor(p));
    drafts[pid] = { host: hp.host, port: hp.port };
  }
  return drafts[pid];
}

const resolveDraft = debounce(async (pid) => {
  const d = drafts[pid];
  const p = providersMap()[pid];
  if (!d || !p) return;
  let args;
  if (isSelfHosted(p)) {
    const h = hostArgOf(d);
    if (!h) {
      d.resolved = null;
      return rerender();
    }
    args = { url: h, server: p.server, location: d.loc || p.location };
  } else args = { url: d.url ?? p.base_url, kind: d.kind || p.kind };
  try {
    d.resolved = await transport.call('resolve_url', args);
    d.resolveErr = null;
  } catch (e) {
    d.resolved = null;
    d.resolveErr = parseErr(e);
  }
  rerender();
}, 200);

/** Resolved URL of the stored settings (cached per base_url). */
const storedResolved = new Map();
function resolvedFor(pid, p) {
  const key = `${p.kind}|${p.server || ''}|${p.location || ''}|${p.base_url}`;
  const hit = storedResolved.get(key);
  if (hit) return hit === 'pending' ? null : hit;
  storedResolved.set(key, 'pending');
  const args = p.server ? { url: p.base_url, server: p.server, location: p.location } : { url: p.base_url, kind: p.kind, preset: p.preset, variant: p.variant };
  transport.call('resolve_url', args).then((r) => {
    storedResolved.set(key, r);
    rerender();
  }).catch(() => storedResolved.delete(key));
  return null;
}

async function toggleModel(pid, id) {
  const p = providersMap()[pid];
  const cur = enabledOf(p);
  const next = cur.includes(id) ? cur.filter((m) => m !== id) : [...cur, id];
  // Optimistic: flip locally so the row reacts immediately.
  p.enabled_models = next;
  p.models = next;
  rerender();
  await upsert(pid, { enabled_models: next });
  const d = defaultRef();
  if ((!d || !providersMap()[d.provider]) && next[0]) await transport.call('set_default_model', { provider: pid, model: next[0] }).catch(() => {});
}

async function startSync(pid) {
  sync = { pid, busy: true };
  rerender();
  try {
    const res = await transport.call('sync_models', { provider_id: pid });
    const added = res.added || [];
    const picks = new Set(added.length <= 8 ? added.map((m) => m.id) : (res.suggested || []).filter((id) => added.some((m) => m.id === id)));
    sync = { pid, res, picks, busy: false };
  } catch (e) {
    sync = { pid, error: parseErr(e), busy: false };
  }
  rerender();
}

async function applySync() {
  if (!sync?.res) return;
  const { pid, res, picks } = sync;
  const p = providersMap()[pid];
  const removed = new Set(res.removed || []);
  const next = enabledOf(p).filter((m) => !removed.has(m));
  for (const id of picks) if (!next.includes(id)) next.push(id);
  sync = null;
  await upsert(pid, { enabled_models: next }, { quiet: false });
  loadModels(pid, true);
}

async function deleteProvider(pid) {
  const p = providersMap()[pid];
  const ok = await confirmDialog({ title: t('pv.delete'), body: t('pv.deleteConfirm', { name: p?.name || pid }), confirm: t('pv.delete'), danger: true });
  if (!ok) return;
  try {
    const res = await transport.call('delete_provider', { provider_id: pid });
    dropModels(pid);
    delete drafts[pid];
    sel = null;
    await reloadConfig();
    const extra = (res?.cleared || []).filter((c) => c !== 'config').map((c) => t(`pv.cleared.${c}`));
    emit('toast', { level: 'success', text: extra.length ? t('pv.deletedWith', { name: p?.name || pid, list: extra.join('、') }) : t('pv.deleted', { name: p?.name || pid }) });
    sel = Object.keys(providersMap())[0] || null;
    rerender();
  } catch (e) {
    emit('toast', { level: 'error', text: errorLine(parseErr(e), { provider: pid }) });
  }
}

function parseHeaders(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) {
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (k) out[k] = v;
    }
  }
  return out;
}

async function setOverride(pid, model, patch) {
  const p = providersMap()[pid];
  const all = structuredClone(p.model_overrides || {});
  const o = { ...(all[model] || {}), ...patch };
  for (const k of Object.keys(o)) if (o[k] === null || o[k] === '' || Number.isNaN(o[k])) delete o[k];
  if (Object.keys(o).length) all[model] = o;
  else delete all[model];
  await upsert(pid, { model_overrides: Object.keys(all).length ? all : null });
}

// ── Events (delegated from the settings root) ──────────────────────────────

export async function onProvidersClick(e) {
  const a = e.target.closest('[data-pv]');
  if (!a) return false;
  const pid = a.dataset.pid || sel;
  if (a.dataset.pv.startsWith('cg-')) return onChatgptAction(a.dataset.pv);
  switch (a.dataset.pv) {
    case 'select':
      if (isSub(pid)) {
        sel = pid;
        mq = '';
        showAll = false;
        sync = null;
        rerender();
        if (pid === SUB_CHATGPT) {
          loadChatgpt();
          const plan = planProviderId();
          if (plan) loadModels(plan);
        }
        break;
      }
      if (sel !== pid) {
        sel = pid;
        mq = '';
        showAll = false;
        sync = null;
        rerender();
        // Switching only shows what the page-open sync already fetched (a
        // provider that was never loaded still fetches once); the refresh
        // button is the way to sync again.
        loadModels(pid);
      }
      break;
    case 'add':
      openAddPalette({ onDone: (id) => { sel = id; rerender(); } });
      break;
    case 'refresh':
      refresh(pid);
      break;
    case 'full':
      verify(pid, 'full');
      break;
    case 'loc':
      setLocation(pid, a.dataset.loc);
      break;
    case 'toggle-model':
      toggleModel(pid, a.dataset.model);
      break;
    case 'show-all':
      showAll = true;
      rerender();
      break;
    case 'sync':
      startSync(pid);
      break;
    case 'sync-pick': {
      const id = a.dataset.model;
      if (sync?.picks) sync.picks.has(id) ? sync.picks.delete(id) : sync.picks.add(id);
      rerender();
      break;
    }
    case 'sync-apply':
      applySync();
      break;
    case 'sync-cancel':
      sync = null;
      rerender();
      break;
    case 'adv':
      adv = !adv;
      rerender();
      break;
    case 'delete':
      deleteProvider(pid);
      break;
    case 'save-key': {
      const input = $(`[data-pv-f="key"]`, a.closest('.pv-field-ctrl'));
      if (input?.value.trim()) saveKey(pid, input.value.trim());
      break;
    }
    case 'remove-key':
      await upsert(pid, {}, { apiKey: '', quiet: false });
      break;
    case 'ov-cap': {
      const cur = providersMap()[pid]?.model_overrides?.[a.dataset.model]?.[a.dataset.cap];
      const nextVal = cur === undefined ? true : cur === true ? false : null;
      setOverride(pid, a.dataset.model, { [a.dataset.cap]: nextVal });
      break;
    }
    case 'apply-host':
      applyHost(pid);
      break;
    default:
      return false;
  }
  return true;
}

export function onProvidersInput(e) {
  const el = e.target;
  if (el.matches('[data-pv-q]')) {
    q = el.value;
    rerender();
    return true;
  }
  if (el.matches('[data-pv-mq]')) {
    mq = el.value;
    rerender();
    return true;
  }
  const f = el.dataset.pvF;
  if (!f || !sel) return false;
  if (f === 'host' || f === 'port') {
    const d = draftOf(sel);
    d[f] = el.value;
    resolveDraft(sel);
    return true;
  }
  if (f === 'url') {
    draftOf(sel).url = el.value;
    resolveDraft(sel);
    return true;
  }
  if (f === 'key' && e.type === 'input' && e.inputType === 'insertFromPaste' && el.value.trim().length > 8) {
    // Pasting a key verifies it right away.
    saveKey(sel, el.value.trim());
    return true;
  }
  return f === 'key';
}

/** change / blur commits (fields that save on leave). */
export async function onProvidersChange(e) {
  const el = e.target;
  const f = el.dataset.pvF;
  if (!f || !sel) return false;
  const p = providersMap()[sel];
  const v = el.value.trim();
  switch (f) {
    case 'host':
    case 'port':
      applyHost(sel);
      break;
    case 'url':
      if (v && v !== p.base_url) {
        const res = await upsert(sel, { base_url: v });
        if (res) {
          delete drafts[sel];
          verify(sel, 'quick');
        }
      }
      break;
    case 'format':
      if (v !== p.kind) {
        await upsert(sel, { kind: v });
        verify(sel, 'quick');
      }
      break;
    case 'variant':
      if (v !== p.variant) {
        await upsert(sel, { variant: v });
        verify(sel, 'quick');
      }
      break;
    case 'name':
      if (v !== (p.name || '')) await upsert(sel, { name: v || null }, { quiet: false });
      break;
    case 'env':
      if (v !== (p.api_key_env || '')) await upsert(sel, { api_key_env: v || null }, { quiet: false });
      break;
    case 'headers': {
      const h = parseHeaders(el.value);
      await upsert(sel, { headers: Object.keys(h).length ? h : null }, { quiet: false });
      break;
    }
    case 'ov-ctx': {
      const n = v ? Math.round(Number(v.replace(/k$/i, '')) * (/k$/i.test(v) ? 1024 : 1)) : null;
      await setOverride(sel, el.dataset.model, { context: n });
      break;
    }
    case 'key':
      if (v && e.type === 'change') saveKey(sel, v);
      break;
    default:
      return false;
  }
  return true;
}

export function onProvidersKey(e) {
  const el = e.target;
  if (e.key !== 'Enter' || e.isComposing || !el.dataset?.pvF) return false;
  if (el.tagName === 'TEXTAREA') return false;
  e.preventDefault();
  el.blur();
  return true;
}

// ── Templates ───────────────────────────────────────────────────────────────

function rowHtml(pid, p) {
  const s = statusOf(pid);
  const self = isSelfHosted(p);
  const right = s.tone === 'ok' ? html`${dotHtml('ok')}<span class="pv-count pr-mono">${s.count ?? ''}</span>` : s.tone === 'busy' ? html`<span class="pr-spin is-sm"></span>` : s.tone === 'idle' ? dotHtml('idle') : html`${dotHtml(s.tone)}<span class="pv-row-st" data-tone="${s.tone}">${s.label}</span>`;
  return html`<button type="button" class="pv-row" data-pv="select" data-pid="${pid}" data-key="${pid}" aria-current="${pid === sel ? 'true' : 'false'}">
    ${logoHtml(p, 16)}
    <span class="pv-row-name"><span>${p.name || pid}</span>${self ? html`<small class="pr-mono">${hostOf(p)}</small>` : ''}</span>
    <span class="pv-row-right">${right}</span>
  </button>`;
}

function listHtml() {
  const all = Object.entries(providersMap());
  const ql = q.trim().toLowerCase();
  const hit = ([pid, p]) => !ql || `${pid} ${p.name || ''} ${p.base_url} ${p.server || ''}`.toLowerCase().includes(ql);
  const cloud = all.filter(([, p]) => !isSelfHosted(p) && !isPlan(p)).filter(hit);
  const self = all.filter(([, p]) => isSelfHosted(p)).filter(hit);
  return html`
    <aside class="pv-list" data-testid="provider-list">
      <div class="pv-list-head"><h2 class="pv-serif">Provider</h2><button type="button" class="pv-icon-btn" data-pv="add" title="${t('pv.add')} ⌘K" aria-label="${t('pv.add')}">${icon('plus', 14)}</button></div>
      <label class="pv-search">${icon('search', 13)}<input type="text" data-pv-q value="${q}" placeholder="${t('pv.search')}" spellcheck="false" autocomplete="off" /></label>
      <div class="pv-list-scroll ag-v2-scroll">
        ${!ql ? subscriptionRowsHtml(sel) : ''}
        ${cloud.length ? html`<div class="pv-group">${t('pv.g.cloud')}</div>${cloud.map(([pid, p]) => rowHtml(pid, p))}` : ''}
        ${self.length ? html`<div class="pv-group">${t('pv.g.self')}</div>${self.map(([pid, p]) => rowHtml(pid, p))}` : ''}
        ${!all.some(([, p]) => !isPlan(p)) ? (ql ? html`<div class="pv-list-empty">${t('pv.noMatch')}</div>` : '') : !cloud.length && !self.length ? html`<div class="pv-list-empty">${t('pv.noMatch')}</div>` : ''}
      </div>
      <button type="button" class="pv-add" data-pv="add">${icon('plus', 13)}<span>${t('pv.add')}</span><kbd>⌘K</kbd></button>
    </aside>`;
}

function ago(at) {
  if (!at) return '';
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 45) return t('pv.agoNow');
  const m = Math.round(s / 60);
  if (m < 60) return t('pv.agoMin', { n: m });
  return t('pv.agoHour', { n: Math.round(m / 60) });
}

function headHtml(pid, p) {
  const s = statusOf(pid);
  const v = verifyResults.get(pid);
  const entry = state.models.get(pid);
  const bits = [];
  if (s.tone === 'ok' && entry?.models) bits.push(t('pv.nModels', { n: entry.models.length }));
  if (v?.ok && v.latency_ms != null) bits.push(`${v.latency_ms} ms`);
  if (v?.at && !v.checking) bits.push(t('pv.checked', { ago: ago(v.at) }));
  const badges = v?.ok && v.level === 'full' || v?.chat
    ? html`<span class="pv-badges">${v.chat ? html`<span class="pv-badge" data-ok="${!!v.chat.ok}">${icon(v.chat.ok ? 'check' : 'x-close', 10)}${t('pv.badge.chat')}</span>` : ''}${v.tools != null ? html`<span class="pv-badge" data-ok="${!!v.tools}">${icon(v.tools ? 'check' : 'x-close', 10)}${t('pv.badge.tools')}</span>` : ''}${v.model ? html`<span class="pv-badge-model pr-mono">${v.model}</span>` : ''}</span>`
    : '';
  return html`<header class="pv-head">
    <span class="pv-head-logo">${logoHtml(p, 26)}</span>
    <div class="pv-head-copy">
      <h1 class="pv-serif" data-testid="provider-title">${p.name || pid}</h1>
      <div class="pv-headline"><span class="pv-status" data-tone="${s.tone}">${s.tone === 'busy' ? html`<span class="pr-spin is-sm"></span>` : dotHtml(s.tone)}${s.label}</span>${bits.map((b) => html`<span class="pv-sep">·</span><span>${b}</span>`)}${badges}</div>
    </div>
    <div class="pv-head-actions">
      <button type="button" class="pv-btn" data-pv="refresh" data-pid="${pid}" ${v?.checking ? 'disabled' : ''}>${icon('refresh', 13)}<span>${t('pv.refresh')}</span></button>
      <button type="button" class="pv-btn" data-pv="full" data-pid="${pid}" ${v?.checking ? 'disabled' : ''} title="${t('pv.fullTip')}">${t('pv.fullTest')}</button>
    </div>
  </header>`;
}

function fieldRow(label, ctrl, cls = '') {
  return html`<div class="pv-crow ${cls}"><div class="pv-clabel">${label}</div><div class="pv-cctrl">${ctrl}</div></div>`;
}

function keyCtrl(pid, p, keyUrl) {
  const c = state.config || {};
  const src = c.key_source?.[pid];
  const has = c.has_key?.[pid];
  const ks = keyState[pid] || {};
  if (src === 'env' && p.api_key_env) {
    return html`<div class="pv-keyenv">${picon('lock', 12)}<span>${codeify(t('pv.keyFromEnv', { env: p.api_key_env }))}</span></div>`;
  }
  // An env var is configured but empty here (e.g. the app was started from Finder).
  const envMissing = p.api_key_env && src !== 'env' ? html`<div class="pv-warn" data-code="env_missing">${icon('info', 12)}<span>${codeify(t('pv.envMissing', { env: p.api_key_env }))}</span></div>` : '';
  return html`<div class="pv-field-ctrl">
    <div class="pv-keyrow">
      <input class="pv-input pr-mono" type="password" data-pv-f="key" placeholder="${has ? t('pv.keySaved') : t('pv.keyPh')}" autocomplete="off" spellcheck="false" />
      <button type="button" class="pv-btn" data-pv="save-key" data-pid="${pid}" ${ks.busy ? 'disabled' : ''}>${ks.busy ? html`<span class="pr-spin is-sm"></span>` : ''}${t('pv.verifyKey')}</button>
    </div>
    <div class="pv-keymeta">
      ${has ? html`<span class="pv-muted">${picon('lock', 11)}${t(src === 'config' ? 'pv.keyInConfig' : 'pv.keyInKeyring')}</span><button type="button" class="pv-linkbtn" data-pv="remove-key" data-pid="${pid}">${t('pv.removeKey')}</button>` : ''}
      ${keyUrl ? html`<a class="pv-link" href="${keyUrl}">${t('pv.getKey')}${icon('external', 11)}</a>` : ''}
    </div>
    ${envMissing}
  </div>`;
}

function connectionHtml(pid, p) {
  const preset = presetFor(p);
  const self = isSelfHosted(p);
  const v = verifyResults.get(pid);
  const err = (v && !v.ok && v.error) || state.models.get(pid)?.errorInfo;
  const d = drafts[pid];
  if (self) {
    const locs = preset?.locations || ['local', 'lan'];
    const loc = d?.loc || p.location || 'local';
    const locLabel = (l) => (l === 'cloud' ? preset?.cloud?.name || t('pv.loc.cloud') : t(`pv.loc.${l}`));
    const hp = d || hostPort(p, preset);
    const resolved = d ? d.resolved : resolvedFor(pid, p);
    const hostCtrl = loc === 'cloud'
      ? html`<input class="pv-input pr-mono" value="${p.base_url}" readonly data-muted />`
      : html`<div class="pv-hostrow"><input class="pv-input pr-mono" data-pv-f="host" value="${hp.host}" placeholder="${t('pv.hostPh')}" ${loc === 'local' ? 'readonly' : ''} spellcheck="false" autocomplete="off" /><label class="pv-port">port<input class="pv-input pr-mono" data-pv-f="port" value="${hp.port}" inputmode="numeric" /></label>${d && hostArgOf(d) && (hostArgOf(d) !== hostOf(p) || loc !== p.location) ? html`<button type="button" class="pv-btn" data-pv="apply-host" data-pid="${pid}">${t('pv.apply')}</button>` : ''}</div>`;
    const needKey = loc === 'cloud' || state.config?.has_key?.[pid] || ['needs_key', 'auth_failed', 'missing_key'].includes(err?.code);
    const keyUrl = loc === 'cloud' ? preset?.cloud?.key_url : preset?.key_url;
    return html`<section class="pv-card">
      ${locs.length > 1 ? fieldRow(t('pv.location'), html`<div class="pv-seg" role="group">${locs.map((l) => html`<button type="button" data-pv="loc" data-loc="${l}" data-pid="${pid}" aria-pressed="${l === loc}">${locLabel(l)}</button>`)}</div>`) : ''}
      ${fieldRow(t('pv.host'), html`${hostCtrl}${d?.resolveErr ? urlErrHtml(d.resolveErr) : resolved ? html`<div class="pv-url pr-mono">→ ${resolved.chat_url}</div>${warningsHtml(resolved.warnings)}` : ''}${loc === 'lan' && !hp.host ? html`<div class="pv-help">${codeify(t(p.server === 'ollama' ? 'pal.hint.lan.ollama' : 'pal.hint.lan.generic', { name: serverName(p.server) }))}</div>` : ''}`)}
      ${fieldRow(t('pv.key'), needKey ? keyCtrl(pid, p, keyUrl) : html`<div class="pv-muted is-text">${t('pv.noKeyNeeded')}</div>`)}
    </section>`;
  }
  // Cloud / custom endpoint.
  const variants = preset?.variants || [];
  const resolved = d?.resolved || resolvedFor(pid, p);
  const keyUrl = variants.find((x) => x.id === p.variant)?.key_url || preset?.key_url;
  const vlabel = (x) => (t(`pv.variant.${x.id}`) === `pv.variant.${x.id}` ? x.label || x.id : t(`pv.variant.${x.id}`));
  // Custom endpoints (no preset, or a `custom-*` preset) choose the API format
  // and edit the base URL; presets set both.
  const custom = !preset || preset.custom;
  return html`<section class="pv-card">
    ${custom
      ? html`${fieldRow(t('pv.format'), html`<select class="pv-input pv-select" data-pv-f="format">${FORMATS.map((k) => html`<option value="${k}" ${k === p.kind ? 'selected' : ''}>${t(`pv.fmt.${k}`)}</option>`)}</select>`)}
          ${fieldRow(t('pv.baseUrl'), html`<input class="pv-input pr-mono" data-pv-f="url" value="${d?.url ?? p.base_url}" spellcheck="false" autocomplete="off" />${d?.resolveErr ? urlErrHtml(d.resolveErr) : resolved ? html`<div class="pv-url pr-mono">→ ${resolved.chat_url}</div>${warningsHtml(resolved.warnings)}` : ''}`)}`
      : html`${variants.length > 1 ? fieldRow(t('pv.variant'), html`<select class="pv-input pv-select" data-pv-f="variant">${variants.map((x) => html`<option value="${x.id}" ${x.id === p.variant ? 'selected' : ''}>${vlabel(x)}</option>`)}</select>`) : ''}
          ${fieldRow(t('pv.endpoint'), html`<div class="pv-url pr-mono is-plain">${resolved ? resolved.chat_url : p.base_url}</div>${resolved ? warningsHtml(resolved.warnings) : ''}`)}`}
    ${p.auth === 'none' ? '' : fieldRow(t('pv.key'), keyCtrl(pid, p, keyUrl))}
  </section>`;
}

function errorHtml(pid, p) {
  const v = verifyResults.get(pid);
  const entry = state.models.get(pid);
  const err = (v && !v.ok && !v.checking && v.error) || (!v?.ok && entry?.errorInfo);
  if (!err) return '';
  const preset = presetFor(p);
  return errorBoxHtml(err, { provider: pid, keyUrl: preset?.key_url, port: hostPort(p, preset).port }, { tone: ['connection_refused', 'timeout', 'network', 'dns_failed'].includes(err.code) ? 'off' : 'warn' });
}

/** The name cell: the id without its maker when the table groups by maker
 *  (the full id in the tooltip), and the catalog's name beside it. */
function nameCell(m, grouped) {
  const shown = grouped ? splitModelId(m.id).name : m.id;
  const pretty = m.name && m.name !== m.id ? shortModelName(m.id, m.name) : '';
  return html`<span class="pv-mname" title="${m.name && m.name !== m.id ? `${m.id}\n${m.name}` : m.id}"><span class="pr-mono">${shown}</span>${pretty && pretty !== shown ? html`<small>${pretty}</small>` : ''}${m.loaded ? html`<i class="pv-loaded" title="${t('pv.loadedTip')}"></i>` : ''}</span>`;
}

/** Rows under a header per maker when the ids name two or more of them
 *  (an aggregator's `deepseek/…`, `z-ai/…`): in order of first appearance. */
function groupedRows(list, rowHtml) {
  const vendors = new Map();
  for (const m of list) {
    const v = splitModelId(m.id).vendor;
    if (!vendors.has(v)) vendors.set(v, []);
    vendors.get(v).push(m);
  }
  if (vendors.size < 2 || vendors.has('')) return { grouped: false, html: list.map((m) => rowHtml(m, false)) };
  return {
    grouped: true,
    html: [...vendors].map(([v, ms]) => html`<div class="pv-mgroup" data-key="g-${v}">${modelLogo(null, ms[0].id, 13)}<span>${vendorName(v, ms.find((m) => m.name)?.name)}</span><em>${ms.length}</em></div>${ms.map((m) => rowHtml(m, true))}`),
  };
}

function modelRow(pid, p, m, enabled, grouped = false) {
  const self = isSelfHosted(p);
  const low = self && ctxLow(m);
  return html`<div class="pv-mrow" data-key="${m.id}" data-on="${enabled}">
    <button type="button" class="pv-check" role="checkbox" aria-checked="${enabled}" data-pv="toggle-model" data-pid="${pid}" data-model="${m.id}" aria-label="${m.id}">${enabled ? icon('check', 11) : ''}</button>
    ${nameCell(m, grouped)}
    <span class="pv-mctx pr-mono" data-low="${low}" title="${m.context_source ? t(`pv.ctxsrc.${m.context_source}`) : ''}">${ctxText(m)}</span>
    <span class="pv-mcaps">${capsHtml(m, { labels: true })}</span>
  </div>`;
}

function syncHtml(pid) {
  if (!sync || sync.pid !== pid) return '';
  if (sync.busy) return html`<div class="pv-sync"><span class="pr-spin is-sm"></span><span>${t('pv.syncing')}</span></div>`;
  if (sync.error) return html`<div class="pv-sync is-err">${errorBoxHtml(sync.error, { provider: pid })}<div class="pv-sync-actions"><button type="button" class="pv-btn" data-pv="sync-cancel">${t('common.close')}</button></div></div>`;
  const { added = [], removed = [], unchanged = [] } = sync.res;
  return html`<div class="pv-sync" data-testid="sync-preview">
    <div class="pv-sync-head"><span class="pv-serif">${t('pv.syncTitle')}</span><span class="pv-muted">${t('pv.syncSummary', { a: added.length, r: removed.length, u: unchanged.length })}</span></div>
    ${!added.length && !removed.length ? html`<div class="pv-muted is-text">${t('pv.syncNothing')}</div>` : ''}
    ${added.length ? html`<div class="pv-sync-sub">${t('pv.syncAdded')}</div><div class="pv-sync-list">${added.slice(0, 60).map((m) => html`<button type="button" class="pv-sync-item" data-pv="sync-pick" data-model="${m.id}" aria-pressed="${sync.picks.has(m.id)}"><span class="pv-check is-sm" aria-hidden="true">${sync.picks.has(m.id) ? icon('check', 10) : ''}</span><span class="pr-mono">+ ${m.id}</span><span class="pv-mctx pr-mono">${ctxText(m)}</span><span class="pv-mcaps">${capsHtml(m)}</span></button>`)}${added.length > 60 ? html`<div class="pv-muted is-text">${t('pv.syncMore', { n: added.length - 60 })}</div>` : ''}</div>` : ''}
    ${removed.length ? html`<div class="pv-sync-sub">${t('pv.syncRemoved')}</div><div class="pv-sync-list">${removed.map((id) => html`<div class="pv-sync-item is-removed"><span class="pr-mono">− ${id}</span></div>`)}</div>` : ''}
    <div class="pv-sync-actions"><button type="button" class="pv-btn" data-pv="sync-cancel">${t('common.cancel')}</button><button type="button" class="pv-btn is-ink" data-pv="sync-apply" ${added.length || removed.length ? '' : 'disabled'}>${t('pv.syncApply', { n: sync.picks.size, r: removed.length })}</button></div>
  </div>`;
}

function modelsHtml(pid, p) {
  const entry = state.models.get(pid);
  const enabled = enabledOf(p);
  const list = entry?.models || [];
  const known = new Map(list.map((m) => [m.id, m]));
  // The server's order, so ticking a model does not move it. Enabled models the
  // server does not list (or cannot be reached for) have no place in it: on top.
  const rows = [...enabled.filter((id) => !known.has(id)).map((id) => ({ id, missing: true })), ...list];
  const ql = mq.trim().toLowerCase();
  const shown = ql ? rows.filter((m) => `${m.id} ${m.name || ''}`.toLowerCase().includes(ql)) : rows;
  for (const id of enabled) keptRows.add(`${pid}\n${id}`);
  const capped = showAll || ql ? shown : shown.filter((m, i) => i < MODEL_CAP || keptRows.has(`${pid}\n${m.id}`));
  const lowModel = isSelfHosted(p) && rows.find((m) => enabled.includes(m.id) && ctxLow(m));
  return html`<section class="pv-card pv-models">
    <div class="pv-mhead">
      <span class="pv-ctitle">${t('pv.models')}</span>
      <span class="pv-muted">${entry?.loading && !list.length ? t('pv.loading') : t('pv.modelCount', { n: list.length, e: enabled.length })}</span>
      <span class="pv-flex"></span>
      <label class="pv-search is-sm">${icon('search', 12)}<input type="text" data-pv-mq value="${mq}" placeholder="${t('pv.search')}" spellcheck="false" autocomplete="off" /></label>
      <button type="button" class="pv-btn" data-pv="sync" data-pid="${pid}" ${sync?.busy ? 'disabled' : ''} title="${t('pv.syncTip')}">${t('pv.sync')}</button>
    </div>
    ${syncHtml(pid)}
    ${rows.length
      ? html`<div class="pv-mtable">
          <div class="pv-mrow is-head"><span></span><span>${t('pv.col.name')}</span><span>${isSelfHosted(p) ? t('pv.col.ctxSelf') : t('pv.col.ctx')}</span><span>${t('pv.col.caps')}</span></div>
          ${groupedRows(capped, (m, grouped) => (m.missing ? html`<div class="pv-mrow" data-key="${m.id}" data-on="true"><button type="button" class="pv-check" role="checkbox" aria-checked="true" data-pv="toggle-model" data-pid="${pid}" data-model="${m.id}">${icon('check', 11)}</button>${nameCell(m, grouped)}<span class="pv-mctx pr-mono">—</span><span class="pv-mcaps"><span class="pv-muted">${entry?.error ? '' : entry?.loading ? '' : t('pv.notOnServer')}</span></span></div>` : modelRow(pid, p, m, enabled.includes(m.id), grouped))).html}
          ${capped.length < shown.length ? html`<button type="button" class="pv-linkbtn pv-showall" data-pv="show-all">${t('pv.showAll', { n: shown.length })}</button>` : ''}
          ${ql && !shown.length ? html`<div class="pv-muted is-text">${t('picker.empty')}</div>` : ''}
        </div>`
      : html`<div class="pv-muted is-text">${entry?.loading ? html`<span class="pr-spin is-sm"></span> ${t('pv.loading')}` : entry?.error ? t('pv.modelsUnavailable') : t('pv.noModels')}</div>`}
    ${lowModel ? html`<div class="pv-note" data-tone="warn">${icon('info', 13)}<span>${codeify(t(p.server === 'ollama' ? (p.location === 'local' ? 'pv.ctxLowLocal' : 'pv.ctxLowLan') : 'pv.ctxLowGeneric', { m: lowModel.id, a: ctxText({ context_window: lowModel.context_window }), b: ctxText({ context_window: lowModel.context_max }) }))}</span></div>` : ''}
  </section>`;
}

function advancedHtml(pid, p) {
  const enabled = enabledOf(p);
  const ov = p.model_overrides || {};
  const headers = Object.entries(p.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
  const capBtn = (m, cap) => {
    const v = ov[m]?.[cap];
    const label = t(`pv.cap.${cap === 'vision' ? 'vision' : cap}`);
    return html`<button type="button" class="pv-tri" data-pv="ov-cap" data-pid="${pid}" data-model="${m}" data-cap="${cap}" data-state="${v === true ? 'on' : v === false ? 'off' : 'auto'}" title="${t('pv.ovCapTip')}">${label}<b>${v === true ? t('pv.ov.on') : v === false ? t('pv.ov.off') : t('pv.ov.auto')}</b></button>`;
  };
  const known = new Map((state.models.get(pid)?.models || []).map((m) => [m.id, m]));
  return html`<section class="pv-card pv-adv" data-open="${adv}">
    <button type="button" class="pv-adv-head" data-pv="adv" aria-expanded="${adv}">${icon(adv ? 'chevron-down' : 'chevron-right', 13)}<span class="pv-ctitle">${t('pv.advanced')}</span>${adv ? '' : html`<span class="pv-muted">${t('pv.advancedSub')}</span>`}</button>
    ${adv
      ? html`<div class="pv-adv-body">
          ${fieldRow(t('pv.name'), html`<input class="pv-input" data-pv-f="name" value="${p.name || ''}" placeholder="${presetFor(p)?.name || pid}" spellcheck="false" />`)}
          ${fieldRow(t('pv.headers'), html`<textarea class="pv-input pv-textarea pr-mono" data-pv-f="headers" rows="2" placeholder="X-Custom-Header: value" spellcheck="false">${headers}</textarea><div class="pv-help">${t('pv.headersHelp')}</div>`)}
          ${p.auth === 'none' && !p.location ? '' : fieldRow(t('pv.env'), html`<input class="pv-input pr-mono" data-pv-f="env" value="${p.api_key_env || ''}" placeholder="${presetFor(p)?.env || 'MY_API_KEY'}" spellcheck="false" /><div class="pv-help">${t('pv.envHelp')}</div>`)}
          ${fieldRow(t('pv.overrides'), enabled.length
            ? html`<div class="pv-ov">${enabled.map((m) => html`<div class="pv-ov-row" data-key="ov-${m}"><span class="pr-mono pv-ov-id">${m}</span><input class="pv-input pr-mono pv-ov-ctx" data-pv-f="ov-ctx" data-model="${m}" value="${ov[m]?.context ?? ''}" placeholder="${known.get(m)?.context_window ? ctxText({ context_window: known.get(m).context_window }) : 'context'}" title="${t('pv.ovCtxTip')}" />${capBtn(m, 'tools')}${capBtn(m, 'vision')}${capBtn(m, 'reasoning')}</div>`)}</div><div class="pv-help">${t('pv.overridesHelp')}</div>`
            : html`<div class="pv-muted is-text">${t('pv.overridesNone')}</div>`)}
          ${fieldRow('', html`<button type="button" class="pv-btn is-danger" data-pv="delete" data-pid="${pid}">${icon('trash', 13)}<span>${t('pv.delete')}</span></button><div class="pv-help">${t('pv.deleteHelp')}</div>`, 'is-danger')}
        </div>`
      : ''}
  </section>`;
}

function emptyHtml() {
  return html`<section class="pv-detail is-empty"><div class="pv-empty">
    <h2 class="pv-serif">${t('pv.emptyTitle')}</h2>
    <p class="pv-muted">${t('pv.emptySub')}</p>
    <button type="button" class="pv-btn is-ink" data-pv="add">${icon('plus', 13)}<span>${t('pv.add')}</span><kbd>⌘K</kbd></button>
  </div></section>`;
}

export function providersPageHtml() {
  const ps = providersMap();
  if (sel && !ps[sel] && !isSub(sel)) sel = null;
  if (sel && isPlan(ps[sel])) sel = SUB_CHATGPT;
  if (!sel) sel = Object.keys(ps).find((id) => !isPlan(ps[id])) || SUB_CHATGPT;
  const p = sel && ps[sel];
  const planId = planProviderId();
  return html`<div class="pv-page" data-pv-page data-testid="providers-page">
    ${listHtml()}
    ${sel === SUB_CHATGPT
      ? chatgptDetailHtml(planId && ps[planId] ? modelsHtml(planId, ps[planId]) : '')
      : p
      ? html`<section class="pv-detail ag-v2-scroll" data-key="detail-${sel}"><div class="pv-detail-inner">
          ${headHtml(sel, p)}
          ${connectionHtml(sel, p)}
          ${errorHtml(sel, p)}
          ${modelsHtml(sel, p)}
          ${advancedHtml(sel, p)}
        </div></section>`
      : emptyHtml()}
  </div>`;
}
