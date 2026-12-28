// Right-hand inspector: plan, checkpoint timeline (restore), usage / cost.

import { featureOn, PANES } from './features.js';
import { describe, redraw } from './theme-hooks.js';
import { state, activeView, emit, on } from './state.js';
import { planIcon } from './chat.js';
import { transport } from './transport.js';
import { html, setHtml, fmtTokens, fmtUsd, fmtDateTime, lsSet } from './util.js';
import { icon } from './icons.js';
import { t, getLang, onLang } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { usageSnapshot } from './vial.js';
import { planHistory, planDone, planRows, planLabels } from './plans.js';
import { hasPart, partSlot } from './parts.js';
import { backgroundTabHtml, backgroundClick, backgroundCount } from './background.js';
import { groupTabHtml, fillGroupTab } from './groups.js';

let root;

const TABS = [
  { id: 'plan', icon: 'list-checks' },
  { id: 'background', icon: 'terminal' },
  { id: 'checkpoints', icon: 'history' },
  { id: 'usage', icon: 'gauge' },
];

export function initInspector(el) {
  describe('inspector', () => ({ props: shownTabs, act: frameActs }));
  root = el;
  root.addEventListener('click', (e) => {
    if (backgroundClick(e)) return;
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
    const pf = e.target.closest('[data-plan-filter]');
    if (pf) {
      planFilter = pf.dataset.planFilter;
      render();
      return;
    }
    const pt = e.target.closest('[data-plan-toggle]');
    if (pt) {
      const id = pt.dataset.planToggle;
      if (planOpen.has(id)) planOpen.delete(id);
      else planOpen.add(id);
      pt.closest('.pr-pcard').dataset.open = String(planOpen.has(id));
      pt.setAttribute('aria-expanded', String(planOpen.has(id)));
      return;
    }
    const pj = e.composedPath()[0].closest?.('[data-plan-jump]');
    if (pj) {
      // Jumping to an earlier step is the user's choice: chat.js stops following
      // the stream, opens the step's folded run and scrolls to it.
      emit('reveal-block', +pj.dataset.planJump);
      return;
    }
    if (e.target.closest('[data-action="close-inspector"]')) setInspectorOpen(false);
    if (e.composedPath()[0].closest?.('[data-action="compact"]')) {
      const v = activeView();
      if (v) transport.call('submit', { thread_id: v.id, op: { type: 'compact' } }).catch(() => {});
    }
  });
  for (const ev of ['active', 'plan', 'checkpoints', 'usage', 'session', 'running', 'group']) {
    on(ev, (id) => (ev === 'active' || id === state.activeId) && render());
  }
  onLang(render);
  on('parts', render);
  // The Background tab follows processes and subagents (at most every 250 ms),
  // and its times tick while something runs.
  let pending = 0;
  const soon = () => {
    if (!inspectorShown() || state.prefs.inspectorTab !== 'background' || pending) return;
    pending = setTimeout(() => {
      pending = 0;
      render();
    }, 250);
  };
  on('background', soon);
  on('background-ui', soon);
  on('blocks', (id) => id === state.activeId && soon());
  // The once-a-second tick exists only while the Background tab is shown and
  // something runs (render() starts and stops it): no wakeups otherwise.
  syncTick = () => {
    const need = inspectorShown() && state.prefs.inspectorTab === 'background' && backgroundCount() > 0;
    if (need && !tickT) tickT = setInterval(() => (backgroundCount() ? soon() : syncTick()), 1000);
    else if (!need && tickT) {
      clearInterval(tickT);
      tickT = 0;
    }
  };
  on('features', (id) => (id === 'inspector' || PANES.some((p) => p.id === id)) && showInspector());
  setInspectorOpen(state.prefs.inspectorOpen);
}

let tickT = 0;
let syncTick = () => {};

/** Switched off, or left out by the theme: there is none. Except while something runs in the background: here is where it stops. */
export const inspectorOffered = () => (featureOn('inspector') && (TABS.some((x) => paneOffered(x.id)) || !!activeView()?.group)) || backgroundCount() > 0;
/** A tab may be left out by the theme alone (`inspector.usage`: it shows the usage itself). */
export const paneOffered = (id) => featureOn(`inspector.${id}`) || (id === 'background' && backgroundCount() > 0);
export const inspectorShown = () => state.prefs.inspectorOpen && inspectorOffered();

export function setInspectorOpen(open) {
  state.prefs.inspectorOpen = open;
  lsSet('inspectorOpen', open);
  showInspector();
}
function showInspector() {
  document.getElementById('stage').dataset.inspector = inspectorShown() ? 'open' : 'closed';
  emit('inspector', inspectorShown());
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

// ── Plan tab: every plan of this conversation, categorised ──────────────────
// Filter by state, the live/latest plan pinned on top, older plans grouped by
// day (newest first), each a collapsible card with prompt, timing, progress
// and a jump back to the turn that created it.

let planFilter = 'all';
const planOpen = new Set();

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t('plan.dur.s', { n: s });
  const m = Math.round(s / 60);
  if (m < 60) return t('plan.dur.m', { n: m });
  const h = Math.floor(m / 60);
  return t('plan.dur.h', { h, m: m % 60 });
}
const hhmm = (ms) => new Date(ms).toLocaleTimeString(getLang() || undefined, { hour: '2-digit', minute: '2-digit' });
function dayKey(ms) {
  if (!ms) return 'earlier';
  const d = new Date(ms);
  const today = new Date();
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'today';
  if (d.toDateString() === y.toDateString()) return 'yesterday';
  return d.toLocaleDateString(getLang() || undefined, { month: 'long', day: 'numeric', weekday: 'short' });
}
const stateCat = (g) => (g.state === 'done' ? 'done' : g.state === 'active' || g.state === 'paused' ? 'active' : 'stopped');

function planStepsHtml(items) {
  return html`<ol class="pr-plan-list is-insp">${items.map(
    (it) => html`<li class="pr-plan-item" data-status="${it.status}"><span class="pr-plan-ico">${planIcon(it.status)}</span><span class="pr-plan-step">${it.step}</span></li>`,
  )}</ol>`;
}

/** What a plan's card says: its title, and when it ran. */
function planFacts(g) {
  const timing = g.startedAt
    ? g.state === 'active'
      ? t('plan.startedElapsed', { t: hhmm(g.startedAt), d: ago(Date.now() - g.startedAt) })
      : g.endedAt && g.endedAt - g.startedAt > 1000
        ? t('plan.startedTook', { t: hhmm(g.startedAt), d: ago(g.endedAt - g.startedAt) })
        : hhmm(g.startedAt)
    : t('plan.turn', { n: g.turn || 1 });
  const title = (g.prompt || '').replace(/\s+/g, ' ').trim() || g.items[0]?.step || t('plan.untitled');
  return { title, timing };
}

function planCard(g, { pinned = false } = {}) {
  const done = planDone(g);
  const total = g.items.length;
  const open = pinned || planOpen.has(g.id);
  const { title, timing } = planFacts(g);
  return html`
    <article class="pr-pcard" data-state="${g.state}" data-open="${open}" data-pinned="${pinned}">
      <button type="button" class="pr-pcard-head" data-plan-toggle="${g.id}" ${pinned ? 'disabled' : ''} aria-expanded="${open}">
        <span class="pr-pcard-badge" data-state="${g.state}">${g.state === 'active' ? html`<span class="pr-plan-live"></span>` : g.state === 'done' ? icon('check', 11) : g.state === 'paused' ? icon('history', 11) : icon('x-circle', 11)}<span>${t(`plan.state.${g.state}`)}</span></span>
        <span class="pr-pcard-title" title="${title}">${title}</span>
        <span class="pr-pcard-count pr-mono">${done}/${total}</span>
        ${pinned ? '' : icon('chevron-down', 12, 'pr-pcard-chev')}
      </button>
      <div class="pr-pcard-meta">
        <span>${timing}</span><span class="pr-dot-sep">·</span><span>${t('plan.steps', { n: total })}</span>
        ${g.updates > 1 ? html`<span class="pr-dot-sep">·</span><span>${t('plan.updates', { n: g.updates })}</span>` : ''}
      </div>
      <div class="pr-pcard-bar"><i style="width:${Math.round((done / Math.max(1, total)) * 100)}%"></i></div>
      <div class="pr-pcard-body"><div>
        ${planStepsHtml(g.items)}
        ${g.userBlock != null ? html`<button type="button" class="pr-pcard-jump" data-plan-jump="${g.userBlock}">${icon('arrow-up-launch', 11)}<span>${t('plan.jump', { n: g.turn || 1 })}</span></button>` : ''}
      </div></div>
    </article>`;
}

/** A tab with nothing to show, by the theme or as Prism draws it. */
function emptyTab(key, glyph, title) {
  if (hasPart('emptyState')) return partSlot('emptyState', `${key}:${getLang()}`, { icon: icon(glyph, 16).s, title }, {});
  return html`<div class="pr-insp-empty">${icon(glyph, 20)}<span>${title}</span></div>`;
}

function planTab(view) {
  const all = planHistory(view);
  if (!all.length) return emptyTab('plan', 'list-checks', t('plan.empty'));
  const counts = { all: all.length, active: 0, done: 0, stopped: 0 };
  for (const g of all) counts[stateCat(g)] += 1;
  if (planFilter !== 'all' && !counts[planFilter]) planFilter = 'all';
  const latest = all[all.length - 1];
  const pin = latest.state === 'active' || latest.state === 'paused' ? latest : null;
  const rest = all.filter((g) => g !== pin && (planFilter === 'all' || stateCat(g) === planFilter)).reverse();
  const showPin = pin && (planFilter === 'all' || planFilter === 'active');
  const days = [];
  for (const g of rest) {
    const k = dayKey(g.startedAt);
    let d = days.find((x) => x.k === k);
    if (!d) days.push((d = { k, items: [] }));
    d.items.push(g);
  }
  const dayLabel = (k) => (k === 'today' || k === 'yesterday' || k === 'earlier' ? t(`plan.day.${k}`) : k);
  const filters = ['all', 'active', 'done', 'stopped'];
  if (hasPart('planHistory')) {
    const card = (g, pinned = false) => {
      const { title, timing } = planFacts(g);
      return {
        id: g.id,
        pinned,
        title,
        state: g.state,
        stateLabel: t(`plan.state.${g.state}`),
        done: planDone(g),
        open: pinned || planOpen.has(g.id),
        summary: [timing, t('plan.steps', { n: g.items.length }), g.updates > 1 ? t('plan.updates', { n: g.updates }) : ''].filter(Boolean).join(' · '),
        items: planRows(g.items, g.state),
        labels: planLabels(g.items, g.state),
        elapsedMs: g.state === 'done' && g.startedAt && g.endedAt > g.startedAt ? g.endedAt - g.startedAt : null,
        jump: g.userBlock != null ? { block: g.userBlock, label: t('plan.jump', { n: g.turn || 1 }) } : null,
      };
    };
    const groups = days.map((d) => ({ label: dayLabel(d.k), cards: d.items.map((g) => card(g)) }));
    if (showPin) groups.unshift({ label: t('plan.current'), cards: [card(pin, true)] });
    const props = {
      filter: planFilter,
      filters: filters.map((id) => ({ id, label: t(`plan.filter.${id}`), count: counts[id], disabled: !counts[id] && id !== 'all' })),
      groups,
      none: groups.length ? '' : t('plan.noneFilter'),
    };
    return partSlot('planHistory', view.id, props, {
      filter: (f) => {
        planFilter = f;
        render();
      },
      toggle: (id, on) => {
        if (on) planOpen.add(id);
        else planOpen.delete(id);
        render();
      },
    });
  }
  return html`
    <div class="pr-pfilter" role="tablist" data-glide-host>
      ${filters.map(
        (f) => html`<button type="button" role="tab" data-glide-row data-plan-filter="${f}" data-active="${planFilter === f}" ${counts[f] || f === 'all' ? '' : 'disabled'}>${t(`plan.filter.${f}`)}${counts[f] ? html`<em>${counts[f]}</em>` : ''}</button>`,
      )}
    </div>
    ${showPin ? html`<div class="pr-pgroup"><div class="pr-pgroup-label">${t('plan.current')}</div>${planCard(pin, { pinned: true })}</div>` : ''}
    ${days.map((d) => html`<div class="pr-pgroup"><div class="pr-pgroup-label">${dayLabel(d.k)}</div>${d.items.map((g) => planCard(g))}</div>`)}
    ${!showPin && !days.length ? html`<div class="pr-insp-empty is-small"><span>${t('plan.noneFilter')}</span></div>` : ''}`;
}

function cpTab(view) {
  const cps = [...(view?.checkpoints || [])].reverse();
  if (!cps.length) return emptyTab('checkpoints', 'history', t('cp.empty'));
  if (hasPart('checkpoints')) {
    const props = {
      items: cps.map((cp) => ({ id: cp.id, label: cp.label, when: fmtDateTime(cp.created_at, getLang()), turn: t('cp.turn', { n: cp.turn }), hash: cp.id.slice(0, 10) })),
      restoreLabel: t('cp.restore'),
      icon: icon('undo', 12).s,
      disabled: !!view.running,
    };
    return partSlot('checkpoints', view.id, props, { restore: (id) => restoreCheckpoint(view, cps.find((c) => c.id === id)) });
  }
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
  if (hasPart('usagePanel') && s.win) {
    const rows = (u, keys) => keys.map(([id, key]) => ({ label: t(`usage.${key}`), value: fmtTokens(u[id]) }));
    const props = {
      used: s.used,
      limit: s.win,
      // What the window holds, in the order Prism's bar shows it.
      segments: s.ratios.map((r, i) => ({ id: String(i), label: t(['usage.cached', 'usage.input', 'usage.output'][i]), tokens: Math.round(r * s.win) })),
      groups: [
        { label: t('usage.total'), value: fmtUsd(s.cost), rows: rows(total, [['input_tokens', 'input'], ['output_tokens', 'output'], ['cached_input_tokens', 'cached'], ['reasoning_tokens', 'reasoning']]) },
        { label: t('usage.last'), value: s.rate ? `${s.rate.toFixed(1)} tok/s` : '', rows: rows(last, [['input_tokens', 'input'], ['output_tokens', 'output']]) },
      ],
      compact: { label: t('usage.compact'), disabled: !view || !!view.running },
      labels: { context: t('usage.context'), of: t('usage.of'), left: t('usage.left'), used: t('usage.context'), free: t('usage.free') },
    };
    return partSlot('usagePanel', view?.id || '', props, {});
  }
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
  syncTick();
  // Closed: nothing to draw (opening renders it). Runs send plan, usage and
  // session events many times a minute, and each rebuilt the whole panel.
  if (!root || !inspectorShown()) return;
  const view = activeView();
  // A group conversation has a Group tab first (members, budgets, shared plan).
  const tabs = [...(view?.group ? [{ id: 'group', icon: 'agents' }] : []), ...TABS.filter((x) => paneOffered(x.id))];
  let tab = state.prefs.inspectorTab;
  if (!tabs.some((x) => x.id === tab)) tab = (tabs.find((x) => x.id !== 'group') || tabs[0])?.id;
  const body = tab === 'group' ? groupTabHtml(view) : tab === 'checkpoints' ? cpTab(view) : tab === 'usage' ? usageTab(view) : tab === 'background' ? backgroundTabHtml(view) : planTab(view);
  const counts = { plan: view?.plan?.length || 0, background: backgroundCount(view), checkpoints: view?.checkpoints?.length || 0, usage: 0, group: view?.questions?.length || 0 };
  setHtml(
    root,
    html`
      <div class="pr-insp-head">
        ${hasPart('inspectorTabs')
          ? partSlot('inspectorTabs', 'insp', { value: tab, items: tabs.map((x) => ({ id: x.id, label: t(`inspector.${x.id}`), icon: icon(x.icon, 13).s, count: counts[x.id] || 0 })) }, {
              tab: (id) => {
                state.prefs.inspectorTab = id;
                lsSet('inspectorTab', id);
                render();
              },
            })
          : html`<div class="pr-insp-tabs" role="tablist">
          ${tabs.map(
            (x) => html`<button type="button" role="tab" data-tab="${x.id}" data-testid="insp-tab-${x.id}" data-active="${tab === x.id}" aria-selected="${tab === x.id}" title="${t(`inspector.${x.id}`)}">${icon(x.icon, 12)}<span>${t(`inspector.${x.id}`)}</span>${counts[x.id] ? html`<em>${counts[x.id]}</em>` : ''}</button>`,
          )}
        </div>`}
        <button type="button" class="ag-v2-collapse-btn" data-action="close-inspector" aria-label="${t('common.close')}">${icon('x-close', 13)}</button>
      </div>
      <div class="pr-insp-body ag-v2-scroll">${body}</div>`,
  );
  if (tab === 'group') fillGroupTab(root, view);
  shownTabs = { value: tab, tabs: tabs.map((x) => ({ id: x.id, label: t(`inspector.${x.id}`), icon: icon(x.icon, 13).s, count: counts[x.id] || 0 })), closeLabel: t('common.close') };
  redraw('inspector');
}

// A theme's inspector frame (part `inspector`): its tabs as data, its page a piece.
let shownTabs = { value: '', tabs: [], closeLabel: '' };
const frameActs = {
  tab(id) {
    state.prefs.inspectorTab = id;
    lsSet('inspectorTab', id);
    render();
  },
  close: () => root.querySelector('[data-action="close-inspector"]')?.click(),
};
