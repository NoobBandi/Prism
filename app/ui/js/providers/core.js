// Provider helpers shared by the settings page, the ⌘K add palette, the
// first-run card and the model picker: plain-language errors, warnings,
// presets, logos, capability icons and the per-provider status shown as a
// small dot. Nothing here polls: status is refreshed on open or on demand.

import { state, emit } from '../state.js';
import { transport } from '../transport.js';
import { html, raw, fmtTokens } from '../util.js';
import { icon } from '../icons.js';
import { LOGOS } from '../logos.js';
import { makerLogo } from '../maker-logos.js';
import { t } from '../i18n.js';

// ── Errors ──────────────────────────────────────────────────────────────────

/** Bridge rejection → ProviderErrorInfo. Commands marked E reject with a JSON
 *  string (Tauri: the string itself; dev server: Error(message)). */
export function parseErr(e) {
  if (e && typeof e === 'object' && typeof e.code === 'string' && !(e instanceof Error)) return e;
  const s = typeof e === 'string' ? e : e?.message ?? String(e);
  try {
    const v = JSON.parse(s);
    if (v && typeof v === 'object' && v.code) return v;
  } catch {}
  return { code: 'other', message: s };
}

/** `invalid_url` because a terminal command was pasted (`ollama run qwen3:14b`). */
export const isShellCommand = (e) => e?.code === 'invalid_url' && /^terminal command:/i.test(e.detail || '');

/** Provider config for an error / provider id (location + server decide the advice). */
function ctxFor(info, ctx = {}) {
  const pid = ctx.provider || info?.provider;
  const p = ctx.config || (pid ? state.config?.providers?.[pid] : null) || {};
  return {
    location: ctx.location || info?.location || p.location || null,
    server: ctx.server || info?.server || p.server || null,
    name: ctx.name || p.name || pid || '',
    port: ctx.port || null,
    keyUrl: info?.key_url || ctx.keyUrl || null,
  };
}

const SERVER_NAMES = { ollama: 'Ollama', lmstudio: 'LM Studio', llamacpp: 'llama.cpp', vllm: 'vLLM', sglang: 'SGLang', jan: 'Jan', localai: 'LocalAI', koboldcpp: 'KoboldCpp', lemonade: 'Lemonade', docker: 'Docker Model Runner', 'mlx-lm': 'mlx-lm', textgen: 'text-generation-webui', gpt4all: 'GPT4All' };
export const serverName = (s) => SERVER_NAMES[s] || s || '';

/** Location-specific next step for a self-hosted server that can't be reached. */
export function locationAdvice(location, server, port) {
  if (location === 'cloud') return t('perr.adv.cloud');
  if (location === 'lan') return server === 'ollama' ? t('perr.adv.lanOllama') : t('perr.adv.lan', { port: port || '' });
  if (location === 'local') {
    const k = `perr.adv.start.${server}`;
    const s = t(k);
    return s === k ? t('perr.adv.start.generic', { server: serverName(server) || t('pv.server') }) : s;
  }
  return '';
}

/**
 * Plain-language description of a ProviderErrorInfo.
 * @returns {{ code, title: string, hint: string, detail: string, link: {href,label}|null }}
 */
export function describeError(info, ctx = {}) {
  const e = info && info.code ? info : parseErr(info);
  const c = ctxFor(e, ctx);
  const known = t(`perr.${e.code}`) !== `perr.${e.code}`;
  // Unknown codes never show their raw text as the title; it goes to 「詳細資訊」.
  const title = known ? t(`perr.${e.code}`, { status: e.status ?? '', detail: e.detail || e.message || '' }) : t('perr.other');
  let hint = '';
  let link = null;
  switch (e.code) {
    case 'auth_failed':
    case 'needs_key':
    case 'missing_key':
      hint = t('perr.hint.key');
      if (c.keyUrl) link = { href: c.keyUrl, label: t('pv.getKey') };
      break;
    case 'not_found':
      if (e.suggested_url) hint = t('perr.hint.tryUrl', { url: e.suggested_url });
      break;
    case 'model_not_found':
      if (e.models?.length) hint = t('perr.hint.models', { list: e.models.slice(0, 6).join('、') });
      break;
    case 'rate_limited':
      hint = e.retry_after_secs ? t('perr.hint.retryIn', { n: e.retry_after_secs }) : t('perr.hint.retryLater');
      break;
    case 'insufficient_credit':
      hint = t('perr.hint.credit');
      break;
    case 'connection_refused':
    case 'timeout':
    case 'network':
      hint = c.server || c.location ? locationAdvice(c.location, c.server, c.port) : '';
      if (e.code === 'timeout' && !hint) hint = t('perr.hint.retryLater');
      break;
    case 'dns_failed':
      hint = t('perr.hint.host');
      break;
    case 'invalid_url':
      if (isShellCommand(e)) hint = t('perr.hint.shellCmd');
      break;
    case 'keyring_failed':
      hint = t('perr.hint.keyring');
      break;
    case 'invalid_config':
    case 'bad_request':
    case 'unsupported':
      break;
    case 'server_error':
      hint = t('perr.hint.retryLater');
      break;
    case 'context_length_exceeded':
      hint = t('perr.hint.compact');
      break;
    case 'bad_response':
      hint = c.server ? t('perr.hint.serverType') : t('perr.hint.url');
      break;
    case 'provider_deleted':
    case 'unknown_provider':
      hint = t('perr.hint.pick');
      break;
    case 'plan_usage_limit':
      link = { href: 'https://chatgpt.com/settings/usage', label: t('cg.manageUsage') };
      break;
    case 'plan_unavailable':
      hint = t('perr.hint.planUnavailable');
      break;
    case 'sign_in_required':
      hint = t('perr.hint.signIn');
      break;
    default:
  }
  const detail = [e.detail, e.message && e.message !== title && e.message !== e.detail ? e.message : ''].filter(Boolean).join('\n');
  return { code: e.code, title, hint, detail, link };
}

/** Inline error under a URL / host field (title plus the hint, e.g. the
 *  「貼的是終端機指令」 advice). */
export function urlErrHtml(info) {
  const d = describeError(info);
  return html`<div class="pv-url is-bad" data-code="${d.code}">${d.title}${d.hint ? html` ${codeify(d.hint)}` : ''}</div>`;
}

/** One line (toasts, notices). */
export function errorLine(info, ctx) {
  const d = describeError(info, ctx);
  // Plain text: drop the backticks that mark code in the rich versions.
  return (d.hint ? `${d.title} ${d.hint}` : d.title).replace(/`/g, '');
}

/** Plain-text details for the chat error notice's dropdown: code / HTTP status /
 *  provider, then the raw error (HTTP body, transport error …). '' when there is
 *  nothing beyond the one-line summary. */
export function errorDetailText(info, ctx = {}) {
  const e = info && info.code ? info : parseErr(info);
  const head = [
    e.code ? `code: ${e.code}` : '',
    e.status ? `HTTP ${e.status}` : '',
    e.provider || ctx.provider ? `provider: ${e.provider || ctx.provider}` : '',
    e.server ? `server: ${e.server}` : '',
    e.field ? `field: ${e.field}` : '',
  ].filter(Boolean).join(' · ');
  // The engine's text starts with "http 400: " — already said in the head line.
  const raw = String(e.detail || e.message || '').replace(/^http \d{3}:\s*/i, '');
  if (!raw) return '';
  return [head, prettyJson(raw)].filter(Boolean).join('\n\n');
}

/** Indent a JSON body so a long one-line API error is readable. */
function prettyJson(s) {
  const str = String(s).trim();
  const at = str.search(/[[{]/);
  if (at < 0) return str;
  try {
    const v = JSON.parse(str.slice(at));
    const pre = str.slice(0, at).trim();
    return `${pre}${pre ? '\n' : ''}${JSON.stringify(v, null, 2)}`;
  } catch {
    return str;
  }
}

/** Error box with the raw message folded into 「詳細資訊」. */
export function errorBoxHtml(info, ctx, { tone = 'warn' } = {}) {
  const d = describeError(info, ctx);
  return html`<div class="pv-alert" data-tone="${tone}" data-code="${d.code}">
    <span class="pv-alert-ico">${icon('alert-triangle', 13)}</span>
    <div class="pv-alert-body">
      <div class="pv-alert-title">${d.title}</div>
      ${d.hint ? html`<div class="pv-alert-hint">${codeify(d.hint)}</div>` : ''}
      ${d.link ? html`<a class="pv-link" href="${d.link.href}">${d.link.label}${icon('external', 11)}</a>` : ''}
      ${d.detail ? html`<details class="pv-details"><summary>${t('perr.details')}</summary><pre class="pr-mono">${d.detail}</pre></details>` : ''}
    </div>
  </div>`;
}

/** `text` with backtick spans rendered as <code> (strings are escaped first). */
export function codeify(text) {
  const parts = String(text ?? '').split('`');
  return raw(parts.map((p, i) => (i % 2 ? `<code>${esc(p)}</code>` : esc(p))).join(''));
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ── Warnings ────────────────────────────────────────────────────────────────

export function warningText(w, vars = {}) {
  const k = `pwarn.${w.code}`;
  const s = t(k, { guess: serverName(vars.guess), server: serverName(vars.server), ...vars });
  return s === k ? w.message || w.code : s;
}

/** Muted warning lines under a URL ("未加密連線"…). */
export function warningsHtml(list, vars = {}, skip = []) {
  const ws = (list || []).filter((w) => !skip.includes(w.code));
  if (!ws.length) return '';
  return html`${ws.map((w) => html`<div class="pv-warn" data-code="${w.code}">${icon(w.code === 'unencrypted_lan' || w.code === 'insecure_http' ? 'shield-alert' : 'info', 12)}<span>${codeify(warningText(w, vars))}</span></div>`)}`;
}

// ── Presets ─────────────────────────────────────────────────────────────────

let presetCache = null;
let presetPromise = null;

/** All presets (including models.dev "more"), cached for the session. */
export function loadPresets(force = false) {
  if (presetCache && !force) return Promise.resolve(presetCache);
  if (presetPromise && !force) return presetPromise;
  presetPromise = transport
    .call('provider_presets', {})
    .then((list) => {
      presetCache = Array.isArray(list) ? list : [];
      emit('presets');
      return presetCache;
    })
    .catch(() => presetCache || [])
    .finally(() => {
      presetPromise = null;
    });
  return presetPromise;
}

export const presetsNow = () => presetCache || [];
export const presetById = (id) => presetsNow().find((p) => p.id === id) || null;

/** The preset a configured provider came from (custom endpoints: null). */
export function presetFor(p) {
  return p?.preset ? presetById(p.preset) : null;
}

export function matchPreset(p, q) {
  if (!q) return true;
  const hay = `${p.id} ${p.name} ${(p.aliases || []).join(' ')} ${p.server || ''}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

// ── Provider facts ──────────────────────────────────────────────────────────

export const providersMap = () => state.config?.providers || {};
export const isSelfHosted = (p) => !!p?.server;
export const enabledOf = (p) => (Array.isArray(p?.enabled_models) ? p.enabled_models : Array.isArray(p?.models) ? p.models : []);
export const providerLabel = (pid) => providersMap()[pid]?.name || presetById(providersMap()[pid]?.preset)?.name || pid;

/** Host (and port) shown on the second line of a self-hosted row. */
export function hostOf(p) {
  try {
    const u = new URL(p.base_url);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return p?.base_url || '';
  }
}

/** Split a stored base URL into host + port for the editor fields. */
export function hostPort(p, preset) {
  try {
    const u = new URL(p.base_url);
    return { host: u.hostname, port: u.port || (u.protocol === 'https:' ? '' : String(preset?.default_port || '')) };
  } catch {
    return { host: '', port: String(preset?.default_port || '') };
  }
}

/** Configured default model ({provider, model}) from the v0.2 field, else the v0.1 mirrors. */
export function defaultRef(c = state.config) {
  if (!c) return null;
  if (c.default?.provider) return c.default;
  if (c.default_provider) return { provider: c.default_provider, model: c.default_model || '' };
  return null;
}

export const hasProviders = () => Object.keys(providersMap()).length > 0;

/** Is there any model a new conversation could use? */
export function hasUsableModel() {
  const d = defaultRef();
  if (d?.provider && providersMap()[d.provider] && d.model) return true;
  return Object.values(providersMap()).some((p) => enabledOf(p).length);
}

// ── Status (dot + label) ───────────────────────────────────────────────────

/** pid → { at, latency, ok, error, count, checking, badges } from verify_provider. */
export const verifyResults = new Map();

const AMBER = new Set(['auth_failed', 'needs_key', 'missing_key', 'not_found', 'bad_response', 'invalid_url', 'invalid_config', 'tls_failed', 'rate_limited', 'model_not_found', 'bad_request']);

/** Short status label for an error code (never the code itself). */
export function stLabel(code) {
  const k = `pv.st.${code}`;
  return t(k) !== k ? t(k) : t('pv.st.error');
}

/** { tone: ok|warn|off|idle|busy, label, count } for a configured provider. */
export function statusOf(pid) {
  const entry = state.models.get(pid);
  const v = verifyResults.get(pid);
  const p = providersMap()[pid];
  if (v?.checking || entry?.loading) return { tone: 'busy', label: t('pv.st.checking'), count: entry?.models?.length || null };
  const err = v && !v.ok ? v.error : entry?.errorInfo;
  if (err) {
    const tone = AMBER.has(err.code) ? 'warn' : 'off';
    return { tone, label: stLabel(err.code), count: null, error: err };
  }
  if (entry && !entry.error) return { tone: 'ok', label: t('pv.st.ok'), count: entry.models.length };
  if (!isSelfHosted(p) && p && !state.config?.has_key?.[pid] && p.auth !== 'none') return { tone: 'warn', label: t('pv.st.missing_key'), count: null };
  return { tone: 'idle', label: t('pv.st.idle'), count: null };
}

export function dotHtml(tone) {
  return html`<span class="pv-dot" data-tone="${tone}" aria-hidden="true"></span>`;
}

// ── Logos & capability icons ───────────────────────────────────────────────

const LOCAL_ICONS = {
  server: '<rect x="4" y="4.5" width="16" height="6" rx="1.8"/><rect x="4" y="13.5" width="16" height="6" rx="1.8"/><path d="M7.5 7.5h.01M7.5 16.5h.01"/>',
  cube: '<path d="M12 3.5 19.5 7.7v8.6L12 20.5 4.5 16.3V7.7Z"/><path d="M4.8 7.9 12 12l7.2-4.1M12 12v8.3"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 0 0 5 5L20.5 12 12 20.5a2.1 2.1 0 0 1-3-3L17.5 9l.7-.7a4 4 0 0 1-3.5-2Z" transform="translate(-2 -1)"/>',
  eye: '<path d="M2.8 12s3.4-6.3 9.2-6.3 9.2 6.3 9.2 6.3-3.4 6.3-9.2 6.3S2.8 12 2.8 12Z"/><circle cx="12" cy="12" r="2.8"/>',
  brain: '<path d="M12 5.2v13.6"/><path d="M12 5.2A3 3 0 0 0 6.6 6.6 3 3 0 0 0 4.5 11a3 3 0 0 0 1.2 4.6A3 3 0 0 0 12 18.8"/><path d="M12 5.2a3 3 0 0 1 5.4 1.4 3 3 0 0 1 2.1 4.4 3 3 0 0 1-1.2 4.6A3 3 0 0 1 12 18.8"/>',
  lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  unlock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 6.8-1.2"/>',
  arrow: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  cloud: '<path d="M7.5 18.5h9.8a3.7 3.7 0 0 0 .6-7.35A5.5 5.5 0 0 0 7.3 9.6a4.45 4.45 0 0 0 .2 8.9Z"/>',
  code: '<path d="m8.5 7-5 5 5 5"/><path d="m15.5 7 5 5-5 5"/>',
};

export function picon(name, size = 13, cls = '') {
  const body = LOCAL_ICONS[name];
  if (!body) return icon(name, size, cls);
  return raw(`<svg class="pr-ico ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`);
}

/** Brand logo for a preset / provider config; a neutral server or cube glyph otherwise. */
export function logoHtml(src, size = 16) {
  const preset = src?.logo !== undefined || src?.group ? src : presetFor(src);
  const server = src?.server || preset?.server;
  // A self-hosted server has its own picture or the neutral server glyph (the
  // mockup's look); a model-family logo (llama.cpp → Meta) would mislead.
  const key = server === 'ollama' ? 'ollama' : server ? null : preset?.logo || null;
  const l = key && LOGOS[key];
  if (l) {
    return raw(`<span class="pv-logo" data-logo="${key}"><svg class="pr-logo" data-mono="${l.mono}" width="${size}" height="${size}" viewBox="${l.vb}"${l.mono ? ` fill="currentColor"${l.fr}` : ''} aria-hidden="true">${l.body}</svg></span>`);
  }
  const self = src?.server || preset?.server || preset?.group === 'self_hosted';
  const custom = preset?.custom || (!preset && !self);
  // (A custom endpoint is only known by its name.)
  const logo = server ? makerLogo('server', [server], size) : makerLogo('service', custom ? [src?.name] : [preset?.id, preset?.name], size);
  if (logo) return raw(`<span class="pv-logo">${logo}</span>`);
  return html`<span class="pv-logo is-glyph">${picon(self ? 'server' : custom ? 'code' : 'cube', size)}</span>`;
}

/** What a model can be for besides conversations, with its icon. */
export const KIND_ICON = { chat: 'message', transcription: 'mic', speech: 'speaker', image: 'image', video: 'film', music: 'music', embedding: 'vector', rerank: 'sort', realtime: 'live' };
/** Can hold a conversation (a model nobody says anything about counts as one that can). */
export const chats = (m) => !m?.kind || m.kind === 'chat';
/** The ids of a provider's enabled models that can. */
export const chatIds = (pid, p = providersMap()[pid]) => {
  const other = new Set((state.models.get(pid)?.models || []).filter((m) => !chats(m)).map((m) => m.id));
  return enabledOf(p).filter((id) => !other.has(id));
};

/** Monochrome capability icons (tools / vision / reasoning) + an 「未驗證」 dot; what it is for when that isn't talking. */
export function capsHtml(m, { labels = false } = {}) {
  if (!m) return '';
  if (!chats(m)) return html`<span class="pv-cap" data-kind="${m.kind}" title="${t('pv.kindTip')}">${icon(KIND_ICON[m.kind] || 'cube', 12)}${labels ? html`<span>${t(`pv.kind.${m.kind}`)}</span>` : ''}</span>`;
  const cap = (on, ico, key) => (on ? html`<span class="pv-cap" title="${t(key)}">${picon(ico, 12)}${labels ? html`<span>${t(key)}</span>` : ''}</span>` : '');
  return html`${cap(m.supports_tools, 'wrench', 'pv.cap.tools')}${cap(m.supports_images, 'eye', 'pv.cap.vision')}${cap(m.supports_reasoning, 'sparkle', 'pv.cap.reasoning')}${m.verified === false ? html`<span class="pv-unverified" title="${t('pv.unverifiedTip')}"><i></i>${labels ? t('pv.unverified') : ''}</span>` : ''}`;
}

/** Token count as a context size: binary sizes read the usual way (32768 →
 *  32K, 131072 → 128K, 10485760 → 10M), decimal ones as they are (1M, 200K). */
export function fmtCtx(n) {
  if (!n || !Number.isFinite(+n)) return '—';
  n = +n;
  const bin = (x, d, u) => `${+(x / d).toFixed(x % d ? 1 : 0)}${u}`;
  if (n >= 1024 * 1024 && n % (1024 * 1024) === 0) return bin(n, 1024 * 1024, 'M');
  if (n >= 1024 && n % 1024 === 0 && n < 1024 * 1024 * 4) return bin(n, 1024, 'K');
  return fmtTokens(n).replace(/\.0(?=[KM])/, '');
}

/** Context as 「實際／上限」: `32K / 128K` when the server runs it smaller. */
export function ctxText(m) {
  if (!m?.context_window) return '—';
  const a = fmtCtx(m.context_window);
  if (m.context_max && m.context_max > m.context_window) return `${a} / ${fmtCtx(m.context_max)}`;
  return a;
}

/** Runs well below what the model supports (Ollama's 4K default). */
export const ctxLow = (m) => !!(m?.context_max && m.context_window && m.context_max >= m.context_window * 4 && m.context_window <= 16384);

// ── Model list cache ───────────────────────────────────────────────────────

// Settings that only name a provider or pick from its list. Every other one
// (and a new one, until named here) can change what the list holds.
const NOT_LISTING = new Set(['name', 'enabled_models', 'models']);

/** What a provider's list was fetched with. */
function listingKey(pid) {
  const settings = Object.entries(providersMap()[pid] || {}).filter(([k]) => !NOT_LISTING.has(k));
  return JSON.stringify([!!state.config?.has_key?.[pid], state.config?.key_source?.[pid] || null, settings]);
}

/** list_models for one provider into state.models (cached unless `force`). */
export async function loadModels(pid, force = false) {
  const cached = state.models.get(pid);
  if (cached && !force && (cached.models.length || cached.loading || cached.error)) return cached;
  if (cached?.loading && cached.promise) return cached.promise;
  const entry = { models: cached?.models || [], loading: true, error: null, errorInfo: null, key: listingKey(pid) };
  state.models.set(pid, entry);
  entry.promise = (async () => {
    try {
      const list = await transport.call('list_models', { provider_id: pid, refresh: !!force });
      entry.models = Array.isArray(list) ? list : [];
    } catch (e) {
      entry.errorInfo = parseErr(e);
      entry.error = errorLine(entry.errorInfo, { provider: pid });
    } finally {
      entry.loading = false;
      entry.at = Date.now();
    }
    if (state.models.get(pid) === entry) emit('models', pid);
    return entry;
  })();
  return entry.promise;
}

/**
 * After the config was re-read: fetch again the lists whose settings changed.
 * Each list is compared with what it was fetched with, so it does not matter
 * whether a call's reply or its config event comes first.
 */
export function refreshChangedModels() {
  for (const [pid, entry] of [...state.models]) {
    const gone = !providersMap()[pid];
    if (!gone && entry.key === listingKey(pid)) continue;
    dropModels(pid);
    if (!gone) loadModels(pid);
  }
}

/** The API key was replaced, which the config cannot show: outdate the list. */
export function keyChanged(pid) {
  const entry = state.models.get(pid);
  if (entry) entry.key = null;
}

/** Forget cached models (one provider, or all with `null`). */
export function dropModels(pid) {
  if (pid) {
    state.models.delete(pid);
    verifyResults.delete(pid);
  } else {
    state.models.clear();
    verifyResults.clear();
  }
}

// ── Setup helpers ───────────────────────────────────────────────────────────

/**
 * After a provider was created: enable a small curated set (sync_models'
 * `suggested`, else the first few tool-capable models) and make it the default
 * when nothing usable is the default yet. Returns the enabled list.
 */
export async function enableSuggested(pid, { preferred = [] } = {}) {
  let enabled = enabledOf(providersMap()[pid]);
  if (!enabled.length) {
    let pick = [];
    try {
      const s = await transport.call('sync_models', { provider_id: pid });
      const all = [...(s.added || []), ...(s.unchanged || [])];
      pick = preferred.filter((id) => all.some((m) => m.id === id));
      if (!pick.length) pick = (s.suggested || []).slice(0, 6);
      if (!pick.length) pick = all.filter((m) => chats(m) && m.supports_tools !== false).slice(0, 3).map((m) => m.id);
    } catch {}
    if (pick.length) {
      await transport.call('upsert_provider', { id: pid, provider: { enabled_models: pick } });
      enabled = pick;
    }
  }
  const d = defaultRef();
  const dOk = d && providersMap()[d.provider] && d.model;
  if (!dOk && enabled[0]) {
    await transport.call('set_default_model', { provider: pid, model: enabled[0] }).catch(() => {});
  }
  return enabled;
}

/** Re-read get_config into state (shared with app.js via the 'reload-config' bus event). */
export function reloadConfig() {
  return new Promise((resolve) => emit('reload-config', resolve));
}
