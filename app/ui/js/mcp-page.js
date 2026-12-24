// Settings › MCP: the servers as rows of one card (state, tools, a switch and
// a menu), servers other apps on this computer have, and a few to start with.
// Adding one takes a single box that reads whatever the person has: a URL, a
// command, a `claude mcp add …` line, JSON or TOML (mcp-target.js); the rest
// of the form is only what that leaves open.

import { emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, prefersReducedMotion } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { openMenuAt, writeClipboard } from './contextmenu.js';
import { formModal, formHead, field, secretInput, onEyes, pairs, saveOnEnter, focusOnOpen } from './form-modal.js';
import { parseServers, fromTomlServers, targetOf, nameFor, cleanName, holesIn, holeName, secretName, setWindows } from './mcp-target.js';
import { SUGGESTED, INSTALL } from './mcp-suggest.js';
import { connectorOf, serverOf } from './connectors.js';
import { openUrl } from './providers/chatgpt.js';

setWindows(/Win/.test(navigator.platform || navigator.userAgent));

let list = null; // [{ name, config, status }]
let found = []; // servers other apps have: [{ app, name, command, args, url }]
let error = '';
let callback = ''; // where the browser comes back to, for client IDs made by hand
const signing = new Map(); // server name → { url, code, turn } while its sign-in is in the browser
const signErr = new Map(); // server name → { code, message } of a sign-in that failed
const signNext = new Set(); // just added: sign in as soon as the server says it can
const open = new Set(); // names of servers whose tools show
const adding = new Set(); // suggestions and found servers being added
let rerender = () => {};

/** What Settings › Connectors shares with this page: the list and signing in. */
export const mcp = {
  list: () => list,
  signing, signErr, adding, signIn, openWithCode, cancelSignIn, signOut, call, openForm, problemHtml,
  stateOf: (s) => stateOf(s),
  rerender: () => rerender(),
  add: (x) => addOffer(x.id, () => addSuggested(x)),
};

export function initMcpPage(onChange) {
  rerender = onChange;
  // A server finished starting, failed or changed its tools.
  on('mcp-changed', () => {
    if (list != null) loadMcp();
  });
}

export async function loadMcp() {
  const [mine, others] = await Promise.allSettled([transport.call('mcp_list', {}), transport.call('mcp_found', {})]);
  if (mine.status === 'fulfilled') {
    list = mine.value?.servers || [];
    callback = mine.value?.callback || '';
    error = '';
  } else {
    error = String(mine.reason?.message || mine.reason);
    list = list || [];
  }
  found = others.status === 'fulfilled' ? others.value?.servers || [] : [];
  rerender();
  for (const s of list) {
    if (!signNext.has(s.name) || stateOf(s) === 'starting') continue;
    signNext.delete(s.name);
    if (s.status?.sign_in === 'ready') signIn(s.name);
  }
}

// ── Signing in in the browser ───────────────────────────────────────────────

const parseErr = (e) => {
  const message = String(e?.message || e);
  try {
    return JSON.parse(message);
  } catch {
    return { code: 'failed', message };
  }
};

let turns = 0;
async function signIn(name) {
  if (signing.has(name)) return;
  const mine = { url: '', turn: ++turns };
  const current = () => signing.get(name)?.turn === mine.turn;
  signing.set(name, mine);
  signErr.delete(name);
  rerender();
  try {
    const { url, code } = await transport.call('mcp_sign_in_start', { name });
    if (!current()) return;
    mine.url = url;
    mine.code = code || '';
    rerender();
    // With a code to type there, the page opens once it was copied.
    if (!code) openUrl(url);
    await transport.call('mcp_sign_in_wait', { name });
  } catch (e) {
    const err = parseErr(e);
    if (current() && err.code !== 'cancelled') signErr.set(name, err);
  }
  if (!current()) return;
  signing.delete(name);
  await loadMcp();
}

/** Copy the code and open the page it is typed on. */
function openWithCode(name) {
  const s = signing.get(name);
  if (!s?.code) return;
  writeClipboard(s.code);
  openUrl(s.url);
}

function cancelSignIn(name) {
  signing.delete(name);
  rerender();
  transport.call('mcp_sign_in_cancel', { name }).catch(() => {});
}

async function signOut(name) {
  const r = await call('mcp_sign_out', { name });
  if (r && r.revoked === false) emit('toast', { level: 'info', text: t('mcp.signOutUnconfirmed', { name }) });
}

function signErrHtml(name) {
  const e = signErr.get(name);
  if (!e) return '';
  const known = `mcp.signErr.${e.code}`;
  const text = t(known) === known ? '' : t(known, { url: callback });
  return html`<div class="pr-host-under"><div class="pr-host-err pr-mcp-error" data-code="signin">
    <div class="pr-host-err-title">${icon('x-circle', 13)}<span>${t('mcp.signErr')}</span></div>
    ${text ? html`<p>${text}</p>` : ''}
    ${e.message && !['declined', 'timed_out'].includes(e.code) ? html`<details class="pr-host-details"><summary>${t('hosts.details')}</summary><pre class="pr-mono pr-selectable">${e.message}</pre></details>` : ''}
  </div></div>`;
}

const STATE_TONE = { ready: 'ok', starting: 'busy', failed: 'bad', disabled: 'off' };
const stateOf = (s) => (s.config.enabled === false ? 'disabled' : s.status?.state || 'starting');

/** The command or URL for a row, a key in it covered. */
function shownTarget(cfg) {
  const args = (cfg.args || []).map((a, i, all) => {
    if (/^--?[\w-]+=/.test(a) && secretName(a.split('=')[0])) return `${a.split('=')[0]}=•••`;
    return i && /^--?[\w-]+$/.test(all[i - 1]) && secretName(all[i - 1]) && a[0] !== '-' ? '•••' : a;
  });
  return targetOf(cfg.url ? { url: cfg.url.replace(/([?&][^=&]*(?:key|token|secret)[^=&]*=)[^&]+/gi, '$1•••') } : { ...cfg, args }).replaceAll("'•••'", '•••');
}

function problem(s) {
  const err = s.status?.error || '';
  if (s.status?.sign_in === 'client' && !s.config.has_token) return { code: 'auth', title: t('mcp.err.client'), text: t('mcp.err.clientDesc') };
  if (s.status?.needs_auth) return { code: 'auth', title: t('mcp.err.auth'), text: t(s.config.has_token ? 'mcp.err.authAgain' : 'mcp.err.authDesc') };
  const missing = err.match(/command not found: (\S+)/)?.[1];
  if (missing) {
    const [what, link] = INSTALL[missing] || [];
    return { code: 'missing', title: t('mcp.err.missing', { cmd: missing }), text: what ? t('mcp.err.install', { what }) : t('mcp.err.path'), what, link };
  }
  const first = err.split('\n').find((l) => l.trim()) || '';
  return { code: 'other', title: t('mcp.err.start'), text: first.length > 200 ? `${first.slice(0, 200)}…` : first, more: err.trim() !== first.trim() || first.length > 200 };
}

function problemHtml(s) {
  const p = problem(s);
  return html`<div class="pr-host-err pr-mcp-error" data-code="${p.code}">
    <div class="pr-host-err-title">${icon(p.code === 'auth' ? 'key' : 'x-circle', 13)}<span>${p.title}</span></div>
    ${p.text ? html`<p>${p.text}${p.link ? html` <a class="pr-mcp-link" href="${p.link}">${t('mcp.err.get', { what: p.what })}</a>` : ''}</p>` : ''}
    ${p.more ? html`<details class="pr-host-details"><summary>${t('hosts.details')}</summary><pre class="pr-mono pr-selectable">${s.status.error}</pre></details>` : ''}
  </div>`;
}

function toolsHtml(s) {
  const tools = s.status?.tools || [];
  return html`<div class="pr-mcp-detail">
    ${tools.length
      ? html`<div class="pr-mcp-tools">${tools.map((x) => html`<div class="pr-mcp-tool" data-enabled="${x.enabled !== false}">
          <div class="pr-mcp-tool-copy">
            <span class="pr-mono pr-mcp-tool-name">${x.name}</span>${x.read_only ? html`<span class="pr-mcp-ro">${t('mcp.readOnly')}</span>` : ''}
            ${x.description ? html`<span class="pr-mcp-tool-desc">${x.description}</span>` : ''}
          </div>
          <button type="button" class="ag-v2-switch pr-switch is-sm" data-mcpact="tool" data-tool="${x.name}" data-on="${x.enabled !== false}" aria-pressed="${x.enabled !== false}" aria-label="${x.name}"></button>
        </div>`)}</div>`
      : html`<div class="pr-mcp-meta">${t('mcp.noTools')}</div>`}
  </div>`;
}

function serverHtml(s) {
  const st = stateOf(s);
  const isOpen = st === 'ready' && open.has(s.name);
  const target = shownTarget(s.config);
  const n = (s.status?.tools || []).filter((x) => x.enabled !== false).length;
  const on = s.config.enabled !== false;
  const going = signing.get(s.name);
  const canSignIn = st === 'failed' && s.status?.sign_in === 'ready';
  // Only the first sign-in is missing: the row says so, and that is all.
  const quiet = going || signErr.has(s.name) || (canSignIn && !s.config.has_token);
  return html`<div class="pr-host-card pr-mcp-card" data-name="${s.name}" data-state="${st}" data-signing="${!!going}" data-open="${isOpen}">
    <div class="pr-host-row">
      <span class="pr-host-tile" aria-hidden="true">${icon(s.config.url ? 'globe' : 'terminal', 18)}</span>
      <div class="pr-host-copy">
        <div class="pr-host-name">${s.name}</div>
        <div class="pr-host-line">
          <span class="pr-mcp-dot" data-tone="${going ? 'busy' : STATE_TONE[st]}" aria-hidden="true">${going || st === 'starting' ? html`<span class="pr-spin is-xs"></span>` : ''}</span>
          ${going
            ? html`<span class="pr-host-state">${going.code ? t('mcp.state.code', { code: going.code }) : t(going.url ? 'mcp.state.browser' : 'mcp.state.opening')}</span>`
            : st === 'ready'
            ? html`<button type="button" class="pr-mcp-count" data-mcpact="expand" aria-expanded="${isOpen}"><span>${t(n === 1 ? 'mcp.tools1' : 'mcp.tools', { n })}</span>${icon('chevron-down', 11, 'pr-mcp-chev')}</button>`
            : html`<span class="pr-host-state">${t(canSignIn && on ? 'mcp.state.signin' : s.status?.needs_auth && on ? 'mcp.state.auth' : `mcp.state.${st}`)}</span>`}
          <span class="pr-host-sep" aria-hidden="true">·</span>
          <span class="pr-host-target pr-mono pr-selectable" title="${target}">${target}</span>
        </div>
      </div>
      <div class="pr-host-ctrl">
        ${going?.code ? html`<button type="button" class="pv-btn is-ink pr-host-go" data-mcpact="signin-code">${t('mcp.copyOpen')}</button>` : ''}
        ${going?.url && !going.code ? html`<button type="button" class="pv-btn pr-host-go is-quiet" data-mcpact="signin-copy">${t('cg.copyLink')}</button>` : ''}
        ${going ? html`<button type="button" class="pv-btn pr-host-go" data-mcpact="signin-cancel">${t('common.cancel')}</button>` : ''}
        ${!going && canSignIn ? html`<button type="button" class="pv-btn is-ink pr-host-go" data-mcpact="signin">${t('mcp.signIn')}</button>` : ''}
        ${!going && st === 'ready' && s.status?.wants_more ? html`<button type="button" class="pv-btn pr-host-go" data-mcpact="signin">${t('mcp.signInAgain')}</button>` : ''}
        ${!going && st === 'failed' && s.status?.needs_auth && !canSignIn ? html`<button type="button" class="pv-btn pr-host-go" data-mcpact="token">${t(s.config.has_token ? 'mcp.changeToken' : 'mcp.enterToken')}</button>` : ''}
        ${!going && st === 'failed' && !s.status?.needs_auth ? html`<button type="button" class="pv-btn pr-host-go" data-mcpact="restart">${t('mcp.retry')}</button>` : ''}
        <button type="button" class="pr-host-menu" data-mcpact="more" aria-haspopup="menu" aria-expanded="false" aria-label="${t('hosts.more', { name: s.name })}">${icon('more', 16)}</button>
        <button type="button" class="ag-v2-switch pr-switch" data-mcpact="toggle" data-on="${on}" aria-pressed="${on}" aria-label="${s.name}"></button>
      </div>
    </div>
    ${going ? '' : signErrHtml(s.name)}
    ${!going && st === 'ready' && s.status?.wants_more ? html`<div class="pr-host-under pr-mcp-more-access">${t('mcp.wantsMore')}</div>` : ''}
    ${st === 'failed' && s.status?.error && !quiet ? html`<div class="pr-host-under">${problemHtml(s)}</div>` : ''}
    ${isOpen ? toolsHtml(s) : ''}
  </div>`;
}

const offerHtml = ({ key, act, name, iconName, line, mono, button }) => html`<div class="pr-host-row is-found" data-offer="${key}">
  <span class="pr-host-tile" aria-hidden="true">${icon(iconName, 18)}</span>
  <div class="pr-host-copy">
    <div class="pr-host-name">${name}</div>
    <div class="pr-host-line"><span class="pr-host-target ${mono ? 'pr-mono' : 'is-text'}" title="${line}">${line}</span></div>
  </div>
  <div class="pr-host-ctrl"><button type="button" class="pv-btn pr-host-go" data-mcpact="${act}" ${adding.has(key) ? 'disabled' : ''}>${button}</button></div>
</div>`;

function foundHtml() {
  if (!found.length) return '';
  return html`<section class="pr-host-sec" data-testid="mcp-found">
    <div class="pr-host-sechead"><div><h3 class="pr-host-h">${t('mcp.found')}</h3><p class="pr-set-desc">${t('mcp.foundDesc')}</p></div></div>
    <div class="pr-host-box">${found.map((f) => {
      const target = shownTarget(f);
      return offerHtml({ key: `${f.app}/${f.name}`, act: 'add-found', name: html`${f.name}<span class="pr-mcp-from">${f.app}</span>`, iconName: f.url ? 'globe' : 'terminal', line: target, mono: true, button: t('hosts.addOne') });
    })}</div>
  </section>`;
}

const suggestions = () => {
  const have = (list || []).map((s) => targetOf(s.config).toLowerCase());
  return SUGGESTED.filter((x) => !have.some((h) => h.includes(x.match)));
};

function suggestHtml() {
  const items = suggestions();
  if (!items.length) return '';
  return html`<section class="pr-host-sec" data-testid="mcp-suggested">
    <div class="pr-host-sechead"><div><h3 class="pr-host-h">${t('mcp.suggested')}</h3><p class="pr-set-desc">${t('mcp.suggestedDesc')}</p></div></div>
    <div class="pr-host-box">${items.map((x) => offerHtml({ key: x.id, act: 'add-suggested', name: x.label, iconName: x.icon, line: t(`mcp.s.${x.id}`), button: t(x.signIn ? 'mcp.signIn' : x.token ? 'mcp.enterToken' : x.folder ? 'mcp.pickFolder' : 'hosts.addOne') }))}</div>
  </section>`;
}

export function mcpPageHtml() {
  // A server with a card on Settings › Connectors is kept there; a second one
  // for the same service is here.
  const own = list?.filter((s) => serverOf(list, connectorOf(s.config)) !== s || !connectorOf(s.config));
  return html`
    <section class="pr-host-sec">
      <div class="pr-host-sechead">
        <div><h3 class="pr-host-h is-page">${t('mcp.title')}</h3><p class="pr-set-desc">${t('mcp.intro')}</p></div>
        <button type="button" class="pv-btn is-ink" data-mcpact="add">${icon('plus', 13)}<span>${t('mcp.add')}</span></button>
      </div>
      ${error ? html`<div class="pr-skill-err">${error}</div>` : ''}
      ${list == null ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>` : ''}
      ${own && !own.length
        ? html`<div class="pr-host-box is-empty" data-testid="mcp-none">
            <span class="pr-host-tile" aria-hidden="true">${icon('plug', 28)}</span>
            <div class="pr-host-name">${t('mcp.none')}</div>
            <p class="pr-set-desc">${t('mcp.noneDesc')}</p>
          </div>`
        : ''}
      ${own?.length ? html`<div class="pr-host-box">${own.map(serverHtml)}</div>` : ''}
    </section>
    ${list ? foundHtml() : ''}
    ${list ? suggestHtml() : ''}`;
}

async function call(cmd, args) {
  try {
    return (await transport.call(cmd, args)) ?? true;
  } catch (e) {
    emit('toast', { level: 'error', text: String(e?.message || e) });
    return false;
  } finally {
    await loadMcp();
  }
}

/** `base`, or `base-2` … when a server has that name. */
function freeName(base, taken = new Set((list || []).map((x) => x.name))) {
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base.slice(0, 28)}-${i}`;
  return name;
}

/** Just added: show where it went, which for a service with a card is Settings › Connectors. */
const reveal = (name) => {
  const s = (list || []).find((x) => x.name === name);
  const c = s && connectorOf(s.config);
  if (c && serverOf(list, c) === s) return emit('open-settings', 'connectors');
  return requestAnimationFrame(() => document.querySelector(`.pr-mcp-card[data-name="${CSS.escape(name)}"]`)?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }));
};

async function addOffer(key, run) {
  if (adding.has(key)) return;
  adding.add(key);
  rerender();
  try {
    await run();
  } finally {
    adding.delete(key);
    rerender();
  }
}

async function addSuggested(x) {
  const server = { ...x.server, enabled: true };
  if (x.token) return openForm(null, { name: x.id, server, tokenLink: x.token, focus: 'token' });
  if (x.folder) {
    if (!transport.pickFolder) return openForm(null, { name: x.id, server });
    const dir = await transport.pickFolder();
    if (!dir) return undefined;
    server.args = server.args.map((a) => (a === '<folder>' ? dir : a));
  }
  const name = freeName(x.id);
  if (x.signIn) signNext.add(name);
  const ok = await call('mcp_save', { name, old_name: null, server });
  if (ok) reveal(name);
  else signNext.delete(name);
  return ok;
}

/** The server as other apps write it, without its secrets. */
function asJson(s) {
  const c = s.config;
  const blank = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, secretName(k) ? `<${k}>` : v]));
  const has = (o) => o && Object.keys(o).length;
  const v = c.url
    ? { type: 'http', url: c.url, ...(has(c.http_headers) || c.has_token ? { headers: { ...blank(c.http_headers), ...(c.has_token ? { Authorization: 'Bearer <token>' } : {}) } } : {}) }
    : { command: c.command, args: c.args || [], ...(has(c.env) ? { env: blank(c.env) } : {}) };
  return JSON.stringify({ mcpServers: { [s.name]: v } }, null, 2);
}

function moreMenu(btn, s, focus) {
  const st = s.status || {};
  const isIn = !!st.signed_in;
  // A server that answers without a sign-in may still have one (Hugging Face).
  const could = !isIn && s.config.url && !s.config.has_token && !s.config.bearer_token_env_var && st.state === 'ready';
  openMenuAt(
    btn,
    [
      ...(isIn ? [{ id: 'signin', label: t('mcp.signInAgain'), icon: 'key', run: () => signIn(s.name) }, { id: 'signout', label: t('mcp.signOut'), icon: 'arrow-left', run: () => signOut(s.name) }, 'sep'] : []),
      ...(could ? [{ id: 'signin', label: t('mcp.signInMenu'), icon: 'key', run: () => signIn(s.name) }, 'sep'] : []),
      ...(st.sign_in === 'ready' ? [{ id: 'token', label: t('mcp.useToken'), icon: 'key', run: () => openForm(s, { focus: 'token' }) }, 'sep'] : []),
      { id: 'edit', label: t('mcp.editMenu'), icon: 'pencil', run: () => openForm(s) },
      { id: 'restart', label: t('mcp.restart'), icon: 'refresh', disabled: s.config.enabled === false, run: () => restart(s) },
      { id: 'copy', label: t('mcp.copyJson'), icon: 'copy', run: () => writeClipboard(asJson(s)) },
      'sep',
      { id: 'delete', label: t('mcp.delete'), icon: 'trash', danger: true, run: () => remove(s) },
    ],
    { focus },
  );
}

async function restart(s) {
  if (s.status) s.status.state = 'starting';
  rerender();
  await call('mcp_restart', { name: s.name });
}

async function remove(s) {
  const ok = await confirmDialog({ title: t('mcp.deleteTitle', { name: s.name }), body: t('mcp.deleteBody'), confirm: t('mcp.delete'), danger: true });
  if (!ok) return;
  open.delete(s.name);
  if (signing.has(s.name)) cancelSignIn(s.name);
  signErr.delete(s.name);
  await call('mcp_delete', { name: s.name });
}

export async function onMcpClick(e) {
  const b = e.target.closest('[data-mcpact]');
  if (!b) return false;
  const name = b.closest('[data-name]')?.dataset.name;
  const s = list?.find((x) => x.name === name);
  const offer = b.closest('[data-offer]')?.dataset.offer;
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
    case 'more':
      if (s) moreMenu(b, s, e.detail === 0);
      break;
    case 'restart':
      if (s) await restart(s);
      break;
    case 'signin':
      if (s) signIn(name);
      break;
    case 'signin-cancel':
      cancelSignIn(name);
      break;
    case 'signin-code':
      openWithCode(name);
      break;
    case 'signin-copy':
      writeClipboard(signing.get(name)?.url || '');
      break;
    case 'token':
      if (s) openForm(s, { focus: 'token' });
      break;
    case 'add':
      openForm(null);
      break;
    case 'add-found': {
      const f = found.find((x) => `${x.app}/${x.name}` === offer);
      if (f)
        await addOffer(offer, async () => {
          const r = await call('mcp_add_found', { app: f.app, name: f.name });
          if (r?.name) reveal(r.name);
        });
      break;
    }
    case 'add-suggested': {
      const x = SUGGESTED.find((y) => y.id === offer);
      if (x) await addOffer(offer, () => addSuggested(x));
      break;
    }
  }
  return true;
}

// ── Add / edit ──────────────────────────────────────────────────────────────

const comma = () => (getLang() === 'en' ? ', ' : '、');

/** `preset`: { name, server, tokenLink, focus } for a suggested server. */
function openForm(s, preset = {}) {
  const c = s?.config || preset.server || {};
  let parsed = null; // what the box holds now (parseServers)
  let many = []; // servers of a pasted config with more than one
  let holes = []; // values the text leaves to the person
  let reading = 0;

  const { layer } = formModal(
    html`
      ${formHead(s ? t('mcp.editTitle', { name: s.name }) : t('mcp.addTitle'))}
      <div class="pv-form-body">
        <div class="pr-mcp-what">
          <textarea class="pv-input pv-textarea pr-mono" name="target" rows="1" aria-label="${t('mcp.f.target')}" placeholder="${t('mcp.f.targetPh')}" autocomplete="off" autocapitalize="off" spellcheck="false">${targetOf(c)}</textarea>
          <div class="pr-mcp-read" data-read data-testid="mcp-read"></div>
        </div>
        <div class="pr-mcp-many" data-many hidden></div>
        <div class="pr-mcp-rest" data-rest hidden>
          ${field(t('mcp.f.name'), html`<input class="pv-input" name="name" value="${s?.name || preset.name || ''}" autocomplete="off" autocapitalize="off" spellcheck="false" />`)}
          <div class="pr-mcp-holes" data-holes></div>
          <div class="pv-field" data-for="http"><span class="pv-field-label">Token</span><span class="pv-field-ctrl">
            ${secretInput(html`name="token" aria-label="Token" placeholder="${t(c.has_token ? 'mcp.f.tokenKept' : 'mcp.f.optional')}"`)}
            <span class="pr-mcp-hint">${t(preset.tokenLink ? 'mcp.f.tokenHint' : 'mcp.f.tokenHintUrl')}${preset.tokenLink ? html` <a class="pr-mcp-link" href="${preset.tokenLink}">${t('mcp.f.tokenGet')}</a>` : ''}${c.has_token ? html` <button type="button" class="pr-mcp-link" data-token-clear>${t('mcp.f.tokenClear')}</button>` : ''}</span>
          </span></div>
          <div class="pv-field" data-for="stdio"><span class="pv-field-label">${t('mcp.f.env')}</span><span class="pv-field-ctrl"><div class="pr-kv" data-env></div></span></div>
          <details class="pr-mcp-more" data-more>
            <summary>${icon('chevron-right', 12)}<span>${t('mcp.f.more')}</span></summary>
            <div class="pr-mcp-morebody">
              <div class="pv-field" data-for="http"><span class="pv-field-label">${t('mcp.f.headers')}</span><span class="pv-field-ctrl"><div class="pr-kv" data-headers></div></span></div>
              <div data-for="http">${field(t('mcp.f.tokenVar'), html`<input class="pv-input pr-mono" name="bearer_token_env_var" value="${c.bearer_token_env_var || ''}" placeholder="MY_SERVICE_TOKEN" spellcheck="false" autocomplete="off" />`, t('mcp.f.tokenVarHint'))}</div>
              <div data-for="http">${field(t('mcp.f.clientId'), html`<input class="pv-input pr-mono" name="client_id" value="${c.oauth?.client_id || ''}" placeholder="${t('mcp.f.optional')}" spellcheck="false" autocapitalize="off" autocomplete="off" />`)}</div>
              <div class="pv-field" data-for="http"><span class="pv-field-label">${t('mcp.f.clientSecret')}</span><span class="pv-field-ctrl">
                ${secretInput(html`name="client_secret" aria-label="${t('mcp.f.clientSecret')}" placeholder="${t(c.has_client_secret ? 'mcp.f.tokenKept' : 'mcp.f.optional')}"`)}
                <span class="pr-mcp-hint">${t('mcp.f.clientHint')} <code class="pr-mono pr-selectable" data-callback></code></span>
              </span></div>
              <div data-for="stdio">${field(t('mcp.f.cwd'), html`<input class="pv-input pr-mono" name="cwd" value="${c.cwd || ''}" placeholder="${t('mcp.f.optional')}" spellcheck="false" autocomplete="off" />`)}</div>
            </div>
          </details>
        </div>
        <div class="pr-mcp-formerr" role="alert" hidden></div>
      </div>
      <div class="pv-form-foot"><span class="pv-foot-note" data-note></span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink" data-act="save">${t(s ? 'mcp.save' : 'mcp.addGo')}</button></div>`,
    {
      testid: 'mcp-form',
      onSubmit: async (form) => {
        await unpack();
        if (many.length) return saveMany(form);
        const it = parsed?.items[0];
        if (!it) {
          box.focus();
          return readError(parsed?.error);
        }
        const v = (n) => form.elements[n].value.trim();
        const typed = v('name');
        const name = typed ? cleanName(typed) : freeName(it.name);
        if (!name) return t('mcp.err.name');
        const http = !!it.server.url;
        // What the text left open goes where it stood.
        const fills = [...form.querySelectorAll('[data-hole]')].map((x) => [x.dataset.hole, x.value.trim()]);
        const left = fills.filter(([, x]) => !x).map(([h]) => holeName(h));
        const blank = http ? headers.blank() : env.blank();
        const open_ = [...left, ...blank];
        if (open_.length) {
          form.querySelector('[data-hole]:placeholder-shown')?.focus() ?? (http ? headers : env).focusBlank();
          return t('mcp.err.blank', { v: open_.join(comma()) });
        }
        const fill = (x) => fills.reduce((a, [h, y]) => a.replaceAll(h, () => y), x);
        const server = { enabled: c.enabled !== false };
        for (const k of ['startup_timeout_sec', 'tool_timeout_sec', 'enabled_tools', 'disabled_tools']) if (c[k] != null) server[k] = c[k];
        if (http) {
          server.url = fill(it.server.url);
          server.http_headers = headers.get();
          if (v('bearer_token_env_var')) server.bearer_token_env_var = v('bearer_token_env_var');
          if (v('client_id')) server.oauth = { client_id: v('client_id'), ...(port ? { callback_port: port } : {}) };
        } else {
          server.command = fill(it.server.command);
          server.args = it.server.args.map(fill);
          server.env = env.get();
          if (v('cwd')) server.cwd = v('cwd');
        }
        // null: the saved one stays.
        const token = !http ? null : v('token') || (cleared ? '' : null);
        try {
          // The secret goes with its client ID.
          const secret = !http ? null : v('client_id') ? v('client_secret') || null : c.has_client_secret ? '' : null;
          await transport.call('mcp_save', { name, old_name: s?.name || null, server, token, ...(secret != null ? { client_secret: secret } : {}) });
          if (s) signErr.delete(s.name);
        } catch (e) {
          const msg = String(e?.message || e);
          return /already exists/.test(msg) ? t('mcp.err.taken', { name }) : msg;
        }
        if (s && s.name !== name && open.delete(s.name)) open.add(name);
        loadMcp().then(() => !s && reveal(name));
        return '';
      },
    },
  );

  const form = layer.querySelector('form');
  const box = form.elements.target;
  const $ = (q) => layer.querySelector(q);
  let cleared = false;
  let port = c.oauth?.callback_port || 0; // of a client ID that names its own
  let pasted = null; // what was filled in from a pasted text: { name, from }
  const env = pairs($('[data-env]'), { keyPh: 'API_KEY', valuePh: t('mcp.f.value'), add: t('mcp.f.addEnv') });
  const headers = pairs($('[data-headers]'), { sep: ':', keyPh: 'X-Workspace', valuePh: t('mcp.f.value'), add: t('mcp.f.addHeader') });
  env.set(c.env);
  headers.set(c.http_headers);
  $('[data-more]').open = !!(c.cwd || c.bearer_token_env_var || c.oauth || preset.focus === 'client_id' || Object.keys(c.http_headers || {}).length);

  const showCallback = () => ($('[data-callback]').textContent = port ? callback.replace(/:\d+\//, `:${port}/`) : callback);
  showCallback();

  const readError = (code) => t(`mcp.read.${{ json: 'json', empty: 'empty', cli: 'cli', toml: 'toml' }[code] || 'blank'}`);

  const grow = () => {
    box.style.height = 'auto';
    box.style.height = `${Math.min(box.scrollHeight + 2, 168)}px`;
  };

  /** The values the command or URL leaves open, each with its own field. */
  const holesHtml = (it) => {
    const next = [...new Set(holesIn(it ? targetOf(it.server) : ''))];
    if (next.join() === holes.join()) return;
    const old = Object.fromEntries([...layer.querySelectorAll('[data-hole]')].map((x) => [x.dataset.hole, x.value]));
    holes = next;
    setHtml(
      $('[data-holes]'),
      html`${holes.map((h) => {
        const name = holeName(h);
        const attrs = html`data-hole="${h}" value="${old[h] || ''}" placeholder="${t('mcp.f.fill')}" aria-label="${name}"`;
        return html`<div class="pv-field"><span class="pv-field-label pr-mono" title="${name}">${name}</span><span class="pv-field-ctrl">${secretName(name) ? secretInput(attrs) : html`<input class="pv-input pr-mono" autocomplete="off" autocapitalize="off" spellcheck="false" ${attrs} />`}</span></div>`;
      })}`,
    );
  };

  /** Under the box: what was understood; and which fields show. */
  const describe = () => {
    grow();
    const it = parsed?.items[0];
    const blank = !box.value.trim();
    $('[data-many]').hidden = !many.length;
    $('[data-rest]').hidden = !it || many.length > 0;
    const save = $('[data-act="save"]');
    const go = many.length ? t('mcp.addMany', { n: layer.querySelectorAll('[data-pick]:checked').length }) : t('mcp.addGo');
    // Written only when it changes: this also runs between the press and the
    // release on the button, and new text there loses the click.
    if (!s && save.textContent !== go) save.textContent = go;
    $('[data-note]').textContent = it && !many.length ? t('mcp.f.note') : '';
    const http = !!it?.server.url;
    for (const el of layer.querySelectorAll('[data-for]')) el.hidden = el.dataset.for !== (http ? 'http' : 'stdio');
    holesHtml(many.length ? null : it);
    if (it) form.elements.name.placeholder = freeName(it.name);
    const read = $('[data-read]');
    read.dataset.tone = '';
    if (blank) setHtml(read, t('mcp.read.hint'));
    else if (many.length) setHtml(read, html`${icon('check', 12)}<span>${t('mcp.read.many', { n: many.length })}</span>`);
    else if (!it) {
      // Half-typed text isn't an error yet.
      read.dataset.tone = 'dim';
      setHtml(read, parsed?.kind === 'toml' ? t('mcp.read.toml') : readError(parsed?.error));
    } else if (parsed.sse) {
      read.dataset.tone = 'warn';
      setHtml(read, html`${icon('info', 12)}<span>${t('mcp.read.sse')}</span>`);
    } else setHtml(read, html`${icon('check', 12)}<span>${http ? t('mcp.read.url') : t('mcp.read.command', { cmd: it.server.command })}</span>`);
  };

  const manyHtml = () =>
    setHtml(
      $('[data-many]'),
      html`${many.map((it, i) => html`<label class="pr-mcp-pick"><input type="checkbox" data-pick="${i}" checked /><span class="pr-host-copy"><span class="pr-host-name">${it.name}</span><span class="pr-host-target pr-mono">${shownTarget(it.server)}</span>${it.missing.length ? html`<span class="pr-mcp-pickmiss">${t('mcp.read.missing', { v: it.missing.map((m) => (m === 'token' ? 'Token' : m)).join(comma()) })}</span>` : ''}</span></label>`)}`,
    );

  async function saveMany(form) {
    const picked = [...form.querySelectorAll('[data-pick]:checked')].map((x) => many[+x.dataset.pick]);
    if (!picked.length) return t('mcp.err.pick');
    const taken = new Set((list || []).map((x) => x.name));
    const failed = [];
    const kept = [];
    for (const it of picked) {
      const name = freeName(it.name, taken);
      try {
        await transport.call('mcp_save', { name, old_name: null, server: it.server, token: it.token || null });
        taken.add(name);
      } catch (e) {
        failed.push(`${it.name}: ${e?.message || e}`);
        kept.push(it);
      }
    }
    loadMcp();
    if (failed.length) {
      // What was added isn't offered (and added) again.
      many = kept;
      manyHtml();
      describe();
      return failed.join('\n');
    }
    emit('toast', { level: 'success', text: t('mcp.imported', { n: picked.length }) });
    return '';
  }

  /** Another server in the box: what the last one brought goes. */
  const forget = () => {
    if (!pasted) return;
    if (form.elements.name.value === pasted.name) form.elements.name.value = '';
    env.set({});
    headers.set({});
    port = 0;
    showCallback();
    for (const n of ['token', 'cwd', 'bearer_token_env_var', 'client_id', 'client_secret']) form.elements[n].value = '';
    pasted = null;
  };

  /** Reads the box while it is typed in. */
  const read = () => {
    many = [];
    parsed = parseServers(box.value);
    if (!s && pasted && (!box.value.trim() || (parsed.items[0] && nameFor(parsed.items[0].server) !== pasted.from))) forget();
    describe();
  };

  /** A pasted line or config becomes its command or URL; its parts go to the fields. */
  const unpack = async () => {
    const r = parseServers(box.value);
    if (many.length && r.kind !== 'none') return;
    parsed = r;
    if (r.kind === 'toml') {
      const turn = ++reading;
      try {
        parsed = { ...fromTomlServers(await transport.call('mcp_parse_toml', { text: r.text })), kind: 'toml' };
      } catch {
        parsed = { kind: 'none', items: [], error: 'toml' };
      }
      if (turn !== reading) return;
    }
    if (parsed.items.length > 1 && !s) {
      many = parsed.items;
      manyHtml();
      describe();
      return;
    }
    const it = parsed.items[0];
    if (it) {
      const { server } = it;
      const line = targetOf(server);
      const had = Object.keys(server.env || {}).length || Object.keys(server.http_headers || {}).length || it.token || server.cwd || server.bearer_token_env_var || server.oauth;
      if (line !== box.value.trim() || had) {
        const sse = parsed.sse;
        box.value = line;
        if (!s) {
          forget();
          pasted = { name: it.name, from: nameFor(server) };
        }
        if (it.named && !s) form.elements.name.value = it.name;
        if (Object.keys(server.env || {}).length) env.set({ ...env.get(), ...server.env });
        if (Object.keys(server.http_headers || {}).length) headers.set({ ...headers.get(), ...server.http_headers });
        if (it.token) form.elements.token.value = it.token;
        if (server.cwd) form.elements.cwd.value = server.cwd;
        if (server.bearer_token_env_var) form.elements.bearer_token_env_var.value = server.bearer_token_env_var;
        if (server.oauth) {
          form.elements.client_id.value = server.oauth.client_id;
          port = server.oauth.callback_port || 0;
          showCallback();
        }
        if (server.cwd || server.bearer_token_env_var || server.oauth || Object.keys(server.http_headers || {}).length) $('[data-more]').open = true;
        parsed = { ...parseServers(line), sse };
      }
    }
    describe();
  };

  box.addEventListener('input', read);
  box.addEventListener('paste', () =>
    setTimeout(async () => {
      await unpack();
      // On to what is still open.
      const next = form.querySelector('[data-hole]') || (parsed?.items[0] && !parsed.items[0].server.url && env.blank().length ? 'env' : null);
      if (next === 'env') env.focusBlank();
      else next?.focus();
    }),
  );
  box.addEventListener('blur', () => setTimeout(() => layer.isConnected && unpack()));
  box.addEventListener('keydown', (e) => {
    // One line, as a rule: Enter adds; ⇧Enter goes on.
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || /^\s*[{["]/.test(box.value)) return;
    e.preventDefault();
    form.requestSubmit($('[data-act="save"]'));
  });
  form.addEventListener('input', (e) => {
    $('.pr-mcp-formerr').hidden = true;
    if (e.target.matches?.('[data-pick]')) describe();
  });
  layer.addEventListener('click', (e) => {
    if (!e.target.closest('[data-token-clear]')) return;
    cleared = true;
    form.elements.token.value = '';
    form.elements.token.placeholder = t('mcp.f.tokenGone');
    e.target.closest('[data-token-clear]').remove();
  });
  onEyes(layer);
  saveOnEnter(form, $('[data-act="save"]'));
  read();
  requestAnimationFrame(grow);
  focusOnOpen(layer, () => {
    if (preset.focus) form.elements[preset.focus].focus();
    else if (holes.length) layer.querySelector('[data-hole]').focus();
    else {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  });
}
