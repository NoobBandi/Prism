// Settings › MCP servers: the configured servers with their state and tools,
// an add / edit form (local command or remote URL, as in Codex), and import
// from a Claude Desktop style `mcpServers` JSON.

import { emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog } from './dialogs.js';

let list = null; // [{ name, config, status }]
let error = '';
const open = new Set(); // expanded server names
let rerender = () => {};

export function initMcpPage(onChange) {
  rerender = onChange;
  // A server finished starting, failed or changed its tools.
  on('mcp-changed', () => {
    if (list != null) loadMcp();
  });
}

export async function loadMcp() {
  try {
    const res = await transport.call('mcp_list', {});
    list = res?.servers || [];
    error = '';
  } catch (e) {
    error = String(e?.message || e);
    list = list || [];
  }
  rerender();
}

const STATE_TONE = { ready: 'ok', starting: 'busy', failed: 'bad', disabled: 'off' };

function summary(cfg) {
  if (cfg.url) return cfg.url;
  return [cfg.command, ...(cfg.args || [])].filter(Boolean).join(' ');
}

function stateLine(s) {
  const st = s.status?.state || 'starting';
  if (st === 'ready') return t('mcp.tools', { n: (s.status.tools || []).filter((x) => x.enabled !== false).length });
  return t(`mcp.state.${st}`);
}

function serverHtml(s) {
  const st = s.config.enabled === false ? 'disabled' : s.status?.state || 'starting';
  const isOpen = open.has(s.name);
  const tools = s.status?.tools || [];
  return html`<section class="pr-set-card pr-mcp-card" data-name="${s.name}" data-state="${st}" data-open="${isOpen}">
    <div class="pr-mcp-row">
      <button type="button" class="pr-mcp-main" data-mcpact="expand" aria-expanded="${isOpen}">
        <span class="pr-mcp-dot" data-tone="${STATE_TONE[st]}" aria-hidden="true">${st === 'starting' ? html`<span class="pr-spin is-xs"></span>` : ''}</span>
        <span class="pr-mcp-copy">
          <span class="pr-mcp-name">${s.name}<span class="pr-mcp-kind">${s.config.url ? 'HTTP' : 'STDIO'}</span></span>
          <span class="pr-mcp-cmd pr-mono" title="${summary(s.config)}">${summary(s.config)}</span>
        </span>
        <span class="pr-mcp-state">${stateLine({ ...s, status: { ...(s.status || {}), state: st } })}</span>
        ${icon('chevron-down', 13, 'pr-mcp-chev')}
      </button>
      <button type="button" class="ag-v2-switch pr-switch" data-mcpact="toggle" data-on="${s.config.enabled !== false}" aria-pressed="${s.config.enabled !== false}" aria-label="${s.name}"></button>
    </div>
    ${isOpen
      ? html`<div class="pr-mcp-detail">
          ${st === 'failed' && s.status?.error ? html`<pre class="pr-mcp-error">${s.status.error}</pre>` : ''}
          ${s.status?.server_name ? html`<div class="pr-mcp-meta">${s.status.server_name}${s.status.server_version ? ` ${s.status.server_version}` : ''}</div>` : ''}
          ${tools.length
            ? html`<div class="pr-mcp-tools">${tools.map((x) => html`<div class="pr-mcp-tool" data-enabled="${x.enabled !== false}">
                <div class="pr-mcp-tool-copy">
                  <span class="pr-mono pr-mcp-tool-name">${x.name}</span>${x.read_only ? html`<span class="pr-mcp-ro">${t('mcp.readOnly')}</span>` : ''}
                  ${x.description ? html`<span class="pr-mcp-tool-desc">${x.description}</span>` : ''}
                </div>
                <button type="button" class="ag-v2-switch pr-switch is-sm" data-mcpact="tool" data-tool="${x.name}" data-on="${x.enabled !== false}" aria-pressed="${x.enabled !== false}" aria-label="${x.name}"></button>
              </div>`)}</div>`
            : st === 'ready' ? html`<div class="pr-mcp-meta">${t('mcp.noTools')}</div>` : ''}
          <div class="pr-mcp-actions">
            <button type="button" class="pv-btn is-sm" data-mcpact="edit">${icon('pencil', 12)}<span>${t('mcp.edit')}</span></button>
            <button type="button" class="pv-btn is-sm" data-mcpact="restart" ${s.config.enabled === false ? 'disabled' : ''}>${icon('refresh', 12)}<span>${t('mcp.restart')}</span></button>
            <span class="pr-grow"></span>
            <button type="button" class="pv-btn is-sm is-danger" data-mcpact="delete">${icon('trash', 12)}<span>${t('mcp.delete')}</span></button>
          </div>
        </div>`
      : ''}
  </section>`;
}

export function mcpPageHtml() {
  return html`
    <div class="pr-skill-head">
      <p class="pr-set-desc pr-skill-intro">${t('mcp.intro')}</p>
      <div class="pr-skill-tools">
        <button type="button" class="pr-btn" data-mcpact="import">${icon('download', 13)}<span>${t('mcp.import')}</span></button>
        <button type="button" class="pr-btn is-primary" data-mcpact="add">${icon('plus', 13)}<span>${t('mcp.add')}</span></button>
      </div>
    </div>
    ${error ? html`<div class="pr-skill-err">${error}</div>` : ''}
    ${list == null ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>` : ''}
    ${list && !list.length
      ? html`<section class="pr-set-card pr-skill-none">
          <div class="pr-skill-none-title">${t('mcp.none')}</div>
          <p class="pr-set-desc">${t('mcp.noneDesc')}</p>
        </section>`
      : ''}
    ${(list || []).map(serverHtml)}`;
}

async function call(cmd, args) {
  try {
    await transport.call(cmd, args);
    return true;
  } catch (e) {
    emit('toast', { level: 'error', text: String(e?.message || e) });
    return false;
  } finally {
    loadMcp();
  }
}

export async function onMcpClick(e) {
  const b = e.target.closest('[data-mcpact]');
  if (!b) return false;
  const name = b.closest('[data-name]')?.dataset.name;
  const s = list?.find((x) => x.name === name);
  switch (b.dataset.mcpact) {
    case 'expand':
      if (open.has(name)) open.delete(name);
      else open.add(name);
      rerender();
      break;
    case 'toggle':
      if (s) s.config.enabled = b.dataset.on !== 'true';
      rerender();
      await call('mcp_set_enabled', { name, enabled: b.dataset.on !== 'true' });
      break;
    case 'tool':
      await call('mcp_set_tool_enabled', { name, tool: b.dataset.tool, enabled: b.dataset.on !== 'true' });
      break;
    case 'restart':
      if (s?.status) s.status.state = 'starting';
      rerender();
      await call('mcp_restart', { name });
      break;
    case 'delete': {
      const ok = await confirmDialog({ title: t('mcp.deleteTitle', { name }), body: t('mcp.deleteBody'), confirm: t('mcp.delete'), danger: true });
      if (ok) {
        open.delete(name);
        await call('mcp_delete', { name });
      }
      break;
    }
    case 'edit':
      openForm(s);
      break;
    case 'add':
      openForm(null);
      break;
    case 'import':
      openImport();
      break;
  }
  return true;
}

// ── Add / edit form ─────────────────────────────────────────────────────────

const lines = (v) => String(v || '').split('\n').map((x) => x.trim()).filter(Boolean);
const kv = (v, sep) => {
  const out = {};
  for (const l of lines(v)) {
    const i = l.indexOf(sep);
    if (i > 0) out[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  return out;
};
const kvText = (o, sep) => Object.entries(o || {}).map(([k, v]) => `${k}${sep}${v}`).join('\n');

function modal(inner, onSubmit) {
  const layer = document.createElement('div');
  layer.className = 'pr-modal-layer pv-layer';
  layer.dataset.testid = 'mcp-form';
  setHtml(layer, html`<div class="pr-modal-scrim" data-close></div><form class="pv-pal pr-mcp-form" data-step="form" role="dialog" aria-modal="true">${inner}</form>`);
  document.getElementById('stage').appendChild(layer);
  const close = () => {
    layer.dataset.closing = '1';
    setTimeout(() => layer.remove(), 150);
  };
  layer.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) close();
  });
  layer.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });
  layer.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = await onSubmit(layer.querySelector('form'));
    const box = layer.querySelector('.pr-mcp-formerr');
    if (err) {
      box.textContent = err;
      box.hidden = false;
    } else close();
  });
  requestAnimationFrame(() => layer.querySelector('input, textarea')?.focus());
  return layer;
}

const field = (label, ctrl, hint = '') =>
  html`<label class="pv-field"><span class="pv-field-label">${label}</span><span class="pv-field-ctrl">${ctrl}${hint ? html`<span class="pr-mcp-hint">${hint}</span>` : ''}</span></label>`;

function openForm(s) {
  const c = s?.config || {};
  let kind = c.url ? 'http' : 'stdio';
  const layer = modal(
    html`
      <div class="pv-form-head"><span class="pv-logo is-glyph">${icon('plug', 20)}</span><h2 class="pv-serif">${s ? t('mcp.editTitle', { name: s.name }) : t('mcp.addTitle')}</h2><button type="button" class="pv-x" data-close aria-label="${t('common.cancel')}">${icon('x', 14)}</button></div>
      <div class="pv-form-body">
        ${field(t('mcp.f.name'), html`<input class="pv-input pr-mono" name="name" value="${s?.name || ''}" placeholder="github" spellcheck="false" autocomplete="off" required />`)}
        ${field(t('mcp.f.type'), html`<span class="pv-seg" role="group"><button type="button" data-kind="stdio" aria-pressed="${kind === 'stdio'}">${t('mcp.f.stdio')}</button><button type="button" data-kind="http" aria-pressed="${kind === 'http'}">${t('mcp.f.http')}</button></span>`)}
        <div class="pr-mcp-k" data-k="stdio" ${kind === 'stdio' ? '' : 'hidden'}>
          ${field(t('mcp.f.command'), html`<input class="pv-input pr-mono" name="command" value="${c.command || ''}" placeholder="npx" spellcheck="false" autocomplete="off" />`)}
          ${field(t('mcp.f.args'), html`<textarea class="pv-input pv-textarea pr-mono" name="args" rows="3" spellcheck="false" placeholder="-y&#10;@modelcontextprotocol/server-github">${(c.args || []).join('\n')}</textarea>`, t('mcp.f.argsHint'))}
          ${field(t('mcp.f.env'), html`<textarea class="pv-input pv-textarea pr-mono" name="env" rows="2" spellcheck="false" placeholder="GITHUB_TOKEN=…">${kvText(c.env, '=')}</textarea>`, t('mcp.f.envHint'))}
          ${field(t('mcp.f.cwd'), html`<input class="pv-input pr-mono" name="cwd" value="${c.cwd || ''}" placeholder="${t('mcp.f.optional')}" spellcheck="false" autocomplete="off" />`)}
        </div>
        <div class="pr-mcp-k" data-k="http" ${kind === 'http' ? '' : 'hidden'}>
          ${field('URL', html`<input class="pv-input pr-mono" name="url" value="${c.url || ''}" placeholder="https://example.com/mcp" spellcheck="false" autocomplete="off" />`)}
          ${field(t('mcp.f.token'), html`<input class="pv-input pr-mono" name="bearer_token_env_var" value="${c.bearer_token_env_var || ''}" placeholder="MY_SERVICE_TOKEN" spellcheck="false" autocomplete="off" />`, t('mcp.f.tokenHint'))}
          ${field(t('mcp.f.headers'), html`<textarea class="pv-input pv-textarea pr-mono" name="http_headers" rows="2" spellcheck="false" placeholder="X-Workspace: demo">${kvText(c.http_headers, ': ')}</textarea>`)}
        </div>
        <div class="pr-mcp-formerr" role="alert" hidden></div>
      </div>
      <div class="pv-form-foot"><span class="pv-foot-note">${t('mcp.f.note')}</span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink">${t('mcp.save')}</button></div>`,
    async (form) => {
      const v = (n) => form.elements[n]?.value?.trim() || '';
      const name = v('name');
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return t('mcp.err.name');
      const server = { enabled: c.enabled !== false };
      for (const k of ['startup_timeout_sec', 'tool_timeout_sec', 'enabled_tools', 'disabled_tools']) if (c[k] != null) server[k] = c[k];
      if (kind === 'stdio') {
        if (!v('command')) return t('mcp.err.command');
        server.command = v('command');
        server.args = lines(form.elements.args.value);
        server.env = kv(form.elements.env.value, '=');
        if (v('cwd')) server.cwd = v('cwd');
      } else {
        if (!/^https?:\/\//i.test(v('url'))) return t('mcp.err.url');
        server.url = v('url');
        if (v('bearer_token_env_var')) server.bearer_token_env_var = v('bearer_token_env_var');
        server.http_headers = kv(form.elements.http_headers.value, ':');
      }
      try {
        await transport.call('mcp_save', { name, old_name: s?.name || null, server });
      } catch (e) {
        return String(e?.message || e);
      }
      open.add(name);
      loadMcp();
      return '';
    },
  );
  layer.addEventListener('click', (e) => {
    const k = e.target.closest('[data-kind]');
    if (!k) return;
    kind = k.dataset.kind;
    for (const b of layer.querySelectorAll('[data-kind]')) b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
    for (const box of layer.querySelectorAll('.pr-mcp-k')) box.hidden = box.dataset.k !== kind;
  });
}

// ── Import JSON (Claude Desktop / Cursor / VS Code style) ───────────────────

/** Servers from pasted JSON: {"mcpServers": {...}}, {"servers": {...}}, or a bare map. */
export function parseImport(text) {
  const j = JSON.parse(text);
  const map = j.mcpServers || j.servers || j.mcp_servers || j;
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error(t('mcp.err.json'));
  const out = [];
  for (const [name, v] of Object.entries(map)) {
    if (!v || typeof v !== 'object') continue;
    const server = { enabled: v.disabled !== true };
    if (v.url || v.serverUrl) {
      server.url = v.url || v.serverUrl;
      if (v.headers) server.http_headers = v.headers;
    } else if (v.command) {
      server.command = v.command;
      server.args = Array.isArray(v.args) ? v.args.map(String) : [];
      if (v.env) server.env = v.env;
      if (v.cwd) server.cwd = v.cwd;
    } else continue;
    out.push({ name: name.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32), server });
  }
  if (!out.length) throw new Error(t('mcp.err.jsonEmpty'));
  return out;
}

function openImport() {
  modal(
    html`
      <div class="pv-form-head"><span class="pv-logo is-glyph">${icon('download', 20)}</span><h2 class="pv-serif">${t('mcp.importTitle')}</h2><button type="button" class="pv-x" data-close aria-label="${t('common.cancel')}">${icon('x', 14)}</button></div>
      <div class="pv-form-body">
        <p class="pr-set-desc" style="margin:0">${t('mcp.importDesc')}</p>
        <textarea class="pv-input pv-textarea pr-mono pr-mcp-json" name="json" rows="10" spellcheck="false" placeholder='{ "mcpServers": { "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] } } }'></textarea>
        <div class="pr-mcp-formerr" role="alert" hidden></div>
      </div>
      <div class="pv-form-foot"><span></span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink">${t('mcp.importGo')}</button></div>`,
    async (form) => {
      let items;
      try {
        items = parseImport(form.elements.json.value);
      } catch (e) {
        return String(e?.message || e);
      }
      const taken = new Set((list || []).map((x) => x.name));
      const failed = [];
      for (const it of items) {
        let name = it.name;
        for (let i = 2; taken.has(name); i++) name = `${it.name}-${i}`;
        try {
          await transport.call('mcp_save', { name, old_name: null, server: it.server });
          taken.add(name);
        } catch (e) {
          failed.push(`${it.name}: ${e?.message || e}`);
        }
      }
      loadMcp();
      if (failed.length) return failed.join('\n');
      emit('toast', { level: 'success', text: t('mcp.imported', { n: items.length }) });
      return '';
    },
  );
}
