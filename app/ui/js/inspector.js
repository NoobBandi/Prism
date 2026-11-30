// Right-hand inspector: plan, checkpoint timeline (restore), usage / cost.

import { state, activeView, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, fmtTokens, fmtUsd, fmtDateTime, lsSet } from './util.js';
import { icon } from './icons.js';
import { t, getLang, onLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { usageSnapshot } from './vial.js';

let root;

const TABS = [
  { id: 'plan', icon: 'list-checks' },
  { id: 'checkpoints', icon: 'history' },
  { id: 'usage', icon: 'gauge' },
];

export function initInspector(el) {
  root = el;
  root.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      state.prefs.inspectorTab = tab.dataset.tab;
      lsSet('inspectorTab', tab.dataset.tab);
      render();
      return;
    }
    const r = e.target.closest('[data-restore]');
    if (r) {
      const v = activeView();
      const cp = v?.checkpoints.find((c) => c.id === r.dataset.restore);
      if (v && cp) restoreCheckpoint(v, cp);
      return;
    }
    if (e.target.closest('[data-action="close-inspector"]')) setInspectorOpen(false);
    if (e.target.closest('[data-action="compact"]')) {
      const v = activeView();
      if (v) transport.call('submit', { thread_id: v.id, op: { type: 'compact' } }).catch(() => {});
    }
  });
  for (const ev of ['active', 'plan', 'checkpoints', 'usage', 'session', 'running']) {
    on(ev, (id) => (ev === 'active' || id === state.activeId) && render());
  }
  onLang(render);
  setInspectorOpen(state.prefs.inspectorOpen);
}

export function setInspectorOpen(open) {
  state.prefs.inspectorOpen = open;
  lsSet('inspectorOpen', open);
  document.getElementById('stage').dataset.inspector = open ? 'open' : 'closed';
  emit('inspector', open);
  render();
}

export async function restoreCheckpoint(view, cp) {
  const ok = await confirmDialog({
    title: t('cp.restore'),
    body: t('cp.restoreConfirm', { label: cp.label }),
    confirm: t('cp.restore'),
    danger: true,
  });
  if (!ok) return;
  try {
    await transport.call('submit', { thread_id: view.id, op: { type: 'restore_checkpoint', checkpoint_id: cp.id } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

function planTab(view) {
  const items = view?.plan || [];
  if (!items.length) return html`<div class="pr-insp-empty">${icon('list-checks', 20)}<span>${t('plan.empty')}</span></div>`;
  const done = items.filter((i) => i.status === 'completed').length;
  return html`
    <div class="pr-insp-sec">
      <div class="pr-insp-sec-head"><span>${t('plan.title')}</span><span class="pr-mono">${t('plan.progress', { done, total: items.length })}</span></div>
      <div class="pr-plan-progress is-wide"><i style="width:${Math.round((done / items.length) * 100)}%"></i></div>
      <ol class="pr-plan-list is-insp">${items.map(
        (it) => html`<li class="pr-plan-item" data-status="${it.status}"><span class="pr-plan-ico">${it.status === 'completed' ? icon('check-circle', 13) : it.status === 'in_progress' ? html`<span class="pr-plan-live"></span>` : icon('circle', 13)}</span><span class="pr-plan-step">${it.step}</span></li>`,
      )}</ol>
    </div>`;
}

function cpTab(view) {
  const cps = [...(view?.checkpoints || [])].reverse();
  if (!cps.length) return html`<div class="pr-insp-empty">${icon('history', 20)}<span>${t('cp.empty')}</span></div>`;
  return html`
    <ol class="pr-timeline">
      ${cps.map(
        (cp, i) => html`
          <li class="pr-tl-item" data-latest="${i === 0}">
            <span class="pr-tl-rail"><span class="pr-tl-dot"></span></span>
            <div class="pr-tl-body">
              <div class="pr-tl-label">${cp.label}</div>
              <div class="pr-tl-meta"><span>${fmtDateTime(cp.created_at, getLang())}</span><span>·</span><span>${t('cp.turn', { n: cp.turn })}</span><span class="pr-mono pr-dim">${cp.id.slice(0, 10)}</span></div>
            </div>
            <button type="button" class="pr-mini-btn" data-restore="${cp.id}" ${view?.running ? 'disabled' : ''}>${icon('undo', 12)}<span>${t('cp.restore')}</span></button>
          </li>`,
      )}
    </ol>`;
}

function usageTab(view) {
  const s = usageSnapshot(view);
  const total = s.total || {};
  const last = view?.usage?.last || {};
  return html`
    <div class="pr-insp-sec">
      <div class="pr-insp-sec-head"><span>${t('usage.context')}</span><span class="pr-mono">${fmtTokens(s.used)} / ${s.win ? fmtTokens(s.win) : '?'}</span></div>
      <div class="pr-ctx-bar" data-warn="${s.pct >= 80}">
        <i style="width:${(s.ratios[0] * 100).toFixed(2)}%;background:#1B49B2"></i><i style="width:${(s.ratios[1] * 100).toFixed(2)}%;background:#3186FF"></i><i style="width:${(s.ratios[2] * 100).toFixed(2)}%;background:#5CC6FC"></i>
        <b class="pr-ctx-threshold" title="80%"></b>
      </div>
      <div class="pr-ctx-pct">${s.win ? `${s.pct.toFixed(1)}%` : t('usage.unknown')}</div>
    </div>
    <div class="pr-insp-sec">
      <div class="pr-insp-sec-head"><span>${t('usage.total')}</span><span class="pr-mono">${fmtUsd(s.cost)}</span></div>
      <div class="pr-usage-grid is-wide">
        <span>${t('usage.input')}</span><b>${fmtTokens(total.input_tokens)}</b>
        <span>${t('usage.output')}</span><b>${fmtTokens(total.output_tokens)}</b>
        <span>${t('usage.cached')}</span><b>${fmtTokens(total.cached_input_tokens)}</b>
        <span>${t('usage.reasoning')}</span><b>${fmtTokens(total.reasoning_tokens)}</b>
      </div>
    </div>
    <div class="pr-insp-sec">
      <div class="pr-insp-sec-head"><span>${t('usage.last')}</span><span class="pr-mono">${s.rate ? `${s.rate.toFixed(1)} tok/s` : ''}</span></div>
      <div class="pr-usage-grid is-wide">
        <span>${t('usage.input')}</span><b>${fmtTokens(last.input_tokens)}</b>
        <span>${t('usage.output')}</span><b>${fmtTokens(last.output_tokens)}</b>
      </div>
    </div>
    <button type="button" class="pr-btn is-block" data-action="compact" ${view && !view.running ? '' : 'disabled'}>${icon('layers-stack', 13)}<span>${t('usage.compact')}</span></button>`;
}

export function render() {
  if (!root) return;
  const view = activeView();
  const tab = state.prefs.inspectorTab;
  const body = tab === 'checkpoints' ? cpTab(view) : tab === 'usage' ? usageTab(view) : planTab(view);
  const counts = { plan: view?.plan?.length || 0, checkpoints: view?.checkpoints?.length || 0, usage: 0 };
  setHtml(
    root,
    html`
      <div class="pr-insp-head">
        <div class="pr-insp-tabs" role="tablist">
          ${TABS.map(
            (x) => html`<button type="button" role="tab" data-tab="${x.id}" data-active="${tab === x.id}">${icon(x.icon, 12)}<span>${t(`inspector.${x.id}`)}</span>${counts[x.id] ? html`<em>${counts[x.id]}</em>` : ''}</button>`,
          )}
        </div>
        <button type="button" class="ag-v2-collapse-btn" data-action="close-inspector" aria-label="${t('common.close')}">${icon('x-close', 13)}</button>
      </div>
      <div class="pr-insp-body ag-v2-scroll">${body}</div>`,
  );
}
