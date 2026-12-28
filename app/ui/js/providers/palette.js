// ⌘K "Add provider" palette (Raycast-style) and the small add forms behind it:
//   cloud preset  → paste a key → quick verify → auto-enable
//   self-hosted   → location · host · port → 測試連線 (check_endpoint) → 新增
//   custom        → API format · base URL · key → verify → auto-enable
// Every step stays on top of the current screen; nothing navigates away.

import { state, emit } from '../state.js';
import { transport } from '../transport.js';
import { html, setHtml, morph, $, debounce } from '../util.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import {
  loadPresets, presetsNow, presetById, matchPreset, logoHtml, picon, parseErr, describeError, errorBoxHtml,
  warningsHtml, codeify, serverName, enableSuggested, reloadConfig, dropModels, loadModels, providersMap,
  statusOf, stLabel, urlErrHtml, isShellCommand,
} from './core.js';
import { describe, redraw } from '../theme-hooks.js';
import { formData } from '../form-data.js';

// Popular cloud presets shown first (the rest of the popular group sits behind
// one 「更多熱門雲端」 row so 自架 and 自訂 stay in view, as in the mockup).
const POPULAR_FIRST = ['deepseek', 'openai', 'anthropic', 'gemini', 'qwen', 'openrouter'];

const FORMATS = [
  { kind: 'openai_compat', preset: 'custom-openai' },
  { kind: 'anthropic', preset: 'custom-anthropic' },
  { kind: 'gemini', preset: 'custom-gemini' },
  { kind: 'openai_responses', preset: 'custom-responses' },
];

let layer = null;
let st = null;
const themed = new WeakMap(); // layer → its forms as data
describe('add-provider', (el) => themed.get(el)?.());
let onDoneCb = null;

/** Open the palette (or jump straight to a preset's form with `presetId`, or
 *  to the custom-endpoint form with `custom: true`). */
export async function openAddPalette({ presetId = null, custom = false, servers = false, onDone = null } = {}) {
  closeAddPalette();
  onDoneCb = onDone;
  st = { step: 'list', query: '', kb: 0, open: { servers, more: false, popular: false }, f: null };
  layer = document.createElement('div');
  layer.className = 'pr-modal-layer pv-layer pr-add-layer';
  layer.dataset.testid = 'add-provider';
  const form = formData(layer, { root: '.pv-pal', place: 'add-provider' });
  const own = layer;
  // (Not a key event: a theme's own dialog would hear it again.)
  const escape = () => onKey({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  themed.set(layer, () => {
    if (st?.step !== 'list') {
      const { props, act } = form();
      return { props, act: { ...act, escape } };
    }
    const list = paletteModel();
    return { props: list, act: paletteActs(own) };
  });
  setHtml(layer, html`<div class="pr-modal-scrim" data-close></div><div class="pv-pal" role="dialog" aria-modal="true"></div>`);
  document.getElementById('stage').appendChild(layer);
  layer.addEventListener('click', onClick);
  layer.addEventListener('input', onInput);
  layer.addEventListener('change', onInput);
  layer.addEventListener('keydown', onKey);
  render();
  await loadPresets();
  if (!layer) return;
  if (custom) startCustom();
  else if (presetId && presetById(presetId)) startPreset(presetById(presetId));
  render();
  focusFirst();
}

export function closeAddPalette() {
  if (!layer) return;
  const el = layer;
  layer = null;
  const cleanup = st?.f?.createdId && !st.f.done ? st.f.createdId : null;
  st = null;
  // The layer lingers for its 150 ms exit animation: detach the handlers so a
  // quick second Esc/click doesn't reach a palette that no longer has state.
  el.removeEventListener('click', onClick);
  el.removeEventListener('input', onInput);
  el.removeEventListener('change', onInput);
  el.removeEventListener('keydown', onKey);
  el.dataset.closing = '1';
  setTimeout(() => el.remove(), 150);
  // A cloud provider created for verification but never finished: remove it.
  if (cleanup) transport.call('delete_provider', { provider_id: cleanup }).catch(() => {});
}

export const isAddPaletteOpen = () => !!layer;

// ── List step ───────────────────────────────────────────────────────────────

function listItems() {
  const all = presetsNow().filter((p) => !p.hidden);
  const q = st.query.trim();
  const by = (g) => all.filter((p) => p.group === g);
  const items = [];
  const push = (group, entries) => {
    if (entries.length) items.push({ label: group }, ...entries);
  };
  const row = (p) => ({ preset: p });
  if (q) {
    push(t('pal.g.popular'), by('popular').filter((p) => matchPreset(p, q)).map(row));
    push(t('pal.g.self'), by('self_hosted').filter((p) => matchPreset(p, q)).map(row));
    const more = all.filter((p) => (p.group === 'advanced' || p.group === 'more') && matchPreset(p, q));
    push(t('pal.g.more'), more.slice(0, 40).map(row));
    push(t('pal.g.custom'), [{ action: 'custom' }]);
    return items;
  }
  const popular = by('popular');
  const rank = (p) => (POPULAR_FIRST.includes(p.id) ? POPULAR_FIRST.indexOf(p.id) : 100);
  const top = popular.filter((p) => rank(p) < 100).sort((a, b) => rank(a) - rank(b));
  const otherPopular = popular.filter((p) => rank(p) === 100);
  push(t('pal.g.popular'), [...top.map(row), ...(st.open.popular ? otherPopular.map(row) : otherPopular.length ? [{ action: 'popular', rest: otherPopular }] : [])]);
  const servers = by('self_hosted');
  const featured = servers.filter((p) => p.featured);
  const rest = servers.filter((p) => !p.featured);
  push(t('pal.g.self'), [...featured.map(row), ...(st.open.servers ? rest.map(row) : rest.length ? [{ action: 'servers', rest }] : [])]);
  const more = all.filter((p) => p.group === 'advanced' || p.group === 'more');
  push(t('pal.g.moreCustom'), [
    ...(st.open.more ? more.slice(0, 60).map(row) : [{ action: 'more', n: more.length }]),
    ...(st.open.more && more.length > 60 ? [{ action: 'search-hint', n: more.length - 60 }] : []),
    { action: 'custom' },
  ]);
  return items;
}

/** Configured providers made from preset `p`, from the live config (the
 *  preset list's own `configured` is a snapshot from when it was loaded). */
const configuredOf = (p) => Object.entries(providersMap()).filter(([, c]) => c.preset === p.id).map(([id]) => id);

function rowMeta(p) {
  if (p.deferred) return html`<span class="pv-pal-meta">${t('pal.deferred')}</span>`;
  const configured = configuredOf(p);
  if (configured.length && !p.server) {
    // 「✓ 已連線」 only when a configured instance is known to work.
    const ok = configured.some((id) => statusOf(id).tone === 'ok');
    return html`<span class="pv-pal-meta is-ok" data-ok="${ok}">${icon('check', 11)}${ok ? t('pal.connectedShort') : t('pal.added')}</span>`;
  }
  const conns = configured.length ? t('pal.connections', { n: configured.length }) : '';
  if (p.server && p.locations?.includes('cloud')) return html`<span class="pv-pal-meta">${conns}</span>`;
  if (p.server) return html`<span class="pv-pal-meta">${conns ? html`${conns}<span class="pv-sep"> · </span>` : ''}<span class="pr-mono">:${p.default_port}</span></span>`;
  if (p.variants?.length > 1) return html`<span class="pv-pal-meta">${variantsSummary(p)}</span>`;
  return '';
}

function variantsSummary(p) {
  const regions = [...new Set(p.variants.map((v) => v.region).filter(Boolean))];
  if (regions.length > 1) return regions.map((r) => t(`pv.region.${r}`)).join('、');
  return t('pal.variants', { n: p.variants.length });
}

function rowSub(p) {
  if (p.server && p.locations?.includes('cloud')) return t('pal.sub.ollama', { cloud: p.cloud?.name || 'Cloud' });
  return '';
}

function listHtml() {
  const items = listItems();
  let idx = 0;
  const body = items.map((it) => {
    if (it.label) return html`<div class="pv-pal-group">${it.label}</div>`;
    const i = idx++;
    const kb = i === st.kb;
    if (it.preset) {
      const p = it.preset;
      const sub = rowSub(p);
      return html`<button type="button" class="pv-pal-row" data-idx="${i}" data-preset="${p.id}" data-kb="${kb}" ${p.deferred ? 'disabled' : ''}>
        ${logoHtml(p, 18)}
        <span class="pv-pal-name"><span>${p.name}</span>${sub ? html`<small>${sub}</small>` : ''}</span>
        ${rowMeta(p)}${kb ? html`<span class="pv-pal-enter">↵</span>` : ''}
      </button>`;
    }
    const a = it.action;
    const label = a === 'servers' ? t('pal.otherServers') : a === 'popular' ? t('pal.morePopular') : a === 'more' ? t('pal.moreDev') : a === 'custom' ? t('pal.customEndpoint') : t('pal.searchMore', { n: it.n });
    const meta = a === 'servers' || a === 'popular' ? it.rest.slice(0, 3).map((p) => p.name).join('、') + '…' : a === 'more' ? t('pal.moreCount', { n: it.n }) : a === 'custom' ? t('pal.customMeta') : '';
    const ico = a === 'custom' ? 'code' : a === 'servers' ? 'server' : a === 'popular' ? 'cloud' : 'cube';
    return html`<button type="button" class="pv-pal-row is-action" data-idx="${i}" data-pal-action="${a}" data-kb="${kb}" ${a === 'search-hint' ? 'disabled' : ''}>
      <span class="pv-logo is-glyph">${picon(ico, 17)}</span><span class="pv-pal-name"><span>${label}</span></span>
      <span class="pv-pal-meta">${meta}</span>${kb ? html`<span class="pv-pal-enter">↵</span>` : ''}
    </button>`;
  });
  return html`
    <label class="pv-pal-search">${icon('search', 15)}<input type="text" data-pal-q placeholder="${t('pal.search')}" value="${st.query}" spellcheck="false" autocomplete="off" /><kbd>esc</kbd></label>
    <div class="pv-pal-list ag-v2-scroll">${presetsNow().length ? body : html`<div class="pv-pal-empty"><span class="pr-spin"></span></div>`}${idx === 0 && presetsNow().length ? html`<div class="pv-pal-empty">${t('pal.noMatch')}</div>` : ''}</div>
    <div class="pv-pal-foot"><span><kbd>↑↓</kbd>${t('pal.k.move')}</span><span><kbd>↵</kbd>${t('pal.k.next')}</span><span><kbd>esc</kbd>${t('pal.k.close')}</span></div>`;
}

/** The list step as data, for a theme's palette: the same rows, in order. */
function paletteModel() {
  const box = $('.pv-pal', layer);
  let group = '';
  const items = [];
  for (const el of box.querySelectorAll('.pv-pal-list > *')) {
    if (el.matches('.pv-pal-group')) group = el.textContent;
    else if (el.matches('.pv-pal-row')) {
      items.push({
        id: el.dataset.idx,
        group,
        name: el.querySelector('.pv-pal-name > span')?.textContent || '',
        sub: el.querySelector('.pv-pal-name > small')?.textContent || '',
        meta: el.querySelector('.pv-pal-meta')?.textContent.trim() || '',
        ok: !!el.querySelector('.pv-pal-meta.is-ok'),
        logo: el.querySelector('.pv-logo')?.outerHTML || '',
        disabled: el.disabled,
      });
    }
  }
  return {
    step: 'list',
    query: st.query,
    items,
    loading: !presetsNow().length,
    empty: t('pal.noMatch'),
    title: t('pv.add'),
    placeholder: t('pal.search'),
    close: t('common.close'),
    keys: [['↑↓', t('pal.k.move')], ['↵', t('pal.k.next')], ['esc', t('pal.k.close')]],
  };
}

const paletteActs = (own) => ({
  query(value) {
    const input = $('[data-pal-q]', own);
    if (!input) return;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    redraw('add-provider');
  },
  pick: (id) => $(`.pv-pal-row[data-idx="${id}"]`, own)?.click(),
  close: closeAddPalette,
});

// ── Forms ───────────────────────────────────────────────────────────────────

function startPreset(p) {
  if (p.deferred) return;
  if (p.server) {
    const loc = p.locations?.[0] || 'local';
    st.f = { type: 'self', preset: p, loc, host: hostDefault(p, loc), port: String(p.default_port || ''), name: '', key: '', showKey: loc === 'cloud', check: null, sig: '', resolved: null };
    resolveSoon();
  } else {
    const variant = p.variants?.find((v) => v.default)?.id || p.variants?.[0]?.id || null;
    st.f = { type: 'cloud', preset: p, variant, vars: {}, key: '', name: '', error: null, resolved: null };
    resolveSoon();
  }
  st.step = 'form';
}

function startCustom() {
  st.f = { type: 'custom', format: 'openai_compat', url: '', key: '', name: '', models: '', error: null, resolved: null };
  st.step = 'form';
}

function hostDefault(p, loc) {
  if (loc === 'local') return '127.0.0.1';
  if (loc === 'cloud') return p.cloud?.base_url || p.location_defaults?.cloud || '';
  return '';
}

/** The host string sent to the bridge: host[:port] (as typed when it has a scheme / path / port). */
function hostArg(f) {
  if (f.loc === 'cloud') return '';
  const h = f.host.trim();
  if (!h) return '';
  if (/^[a-z]+:\/\//i.test(h) || /\/|\]:\d+$|^[^:]+:\d+$/.test(h)) return h;
  return f.port ? `${h}:${f.port}` : h;
}

const sigOf = (f) => `${f.preset?.id}|${f.loc}|${hostArg(f)}|${f.key}`;

function defaultName(f) {
  const p = f.preset;
  if (f.loc === 'cloud') return p.cloud?.name || `${p.name} Cloud`;
  const h = f.host.trim();
  if (!h || /\s/.test(h)) return p.name; // a pasted command is not a host
  const port = f.port && String(f.port) !== String(p.default_port) ? `:${f.port}` : '';
  return `${p.name} · ${h}${port}`;
}

const resolveSoon = debounce(async () => {
  const f = st?.f;
  if (!f) return;
  let args;
  if (f.type === 'self') {
    const h = f.loc === 'cloud' ? f.preset.cloud?.base_url || 'https://ollama.com' : hostArg(f);
    if (!h) {
      f.resolved = null;
      return renderForm();
    }
    args = { url: h, server: f.preset.server, location: f.loc };
  } else if (f.type === 'cloud') {
    const v = f.preset.variants?.find((x) => x.id === f.variant);
    args = { url: v?.base_url || f.preset.base_url, kind: v?.kind || f.preset.kind, preset: f.preset.id, variant: f.variant || undefined, vars: f.vars };
    if (/\{\w+\}/.test(args.url) && !Object.values(f.vars).some(Boolean)) {
      f.resolved = null;
      return renderForm();
    }
  } else {
    if (!f.url.trim()) {
      f.resolved = null;
      return renderForm();
    }
    args = { url: f.url.trim(), kind: f.format };
  }
  try {
    f.resolved = await transport.call('resolve_url', args);
    f.resolveErr = null;
  } catch (e) {
    f.resolved = null;
    f.resolveErr = parseErr(e);
  }
  if (st?.f === f) renderForm();
}, 180);

/** Form header: logo, 「新增 …」 and one quiet line saying what it is. */
function formHead(logo, title, sub = '') {
  return html`<div class="pv-form-head">${logo}<div class="pv-form-titles"><h2 class="pv-serif">${title}</h2>${sub ? html`<div class="pv-form-sub">${sub}</div>` : ''}</div><button type="button" class="pv-x" data-close aria-label="${t('common.cancel')}">${icon('x-close', 14)}</button></div>`;
}

function cloudSub(p) {
  const bits = [t(`pv.fmt.${p.kind || 'openai_compat'}`)];
  if (p.model_count) bits.push(t('pal.sub.models', { n: p.model_count }));
  return html`${bits.join(' · ')}${p.docs_url ? html`<span class="pv-sep"> · </span><a class="pv-link" href="${p.docs_url}">${t('pal.docs')}${icon('external', 11)}</a>` : ''}`;
}

function seg(name, options, value) {
  return html`<div class="pv-seg" role="group" data-seg="${name}">${options.map((o) => html`<button type="button" data-seg-val="${o.value}" aria-pressed="${o.value === value}">${o.label}</button>`)}</div>`;
}

function field(label, control, extra = '') {
  return html`<div class="pv-field"><div class="pv-field-label">${label}</div><div class="pv-field-ctrl">${control}${extra}</div></div>`;
}

function resolvedHtml(f) {
  if (f.resolveErr) return urlErrHtml(f.resolveErr);
  if (!f.resolved) return '';
  const skip = f.check ? ['server_mismatch'] : [];
  return html`<div class="pv-url pr-mono">→ ${f.resolved.chat_url}</div>${warningsHtml(f.resolved.warnings, {}, skip)}`;
}

function selfFormHtml(f) {
  const p = f.preset;
  const locs = p.locations || ['local', 'lan'];
  const locLabel = (l) => (l === 'cloud' ? p.cloud?.name || t('pv.loc.cloud') : t(`pv.loc.${l}`));
  const c = f.check;
  const passed = c && !c.error && c.reachable && f.sig === sigOf(f);
  const hostCtrl = f.loc === 'cloud'
    ? html`<input class="pv-input pr-mono" value="${f.preset.cloud?.base_url || 'https://ollama.com'}" readonly data-muted />`
    : html`<div class="pv-hostrow"><input class="pv-input pr-mono" data-f="host" value="${f.host}" ${f.loc === 'local' ? 'readonly' : ''} placeholder="${t('pv.hostPh')}" spellcheck="false" autocomplete="off" /><label class="pv-port">port<input class="pv-input pr-mono" data-f="port" value="${f.port}" inputmode="numeric" spellcheck="false" /></label></div>`;
  const needKey = f.loc === 'cloud' || f.showKey;
  // The error box carries its own location-specific advice; the generic hint would repeat it.
  const errShown = !!(c && f.sig === sigOf(f) && c.error && !c.needs_key);
  const keyUrl = f.loc === 'cloud' ? p.cloud?.key_url : p.key_url;
  return html`
    ${formHead(logoHtml(p, 24), t('pal.addTitle', { name: p.name }), html`${t('pal.sub.self')}${p.default_port ? html`<span class="pv-sep"> · </span><span class="pr-mono">:${p.default_port}</span>` : ''}${p.docs_url ? html`<span class="pv-sep"> · </span><a class="pv-link" href="${p.docs_url}">${t('pal.docs')}${icon('external', 11)}</a>` : ''}`)}
    <div class="pv-form-body">
      <div class="pv-where"><div class="pv-field-label is-top">${t('pal.where')}</div>${seg('loc', locs.map((l) => ({ value: l, label: locLabel(l) })), f.loc)}</div>
      <div class="pv-rule"></div>
      ${field(t('pv.host'), hostCtrl, resolvedHtml(f))}
      ${needKey ? field(t('pv.key'), html`<input class="pv-input pr-mono" type="password" data-f="key" value="${f.key}" placeholder="${f.loc === 'cloud' ? t('pv.keyPh') : t('pv.keyOptional')}" autocomplete="off" spellcheck="false" />`, keyUrl ? html`<a class="pv-link" href="${keyUrl}">${t('pv.getKey')}${icon('external', 11)}</a>` : '') : ''}
      ${field(t('pv.name'), html`<input class="pv-input" data-f="name" value="${f.name}" placeholder="${defaultName(f)}" spellcheck="false" />`)}
      <div class="pv-field"><div class="pv-field-label"></div><div class="pv-field-ctrl pv-testrow">
        <button type="button" class="pv-btn" data-pal-action="check" ${f.checking || (f.loc !== 'cloud' && !hostArg(f)) ? 'disabled' : ''}>${f.checking ? html`<span class="pr-spin is-sm"></span>` : ''}${t('pv.test')}</button>
        ${c && f.sig === sigOf(f) ? checkLine(c) : ''}
      </div></div>
      ${c && f.sig === sigOf(f) && c.server_mismatch && c.server_guess ? mismatchHtml(c) : ''}
      ${errShown ? errorBoxHtml(c.error, { location: f.loc, server: p.server, port: f.port, keyUrl }) : ''}
      ${c && f.sig === sigOf(f) && c.warnings?.some((w) => w.code === 'no_models') ? html`<div class="pv-note">${icon('info', 13)}<span>${codeify(t('pwarn.no_models'))}</span></div>` : ''}
      ${errShown ? '' : html`<div class="pv-note">${icon('info', 13)}<span>${codeify(locHint(p, f.loc))}${f.loc === 'lan' && p.server === 'ollama' ? html` <a class="pv-link" href="https://docs.ollama.com/faq">${t('pal.howTo')}</a>` : ''}</span></div>`}
    </div>
    <div class="pv-form-foot">
      ${f.error ? html`<div class="pv-form-err">${f.error}</div>` : html`<span></span>`}
      <button type="button" class="pv-btn" data-close>${t('common.cancel')}</button>
      <button type="button" class="pv-btn is-ink" data-pal-action="add-self" ${passed && !f.busy ? '' : 'disabled'} title="${passed ? '' : t('pal.testFirst')}">${f.busy ? html`<span class="pr-spin is-sm"></span>` : ''}${t('pal.add')}</button>
    </div>`;
}

function locHint(p, loc) {
  if (loc === 'local') {
    const k = `pal.hint.local.${p.server}`;
    const s = t(k);
    return s === k ? t('pal.hint.local.generic', { name: p.name, port: p.default_port }) : s;
  }
  if (loc === 'lan') return p.server === 'ollama' ? t('pal.hint.lan.ollama') : t('pal.hint.lan.generic', { name: p.name });
  return t('pal.hint.cloud');
}

function checkLine(c) {
  if (c.needs_key) return html`<span class="pv-status" data-tone="warn">${dot('warn')}${t('pal.needsKey')}</span>`;
  if (c.error || !c.reachable) return html`<span class="pv-status" data-tone="${c.error && !['connection_refused', 'timeout', 'network', 'dns_failed'].includes(c.error.code) ? 'warn' : 'off'}">${dot(c.error && !['connection_refused', 'timeout', 'network', 'dns_failed'].includes(c.error.code) ? 'warn' : 'off')}${stLabel(c.error?.code || 'connection_refused')}</span>`;
  return html`<span class="pv-status" data-tone="ok">${dot('ok')}${t('pal.connected', { n: c.model_count ?? 0, ms: c.latency_ms ?? '—' })}</span>`;
}

const dot = (tone) => html`<span class="pv-dot" data-tone="${tone}"></span>`;

function mismatchHtml(c) {
  const target = presetsNow().find((p) => p.server === c.server_guess && p.group === 'self_hosted');
  return html`<div class="pv-note" data-tone="warn">${icon('alert-triangle', 13)}<span>${t('pal.mismatch', { guess: serverName(c.server_guess) })}</span>${target ? html`<button type="button" class="pv-btn is-sm" data-pal-action="switch-server" data-preset="${target.id}">${t('pal.switchTo', { name: target.name })}</button>` : ''}</div>`;
}

function variantLabel(v) {
  const k = `pv.variant.${v.id}`;
  const s = t(k);
  return s === k ? v.label || v.id : s;
}

function cloudFormHtml(f) {
  const p = f.preset;
  const variants = p.variants || [];
  const v = variants.find((x) => x.id === f.variant);
  const keyUrl = v?.key_url || p.key_url;
  const needsKey = p.auth !== 'none';
  return html`
    ${formHead(logoHtml(p, 24), t('pal.addTitle', { name: p.name }), cloudSub(p))}
    <div class="pv-form-body">
      ${variants.length > 1
        ? field(t('pv.variant'), variants.length <= 3 ? seg('variant', variants.map((x) => ({ value: x.id, label: variantLabel(x) })), f.variant) : html`<select class="pv-input pv-select" data-f="variant">${variants.map((x) => html`<option value="${x.id}" ${x.id === f.variant ? 'selected' : ''}>${variantLabel(x)}</option>`)}</select>`, v?.separate_key ? html`<div class="pv-help">${t('pv.separateKey')}</div>` : '')
        : ''}
      ${(p.vars || []).map((x) => field(x.label, html`<input class="pv-input pr-mono" data-var="${x.name}" value="${f.vars[x.name] || ''}" placeholder="${x.example || ''}" spellcheck="false" />`))}
      ${needsKey ? field(t('pv.key'), html`<input class="pv-input pr-mono" type="password" data-f="key" value="${f.key}" placeholder="${t('pv.keyPh')}" autocomplete="off" spellcheck="false" />`, html`${keyUrl ? html`<a class="pv-link" href="${keyUrl}">${t('pv.getKey')}${icon('external', 11)}</a>` : ''}`) : ''}
      ${f.resolved ? field(t('pv.endpoint'), html`<div class="pv-url pr-mono is-plain is-field">${f.resolved.chat_url}</div>${warningsHtml(f.resolved.warnings)}`) : ''}
      ${p.note ? html`<div class="pv-note">${icon('info', 13)}<span>${t(`pal.note.${p.note}`)}</span></div>` : ''}
      ${f.error ? errorBoxHtml(f.error, { keyUrl }) : ''}
      ${f.verified ? html`<div class="pv-status" data-tone="ok">${dot('ok')}${t('pal.connected', { n: f.verified.model_count ?? 0, ms: f.verified.latency_ms ?? '—' })}</div>` : ''}
    </div>
    <div class="pv-form-foot">
      <span class="pv-foot-note">${needsKey ? html`${picon('lock', 11)}${t('pal.keyStored')}` : ''}</span>
      <button type="button" class="pv-btn" data-close>${t('common.cancel')}</button>
      <button type="button" class="pv-btn is-ink" data-pal-action="add-cloud" ${(!needsKey || f.key.trim()) && !f.busy ? '' : 'disabled'}>${f.busy ? html`<span class="pr-spin is-sm"></span>${t('pal.verifying')}` : needsKey ? t('pal.verifyAdd') : t('pal.add')}</button>
    </div>`;
}

function customFormHtml(f) {
  return html`
    ${formHead(html`<span class="pv-logo is-glyph">${picon('code', 22)}</span>`, t('pal.customTitle'), t('pal.sub.custom'))}
    <div class="pv-form-body">
      ${field(t('pv.format'), html`<select class="pv-input pv-select" data-f="format">${FORMATS.map((x) => html`<option value="${x.kind}" ${x.kind === f.format ? 'selected' : ''}>${t(`pv.fmt.${x.kind}`)}</option>`)}</select>`, html`<div class="pv-help">${t('pv.formatHelp')}</div>`)}
      ${field(t('pv.baseUrl'), html`<input class="pv-input pr-mono" data-f="url" value="${f.url}" placeholder="https://api.example.com/v1" spellcheck="false" autocomplete="off" />`, resolvedHtml(f))}
      ${field(t('pv.key'), html`<input class="pv-input pr-mono" type="password" data-f="key" value="${f.key}" placeholder="${t('pv.keyOptional')}" autocomplete="off" spellcheck="false" />`)}
      ${field(t('pv.name'), html`<input class="pv-input" data-f="name" value="${f.name}" placeholder="${f.resolved ? hostName(f.resolved.base_url) : t('pv.namePh')}" spellcheck="false" />`)}
      ${field(t('pv.modelIds'), html`<input class="pv-input pr-mono" data-f="models" value="${f.models}" placeholder="${t('pv.modelIdsPh')}" spellcheck="false" />`, html`<div class="pv-help">${t('pv.modelIdsHelp')}</div>`)}
      ${f.error ? errorBoxHtml(f.error, {}) : ''}
    </div>
    <div class="pv-form-foot">
      <span></span>
      <button type="button" class="pv-btn" data-close>${t('common.cancel')}</button>
      <button type="button" class="pv-btn is-ink" data-pal-action="add-custom" ${f.url.trim() && f.resolved && !f.busy ? '' : 'disabled'}>${f.busy ? html`<span class="pr-spin is-sm"></span>${t('pal.verifying')}` : t('pal.add')}</button>
    </div>`;
}

const hostName = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
};

// ── Render / events ─────────────────────────────────────────────────────────

function render() {
  if (!layer) return;
  const box = $('.pv-pal', layer);
  box.dataset.step = st.step;
  if (st.step === 'list') {
    setHtml(box, listHtml());
    $('.pv-pal-row[data-kb="true"]', box)?.scrollIntoView({ block: 'nearest' });
  } else renderForm(true);
}

function renderForm(full = false) {
  if (!layer || !st?.f) return;
  const box = $('.pv-pal', layer);
  const f = st.f;
  const tpl = f.type === 'self' ? selfFormHtml(f) : f.type === 'cloud' ? cloudFormHtml(f) : customFormHtml(f);
  if (full || !box.querySelector('.pv-form-body')) setHtml(box, tpl);
  else morph(box, tpl);
}

function focusFirst() {
  requestAnimationFrame(() => {
    if (!layer) return;
    const el = st.step === 'list' ? $('[data-pal-q]', layer) : $('.pv-pal input:not([readonly]):not([type=hidden])', layer);
    el?.focus();
    if (el && st.step !== 'list' && st.f?.type === 'self' && st.f.loc === 'lan') el.select?.();
  });
}

function onInput(e) {
  const el = e.target;
  if (el.matches('[data-pal-q]')) {
    st.query = el.value;
    st.kb = 0;
    const box = $('.pv-pal-list', layer);
    const tmp = document.createElement('div');
    setHtml(tmp, listHtml());
    box.replaceWith($('.pv-pal-list', tmp));
    return;
  }
  const f = st?.f;
  if (!f) return;
  if (el.dataset.f) {
    const k = el.dataset.f;
    f[k] = el.value;
    if (k === 'format' || k === 'variant') {
      resolveSoon();
      renderForm();
      return;
    }
    if (['host', 'port', 'url'].includes(k)) resolveSoon();
    f.error = null;
    renderForm();
  } else if (el.dataset.var) {
    f.vars[el.dataset.var] = el.value;
    resolveSoon();
  }
}

function onKey(e) {
  if (!st || e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (st.step === 'form' && !st.direct) {
      st.step = 'list';
      st.f = null;
      render();
      focusFirst();
    } else closeAddPalette();
    return;
  }
  if (st.step === 'list') {
    const rows = [...layer.querySelectorAll('.pv-pal-row:not([disabled])')];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const all = [...layer.querySelectorAll('.pv-pal-row')];
      let i = st.kb;
      for (let n = 0; n < all.length; n++) {
        i = (i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length;
        if (!all[i].disabled) break;
      }
      st.kb = i;
      for (const r of all) r.dataset.kb = String(+r.dataset.idx === st.kb);
      all[i]?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const r = rows.find((x) => +x.dataset.idx === st.kb) || rows[0];
      r?.click();
    }
    return;
  }
  if (e.key === 'Enter' && e.target.matches('input')) {
    e.preventDefault();
    const f = st.f;
    const primary = $(`[data-pal-action="${f.type === 'self' ? 'add-self' : f.type === 'cloud' ? 'add-cloud' : 'add-custom'}"]`, layer);
    if (primary && !primary.disabled) primary.click();
    else if (f.type === 'self') $('[data-pal-action="check"]', layer)?.click();
  }
}

async function onClick(e) {
  if (e.target.closest('[data-close]')) {
    closeAddPalette();
    return;
  }
  const segBtn = e.target.closest('[data-seg-val]');
  if (segBtn) {
    const name = segBtn.closest('[data-seg]').dataset.seg;
    const f = st.f;
    if (name === 'loc' && f.loc !== segBtn.dataset.segVal) {
      f.loc = segBtn.dataset.segVal;
      f.host = hostDefault(f.preset, f.loc);
      f.port = String(f.preset.default_port || '');
      f.showKey = f.loc === 'cloud';
      f.check = null;
      f.resolved = null;
      resolveSoon();
      renderForm(true);
      focusFirst();
    } else if (name === 'variant') {
      f.variant = segBtn.dataset.segVal;
      resolveSoon();
      renderForm();
    }
    return;
  }
  const row = e.target.closest('[data-preset]');
  if (row && st.step === 'list') {
    startPreset(presetById(row.dataset.preset));
    render();
    focusFirst();
    return;
  }
  const a = e.target.closest('[data-pal-action]');
  if (!a) return;
  switch (a.dataset.palAction) {
    case 'servers':
      st.open.servers = true;
      render();
      break;
    case 'popular':
      st.open.popular = true;
      render();
      break;
    case 'more':
      st.open.more = true;
      render();
      $('[data-pal-q]', layer)?.focus();
      break;
    case 'custom':
      startCustom();
      render();
      focusFirst();
      break;
    case 'check':
      await runCheck();
      break;
    case 'switch-server': {
      const p = presetById(a.dataset.preset);
      const f = st.f;
      if (p) {
        const keep = { host: f.host, port: f.loc === 'local' ? String(p.default_port) : f.port, loc: p.locations?.includes(f.loc) ? f.loc : 'local' };
        startPreset(p);
        Object.assign(st.f, keep);
        render();
        await runCheck();
      }
      break;
    }
    case 'add-self':
      await addSelf();
      break;
    case 'add-cloud':
      await addCloud();
      break;
    case 'add-custom':
      await addCustom();
      break;
    default:
  }
}

async function runCheck() {
  const f = st?.f;
  if (!f || f.checking) return;
  f.checking = true;
  f.error = null;
  renderForm();
  const sig = sigOf(f);
  let res;
  try {
    res = await transport.call('check_endpoint', { server: f.preset.server, location: f.loc, host: hostArg(f) || undefined, api_key: f.key || undefined });
  } catch (e) {
    res = { reachable: false, error: parseErr(e), warnings: [] };
  }
  if (st?.f !== f) return;
  f.checking = false;
  f.check = res;
  f.sig = sig;
  if (res.needs_key) f.showKey = true;
  if (res.url) f.resolved = { chat_url: res.url, warnings: res.warnings?.filter((w) => w.code !== 'server_mismatch' && w.code !== 'no_models') || [] };
  renderForm(true);
  if (res.needs_key) requestAnimationFrame(() => $('[data-f="key"]', layer)?.focus());
}

async function finish(id, { verified } = {}) {
  const f = st?.f;
  if (f) f.done = true;
  dropModels(id);
  await reloadConfig();
  await enableSuggested(id).catch(() => {});
  await reloadConfig();
  loadModels(id);
  loadPresets(true);
  const name = providersMap()[id]?.name || id;
  closeAddPalette();
  emit('toast', { level: 'success', text: verified ? t('pal.addedToast', { name, n: verified.model_count ?? 0 }) : t('pal.addedToastPlain', { name }) });
  emit('provider-added', id);
  onDoneCb?.(id);
}

async function addSelf() {
  const f = st.f;
  f.busy = true;
  f.error = null;
  renderForm();
  const provider = { preset: f.preset.id, location: f.loc };
  const h = hostArg(f);
  if (h) provider.host = h;
  if (f.name.trim()) provider.name = f.name.trim();
  try {
    const res = await transport.call('upsert_provider', { provider, api_key: f.key ? f.key : undefined });
    await finish(res.id, { verified: f.check });
  } catch (e) {
    f.busy = false;
    f.error = describeError(parseErr(e)).title;
    renderForm();
  }
}

async function verifyCreated(f, provider) {
  f.busy = true;
  f.error = null;
  f.verified = null;
  renderForm();
  try {
    const res = await transport.call('upsert_provider', { id: f.createdId || undefined, provider, api_key: f.key.trim() || undefined });
    f.createdId = res.id;
    const v = await transport.call('verify_provider', { provider_id: res.id, level: 'quick' });
    if (st?.f !== f) return;
    if (v.ok) {
      f.verified = v;
      await finish(res.id, { verified: v });
      return;
    }
    f.error = v.error || { code: 'other' };
  } catch (e) {
    f.error = parseErr(e);
  }
  if (st?.f !== f) return;
  f.busy = false;
  renderForm(true);
}

async function addCloud() {
  const f = st.f;
  const provider = { preset: f.preset.id };
  if (f.variant) provider.variant = f.variant;
  if (Object.values(f.vars).some(Boolean)) provider.vars = f.vars;
  await verifyCreated(f, provider);
}

async function addCustom() {
  const f = st.f;
  const fmt = FORMATS.find((x) => x.kind === f.format) || FORMATS[0];
  const provider = { preset: fmt.preset, kind: fmt.kind, base_url: f.url.trim() };
  const name = f.name.trim() || hostName(f.resolved?.base_url || '');
  if (name) provider.name = name;
  const models = f.models.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  if (models.length) provider.enabled_models = models;
  await verifyCreated(f, provider);
}

// Global ⌘K: open the palette from anywhere (not while typing in the composer
// with a modifier-less K, and not over another modal).
document.addEventListener('keydown', (e) => {
  // Esc must close the palette even when focus fell back to <body> (a form
  // re-render after 測試連線 removes the focused button).
  if (e.key === 'Escape' && layer && !layer.contains(e.target) && e.composedPath()[0] === e.target) return onKey(e);
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || (e.key !== 'k' && e.key !== 'K')) return;
  // Outside Settings ⌘K is the chat search (search.js).
  if (!state.settingsOpen && !layer) return;
  // The approval layer is always in the DOM (hidden), so only a *visible*
  // modal counts as "something else is on top".
  if (document.querySelector('.pr-modal-layer:not(.pv-layer):not([hidden])')) return;
  e.preventDefault();
  if (layer) closeAddPalette();
  else openAddPalette({ onDone: (id) => emit('provider-added-select', id) });
});

/** Open a preset's form directly (first-run card, settings). Esc closes instead of going back. */
export async function openPresetForm(presetId, opts = {}) {
  await openAddPalette({ ...opts, presetId });
  if (st) st.direct = true;
}

