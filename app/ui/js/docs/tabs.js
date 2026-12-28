// The row of open notes above the text: how it looks and how a tab is dragged
// to another place. Which tabs there are is up to the page (docs-view.js).

import { html } from '../util.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { closestOf, partQuery } from '../parts.js';
import { notAClick } from './carry.js';
import { titleOf, dirOf } from './tree.js';

export const tabName = (tab) => (tab.kind === 'graph' ? t('dg.title') : tab.path ? titleOf(tab.path) : t('dv.newTab'));
export const tabIcon = (tab) => (tab.kind === 'graph' ? 'graph' : tab.kind === 'picture' ? 'image' : 'file');

/** Two open notes with the same title say which folder they are in. */
const twice = (tabs, tab) => tab.path && tabs.some((x) => x !== tab && x.path && titleOf(x.path) === titleOf(tab.path));

export const tabsHtml = (tabs, shown) => html`<div class="dv-tabs" role="tablist" aria-label="${t('dv.tabs')}">
  ${tabs.map((tab) => {
    const on = tab === shown;
    const name = tabName(tab);
    return html`<div class="dv-tab" data-key="tab-${tab.id}" data-tab="${tab.id}" data-on="${on}" ${tab.path ? html`title="${tab.path}"` : ''}>
      <button type="button" class="dv-tab-hit" role="tab" data-dv="tab" data-tab="${tab.id}" aria-selected="${on}" tabindex="${on ? 0 : -1}">${icon(tabIcon(tab), 14)}<span>${name}</span>${twice(tabs, tab) ? html`<small>${dirOf(tab.path) || t('dv.top')}</small>` : ''}</button>
      <button type="button" class="dv-tab-x" data-dv="tab-close" data-tab="${tab.id}" tabindex="-1" aria-label="${t('dv.closeTab', { name })}">${icon('x', 12)}<i></i></button>
    </div>`;
  })}
</div>
<button type="button" class="pr-icon-btn dv-tab-new" data-dv="tab-new" data-testid="docs-tab-new" aria-label="${t('dv.newTab')}" title="${t('dv.newTab')}">${icon('plus', 14)}</button>
<span class="dv-grow"></span>
<button type="button" class="pr-icon-btn dv-tab-all" data-dv="tab-all" aria-haspopup="menu" aria-expanded="false" aria-label="${t('dv.allTabs')}" title="${t('dv.allTabs')}">${icon('chevron-down', 14)}</button>`;

/** Whether the row is wider than its place, and the open tab brought into view. */
export function settleRow(root) {
  const row = root.querySelector('.dv-tabs');
  if (!row) return;
  // The arrow takes room itself: measured without it.
  row.parentElement.dataset.over = 'false';
  row.parentElement.dataset.over = String(row.scrollWidth > row.clientWidth + 1);
  const on = row.querySelector('.dv-tab[data-on="true"]');
  if (!on) return;
  const a = row.getBoundingClientRect();
  const b = on.getBoundingClientRect();
  if (b.left < a.left) row.scrollLeft += b.left - a.left;
  else if (b.right > a.right) row.scrollLeft += b.right - a.right;
}

/** The tabs that are seen, in the order they stand in: Prism's own, or a theme's (`[data-tab]`). */
export const tabsIn = (root) => partQuery(root, '[data-tab]:not(.ds)').filter((x, i, all) => x.offsetWidth && !x.matches('.dv-tab *') && all.findIndex((y) => y.offsetWidth && y.dataset.tab === x.dataset.tab) === i);

/** Drags a tab along the row. `move(id, to)`: it is the `to`-th one now. */
export function dragTabs(root, move) {
  root.addEventListener('pointerdown', (e) => {
    const tab = e.button === 0 && !closestOf(e, '.dv-tab-x, [data-tab-x]') && closestOf(e, '[data-tab]:not(.ds)');
    if (!tab) return;
    const id = tab.dataset.tab;
    let dragging = false;
    const over = (m) => {
      if (!dragging && Math.abs(m.clientX - e.clientX) < 6) return;
      dragging = true;
      const row = root.querySelector('.dv-tabs');
      if (!row) return;
      row.dataset.drag = id;
      const a = row.getBoundingClientRect();
      if (m.clientX < a.left + 20) row.scrollLeft -= 12;
      else if (m.clientX > a.right - 20) row.scrollLeft += 12;
      // Its place: behind every other tab whose middle the pointer has passed.
      const all = tabsIn(root);
      const rest = all.filter((x) => x.dataset.tab !== id);
      const to = rest.filter((x) => { const r = x.getBoundingClientRect(); return r.left + r.width / 2 < m.clientX; }).length;
      if (all.findIndex((x) => x.dataset.tab === id) !== to) move(id, to);
    };
    const end = () => {
      window.removeEventListener('pointermove', over);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      delete root.querySelector('.dv-tabs')?.dataset.drag;
      if (dragging) notAClick();
    };
    window.addEventListener('pointermove', over);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
}
