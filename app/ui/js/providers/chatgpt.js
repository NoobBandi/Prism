// Subscriptions in Settings › Provider: "Sign in with ChatGPT" (use the
// user's ChatGPT plan instead of an API key) and Grok (xAI offers no sign-in
// for other apps, so it points to an xAI API key).
//
// Status comes from the bridge (`chatgpt_status`) into state.chatgpt; the
// sign-in is two calls: `chatgpt_sign_in_start` → URL for the system browser,
// `chatgpt_sign_in_wait` → result once the browser returns to Prism.

import { state, emit } from '../state.js';
import { transport } from '../transport.js';
import { html, raw, setHtml } from '../util.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { logoHtml, reloadConfig, loadModels } from './core.js';

export const SUB_CHATGPT = '__chatgpt';
export const SUB_GROK = '__grok';
export const USAGE_URL = 'https://chatgpt.com/settings/usage';

// busy: 'start' | 'wait' | 'out' | null; url: the browser link while waiting.
const ui = { busy: null, url: null, error: null };
let rerender = () => {};

export function initChatgpt(onRender) {
  rerender = onRender;
}

const parse = (e) => {
  try {
    return JSON.parse(String(e?.message || e));
  } catch {
    return { code: 'failed', message: String(e?.message || e) };
  }
};

/** Refresh state.chatgpt (cheap: reads a local file). */
export async function loadChatgpt() {
  try {
    state.chatgpt = await transport.call('chatgpt_status', {});
  } catch {
    state.chatgpt = null;
  }
  emit('chatgpt', state.chatgpt);
  return state.chatgpt;
}

/** The provider id that uses the plan (when signed in). */
export const planProviderId = () => state.chatgpt?.provider_id || Object.entries(state.config?.providers || {}).find(([, p]) => p.auth === 'chatgpt')?.[0] || null;
export const isPlanProvider = (pid) => !!pid && (state.config?.providers?.[pid]?.auth === 'chatgpt');

function openUrl(url) {
  const op = window.__TAURI__?.opener?.openUrl;
  if (op) op(url).catch(() => {});
  else window.open(url, '_blank', 'noopener');
}

export async function signIn(mode = 'continue') {
  if (ui.busy) return;
  ui.busy = 'start';
  ui.error = null;
  ui.url = null;
  rerender();
  try {
    const { url } = await transport.call('chatgpt_sign_in_start', { mode });
    ui.url = url || null;
    ui.busy = 'wait';
    rerender();
    if (url) openUrl(url);
    const st = await transport.call('chatgpt_sign_in_wait', {});
    state.chatgpt = st;
    ui.busy = null;
    ui.url = null;
    await reloadConfig();
    if (st.provider_id) loadModels(st.provider_id, true);
    emit('chatgpt', st);
    rerender();
    maybeWelcome();
  } catch (e) {
    const err = parse(e);
    ui.busy = null;
    ui.url = null;
    ui.error = err.code === 'cancelled' ? null : err;
    rerender();
  }
}

export async function cancelSignIn() {
  await transport.call('chatgpt_sign_in_cancel', {}).catch(() => {});
  ui.busy = null;
  ui.url = null;
  rerender();
}

async function signOut() {
  const { confirmDialog } = await import('../dialogs.js');
  const ok = await confirmDialog({ title: t('cg.signOutTitle'), body: t('cg.signOutBody'), confirm: t('cg.signOut'), danger: true });
  if (!ok) return;
  ui.busy = 'out';
  rerender();
  try {
    const r = await transport.call('chatgpt_sign_out', {});
    if (!r?.revoked) emit('toast', { level: 'warning', text: t('cg.revokeUnconfirmed') });
  } catch (e) {
    ui.error = parse(e);
  }
  ui.busy = null;
  await reloadConfig();
  await loadChatgpt();
  rerender();
}

/** First sign-in with plan use: "You're using your ChatGPT plan" (once). */
export function maybeWelcome() {
  const st = state.chatgpt;
  if (!st?.show_welcome || document.querySelector('.cg-welcome')) return;
  const stage = document.getElementById('stage') || document.body;
  const layer = document.createElement('div');
  layer.className = 'pr-modal-layer cg-welcome';
  setHtml(layer, html`<div class="pr-modal-scrim"></div>
    <div class="pr-modal cg-welcome-card" role="dialog" aria-modal="true" aria-labelledby="cg-welcome-title">
      <span class="cg-welcome-logo">${logoHtml({ logo: 'openai' }, 30)}</span>
      <h2 id="cg-welcome-title">${t('cg.welcomeTitle')}</h2>
      <p>${t('cg.welcomeBody')}</p>
      <a class="pv-link" href="${USAGE_URL}">${t('cg.manageUsage')}${icon('external', 11)}</a>
      <button type="button" class="pr-btn is-primary" data-ok>${t('cg.gotIt')}</button>
    </div>`);
  stage.appendChild(layer);
  const done = () => {
    document.removeEventListener('keydown', onKey, true);
    layer.dataset.closing = '1';
    setTimeout(() => layer.remove(), 150);
    transport.call('chatgpt_welcomed', {}).catch(() => {});
    if (state.chatgpt) state.chatgpt.show_welcome = false;
  };
  const onKey = (e) => {
    if (e.key === 'Escape' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      done();
    }
  };
  document.addEventListener('keydown', onKey, true);
  layer.querySelector('[data-ok]').addEventListener('click', done);
  requestAnimationFrame(() => layer.querySelector('[data-ok]')?.focus());
}

/** Clicks with data-pv="cg-…" from the providers page. */
export function onChatgptAction(action) {
  switch (action) {
    case 'cg-continue':
      signIn(state.chatgpt?.signed_in && !state.chatgpt?.plan_enabled ? 'reconsent' : 'continue');
      return true;
    case 'cg-other':
      signIn('new');
      return true;
    case 'cg-cancel':
      cancelSignIn();
      return true;
    case 'cg-copy':
      if (ui.url) navigator.clipboard?.writeText(ui.url).then(() => emit('toast', { level: 'success', text: t('cg.copied') }));
      return true;
    case 'cg-signout':
      signOut();
      return true;
    default:
      return false;
  }
}

// ── Templates ───────────────────────────────────────────────────────────────

/** The "Subscriptions" rows at the top of the provider list. */
export function subscriptionRowsHtml(sel) {
  const st = state.chatgpt;
  const on = st?.signed_in && st?.plan_enabled;
  const row = (id, logo, name, right) => html`<button type="button" class="pv-row" data-pv="select" data-pid="${id}" data-key="${id}" aria-current="${sel === id ? 'true' : 'false'}">
    ${logoHtml({ logo }, 16)}
    <span class="pv-row-name"><span>${name}</span></span>
    <span class="pv-row-right">${right}</span>
  </button>`;
  return html`<div class="pv-group">${t('cg.group')}</div>
    ${row(SUB_CHATGPT, 'openai', 'ChatGPT', on ? html`<span class="pv-dot" data-tone="ok"></span>` : ui.busy ? html`<span class="pr-spin is-sm"></span>` : html`<span class="pv-row-st" data-tone="idle">${st?.needs_sign_in ? t('cg.expiredShort') : t('cg.notSignedShort')}</span>`)}
    ${row(SUB_GROK, 'grok', 'Grok', html`<span class="pv-row-st" data-tone="idle">${t('cg.apiKeyShort')}</span>`)}`;
}

const continueBtn = (label = 'Continue with ChatGPT') => html`<button type="button" class="cg-continue" data-pv="cg-continue" ${ui.busy ? raw('disabled') : ''}>${logoHtml({ logo: 'openai' }, 16)}<span>${label}</span></button>`;

function errorHtml() {
  if (!ui.error) return '';
  const k = `cg.err.${ui.error.code}`;
  const text = t(k) !== k ? t(k) : t('cg.err.failed');
  return html`<div class="pv-alert" data-tone="warn" data-code="${ui.error.code}"><span class="pv-alert-ico">${icon('alert-triangle', 13)}</span><div class="pv-alert-body"><div class="pv-alert-title">${text}</div>${ui.error.message ? html`<details class="pv-details"><summary>${t('perr.details')}</summary><pre class="pr-mono">${ui.error.message}</pre></details>` : ''}</div></div>`;
}

function waitingHtml() {
  return html`<div class="cg-wait" data-testid="chatgpt-waiting">
    <span class="pr-spin"></span>
    <div class="cg-wait-copy">
      <div class="cg-wait-title">${ui.busy === 'start' ? t('cg.opening') : t('cg.waiting')}</div>
      <div class="pv-muted">${t('cg.waitingSub')}</div>
    </div>
    <div class="cg-wait-actions">
      ${ui.url ? html`<button type="button" class="pv-btn" data-pv="cg-copy">${icon('copy', 12)}<span>${t('cg.copyLink')}</span></button>` : ''}
      <button type="button" class="pv-btn" data-pv="cg-cancel">${t('common.cancel')}</button>
    </div>
  </div>`;
}

/** Detail pane for ChatGPT. `modelsSection` is the regular model list of the
 *  plan provider (rendered by the page) once signed in. */
export function chatgptDetailHtml(modelsSection = '') {
  const st = state.chatgpt || {};
  const ready = st.signed_in && st.plan_enabled;
  const status = ready ? t('cg.statusOn') : st.signed_in ? t('cg.statusNoPlan') : st.needs_sign_in ? t('cg.statusExpired') : t('cg.statusOff');
  const tone = ready ? 'ok' : st.signed_in || st.needs_sign_in ? 'warn' : 'idle';
  return html`<section class="pv-detail ag-v2-scroll" data-key="detail-chatgpt"><div class="pv-detail-inner">
    <header class="pv-head">
      <span class="pv-head-logo">${logoHtml({ logo: 'openai' }, 26)}</span>
      <div class="pv-head-copy">
        <h1 class="pv-serif" data-testid="provider-title">ChatGPT</h1>
        <div class="pv-headline"><span class="pv-status" data-tone="${tone}"><span class="pv-dot" data-tone="${tone}"></span>${status}</span>${st.email ? html`<span class="pv-sep">·</span><span>${st.email}</span>` : ''}</div>
      </div>
    </header>
    ${errorHtml()}
    ${ui.busy === 'start' || ui.busy === 'wait'
      ? waitingHtml()
      : ready
        ? html`<section class="cg-card is-on" data-testid="chatgpt-account">
            <div class="cg-card-row">
              <div class="cg-card-copy">
                <div class="cg-card-title">${t('cg.usingPlan')}</div>
                <div class="pv-muted">${t('cg.usingPlanSub')}</div>
              </div>
              <a class="pv-btn" href="${USAGE_URL}">${t('cg.manageUsage')}${icon('external', 11)}</a>
            </div>
            <div class="cg-card-foot">
              <span class="pv-muted">${t('cg.signedInAs', { who: st.email || st.name || 'ChatGPT' })}</span>
              <span class="cg-card-actions">
                <button type="button" class="pv-btn" data-pv="cg-other">${t('cg.otherAccount')}</button>
                <button type="button" class="pv-btn is-danger" data-pv="cg-signout" ${ui.busy ? raw('disabled') : ''}>${t('cg.signOut')}</button>
              </span>
            </div>
          </section>
          ${modelsSection}`
        : st.signed_in
          ? html`<section class="cg-card" data-testid="chatgpt-noplan">
              <div class="cg-card-title">${t('cg.noPlanTitle')}</div>
              <p class="pv-muted">${t('cg.noPlanSub')}</p>
              <div class="cg-card-actions">${continueBtn()}<button type="button" class="pv-btn is-danger" data-pv="cg-signout">${t('cg.signOut')}</button></div>
            </section>`
          : html`<section class="cg-card" data-testid="chatgpt-signin">
              <div class="cg-card-title">${st.needs_sign_in ? t('cg.expiredTitle') : t('cg.offerTitle')}</div>
              <p class="pv-muted">${t('cg.offerSub')}</p>
              <ul class="cg-points">
                <li>${icon('check', 12)}<span>${t('cg.point1')}</span></li>
                <li>${icon('check', 12)}<span>${t('cg.point2')}</span></li>
                <li>${icon('check', 12)}<span>${t('cg.point3')}</span></li>
              </ul>
              <div class="cg-card-actions">${continueBtn()}</div>
              <p class="cg-fine">${t('cg.fine')}</p>
            </section>`}
  </div></section>`;
}

export function grokDetailHtml() {
  return html`<section class="pv-detail ag-v2-scroll" data-key="detail-grok"><div class="pv-detail-inner">
    <header class="pv-head">
      <span class="pv-head-logo">${logoHtml({ logo: 'grok' }, 26)}</span>
      <div class="pv-head-copy">
        <h1 class="pv-serif" data-testid="provider-title">Grok</h1>
        <div class="pv-headline"><span class="pv-status" data-tone="idle"><span class="pv-dot" data-tone="idle"></span>${t('cg.grokStatus')}</span></div>
      </div>
    </header>
    <section class="cg-card" data-testid="grok-card">
      <div class="cg-card-title">${t('cg.grokTitle')}</div>
      <p class="pv-muted">${t('cg.grokSub')}</p>
      <div class="cg-card-actions"><button type="button" class="pv-btn is-ink" data-pv="add-preset" data-preset="xai">${icon('plus', 13)}<span>${t('cg.grokAdd')}</span></button><a class="pv-link" href="https://console.x.ai/">${t('cg.grokConsole')}${icon('external', 11)}</a></div>
    </section>
  </div></section>`;
}
