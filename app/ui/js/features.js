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
];

export const featureOn = (id) => state.prefs.features?.[id] ?? !FEATURES.find((f) => f.id === id)?.off;

function set(id, on) {
  state.prefs.features = { ...(state.prefs.features || {}), [id]: on };
  lsSet('features', state.prefs.features);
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
      const ok = await confirmDialog({ title: t('ft.groupsBusy'), body: t(busy.length > 1 ? 'ft.groupsBusyBodyN' : 'ft.groupsBusyBody', { n: busy.length }), confirm: t('ft.pauseOff') });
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
  return html`<section class="pr-set-card" data-card="features">
    <p class="ft-lead">${t('ft.lead')}</p>
    ${FEATURES.map((f) => html`<div class="pr-set-row ft-row" data-feature="${f.id}">
      <span class="ft-ico">${icon(f.icon, 18)}</span>
      <div class="pr-set-copy"><div class="pr-set-label">${t(`ft.${f.id}`)}</div><div class="pr-set-desc">${t(`ft.${f.id}Desc`)}</div></div>
      <div class="pr-set-ctrl"><button type="button" class="ag-v2-switch pr-switch" role="switch" data-action="toggle-feature" data-value="${f.id}" data-on="${featureOn(f.id)}" aria-checked="${featureOn(f.id)}" aria-label="${t(`ft.${f.id}`)}"></button></div>
    </div>`)}
  </section>`;
}
