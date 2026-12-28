// Context meter (composer ring) + context vial popover.
// Popover layout adapted from Obsidian Prism workbench/app.js
// (buildDashboardPanelHtml / mountVials), GPL-3.0, re-wired to TokenUsage.
// Modified for the Prism desktop app (changed from the Obsidian Prism original): 2026-11-28 to 2026-12-26.

import { state, activeView, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, fmtTokens, fmtUsd, prefersReducedMotion, modelBrand, mascotCamp } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { describe, redraw } from './theme-hooks.js';
import { surface } from './parts.js';

const CIRC = 34.5575;

function pctText(p) {
  if (p > 0 && p < 1) return `${p.toFixed(1)}%`;
  return `${Math.round(p)}%`;
}
let pop = null;
let shown = null; // the pop-over's surface: the theme's content, or Prism's
let vialInst = null;
let raf = 0;
let lastT = 0;

export function usageSnapshot(view) {
  const u = view?.usage || {};
  const win = u.context_window || view?.session?.context_window || null;
  const used = u.context_tokens || 0;
  const pct = win ? Math.min(100, (used / win) * 100) : 0;
  const last = u.last || {};
  const cached = Math.min(last.cached_input_tokens || 0, used);
  const out = Math.min(last.output_tokens || 0, Math.max(0, used - cached));
  const inp = Math.max(0, used - cached - out);
  const r = win ? [cached / win, inp / win, out / win] : [0, 0, 0];
  return { win, used, pct, ratios: r, parts: { cached, inp, out }, total: u.total || null, cost: u.cost_usd, rate: view?.rate };
}

/** Composer ring + percentage markup. */
// A theme's `context-meter`: what the ring shows.
let ringed = null;
describe('context-meter', () => ringed && { props: ringed, act: {} });

export function ctxTriggerHtml(view) {
  const s = usageSnapshot(view);
  ringed = { used: s.used, limit: s.win, percent: s.win ? Math.round(s.pct) : null, warn: s.pct >= 80, label: t('composer.ctxTip', { used: fmtTokens(s.used), max: s.win ? fmtTokens(s.win) : '?' }) };
  queueMicrotask(() => redraw('context-meter'));
  const off = (CIRC * (1 - s.pct / 100)).toFixed(2);
  const warn = s.pct >= 80;
  return html`
    <button type="button" class="ag-v2-ctx-trigger" data-testid="dashboard-vial-trigger" data-action="toggle-vial" data-warn="${warn}" aria-expanded="${!!pop}">
      <svg class="ag-v2-ring-svg" viewBox="0 0 16 16" aria-hidden="true">
        <circle class="ag-v2-ring-track" cx="8" cy="8" r="5.5" />
        <circle class="ag-v2-ring-arc" cx="8" cy="8" r="5.5" stroke-dasharray="${CIRC.toFixed(2)}" stroke-dashoffset="${off}" />
      </svg>
      <span>${s.win ? pctText(s.pct) : fmtTokens(s.used)}</span>
      <span class="ag-v2-ctx-tooltip">${t('composer.ctxTip', { used: fmtTokens(s.used), max: s.win ? fmtTokens(s.win) : '?' })}</span>
    </button>`;
}

/** The pop-over as data, for a theme that draws it (parts.js). */
function usageProps() {
  const view = activeView();
  const s = usageSnapshot(view);
  const sess = view?.session || {};
  const total = s.total || {};
  return {
    provider: sess.provider || '—',
    effort: (sess.effort || 'medium').toUpperCase(),
    model: sess.model || '—',
    speedText: `TPS ${s.rate ? s.rate.toFixed(1) : '—'}`,
    costText: `${t('usage.cost')} ${fmtUsd(s.cost)}`,
    costOnly: fmtUsd(s.cost),
    // The numbers themselves, for a panel that formats them its own way (null: not known).
    numbers: { used: s.used, window: s.win, cached: s.parts.cached, input: s.parts.inp, output: s.parts.out, total: s.total, costUsd: s.cost ?? null, rate: s.rate ?? null },
    pct: s.pct,
    pctText: s.win ? `${s.pct.toFixed(1)}%` : '—',
    warn: s.pct >= 80,
    contextText: t('usage.context'),
    usedText: `${fmtTokens(s.used)} / ${s.win ? fmtTokens(s.win) : '?'}`,
    total: s.win || s.used || 1,
    parts: [['cached', s.parts.cached], ['input', s.parts.inp], ['output', s.parts.out]].map(([k, v]) => ({ label: t(`usage.${k}`), value: v, text: fmtTokens(v) })),
    totalText: t('usage.total'),
    totals: [['input', total.input_tokens], ['output', total.output_tokens], ['cached', total.cached_input_tokens], ['reasoning', total.reasoning_tokens]].map(([k, v]) => ({ label: t(`usage.${k}`), value: fmtTokens(v) })),
    note: view ? '' : t('usage.unknown'),
    compactText: t('usage.compact'),
    canCompact: !!view && !view.running,
  };
}

function popHtml(view) {
  const s = usageSnapshot(view);
  const sess = view?.session || {};
  const warn = s.pct >= 80;
  const colors = warn ? ['#C75714', '#F59E0B', '#FFDB47'] : ['#1B49B2', '#3186FF', '#5CC6FC'];
  const total = s.total || {};
  const row = (i, label, val) => html`
    <div class="ag-v2-layer-row" data-layer-slice="${i}">
      <span class="ag-v2-layer-key"><i class="ag-v2-swatch" style="background:${colors[i]};"></i>${label}</span>
      <span class="ag-v2-layer-val">${fmtTokens(val)}</span>
    </div>`;
  return html`
    <div class="ag-v2-popover-inner">
      <div class="ag-v2-radar-layout">
        <div class="ag-v2-radar-left">
          <div class="ag-v2-vial-well">
            <div class="ag-v2-vial-readout">
              <span class="ag-v2-vial-readout-label">${s.win ? fmtTokens(s.win) : '—'}</span>
              <strong class="ag-v2-vial-readout-val" data-warn="${warn}">${s.win ? `${s.pct.toFixed(1)}%` : '—'}</strong>
            </div>
            <canvas class="ag-v2-vial-canvas" data-vial-canvas="true" width="192" height="440" title="${t('usage.vialTitle')}"></canvas>
            <div class="ag-v2-vial-rate">${s.rate ? `${s.rate.toFixed(1)} tok/s` : 'IDLE'}</div>
          </div>
        </div>
        <div class="ag-v2-radar-right">
          <div class="ag-v2-sample-bar" data-status="ok">
            <div class="ag-v2-sample-top">
              <span class="ag-v2-sample-title">${sess.provider || '—'}</span>
              <span class="ag-v2-sample-badge">${(sess.effort || 'medium').toUpperCase()}</span>
            </div>
            <div class="ag-v2-sample-id">${sess.model || '—'}</div>
            <div class="ag-v2-sample-meta">
              <span>TPS ${s.rate ? s.rate.toFixed(1) : '—'}</span>
              <span>${t('usage.cost')} ${fmtUsd(s.cost)}</span>
            </div>
          </div>
          <div>
            <div class="ag-v2-radar-sec-head">
              <span class="ag-v2-radar-label">${t('usage.context')}</span>
              <span class="ag-v2-radar-head-right"><span class="ag-v2-ctx-readout" data-warn="${warn}">${fmtTokens(s.used)} / ${s.win ? fmtTokens(s.win) : '?'}</span></span>
            </div>
            <div class="ag-v2-layer-list">
              ${row(0, t('usage.cached'), s.parts.cached)}
              ${row(1, t('usage.input'), s.parts.inp)}
              ${row(2, t('usage.output'), s.parts.out)}
            </div>
          </div>
          <div>
            <div class="ag-v2-radar-sec-head">
              <span class="ag-v2-radar-label">${t('usage.total')}</span>
              <span class="ag-v2-pool-stats">${fmtUsd(s.cost)}</span>
            </div>
            <div class="pr-usage-grid">
              <span>${t('usage.input')}</span><b>${fmtTokens(total.input_tokens)}</b>
              <span>${t('usage.output')}</span><b>${fmtTokens(total.output_tokens)}</b>
              <span>${t('usage.cached')}</span><b>${fmtTokens(total.cached_input_tokens)}</b>
              <span>${t('usage.reasoning')}</span><b>${fmtTokens(total.reasoning_tokens)}</b>
            </div>
          </div>
          <div class="ag-v2-radar-foot">
            <span class="ag-v2-pool-stats">${view ? '' : t('usage.unknown')}</span>
            <button type="button" class="pr-mini-btn" data-action="compact" ${view && !view.running ? '' : 'disabled'}>${icon('layers-stack', 12)}<span>${t('usage.compact')}</span></button>
          </div>
        </div>
      </div>
    </div>`;
}

function vialState() {
  const view = activeView();
  const s = usageSnapshot(view);
  const stage = document.getElementById('stage');
  const fill = Math.max(0.06, Math.min(0.95, s.pct / 100));
  return {
    isDark: stage.getAttribute('data-theme') !== 'light',
    camp: mascotCamp(modelBrand(view?.session?.provider, view?.session?.model)),
    critical: s.pct >= 85,
    fill,
    ratios: s.ratios.some((x) => x > 0) ? s.ratios : [fill * 0.2, fill * 0.6, fill * 0.2],
    maxTokens: s.win || 262144,
    hoveredSlice: -1,
    streaming: !!view?.running,
  };
}

// Power: the loop runs only while the liquid moves (streaming, a slosh, a
// falling droplet); once settled it stops and the vial core's onWake hook
// (impulse / droplet / level change) or a new turn restarts it.
function loop(now) {
  raf = 0;
  if (!vialInst || document.hidden) { lastT = 0; return; }
  const dt = Math.min(0.05, (now - (lastT || now)) / 1000);
  lastT = now;
  const st = vialState();
  const live = st.streaming || !(vialInst.isSettled && vialInst.isSettled());
  if (!live) { lastT = 0; return; }
  vialInst.step(dt || 0.016);
  raf = requestAnimationFrame(loop);
}

function wakeVial() {
  if (vialInst && !raf) raf = requestAnimationFrame(loop);
}
on('running', wakeVial);
document.addEventListener('visibilitychange', () => { if (!document.hidden) wakeVial(); });

function mountVial() {
  const core = globalThis.__agVialCore;
  const canvas = pop?.querySelector('canvas[data-vial-canvas]');
  if (!core || !canvas) return;
  const st = vialState();
  vialInst = core.mountPhysicalWaterVial(canvas, {
    fill: st.fill,
    maxTokens: st.maxTokens,
    streaming: st.streaming,
    reduceMotion: prefersReducedMotion() || state.prefs.motion === 'off' || !!state.prefs.powerSaver,
    getState: vialState,
    onWake: () => wakeVial(),
  });
  if (!vialInst) return;
  canvas.addEventListener('pointerdown', () => vialInst?.impulse?.(1.6));
  vialInst.step(0.016);
  lastT = 0;
  raf = requestAnimationFrame(loop);
  setTimeout(() => vialInst?.impulse?.(1.2), 120);
}

export function toggleVial(anchorWrap) {
  if (pop) return closeVial();
  pop = document.createElement('div');
  pop.className = 'ag-v2-popover ag-v2-dash-popover ag-v2-popover-docked is-right pr-vial-pop';
  pop.dataset.vialMode = 'vial';
  pop.dataset.testid = 'quota-radar-popover';
  anchorWrap.appendChild(pop);
  const compact = async () => {
    const v = activeView();
    if (v) await transport.call('submit', { thread_id: v.id, op: { type: 'compact' } }).catch(() => {});
  };
  pop.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="compact"]')) compact();
  });
  const box = pop;
  shown = surface(box, 'contextUsage', {
    props: usageProps,
    act: { compact },
    native: () => {
      setHtml(box, popHtml(activeView()));
      mountVial();
    },
  });
  emit('mascot', { event: 'vial-opened' });
  emit('vial-toggle', true);
}

function stopVial() {
  cancelAnimationFrame(raf);
  raf = 0;
  try { vialInst?.dispose?.(); } catch {}
  vialInst = null;
}
// The theme took over, or gave back: the liquid goes with Prism's drawing.
on('parts', stopVial);

export function closeVial() {
  if (!pop) return;
  stopVial();
  // (The part stays drawn while the pop-over leaves.)
  const was = shown;
  shown = null;
  setTimeout(() => was?.end(), 160);
  const el = pop;
  pop = null;
  el.classList.add('is-closing');
  setTimeout(() => el.remove(), 160);
  emit('vial-toggle', false);
}

export function isVialOpen() {
  return !!pop;
}

/** Refresh popover numbers on usage updates (keeps the vial canvas). */
export function refreshVial() {
  if (!pop || shown?.update()) return;
  const view = activeView();
  const right = pop.querySelector('.ag-v2-radar-right');
  const tmp = document.createElement('div');
  setHtml(tmp, popHtml(view));
  const nextRight = tmp.querySelector('.ag-v2-radar-right');
  if (right && nextRight) right.replaceWith(nextRight);
  const ro = pop.querySelector('.ag-v2-vial-readout');
  const nro = tmp.querySelector('.ag-v2-vial-readout');
  if (ro && nro) ro.replaceWith(nro);
  const rate = pop.querySelector('.ag-v2-vial-rate');
  const nrate = tmp.querySelector('.ag-v2-vial-rate');
  if (rate && nrate) rate.replaceWith(nrate);
  vialInst?.spawnDroplet?.();
}
