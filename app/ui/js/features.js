// Features the person can leave out (Settings › Features): their place in the
// sidebar, their list, their search results. Nothing is deleted: switched on
// again, everything is where it was.
//
// A new feature gets a row by being listed here, with `ft.<id>` / `ft.<id>Desc`
// strings; whoever shows it asks featureOn(id) and listens to 'features'.

import { state, emit } from './state.js';
import { transport } from './transport.js';
import { html, lsSet } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { runStatusOf, control } from './persist.js';

// `off`: a feature still being built, left out until somebody switches it on.
export const FEATURES = [
  { id: 'images', icon: 'image' },
  { id: 'groups', icon: 'agents' },
  { id: 'docs', icon: 'book', off: true },
  { id: 'workbench', icon: 'panel-split' },
  { id: 'inspector', icon: 'panel-right' },
];

// One tab of the inspector: only a theme leaves it out, for what it shows itself elsewhere.
export const PANES = ['plan', 'background', 'checkpoints', 'usage'].map((tab) => ({ id: `inspector.${tab}`, tab }));

// A theme may leave some of them out too (`hide`, themes/README.md). Whoever
// uses it can bring one back here, for that theme; and what is off stays off.
let hidden = new Set();
const shownIn = () => state.prefs.shownIn?.[state.prefs.theme] || [];
/** The theme in use leaves it out, and the person hasn't asked for it. */
export const hiddenByTheme = (id) => hidden.has(id) && !shownIn().includes(id) && !(id === 'groups' && groupsAtWork().length); // (work that costs is never out of sight)

export const featureOn = (id) => (state.prefs.features?.[id] ?? !FEATURES.find((f) => f.id === id)?.off) && !hiddenByTheme(id);

/** What the theme now in use leaves out. */
export function hideFor(list) {
  const all = [...FEATURES, ...PANES];
  const was = all.map((f) => featureOn(f.id));
  hidden = new Set(list || []);
  all.forEach((f, i) => featureOn(f.id) !== was[i] && emit('features', f.id));
}

function set(id, on) {
  const pane = PANES.some((p) => p.id === id);
  // (A tab is brought back, or not, for this theme alone: the others always have it.)
  if (!pane) {
    state.prefs.features = { ...(state.prefs.features || {}), [id]: on };
    lsSet('features', state.prefs.features);
  }
  if (hidden.has(id) && (pane || on) && shownIn().includes(id) !== on) {
    state.prefs.shownIn = { ...state.prefs.shownIn, [state.prefs.theme]: on ? [...shownIn(), id] : shownIn().filter((x) => x !== id) };
    lsSet('shownIn', state.prefs.shownIn);
  }
  emit('features', id);
}

/** The groups' conversations that are at work: answering now, or keeping at it. */
function groupsAtWork() {
  return state.threads
    .filter((th) => th.group_id)
    .map((th) => ({ id: th.id, running: !!state.views.get(th.id)?.running, keeps: ['working', 'resting', 'needs_you'].includes(runStatusOf(th.id)) }))
    .filter((x) => x.running || x.keeps);
}

/** Switches a feature. Groups at work are paused first (asked): hidden work would go on costing. */
export async function toggleFeature(id) {
  if (!featureOn(id)) return set(id, true);
  if (id === 'groups') {
    const busy = groupsAtWork();
    if (busy.length) {
      const ok = await confirmDialog({ title: t('ft.groupsBusy'), body: t(busy.length > 1 ? 'ft.groupsBusyBodyN' : 'ft.groupsBusyBody', { n: busy.length }), confirm: t('ft.pauseOff'), level: 'warning' });
      if (!ok) return;
      try {
        for (const x of busy) {
          if (x.keeps) await control(x.id, 'pause');
          if (state.views.get(x.id)?.running) await transport.call('submit', { thread_id: x.id, op: { type: 'interrupt' } });
        }
      } catch (e) {
        emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
        return;
      }
    }
  }
  set(id, false);
}

export function featuresPageHtml() {
  const row = (id, glyph, label, desc) => html`<div class="pr-set-row ft-row" data-feature="${id}">
      <span class="ft-ico">${icon(glyph, 18)}</span>
      <div class="pr-set-copy"><div class="pr-set-label">${label}</div><div class="pr-set-desc">${desc}</div></div>
      <div class="pr-set-ctrl"><button type="button" class="ag-v2-switch pr-switch" role="switch" data-action="toggle-feature" data-value="${id}" data-on="${featureOn(id)}" aria-checked="${featureOn(id)}" aria-label="${label}"></button></div>
    </div>`;
  return html`<section class="pr-set-card" data-card="features">
    <p class="ft-lead">${t('ft.lead')}</p>
    ${FEATURES.map((f) => row(f.id, f.icon, t(`ft.${f.id}`), html`${t(`ft.${f.id}Desc`)}${hiddenByTheme(f.id) && state.prefs.features?.[f.id] !== false ? html`<br />${t('ft.byTheme')}` : ''}`))}
    ${PANES.filter((p) => hidden.has(p.id)).map((p) => row(p.id, 'panel-right', t('ft.pane', { name: t(`inspector.${p.tab}`) }), t('ft.paneByTheme')))}
  </section>`;
}
