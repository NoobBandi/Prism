// Settings › SSH Hosts: the saved hosts as rows of one card (state, access,
// connect, and a menu to test, edit or remove), the Hosts of ~/.ssh/config
// that aren't added yet, settings for every host (idle close, the remote
// command rules, the activity log) and the log itself. The list is after
// Codex's SSH connections; the form's one host field, which also takes a
// pasted ssh command, is after Claude's and Antigravity's dialogs.

import { emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { hostState, loadHosts, statusOf, STATE_TONE, connectHost, disconnectHost } from './hosts.js';
import { openMenuAt, writeClipboard } from './contextmenu.js';
import { parseTarget, targetText, isCommand } from './ssh-target.js';

const IS_WIN = /Win/.test(navigator.platform || navigator.userAgent);
const IDLE_CHOICES = [5, 15, 30, 60, 0];

let rerender = () => {};
const FOUND_SHOWN = 5; // Hosts of the ssh config listed before 「再顯示」

let found = null; // Hosts of ~/.ssh/config (null: not read yet)
let allFound = false;
const adding = new Set(); // aliases being added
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
  loadFound();
  if (showAudit) loadAudit();
}

async function loadFound() {
  try {
    found = (await transport.call('ssh_import_candidates', {})) || [];
  } catch {
    found = found || [];
  }
  rerender();
  return found;
}

/** Hosts of the ssh config no saved host stands for, by alias or address. */
function notAdded() {
  const list = hostState.list || [];
  const key = (user, host, port) => `${user || ''}@${host || ''}:${port || 22}`.toLowerCase();
  const names = new Set(list.flatMap((h) => [h.host?.alias, h.host?.hostname]).filter(Boolean));
  const addresses = new Set(list.filter((h) => h.host?.hostname).map((h) => key(h.host.user, h.host.hostname, h.host.port)));
  return (found || []).filter((x) => !names.has(x.alias) && !addresses.has(key(x.user, x.hostname, x.port)));
}

const foundTarget = (x) => `${targetText({ ...x, alias: null, hostname: x.hostname || x.alias })}${x.proxy_jump ? ` · ${t('hosts.jump', { h: x.proxy_jump })}` : ''}`;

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

function testHtml(id, { facts = true, close = false } = {}) {
  const tr = tests.get(id);
  if (!tr) return '';
  if (tr.busy) return html`<div class="pr-host-test is-busy"><span class="pr-spin is-xs"></span><span>${t('hosts.testing')}</span></div>`;
  const r = tr.result || {};
  if (!r.ok) return errHtml(r.error);
  const eff = r.effective || {};
  const via = eff.proxyjump && eff.proxyjump !== 'none' ? ` ${t('hosts.jump', { h: eff.proxyjump })}` : '';
  const effLine = eff.hostname ? `${eff.user ? `${eff.user}@` : ''}${eff.hostname}${eff.port && eff.port !== '22' ? `:${eff.port}` : ''}${via}` : '';
  return html`<div class="pr-host-test is-ok" data-testid="host-test-ok">
    <div class="pr-host-test-title">${icon('check-circle', 13)}<span>${t('hosts.testOk', { n: r.latency_ms ?? '—' })}</span>${close ? html`<button type="button" class="pr-host-x" data-hostact="test-close" aria-label="${t('common.close')}">${icon('x', 12)}</button>` : ''}</div>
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

/** What is known about a host, in one quiet line: system, folder, use. */
function aboutLine(h) {
  return [factsLine(h.facts), h.host?.default_dir, h.used_by ? t('hosts.usedBy', { n: h.used_by }) : ''].filter(Boolean).join(' · ');
}

function hostCardHtml(h) {
  const st = statusOf(h.id);
  const state = st.state || 'idle';
  const tone = STATE_TONE[state] || 'off';
  const cfg = h.host || {};
  const tr = tests.get(h.id);
  const busy = state === 'connecting' || !!tr?.busy;
  const access = accessKey(h);
  const about = aboutLine(h);
  const target = `${targetText(cfg)}${cfg.proxy_jump ? ` · ${t('hosts.jump', { h: cfg.proxy_jump })}` : ''}`;
  const note = tr && !tr.busy ? testHtml(h.id, { facts: !h.facts, close: true }) : state === 'failed' ? errHtml(st.error) : '';
  return html`<div class="pr-host-card" data-host="${h.id}" data-state="${state}" data-prod="${access === 'production'}" data-testid="host-card">
    <div class="pr-host-row">
      <span class="pr-host-tile" aria-hidden="true">${icon('server', 16)}</span>
      <div class="pr-host-copy">
        <div class="pr-host-name">${h.label}</div>
        <div class="pr-host-line">
          <span class="pr-mcp-dot" data-tone="${busy ? 'busy' : tone}" aria-hidden="true">${busy ? html`<span class="pr-spin is-xs"></span>` : ''}</span>
          <span class="pr-host-state" data-testid="host-state">${busy ? t('hosts.state.connecting') : stateLine(h)}</span>
          <span class="pr-host-sep" aria-hidden="true">·</span>
          <span class="pr-host-target pr-mono pr-selectable" title="${target}">${target}</span>
        </div>
        ${about ? html`<div class="pr-host-about" title="${about}" data-testid="host-about">${about}</div>` : ''}
      </div>
      <div class="pr-host-ctrl">
        <button type="button" class="pr-host-access" data-hostact="access" data-access-now="${access}" aria-haspopup="menu" aria-expanded="false" aria-label="${t('hosts.f.access')}: ${t(`hosts.access.${access}`)}" title="${t(`hosts.accessDesc.${access}`)}" data-testid="host-access-now"><span>${t(`hosts.access.${access}`)}</span>${icon('chevron-down', 11)}</button>
        <button type="button" class="pr-host-menu" data-hostact="more" aria-haspopup="menu" aria-expanded="false" aria-label="${t('hosts.more', { name: h.label })}" data-testid="host-more">${icon('more', 16)}</button>
        ${state === 'connected'
          ? html`<button type="button" class="pv-btn pr-host-go is-quiet" data-hostact="disconnect" data-testid="host-disconnect" ${busy ? 'disabled' : ''}>${t('hosts.disconnect')}</button>`
          : html`<button type="button" class="pv-btn pr-host-go" data-hostact="connect" data-testid="host-connect" ${busy ? 'disabled' : ''}>${t(state === 'failed' ? 'hosts.reconnect' : 'hosts.connect')}</button>`}
      </div>
    </div>
    ${note ? html`<div class="pr-host-under">${note}</div>` : ''}
  </div>`;
}

/** Hosts of ~/.ssh/config that can be added with one click. */
function foundHtml() {
  const list = notAdded();
  if (!list.length) return '';
  const shown = allFound ? list : list.slice(0, FOUND_SHOWN);
  return html`<section class="pr-host-sec" data-card="hosts-found" data-testid="hosts-found">
    <div class="pr-host-sechead">
      <div><h3 class="pr-host-h">${t('hosts.found')}</h3><p class="pr-set-desc">${t('hosts.foundDesc')}</p></div>
      ${list.length > 1 ? html`<button type="button" class="pv-btn" data-hostact="add-all" ${adding.size ? 'disabled' : ''} data-testid="hosts-add-all">${t('hosts.addAll', { n: list.length })}</button>` : ''}
    </div>
    <div class="pr-host-box">
      ${shown.map(
        (x) => html`<div class="pr-host-row is-found" data-alias="${x.alias}" data-testid="host-found">
          <span class="pr-host-tile" aria-hidden="true">${icon('terminal', 16)}</span>
          <div class="pr-host-copy">
            <div class="pr-host-name">${x.alias}</div>
            <div class="pr-host-line"><span class="pr-host-target pr-mono" title="${foundTarget(x)}">${foundTarget(x)}</span></div>
          </div>
          <div class="pr-host-ctrl"><button type="button" class="pv-btn pr-host-go" data-hostact="add-found" ${adding.has(x.alias) ? 'disabled' : ''}>${t('hosts.addOne')}</button></div>
        </div>`,
      )}
      ${list.length > shown.length ? html`<button type="button" class="pr-host-showall" data-hostact="show-found">${t('hosts.showMore', { n: list.length - shown.length })}</button>` : ''}
    </div>
  </section>`;
}

/** Add Hosts of the ssh config by alias: later edits to the file still apply. */
async function addFound(items) {
  const failed = [];
  for (const x of items) adding.add(x.alias);
  rerender();
  for (const x of items) {
    try {
      await transport.call('save_ssh_host', { host: { alias: x.alias, label: x.alias, access: 'ask' } });
    } catch (e) {
      failed.push(`${x.alias}: ${e?.message || e}`);
    }
  }
  await loadHosts();
  adding.clear();
  rerender();
  if (failed.length) emit('toast', { level: 'error', text: failed.join('\n') });
  else if (items.length > 1) emit('toast', { level: 'success', text: t('hosts.imported', { n: items.length }) });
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
  const sw = (field, on) => html`<button type="button" class="ag-v2-switch pr-switch" data-hostact="switch" data-field="${field}" data-on="${!!on}" aria-pressed="${!!on}" aria-label="${t(`hosts.adv.${field}`)}"></button>`;
  return html`<section class="pr-set-card" data-card="hosts-all">
    <div class="pr-set-card-title">${icon('server', 14)}<span>${t('hosts.adv.title')}</span></div>
    ${row(
      t('hosts.adv.idle'),
      t('hosts.adv.idleDesc'),
      html`<select class="pr-select" data-hostfield="idle_close_mins">${IDLE_CHOICES.map((n) => html`<option value="${n}" ${Number(s.idle_close_mins) === n ? 'selected' : ''}>${n ? t('hosts.adv.mins', { n }) : t('hosts.adv.never')}</option>`)}</select>`,
    )}
    ${row(t('hosts.adv.lists'), t('hosts.adv.listsDesc'), html`<button type="button" class="pv-btn is-sm" data-hostact="rules">${t('hosts.adv.edit')}</button>`)}
    ${row(
      t('hosts.adv.audit'),
      t('hosts.adv.auditDesc'),
      html`<button type="button" class="pv-btn is-sm" data-hostact="audit" aria-expanded="${showAudit}" data-testid="host-audit-toggle">${t(showAudit ? 'hosts.act.hide' : 'hosts.act.show')}</button>${sw('audit', s.audit)}`,
    )}
    ${auditHtml()}
  </section>`;
}

export function hostsPageHtml(config) {
  const list = hostState.list;
  return html`
    <section class="pr-host-sec">
      <div class="pr-host-sechead">
        <div><h3 class="pr-host-h is-page">${t('settings.hosts')}</h3><p class="pr-set-desc">${t('hosts.intro')}</p></div>
        <button type="button" class="pv-btn is-ink" data-hostact="add" data-testid="hosts-add">${icon('plus', 13)}<span>${t('hosts.add')}</span></button>
      </div>
      ${IS_WIN ? html`<div class="pr-host-note">${icon('info', 13)}<span>${t('hosts.win')}</span></div>` : ''}
      ${hostState.error ? html`<div class="pr-skill-err">${hostState.error}</div>` : ''}
      ${list == null ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>` : ''}
      ${list && !list.length
        ? html`<div class="pr-host-box is-empty" data-testid="hosts-none">
            <span class="pr-host-tile" aria-hidden="true">${icon('server', 18)}</span>
            <div class="pr-host-name">${t('hosts.none')}</div>
            <p class="pr-set-desc">${t('hosts.noneDesc')}</p>
          </div>`
        : ''}
      ${list && list.length ? html`<div class="pr-host-box pr-host-list" data-card="hosts">${list.map(hostCardHtml)}</div>` : ''}
    </section>
    ${list ? foundHtml() : ''}
    ${list ? allHostsHtml(config) : ''}`;
}

async function runTest(id, payload) {
  tests.set(id, { busy: true });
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

/** The host's config with another access level (正式環境 is `ask` + a tint). */
function withAccess(c, access) {
  const prod = access === 'production';
  return { ...c, access: prod ? 'ask' : access, tint: prod ? c.tint || 'red' : null };
}

async function setAccess(h, access) {
  if (accessKey(h) === access) return;
  try {
    await transport.call('save_ssh_host', { id: h.id, old_id: h.id, host: withAccess(h.host || {}, access) });
  } catch (e) {
    emit('toast', { level: 'error', text: String(e?.message || e) });
  }
  loadHosts();
}

const ACCESS_ICON = { read_only: 'file', production: 'shield-alert', ask: 'shield', trusted: 'shield-check' };

function accessMenu(btn, h, focus) {
  openMenuAt(
    btn,
    ACCESS.map((a) => ({ id: `access-${a}`, label: t(`hosts.access.${a}`), desc: t(`hosts.accessDesc.${a}`), icon: ACCESS_ICON[a], checked: accessKey(h) === a, run: () => setAccess(h, a) })),
    { focus },
  );
}

/** The same connection as a command for a terminal. */
function sshCommand(c) {
  const q = (s) => (/^[\w@%+=:,./~[\]-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
  const host = c.alias || c.hostname || '';
  return ['ssh', c.port && c.port !== 22 ? `-p ${c.port}` : '', c.identity_file ? `-i ${q(c.identity_file)}` : '', c.proxy_jump ? `-J ${q(c.proxy_jump)}` : '', q(`${c.user ? `${c.user}@` : ''}${host}`)].filter(Boolean).join(' ');
}

function moreMenu(btn, h, focus) {
  openMenuAt(
    btn,
    [
      { id: 'edit', label: t('hosts.editMenu'), icon: 'pencil', run: () => openForm(h) },
      { id: 'test', label: t('hosts.test'), icon: 'refresh', disabled: !!tests.get(h.id)?.busy, run: () => runTest(h.id, { id: h.id }) },
      { id: 'log', label: t('hosts.showLog'), icon: 'history', run: () => showLog(h.id) },
      { id: 'copy', label: t('hosts.copyCmd'), icon: 'copy', run: () => writeClipboard(sshCommand(h.host || {})) },
      'sep',
      { id: 'remove', label: t('hosts.removeMenu'), icon: 'trash', danger: true, run: () => removeHost(h) },
    ],
    { focus },
  );
}

async function removeHost(h) {
  const ok = await confirmDialog({ title: t('hosts.removeTitle', { name: h.label }), body: t('hosts.removeBody'), confirm: t('hosts.remove'), danger: true });
  if (!ok) return;
  tests.delete(h.id);
  try {
    await transport.call('delete_ssh_host', { id: h.id });
  } catch (err) {
    emit('toast', { level: 'error', text: String(err?.message || err) });
  }
  loadHosts();
}

/** The activity log, of one host. */
function showLog(id) {
  auditHost = id;
  showAudit = true;
  audit = null;
  rerender();
  loadAudit().then(() => document.querySelector('[data-testid="host-audit"]')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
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
    case 'access':
      if (h) accessMenu(b, h, e.detail === 0);
      break;
    case 'more':
      if (h) moreMenu(b, h, e.detail === 0);
      break;
    case 'connect':
      tests.delete(id);
      await connectHost(id);
      // What the host runs is known now.
      loadHosts();
      break;
    case 'disconnect':
      tests.delete(id);
      await disconnectHost(id);
      break;
    case 'test-close':
      tests.delete(id);
      rerender();
      break;
    case 'add':
      openForm(null);
      break;
    case 'add-found': {
      const alias = b.closest('[data-alias]')?.dataset.alias;
      await addFound(notAdded().filter((x) => x.alias === alias));
      break;
    }
    case 'add-all':
      await addFound(notAdded());
      break;
    case 'show-found':
      allFound = true;
      rerender();
      break;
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

/** The 權限 choice a host shows: 正式環境 is an `ask` host with a tint. */
export const accessKey = (h) => (h?.production && h.access !== 'read_only' ? 'production' : h?.access || 'ask');
const ACCESS = ['read_only', 'production', 'ask', 'trusted'];

function openForm(h) {
  const c = h?.host || {};
  // New hosts follow the conversation's approval level (信任).
  let access = h ? accessKey(h) : 'trusted';
  let ignored = []; // parts of a pasted command that aren't kept
  let active = -1; // the suggestion the arrow keys are on

  const { layer } = modal(
    html`
      <div class="pv-form-head"><div class="pv-form-titles"><h2 class="pv-serif">${h ? t('hosts.editTitle', { name: h.label }) : t('hosts.addTitle')}</h2></div><button type="button" class="pv-x" data-close aria-label="${t('common.cancel')}">${icon('x', 14)}</button></div>
      <div class="pv-form-body">
        <label class="pv-field"><span class="pv-field-label">${t('hosts.f.hostname')}</span><span class="pv-field-ctrl pr-host-where">
          <input class="pv-input pr-mono" name="target" value="${targetText(c)}" placeholder="user@host:port" autocomplete="off" autocapitalize="off" spellcheck="false" role="combobox" aria-expanded="false" aria-controls="pr-host-sug" />
          <span class="pr-host-sug" id="pr-host-sug" role="listbox" hidden data-testid="host-suggestions"></span>
          <span class="pr-mcp-hint" data-where data-testid="host-where"></span>
        </span></label>
        ${field(t('hosts.f.label'), html`<input class="pv-input" name="label" value="${c.label || ''}" autocomplete="off" spellcheck="false" />`)}
        <div class="pr-host-own" data-own>
          ${field(t('hosts.f.key'), html`<input class="pv-input pr-mono" name="identity_file" value="${c.identity_file || ''}" placeholder="${t('hosts.f.keyPh')}" autocomplete="off" autocapitalize="off" spellcheck="false" />`, t('hosts.f.keyHint'))}
          ${field(t('hosts.f.jump'), html`<input class="pv-input pr-mono" name="proxy_jump" value="${c.proxy_jump || ''}" placeholder="${t('hosts.f.jumpPh')}" autocomplete="off" autocapitalize="off" spellcheck="false" />`)}
        </div>
        ${field(t('hosts.f.dir'), html`<input class="pv-input pr-mono" name="default_dir" value="${c.default_dir || ''}" placeholder="${t('hosts.f.dirPh')}" autocomplete="off" autocapitalize="off" spellcheck="false" />`, t('hosts.f.dirHint'))}
        ${field(
          t('hosts.f.access'),
          html`<span class="pv-seg" role="group" data-testid="host-access">${ACCESS.map((a) => html`<button type="button" data-access="${a}" aria-pressed="${access === a}">${t(`hosts.access.${a}`)}</button>`)}</span>`,
          html`<span data-access-desc>${t(`hosts.accessDesc.${access}`)}</span>`,
        )}
        <div class="pr-host-formtest" data-test></div>
        <div class="pr-mcp-formerr" role="alert" hidden></div>
      </div>
      <div class="pv-form-foot"><button type="submit" class="pv-btn" data-act="test" data-testid="host-form-test">${t('hosts.test')}</button><span class="pr-grow"></span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink" data-act="save" data-testid="host-form-save">${t(h ? 'hosts.f.save' : 'hosts.add')}</button></div>`,
    {
      testid: 'host-form',
      onSubmit: async (form, submitter) => {
        unpaste();
        const p = parseTarget(input.value);
        if (!p.host) return t('hosts.f.err.need');
        if (p.badPort) return t('hosts.f.err.port');
        const host = collect(p);
        if (submitter?.dataset.act === 'test') {
          const box = form.querySelector('[data-test]');
          setHtml(box, html`<div class="pr-host-test is-busy"><span class="pr-spin is-xs"></span><span>${t('hosts.testing')}</span></div>`);
          form.querySelector('.pr-mcp-formerr').hidden = true;
          const key = '__form';
          let result;
          try {
            result = await transport.call('ssh_test', { host });
          } catch (e) {
            result = { ok: false, error: { code: 'other', message: String(e?.message || e) } };
          }
          tests.set(key, { busy: false, result });
          setHtml(box, testHtml(key));
          tests.delete(key);
          box.scrollIntoView({ block: 'nearest' });
          return null; // stay open
        }
        try {
          await transport.call('save_ssh_host', { id: h?.id || null, old_id: h?.id || null, host });
        } catch (e) {
          let msg = String(e?.message || e);
          try {
            const j = JSON.parse(msg);
            const f = j.field;
            const label = { hostname: t('hosts.f.hostname'), alias: t('hosts.f.hostname'), user: t('hosts.f.user'), proxy_jump: t('hosts.f.jump'), identity_file: t('hosts.f.key') }[f];
            msg = label ? `${label}${getLang() === 'en' ? ': ' : '：'}${t('hosts.f.err.token')}` : t(`hosts.f.err.${f}`) !== `hosts.f.err.${f}` ? t(`hosts.f.err.${f}`) : j.message || msg;
          } catch {}
          return msg;
        }
        if (h) tests.delete(h.id);
        loadHosts();
        return '';
      },
    },
  );
  const form = layer.querySelector('form');
  const input = form.elements.target;
  const sug = layer.querySelector('#pr-host-sug');

  const configHost = (name) => (found || []).find((x) => x.alias === name) || (name && name === c.alias ? { alias: name } : null);

  const collect = (p) => {
    const v = (n) => form.elements[n].value.trim();
    const known = !!configHost(p.host);
    // sudo, the login shell and a host's own rules have no field here; what
    // config.toml says of them is kept.
    return withAccess(
      {
        ...c,
        label: v('label') || null,
        alias: known ? p.host : null,
        hostname: known ? null : p.host,
        user: p.user || null,
        port: p.port,
        identity_file: v('identity_file') || null,
        proxy_jump: v('proxy_jump') || null,
        default_dir: v('default_dir'),
      },
      access,
    );
  };

  /** A pasted `ssh …` becomes `user@host:port`, its key and its jump host. */
  const unpaste = () => {
    if (!isCommand(input.value)) return;
    const p = parseTarget(input.value);
    if (!p.host || p.badPort) return;
    input.value = targetText(p);
    if (p.identity_file) form.elements.identity_file.value = p.identity_file;
    if (p.proxy_jump) form.elements.proxy_jump.value = p.proxy_jump;
    ignored = p.ignored;
    describe();
  };

  /** Under the field: what the address stands for; and which fields show. */
  const describe = () => {
    const p = parseTarget(input.value);
    const x = !isCommand(input.value) && configHost(p.host);
    const own = form.elements;
    // A Host of the ssh config brings its own key and jump host.
    layer.querySelector('[data-own]').hidden = !!x && !own.identity_file.value && !own.proxy_jump.value;
    own.label.placeholder = p.host || t('hosts.f.labelPh');
    setHtml(
      layer.querySelector('[data-where]'),
      x
        ? html`<span class="pr-host-known">${icon('check', 12)}</span>${x.hostname ? t('hosts.f.known', { v: foundTarget({ ...x, user: p.user || x.user, port: p.port || x.port }) }) : t('hosts.f.knownAlias')}`
        : ignored.length
          ? t('hosts.f.ignored', { v: ignored.join(getLang() === 'en' ? ', ' : '、') })
          : t('hosts.f.targetHint'),
    );
  };

  const matches = () => {
    const q = input.value.trim().toLowerCase();
    if (isCommand(q) || q.includes('@')) return [];
    const list = h ? found || [] : notAdded();
    const hits = list.filter((x) => !q || x.alias.toLowerCase().includes(q) || String(x.hostname || '').toLowerCase().includes(q));
    return hits.length === 1 && hits[0].alias.toLowerCase() === q ? [] : hits.slice(0, 6);
  };
  const suggest = (show) => {
    const hits = show ? matches() : [];
    if (active >= hits.length) active = -1;
    sug.hidden = !hits.length;
    input.setAttribute('aria-expanded', String(!!hits.length));
    if (active >= 0) input.setAttribute('aria-activedescendant', `pr-host-sug-${active}`);
    else input.removeAttribute('aria-activedescendant');
    setHtml(sug, html`${hits.map((x, i) => html`<span class="pr-host-sugrow" role="option" id="pr-host-sug-${i}" data-pick="${x.alias}" aria-selected="${i === active}">${icon('terminal', 14)}<b>${x.alias}</b><small class="pr-mono">${foundTarget(x)}</small></span>`)}`);
  };
  const pick = (alias) => {
    input.value = alias;
    ignored = [];
    active = -1;
    suggest(false);
    describe();
  };

  input.addEventListener('input', () => {
    ignored = [];
    active = -1;
    suggest(!!input.value.trim());
    describe();
  });
  input.addEventListener('paste', () => setTimeout(() => (unpaste(), suggest(false))));
  input.addEventListener('blur', () => {
    unpaste();
    suggest(false);
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const n = sug.hidden ? 0 : sug.children.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (n) active = (active + (e.key === 'ArrowDown' ? 1 : n - (active < 0 ? 0 : 1))) % n;
      suggest(true);
    } else if (e.key === 'Enter' && n && active >= 0) {
      e.preventDefault();
      pick(sug.children[active].dataset.pick);
    } else if (e.key === 'Escape' && n) {
      e.preventDefault();
      e.stopPropagation();
      suggest(false);
    }
  });
  // What was said about the old values goes when they change.
  form.addEventListener('input', () => {
    form.querySelector('.pr-mcp-formerr').hidden = true;
    setHtml(form.querySelector('[data-test]'), '');
  });
  // Enter in a field saves (「測試連線」 is the form's first submit button).
  form.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.defaultPrevented || !e.target.matches('input')) return;
    e.preventDefault();
    form.requestSubmit(form.querySelector('[data-act="save"]'));
  });
  // Before the field's blur closes the list.
  sug.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const o = e.target.closest('[data-pick]');
    if (o) pick(o.dataset.pick);
  });
  layer.addEventListener('click', (e) => {
    const acc = e.target.closest('[data-access]');
    if (!acc) return;
    access = acc.dataset.access;
    for (const b of layer.querySelectorAll('[data-access]')) b.setAttribute('aria-pressed', String(b.dataset.access === access));
    layer.querySelector('[data-access-desc]').textContent = t(`hosts.accessDesc.${access}`);
  });
  describe();
  if (found == null) loadFound().then(describe);
  requestAnimationFrame(() => {
    input.focus();
    if (h) input.setSelectionRange(input.value.length, input.value.length);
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
