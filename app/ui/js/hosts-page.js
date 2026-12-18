// Settings › Hosts: the saved SSH hosts with their connection state (a card
// each: test, connect, edit, remove), adding one by hand or from an ssh
// config Host, importing ~/.ssh/config, settings for every host (idle close,
// the activity log, the remote command rules) and the activity log itself.
// After Termius's host list and Zed's "connect to server" flow, in the
// calm card style of Settings › MCP.

import { emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { hostState, loadHosts, statusOf, STATE_TONE, connectHost, disconnectHost } from './hosts.js';

const IS_WIN = /Win/.test(navigator.platform || navigator.userAgent);
const IDLE_CHOICES = [5, 15, 30, 60, 0];

let rerender = () => {};
const open = new Set(); // expanded host ids
const tests = new Map(); // id → { busy, result }
let audit = null; // entries (null: not loaded)
let auditHost = '';
let showAudit = false;
let auditErr = '';

export function initHostsPage(onChange) {
  rerender = onChange;
  on('hosts', () => rerender());
}

export function loadHostsPage() {
  loadHosts();
  if (showAudit) loadAudit();
}

async function loadAudit() {
  try {
    audit = await transport.call('ssh_audit', { host: auditHost || null, limit: 200 });
    auditErr = '';
  } catch (e) {
    auditErr = String(e?.message || e);
    audit = audit || [];
  }
  rerender();
}

function cfgSsh(config) {
  const s = config?.ssh || {};
  return { idle_close_mins: s.idle_close_mins ?? 15, audit: s.audit ?? true, read_allow: s.read_allow, deny: s.deny, ssh_path: s.ssh_path };
}

function errHtml(err) {
  if (!err) return '';
  const code = err.code || 'other';
  const desc = t(`hosts.errDesc.${code}`);
  return html`<div class="pr-host-err" data-code="${code}">
    <div class="pr-host-err-title">${icon(code === 'host_key_changed' ? 'shield-alert' : 'x-circle', 13)}<span>${t(`hosts.err.${code}`)}</span></div>
    <p>${desc !== `hosts.errDesc.${code}` ? desc : err.message}</p>
    ${err.known_hosts_line ? html`<p class="pr-host-err-line pr-mono">${t('hosts.knownLine', { line: err.known_hosts_line })}</p>` : ''}
    ${err.detail || (err.message && desc !== `hosts.errDesc.${code}`)
      ? html`<details class="pr-host-details"><summary>${t('hosts.details')}</summary><pre class="pr-mono pr-selectable">${err.detail || err.message}</pre></details>`
      : ''}
  </div>`;
}

function factsLine(f) {
  if (!f) return '';
  const os = [f.pretty || f.os, f.arch].filter(Boolean).join(' ');
  const shell = String(f.shell || '').split('/').pop();
  const tools = (f.tools || []).filter((x) => ['git', 'rg', 'sudo', 'docker', 'python3', 'systemctl'].includes(x));
  return [os, shell, tools.length ? t('hosts.hasTools', { list: tools.join(', ') }) : ''].filter(Boolean).join(' · ');
}

function testHtml(id, { facts = true } = {}) {
  const tr = tests.get(id);
  if (!tr) return '';
  if (tr.busy) return html`<div class="pr-host-test is-busy"><span class="pr-spin is-xs"></span><span>${t('hosts.testing')}</span></div>`;
  const r = tr.result || {};
  if (!r.ok) return errHtml(r.error);
  const eff = r.effective || {};
  const via = eff.proxyjump && eff.proxyjump !== 'none' ? ` ${t('hosts.jump', { h: eff.proxyjump })}` : '';
  const effLine = eff.hostname ? `${eff.user ? `${eff.user}@` : ''}${eff.hostname}${eff.port && eff.port !== '22' ? `:${eff.port}` : ''}${via}` : '';
  return html`<div class="pr-host-test is-ok" data-testid="host-test-ok">
    <div class="pr-host-test-title">${icon('check-circle', 13)}<span>${t('hosts.testOk', { n: r.latency_ms ?? '—' })}</span></div>
    ${r.facts && facts ? html`<div class="pr-host-test-line">${factsLine(r.facts)}</div>` : ''}
    ${effLine ? html`<div class="pr-host-test-line pr-mono">${t('hosts.effective', { v: effLine })}</div>` : ''}
  </div>`;
}

function stateLine(h) {
  const st = statusOf(h.id);
  if (st.state === 'connected') return st.latency_ms ? `${t('hosts.state.connected')} · ${st.latency_ms} ms` : t('hosts.state.connected');
  if (st.state === 'failed' && st.error?.code) return t(`hosts.err.${st.error.code}`);
  return t(`hosts.state.${st.state || 'idle'}`);
}

function hostCardHtml(h) {
  const st = statusOf(h.id);
  const tone = STATE_TONE[st.state] || 'off';
  const isOpen = open.has(h.id);
  const cfg = h.host || {};
  const tr = tests.get(h.id);
  const connected = st.state === 'connected';
  return html`<div class="pr-mcp-card pr-host-card" data-host="${h.id}" data-state="${st.state || 'idle'}" data-open="${isOpen}" data-prod="${!!h.production}" data-testid="host-card">
    <div class="pr-mcp-row">
      <button type="button" class="pr-mcp-main" data-hostact="expand" aria-expanded="${isOpen}">
        <span class="pr-mcp-dot" data-tone="${tone}" aria-hidden="true">${tone === 'busy' ? html`<span class="pr-spin is-xs"></span>` : ''}</span>
        <span class="pr-mcp-copy">
          <span class="pr-mcp-name">${h.label}${h.production ? html`<span class="pr-host-prod">${t('hosts.prodBadge')}</span>` : ''}<span class="pr-mcp-kind">${t(`hosts.access.${h.access}`)}</span></span>
          <span class="pr-mcp-cmd pr-mono" title="${h.target}">${h.target}${cfg.proxy_jump ? ` · ${t('hosts.jump', { h: cfg.proxy_jump })}` : ''}</span>
        </span>
        <span class="pr-mcp-state" data-testid="host-state">${stateLine(h)}</span>
        ${icon('chevron-down', 13, 'pr-mcp-chev')}
      </button>
    </div>
    ${isOpen
      ? html`<div class="pr-mcp-detail pr-host-detail">
          <dl class="pr-host-meta">
            <div><dt>${t('hosts.f.access')}</dt><dd>${t(`hosts.access.${h.access}`)}<small>${t(`hosts.accessDesc.${h.access}`)}</small></dd></div>
            <div><dt>${t('hosts.f.dir')}</dt><dd class="pr-mono">${cfg.default_dir || t('hosts.loginDir')}</dd></div>
            ${h.facts ? html`<div><dt>${t('hosts.system')}</dt><dd>${factsLine(h.facts)}</dd></div>` : ''}
            ${h.used_by ? html`<div><dt></dt><dd class="pr-host-used">${t('hosts.usedBy', { n: h.used_by })}</dd></div>` : ''}
          </dl>
          ${tr ? testHtml(h.id, { facts: !h.facts }) : st.state === 'failed' ? errHtml(st.error) : ''}
          <div class="pr-mcp-actions">
            <button type="button" class="pv-btn is-sm" data-hostact="test" ${tr?.busy ? 'disabled' : ''} data-testid="host-test">${icon('refresh', 12)}<span>${t('hosts.test')}</span></button>
            ${connected
              ? html`<button type="button" class="pv-btn is-sm" data-hostact="disconnect">${icon('x-circle', 12)}<span>${t('hosts.disconnect')}</span></button>`
              : html`<button type="button" class="pv-btn is-sm" data-hostact="connect" ${st.state === 'connecting' ? 'disabled' : ''}>${icon('plug', 12)}<span>${t('hosts.connect')}</span></button>`}
            <button type="button" class="pv-btn is-sm" data-hostact="edit">${icon('pencil', 12)}<span>${t('hosts.edit')}</span></button>
            <span class="pr-grow"></span>
            <button type="button" class="pv-btn is-sm is-danger" data-hostact="remove">${icon('trash', 12)}<span>${t('hosts.remove')}</span></button>
          </div>
        </div>`
      : ''}
  </div>`;
}

function auditHtml() {
  if (!showAudit) return '';
  const hosts = hostState.list || [];
  const fmt = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const today = d.toDateString() === new Date().toDateString();
    const opts = today ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
    return d.toLocaleString(getLang(), opts);
  };
  return html`<div class="pr-host-audit" data-testid="host-audit">
    <div class="pr-host-audit-bar">
      <select class="pr-select is-sm" data-hostfield="audit-host" aria-label="${t('hosts.act.all')}">
        <option value="" ${auditHost ? '' : 'selected'}>${t('hosts.act.all')}</option>
        ${hosts.map((h) => html`<option value="${h.id}" ${auditHost === h.id ? 'selected' : ''}>${h.label}</option>`)}
      </select>
      <span class="pr-grow"></span>
      <button type="button" class="pv-btn is-sm" data-hostact="audit-clear" ${audit?.length ? '' : 'disabled'}>${icon('trash', 12)}<span>${t('hosts.act.clear')}</span></button>
    </div>
    ${auditErr ? html`<div class="pr-skill-err">${auditErr}</div>` : ''}
    ${audit == null
      ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>`
      : audit.length
        ? html`<ol class="pr-host-audit-list">${audit.map(
            (e) => html`<li data-decision="${e.decision}">
              <span class="pr-ha-time">${fmt(e.ts)}</span>
              <span class="pr-ha-host">${(hosts.find((h) => h.id === e.host) || {}).label || e.host}</span>
              <span class="pr-ha-what pr-mono" title="${e.command || e.path || e.tool}">${e.command ? `$ ${e.command}` : `${t(`verb.${e.tool}`)} ${e.path || ''}`}</span>
              <span class="pr-ha-dec">${t(`hosts.dec.${e.decision}`)}${e.exit != null && e.exit !== 0 ? html` · <b>exit ${e.exit}</b>` : ''}</span>
            </li>`,
          )}</ol>`
        : html`<div class="pr-host-audit-empty">${t('hosts.act.empty')}</div>`}
  </div>`;
}

function row(label, desc, control) {
  return html`<div class="pr-set-row"><div class="pr-set-copy"><div class="pr-set-label">${label}</div>${desc ? html`<div class="pr-set-desc">${desc}</div>` : ''}</div><div class="pr-set-ctrl">${control}</div></div>`;
}

function allHostsHtml(config) {
  const s = cfgSsh(config);
  const sw = (field, on) => html`<button type="button" class="ag-v2-switch pr-switch" data-hostact="switch" data-field="${field}" data-on="${!!on}" aria-pressed="${!!on}"></button>`;
  return html`<section class="pr-set-card" data-card="hosts-all">
    <div class="pr-set-card-title">${icon('server', 14)}<span>${t('hosts.adv.title')}</span></div>
    ${row(
      t('hosts.adv.idle'),
      t('hosts.adv.idleDesc'),
      html`<select class="pr-select" data-hostfield="idle_close_mins">${IDLE_CHOICES.map((n) => html`<option value="${n}" ${Number(s.idle_close_mins) === n ? 'selected' : ''}>${n ? t('hosts.adv.mins', { n }) : t('hosts.adv.never')}</option>`)}</select>`,
    )}
    ${row(t('hosts.adv.lists'), t('hosts.adv.listsDesc'), html`<button type="button" class="pv-btn is-sm" data-hostact="rules">${icon('pencil', 12)}<span>${t('hosts.adv.edit')}</span></button>`)}
    ${row(t('hosts.adv.audit'), t('hosts.adv.auditDesc'), sw('audit', s.audit))}
    ${row(
      t('hosts.act.title'),
      s.audit ? t('hosts.act.desc') : t('hosts.act.off'),
      html`<button type="button" class="pv-btn is-sm" data-hostact="audit" aria-expanded="${showAudit}" data-testid="host-audit-toggle">${icon(showAudit ? 'chevron-up' : 'history', 12)}<span>${t('hosts.act.show')}</span></button>`,
    )}
    ${auditHtml()}
  </section>`;
}

export function hostsPageHtml(config) {
  const list = hostState.list;
  return html`
    <div class="pr-skill-head">
      <p class="pr-set-desc pr-skill-intro">${t('hosts.intro')}</p>
      <div class="pr-skill-tools">
        <button type="button" class="pr-btn" data-hostact="import" data-testid="hosts-import">${icon('download', 13)}<span>${t('hosts.import')}</span></button>
        <button type="button" class="pr-btn is-primary" data-hostact="add" data-testid="hosts-add">${icon('plus', 13)}<span>${t('hosts.add')}</span></button>
      </div>
    </div>
    ${IS_WIN ? html`<div class="pr-host-note">${icon('info', 13)}<span>${t('hosts.win')}</span></div>` : ''}
    ${hostState.error ? html`<div class="pr-skill-err">${hostState.error}</div>` : ''}
    ${list == null ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>` : ''}
    ${list && !list.length
      ? html`<section class="pr-set-card pr-skill-none">
          <div class="pr-skill-none-title">${t('hosts.none')}</div>
          <p class="pr-set-desc">${t('hosts.noneDesc')}</p>
        </section>`
      : ''}
    ${list && list.length ? html`<section class="pr-set-card pr-host-list" data-card="hosts">${list.map(hostCardHtml)}</section>` : ''}
    ${list ? allHostsHtml(config) : ''}`;
}

async function runTest(id, payload) {
  tests.set(id, { busy: true });
  open.add(id);
  rerender();
  let result;
  try {
    result = await transport.call('ssh_test', payload);
  } catch (e) {
    result = { ok: false, error: { code: 'other', message: String(e?.message || e) } };
  }
  tests.set(id, { busy: false, result });
  rerender();
  loadHosts();
  return result;
}

async function saveSettings(config, patch) {
  const next = { ...cfgSsh(config), ...patch };
  for (const k of Object.keys(next)) if (next[k] == null) delete next[k];
  try {
    await transport.call('save_ssh_settings', { ssh: next });
    emit('reload-config', () => rerender());
  } catch (e) {
    emit('toast', { level: 'error', text: String(e?.message || e) });
  }
}

/** Clicks in the section. True when handled. */
export async function onHostsClick(e, config) {
  const b = e.target.closest('[data-hostact]');
  if (!b) return false;
  const id = b.closest('[data-host]')?.dataset.host;
  const h = hostState.list?.find((x) => x.id === id);
  switch (b.dataset.hostact) {
    case 'expand':
      if (open.has(id)) open.delete(id);
      else open.add(id);
      rerender();
      break;
    case 'test':
      await runTest(id, { id });
      break;
    case 'connect':
      tests.delete(id);
      await connectHost(id);
      break;
    case 'disconnect':
      tests.delete(id);
      await disconnectHost(id);
      break;
    case 'edit':
      if (h) openForm(h);
      break;
    case 'add':
      openForm(null);
      break;
    case 'import':
      openImport();
      break;
    case 'remove': {
      const ok = await confirmDialog({ title: t('hosts.removeTitle', { name: h?.label || id }), body: t('hosts.removeBody'), confirm: t('hosts.remove'), danger: true });
      if (!ok) break;
      open.delete(id);
      tests.delete(id);
      try {
        await transport.call('delete_ssh_host', { id });
      } catch (err) {
        emit('toast', { level: 'error', text: String(err?.message || err) });
      }
      loadHosts();
      break;
    }
    case 'switch':
      await saveSettings(config, { [b.dataset.field]: b.dataset.on !== 'true' });
      break;
    case 'rules':
      openRules(config);
      break;
    case 'audit':
      showAudit = !showAudit;
      if (showAudit) {
        audit = null;
        loadAudit();
      }
      rerender();
      break;
    case 'audit-clear': {
      const ok = await confirmDialog({ title: t('hosts.act.clearTitle'), body: t('hosts.act.clearBody'), confirm: t('hosts.act.clear'), danger: true });
      if (!ok) break;
      await transport.call('ssh_audit_clear', {}).catch(() => {});
      loadAudit();
      break;
    }
    default:
      return false;
  }
  return true;
}

/** Changes in the section (selects). True when handled. */
export function onHostsChange(e, config) {
  const f = e.target.closest('[data-hostfield]');
  if (!f) return false;
  if (f.dataset.hostfield === 'audit-host') {
    auditHost = f.value;
    loadAudit();
  } else if (f.dataset.hostfield === 'idle_close_mins') {
    saveSettings(config, { idle_close_mins: Number(f.value) });
  }
  return true;
}

// ── Modals ──────────────────────────────────────────────────────────────────

function modal(inner, { onSubmit, testid, wide = false }) {
  const layer = document.createElement('div');
  layer.className = 'pr-modal-layer pv-layer';
  layer.dataset.testid = testid;
  setHtml(layer, html`<div class="pr-modal-scrim" data-close></div><form class="pv-pal pr-mcp-form pr-host-form ${wide ? 'is-wide' : ''}" data-step="form" role="dialog" aria-modal="true" novalidate>${inner}</form>`);
  document.getElementById('stage').appendChild(layer);
  const close = () => {
    layer.dataset.closing = '1';
    setTimeout(() => layer.remove(), 150);
  };
  layer.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) close();
  });
  layer.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  layer.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = await onSubmit(layer.querySelector('form'), e.submitter);
    const box = layer.querySelector('.pr-mcp-formerr');
    if (err) {
      box.textContent = err;
      box.hidden = false;
    } else if (err !== null) close();
  });
  return { layer, close };
}

const field = (label, ctrl, hint = '') =>
  html`<label class="pv-field"><span class="pv-field-label">${label}</span><span class="pv-field-ctrl">${ctrl}${hint ? html`<span class="pr-mcp-hint">${hint}</span>` : ''}</span></label>`;

const toggleRow = (name, label, desc, on) =>
  html`<div class="pr-host-opt"><div class="pr-host-opt-text"><div class="pr-set-label">${label}</div><div class="pr-set-desc">${desc}</div></div>
    <button type="button" class="ag-v2-switch pr-switch" data-opt="${name}" data-on="${!!on}" aria-pressed="${!!on}"></button></div>`;

let aliasCache = null;

async function aliases() {
  if (aliasCache) return aliasCache;
  try {
    aliasCache = await transport.call('ssh_import_candidates', {});
  } catch {
    aliasCache = [];
  }
  setTimeout(() => (aliasCache = null), 30_000);
  return aliasCache;
}

function openForm(h) {
  const c = h?.host || {};
  const state = { source: c.hostname ? 'manual' : 'config', access: c.access || 'ask', prod: !!(c.tint && String(c.tint).trim()), sudo: !!c.sudo, login: !!c.login_shell, testing: false, test: null };
  const formHtml = (cands) => html`
    <div class="pv-form-head"><span class="pv-logo is-glyph">${icon('server', 20)}</span><div class="pv-form-titles"><h2 class="pv-serif">${h ? t('hosts.editTitle', { name: h.label }) : t('hosts.addTitle')}</h2></div><button type="button" class="pv-x" data-close aria-label="${t('common.cancel')}">${icon('x', 14)}</button></div>
    <div class="pv-form-body">
      ${field(t('hosts.f.label'), html`<input class="pv-input" name="label" value="${c.label || ''}" placeholder="${t('hosts.f.labelPh')}" autocomplete="off" spellcheck="false" />`)}
      ${field(t('hosts.f.source'), html`<span class="pv-seg" role="group"><button type="button" data-src="config" aria-pressed="${state.source === 'config'}">${t('hosts.f.fromConfig')}</button><button type="button" data-src="manual" aria-pressed="${state.source === 'manual'}">${t('hosts.f.manual')}</button></span>`)}
      <div class="pr-mcp-k" data-k="config" ${state.source === 'config' ? '' : 'hidden'}>
        ${field(
          t('hosts.f.alias'),
          cands.length
            ? html`<select class="pr-select pv-input" name="alias">${!c.alias || cands.some((x) => x.alias === c.alias) ? '' : html`<option value="${c.alias}" selected>${c.alias}</option>`}${cands.map((x) => html`<option value="${x.alias}" ${x.alias === c.alias ? 'selected' : ''}>${x.alias} — ${x.user ? `${x.user}@` : ''}${x.hostname || x.alias}${x.port && x.port !== 22 ? `:${x.port}` : ''}</option>`)}</select>`
            : html`<input class="pv-input pr-mono" name="alias" value="${c.alias || ''}" placeholder="${t('hosts.f.aliasNone')}" autocomplete="off" spellcheck="false" />`,
          t('hosts.f.aliasHint'),
        )}
      </div>
      <div class="pr-mcp-k" data-k="manual" ${state.source === 'manual' ? '' : 'hidden'}>
        ${field(t('hosts.f.hostname'), html`<input class="pv-input pr-mono" name="hostname" value="${c.hostname || ''}" placeholder="203.0.113.10" autocomplete="off" spellcheck="false" />`)}
        <div class="pr-host-pair">
          ${field(t('hosts.f.user'), html`<input class="pv-input pr-mono" name="user" value="${c.user || ''}" placeholder="deploy" autocomplete="off" spellcheck="false" />`)}
          ${field(t('hosts.f.port'), html`<input class="pv-input pr-mono" name="port" value="${c.port || ''}" placeholder="22" inputmode="numeric" autocomplete="off" />`)}
        </div>
        ${field(t('hosts.f.key'), html`<input class="pv-input pr-mono" name="identity_file" value="${c.identity_file || ''}" placeholder="~/.ssh/id_ed25519" autocomplete="off" spellcheck="false" />`, t('hosts.f.keyHint'))}
        ${field(t('hosts.f.jump'), html`<input class="pv-input pr-mono" name="proxy_jump" value="${c.proxy_jump || ''}" placeholder="${t('hosts.f.optional')}" autocomplete="off" spellcheck="false" />`, t('hosts.f.jumpHint'))}
      </div>
      ${field(
        t('hosts.f.access'),
        html`<span class="pv-seg" role="group" data-testid="host-access">${['read_only', 'ask', 'trusted'].map((a) => html`<button type="button" data-access="${a}" aria-pressed="${state.access === a}">${t(`hosts.access.${a}`)}</button>`)}</span>`,
        html`<span data-access-desc>${t(`hosts.accessDesc.${state.access}`)}</span>`,
      )}
      ${field(t('hosts.f.dir'), html`<input class="pv-input pr-mono" name="default_dir" value="${c.default_dir || ''}" placeholder="/srv/app" autocomplete="off" spellcheck="false" />`, t('hosts.f.dirHint'))}
      <details class="pr-host-more" ${state.prod || state.sudo || state.login ? 'open' : ''}>
        <summary>${icon('chevron-right', 12)}<span>${t('hosts.f.more')}</span></summary>
        ${toggleRow('prod', t('hosts.f.prod'), t('hosts.f.prodDesc'), state.prod)}
        ${toggleRow('sudo', t('hosts.f.sudo'), t('hosts.f.sudoDesc'), state.sudo)}
        ${toggleRow('login', t('hosts.f.login'), t('hosts.f.loginDesc'), state.login)}
      </details>
      <div class="pr-host-formtest" data-test></div>
      <div class="pr-mcp-formerr" role="alert" hidden></div>
    </div>
    <div class="pv-form-foot"><span class="pv-foot-note">${t('hosts.f.note')}</span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn" data-act="test" data-testid="host-form-test">${t('hosts.test')}</button><button type="submit" class="pv-btn is-ink" data-act="save" data-testid="host-form-save">${t('hosts.f.save')}</button></div>`;

  const collect = (form) => {
    const v = (n) => form.elements[n]?.value?.trim() || '';
    const host = { label: v('label') || null, access: state.access, default_dir: v('default_dir'), login_shell: state.login, sudo: state.sudo, tint: state.prod ? 'red' : null };
    if (state.source === 'config') host.alias = v('alias') || null;
    else {
      host.hostname = v('hostname') || null;
      host.user = v('user') || null;
      host.port = v('port') ? Number(v('port')) : null;
      host.identity_file = v('identity_file') || null;
      host.proxy_jump = v('proxy_jump') || null;
    }
    // Keep what this form doesn't edit.
    for (const k of ['allow', 'deny']) if (c[k]) host[k] = c[k];
    return host;
  };

  const { layer } = modal(html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>`, {
    testid: 'host-form',
    onSubmit: async (form, submitter) => {
      const host = collect(form);
      if (!host.alias && !host.hostname) return t('hosts.f.err.need');
      if (host.port != null && !(host.port >= 1 && host.port <= 65535)) return t('hosts.f.err.port');
      if (submitter?.dataset.act === 'test') {
        const box = form.querySelector('[data-test]');
        setHtml(box, html`<div class="pr-host-test is-busy"><span class="pr-spin is-xs"></span><span>${t('hosts.testing')}</span></div>`);
        form.querySelector('.pr-mcp-formerr').hidden = true;
        const key = '__form';
        tests.delete(key);
        let result;
        try {
          result = await transport.call('ssh_test', { host });
        } catch (e) {
          result = { ok: false, error: { code: 'other', message: String(e?.message || e) } };
        }
        tests.set(key, { busy: false, result });
        setHtml(box, testHtml(key));
        tests.delete(key);
        return null; // stay open
      }
      try {
        const saved = await transport.call('save_ssh_host', { id: h?.id || null, old_id: h?.id || null, host });
        if (saved?.id) open.add(saved.id);
      } catch (e) {
        let msg = String(e?.message || e);
        try {
          const j = JSON.parse(msg);
          const f = j.field;
          const label = { hostname: t('hosts.f.hostname'), alias: t('hosts.f.alias'), user: t('hosts.f.user'), proxy_jump: t('hosts.f.jump'), identity_file: t('hosts.f.key') }[f];
          msg = label ? `${label}${getLang() === 'en' ? ': ' : '：'}${t('hosts.f.err.token')}` : t(`hosts.f.err.${f}`) !== `hosts.f.err.${f}` ? t(`hosts.f.err.${f}`) : j.message || msg;
        } catch {}
        return msg;
      }
      loadHosts();
      return '';
    },
  });
  layer.addEventListener('click', (e) => {
    const src = e.target.closest('[data-src]');
    if (src) {
      state.source = src.dataset.src;
      for (const b of layer.querySelectorAll('[data-src]')) b.setAttribute('aria-pressed', String(b.dataset.src === state.source));
      for (const box of layer.querySelectorAll('.pr-mcp-k')) box.hidden = box.dataset.k !== state.source;
      return;
    }
    const acc = e.target.closest('[data-access]');
    if (acc) {
      state.access = acc.dataset.access;
      for (const b of layer.querySelectorAll('[data-access]')) b.setAttribute('aria-pressed', String(b.dataset.access === state.access));
      const d = layer.querySelector('[data-access-desc]');
      if (d) d.textContent = t(`hosts.accessDesc.${state.access}`);
      return;
    }
    const opt = e.target.closest('[data-opt]');
    if (opt) {
      state[opt.dataset.opt] = opt.dataset.on !== 'true';
      opt.dataset.on = String(state[opt.dataset.opt]);
      opt.setAttribute('aria-pressed', opt.dataset.on);
    }
  });
  aliases().then((cands) => {
    const form = layer.querySelector('form');
    if (!form) return;
    const usable = (cands || []).filter((x) => !x.already || x.alias === c.alias);
    if (!h && !usable.length && !c.alias) {
      state.source = 'manual';
    }
    setHtml(form, formHtml(usable));
    requestAnimationFrame(() => form.querySelector('[name="label"]')?.focus());
  });
}

function openImport() {
  const picked = new Set();
  let cands = null;
  const listHtml = () =>
    cands == null
      ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>`
      : cands.length
        ? html`<div class="pr-host-import">${cands.map(
            (x) => html`<button type="button" class="pr-host-cand" role="checkbox" aria-checked="${picked.has(x.alias)}" data-alias="${x.alias}" ${x.already ? 'disabled' : ''} data-testid="host-cand">
              <span class="pp-host-check">${picked.has(x.alias) || x.already ? icon('check', 11) : ''}</span>
              <span class="pr-host-cand-text"><b>${x.alias}</b><small class="pr-mono">${x.user ? `${x.user}@` : ''}${x.hostname || x.alias}${x.port && x.port !== 22 ? `:${x.port}` : ''}${x.proxy_jump ? ` · ${t('hosts.jump', { h: x.proxy_jump })}` : ''}</small></span>
              ${x.already ? html`<span class="pr-host-cand-tag">${t('hosts.already')}</span>` : ''}
            </button>`,
          )}</div>`
        : html`<p class="pr-set-desc">${t('hosts.importNone')}</p>`;
  const inner = () => html`
    <div class="pv-form-head"><span class="pv-logo is-glyph">${icon('download', 20)}</span><div class="pv-form-titles"><h2 class="pv-serif">${t('hosts.importTitle')}</h2></div><button type="button" class="pv-x" data-close aria-label="${t('common.cancel')}">${icon('x', 14)}</button></div>
    <div class="pv-form-body">
      <p class="pr-set-desc" style="margin:0">${t('hosts.importDesc')}</p>
      <div data-list>${listHtml()}</div>
      <div class="pr-mcp-formerr" role="alert" hidden></div>
    </div>
    <div class="pv-form-foot"><span></span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink" data-testid="hosts-import-go" ${picked.size ? '' : 'disabled'}>${t('hosts.importGo', { n: picked.size })}</button></div>`;
  const { layer } = modal(inner(), {
    testid: 'host-import',
    onSubmit: async () => {
      const failed = [];
      for (const alias of picked) {
        try {
          await transport.call('save_ssh_host', { host: { alias, label: alias, access: 'ask' } });
        } catch (e) {
          failed.push(`${alias}: ${e?.message || e}`);
        }
      }
      loadHosts();
      if (failed.length) return failed.join('\n');
      emit('toast', { level: 'success', text: t('hosts.imported', { n: picked.size }) });
      return '';
    },
  });
  const redraw = () => {
    const form = layer.querySelector('form');
    if (form) setHtml(form, inner());
  };
  layer.addEventListener('click', (e) => {
    const b = e.target.closest('[data-alias]');
    if (!b || b.disabled) return;
    if (picked.has(b.dataset.alias)) picked.delete(b.dataset.alias);
    else picked.add(b.dataset.alias);
    redraw();
  });
  aliasCache = null;
  aliases().then((list) => {
    cands = list || [];
    for (const x of cands) if (!x.already) picked.add(x.alias);
    redraw();
  });
}

function openRules(config) {
  const s = config?.ssh || {};
  const lines = (v) => (Array.isArray(v) ? v.join('\n') : '');
  modal(
    html`
      <div class="pv-form-head"><span class="pv-logo is-glyph">${icon('shield-check', 20)}</span><div class="pv-form-titles"><h2 class="pv-serif">${t('hosts.adv.rulesTitle')}</h2></div><button type="button" class="pv-x" data-close aria-label="${t('common.cancel')}">${icon('x', 14)}</button></div>
      <div class="pv-form-body">
        ${field(t('hosts.adv.readAllow'), html`<textarea class="pv-input pv-textarea pr-mono" name="read_allow" rows="8" spellcheck="false">${lines(s.read_allow)}</textarea>`, t('hosts.adv.readAllowHint'))}
        ${field(t('hosts.adv.deny'), html`<textarea class="pv-input pv-textarea pr-mono" name="deny" rows="5" spellcheck="false">${lines(s.deny)}</textarea>`, t('hosts.adv.denyHint'))}
        <div class="pr-mcp-formerr" role="alert" hidden></div>
      </div>
      <div class="pv-form-foot"><button type="submit" class="pv-btn" data-act="reset">${t('hosts.adv.reset')}</button><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink" data-act="save">${t('hosts.f.save')}</button></div>`,
    {
      testid: 'host-rules',
      wide: true,
      onSubmit: async (form, submitter) => {
        const split = (n) => form.elements[n].value.split('\n').map((x) => x.trim()).filter(Boolean);
        const patch = submitter?.dataset.act === 'reset' ? { read_allow: null, deny: null } : { read_allow: split('read_allow'), deny: split('deny') };
        const next = { ...cfgSsh(config), ...patch };
        for (const k of Object.keys(next)) if (next[k] == null) delete next[k];
        try {
          await transport.call('save_ssh_settings', { ssh: next });
        } catch (e) {
          return String(e?.message || e);
        }
        emit('reload-config', () => rerender());
        return '';
      },
    },
  );
}
