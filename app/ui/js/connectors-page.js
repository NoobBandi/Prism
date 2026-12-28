// Settings › Connectors: services to sign in to, as cards. Underneath each is
// an ordinary MCP server (mcp-page.js holds the list and the signing in); here
// it is only its name, what it is for, and one button.
import { html } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { writeClipboard } from './contextmenu.js';
import { CONNECTORS, serverOf as findServer, connectorLogo } from './connectors.js';
import { mcp } from './mcp-page.js';
import { describe } from './theme-hooks.js';

// A service's own page as data, for a theme that draws it: its buttons press
// the page's own.
describe('connector-page', (el) => {
  const c = CONNECTORS.find((x) => x.id === el.dataset.cn);
  const l = c && look(c);
  if (!l?.s) return null;
  return {
    props: detailModel(c, l),
    act: { press: (what, tool) => el.querySelector(`[data-cnact="${what}"]${tool ? `[data-tool="${CSS.escape(tool)}"]` : ''}`)?.click() },
  };
});

let shown = null; // the service whose own page is open

const fresh = new Set(); // services added by Connect and not signed in to yet

const serverOf = (c) => findServer(mcp.list(), c);

/** Where a service is: off (not connected), going, on, paused or bad. A
    service that is on stays on while more access is being asked for. */
function look(c) {
  const s = serverOf(c);
  if (mcp.adding.has(c.id)) return { s, at: 'going', text: t('cn.opening') };
  if (!s) return { s, at: 'off' };
  const going = mcp.signing.get(s.name);
  const st = mcp.stateOf(s);
  if (going && st !== 'ready') return { s, at: 'going', going, text: t(going.code ? 'cn.waiting' : going.url ? 'cn.browser' : 'cn.opening') };
  if (st === 'ready') {
    const n = (s.status.tools || []).filter((x) => x.enabled !== false).length;
    return { s, at: 'on', going, text: t(n === 1 ? 'cn.can1' : 'cn.can', { n }) };
  }
  if (st === 'disabled') return { s, at: 'paused', text: t('cn.paused') };
  if (st === 'starting') return { s, at: 'on', busy: true, text: t('cn.checking') };
  // Not signed in (never, or no longer): the same button as at the start.
  if (s.status?.needs_auth) return { s, at: 'off', err: mcp.signErr.get(s.name) };
  return { s, at: 'bad', text: t('cn.bad') };
}

const errText = (e) => {
  const k = `mcp.signErr.${e.code}`;
  return ['declined', 'timed_out', 'port_busy', 'network', 'refused'].includes(e.code) ? t(k) : t('mcp.signErr');
};

const codeHtml = (c, going) => html`<span class="pr-cn-code"><span>${t('cn.typeCode', { name: c.label })}</span><b class="pr-mono pr-selectable">${going.code}</b></span>`;

/** The buttons while a sign-in is in the browser. */
const goingActs = (going) => html`<span class="pr-cn-acts">${going?.code ? html`<button type="button" class="pv-btn is-ink" data-cnact="code">${t('mcp.copyOpen')}</button>` : going?.url ? html`<button type="button" class="pv-btn is-quiet" data-cnact="copy">${t('cg.copyLink')}</button>` : ''}<button type="button" class="pv-btn" data-cnact="cancel">${t('common.cancel')}</button></span>`;

/** Signed in, but a tool was refused for want of access (or that is under way). */
function moreAccessHtml(c, l) {
  if (!l.going && !l.s.status?.wants_more) return '';
  const err = mcp.signErr.get(l.s.name);
  return html`<div class="pr-cn-access">
    ${l.going?.code ? codeHtml(c, l.going) : html`<span>${l.going ? t(l.going.url ? 'cn.browser' : 'cn.opening') : err ? errText(err) : t('cn.wantsMore', { name: c.label })}</span>`}
    ${l.going ? goingActs(l.going) : html`<button type="button" class="pv-btn" data-cnact="more">${t(err ? 'mcp.retry' : 'cn.allowMore')}</button>`}
  </div>`;
}

function cardHtml(c) {
  const l = look(c);
  const mine = ['on', 'paused', 'bad'].includes(l.at);
  return html`<div class="pr-cn-card" data-key="${c.id}" data-cn="${c.id}" data-at="${l.at}">
    ${mine ? html`<button type="button" class="pr-cn-hit" data-cnact="open" aria-label="${c.label}"></button>` : ''}
    <div class="pr-cn-top">${connectorLogo(c.id)}<span class="pr-cn-name">${c.label}</span>${mine ? icon('chevron-right', 14, 'pr-cn-go') : ''}</div>
    <p class="pr-cn-desc">${l.at === 'going' && l.going?.code ? codeHtml(c, l.going) : l.err ? html`<span class="pr-cn-err">${errText(l.err)}</span>` : t(`cn.s.${c.id}`)}</p>
    <div class="pr-cn-foot">
      ${l.text ? html`<span class="pr-cn-state">${l.at === 'going' || l.busy ? html`<span class="pr-spin is-xs"></span>` : html`<i data-tone="${l.at}"></i>`}<span>${l.text}</span></span>` : ''}
      ${l.at === 'off' ? html`<button type="button" class="pv-btn" data-cnact="connect">${t(l.err ? 'mcp.retry' : 'cn.connect')}</button>` : ''}
      ${l.at === 'going' ? goingActs(l.going) : ''}
    </div>
  </div>`;
}

/** `notion-create-pages` → `Create pages` (the service's own name goes: this is its page). */
const said = (n, id = '') => {
  const own = n.toLowerCase().startsWith(id) && /^[_-]./.test(n.slice(id.length));
  const w = (id && own ? n.slice(id.length + 1) : n).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return w.charAt(0).toUpperCase() + w.slice(1);
};

function toolsHtml(c, title, desc, tools) {
  if (!tools.length) return '';
  return html`<section class="pr-host-sec">
    <div class="pr-host-sechead"><div><h3 class="pr-host-h">${title}</h3><p class="pr-set-desc">${desc}</p></div></div>
    <div class="pr-host-box">${tools.map((x) => html`<div class="pr-cn-tool" data-key="${x.name}">
      <div class="pr-cn-toolcopy"><span class="pr-cn-toolname" title="${x.name}">${said(x.name, c.id)}</span>${x.description ? html`<span class="pr-cn-tooldesc" title="${x.description}">${x.description}</span>` : ''}</div>
      <button type="button" class="ag-v2-switch pr-switch is-sm" data-cnact="tool" data-tool="${x.name}" data-on="${x.enabled !== false}" aria-pressed="${x.enabled !== false}" aria-label="${said(x.name, c.id)}"></button>
    </div>`)}</div>
  </section>`;
}

function detailHtml(c, l) {
  const tools = l.s.status?.tools || [];
  const on = l.s.config.enabled !== false;
  return html`<div class="pr-cn-detail" data-cn="${c.id}" data-testid="connector-detail">
    <button type="button" class="pr-cn-back" data-cnact="back">${icon('arrow-left', 14)}<span>${t('settings.connectors')}</span></button>
    <div class="pr-cn-head">${connectorLogo(c.id, 40)}
      <div class="pr-cn-headcopy"><h3 class="pr-cn-title">${c.label}</h3><p class="pr-set-desc">${t(`cn.s.${c.id}`)}</p></div>
      <div class="pr-cn-headacts"><button type="button" class="pv-btn" data-cnact="disconnect">${t('cn.disconnect')}</button>
        <button type="button" class="ag-v2-switch pr-switch" data-cnact="toggle" data-on="${on}" aria-pressed="${on}" aria-label="${t('cn.use', { name: c.label })}"></button></div>
    </div>
    ${l.at === 'bad' ? mcp.problemHtml(l.s) : ''}
    ${l.at === 'on' && !l.busy ? moreAccessHtml(c, l) : ''}
    ${l.at === 'paused' ? html`<p class="pr-cn-note">${t('cn.pausedNote', { name: c.label })}</p>` : ''}
    ${toolsHtml(c, t('cn.reads'), t('cn.readsDesc'), tools.filter((x) => x.read_only))}
    ${toolsHtml(c, t('cn.writes'), t('cn.writesDesc'), tools.filter((x) => !x.read_only))}
  </div>`;
}

function detailModel(c, l) {
  const tools = l.s.status?.tools || [];
  const access = l.at === 'on' && !l.busy && (l.going || l.s.status?.wants_more) ? accessModel(c, l) : null;
  const section = (title, desc, list) => ({ title, desc, tools: list.map((x) => ({ name: x.name, said: said(x.name, c.id), desc: x.description || '', on: x.enabled !== false })) });
  return {
    logo: connectorLogo(c.id, 40).s,
    heading: c.label,
    desc: t(`cn.s.${c.id}`),
    back: t('settings.connectors'),
    disconnect: t('cn.disconnect'),
    on: l.s.config.enabled !== false,
    useLabel: t('cn.use', { name: c.label }),
    access,
    paused: l.at === 'paused' ? t('cn.pausedNote', { name: c.label }) : '',
    sections: [section(t('cn.reads'), t('cn.readsDesc'), tools.filter((x) => x.read_only)), section(t('cn.writes'), t('cn.writesDesc'), tools.filter((x) => !x.read_only))].filter((x) => x.tools.length),
  };
}

/** More access asked for, or being signed in for: the words and the buttons. */
function accessModel(c, l) {
  const err = mcp.signErr.get(l.s.name);
  const g = l.going;
  return {
    code: g?.code || '',
    text: g?.code ? t('cn.typeCode', { name: c.label }) : g ? t(g.url ? 'cn.browser' : 'cn.opening') : err ? errText(err) : t('cn.wantsMore', { name: c.label }),
    actions: g
      ? [...(g.code ? [{ do: 'code', label: t('mcp.copyOpen'), main: true }] : g.url ? [{ do: 'copy', label: t('cg.copyLink') }] : []), { do: 'cancel', label: t('common.cancel') }]
      : [{ do: 'more', label: t(err ? 'mcp.retry' : 'cn.allowMore'), main: true }],
  };
}

export function connectorsPageHtml() {
  const open = shown && CONNECTORS.find((c) => c.id === shown);
  const ol = open && look(open);
  if (ol?.s && !['off', 'going'].includes(ol.at)) return detailHtml(open, ol);
  shown = null;
  const all = CONNECTORS.map((c) => [c, look(c)]);
  const mine = all.filter(([, l]) => ['on', 'paused', 'bad'].includes(l.at));
  const rest = all.filter(([, l]) => ['off', 'going'].includes(l.at));
  return html`
    <section class="pr-host-sec">
      <div class="pr-host-sechead"><div><h3 class="pr-host-h is-page">${t('settings.connectors')}</h3><p class="pr-set-desc">${t('cn.intro')}</p></div></div>
      ${mcp.list() == null ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>` : ''}
    </section>
    ${mine.length ? html`<section class="pr-host-sec" data-testid="connectors-mine"><h3 class="pr-host-h">${t('cn.mine')}</h3><div class="pr-cn-grid">${mine.map(([c]) => cardHtml(c))}</div></section>` : ''}
    ${mcp.list() && rest.length ? html`<section class="pr-host-sec" data-testid="connectors-rest">${mine.length ? html`<h3 class="pr-host-h">${t('cn.rest')}</h3>` : ''}<div class="pr-cn-grid">${rest.map(([c]) => cardHtml(c))}</div></section>` : ''}
    <p class="pr-cn-more">${t('cn.other')} <button type="button" class="pr-mcp-link" data-set-tab="mcp">${t('cn.otherGo')}</button></p>`;
}

export async function onConnectorsClick(e) {
  const b = e.target.closest('[data-cnact]');
  if (!b) return false;
  const c = CONNECTORS.find((x) => x.id === b.closest('[data-cn]')?.dataset.cn);
  if (!c) return false;
  const s = serverOf(c);
  switch (b.dataset.cnact) {
    case 'open':
      shown = c.id;
      mcp.rerender();
      document.querySelector('.pr-set-main')?.scrollTo(0, 0);
      break;
    case 'back':
      shown = null;
      mcp.rerender();
      break;
    case 'connect':
      if (s && s.status?.sign_in === 'ready') mcp.signIn(s.name);
      else if (s) mcp.openForm(s, { focus: 'token', tokenLink: c.token });
      else {
        fresh.add(c.id);
        await mcp.add({ id: c.id, server: { url: c.url }, signIn: true });
      }
      break;
    case 'more':
      if (s) mcp.signIn(s.name);
      break;
    case 'code':
      if (s) mcp.openWithCode(s.name);
      break;
    case 'cancel':
      if (!s) break;
      mcp.cancelSignIn(s.name);
      // Never signed in: nothing of it stays behind.
      if (fresh.has(c.id) && !s.status?.signed_in) await mcp.call('mcp_delete', { name: s.name });
      break;
    case 'copy':
      if (s) writeClipboard(mcp.signing.get(s.name)?.url || '');
      break;
    case 'toggle':
      if (!s) break;
      s.config.enabled = b.dataset.on !== 'true';
      mcp.rerender(); // changes the button too
      await mcp.call('mcp_set_enabled', { name: s.name, enabled: s.config.enabled });
      break;
    case 'tool':
      if (s) await mcp.call('mcp_set_tool_enabled', { name: s.name, tool: b.dataset.tool, enabled: b.dataset.on !== 'true' });
      break;
    case 'disconnect': {
      if (!s) break;
      const ok = await confirmDialog({ title: t('cn.disconnectTitle', { name: c.label }), body: t('cn.disconnectBody', { name: c.label }), confirm: t('cn.disconnect'), danger: true });
      if (!ok) break;
      shown = null;
      if (s.status?.signed_in) await mcp.signOut(s.name);
      await mcp.call('mcp_delete', { name: s.name });
      break;
    }
  }
  return true;
}

/** Opening the section starts at the list. */
export const resetConnectors = () => {
  shown = null;
};
