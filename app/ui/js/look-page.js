// Settings › Appearance, the first card: colour style, light or dark, accent colour.

import { state } from './state.js';
import { html } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { STYLES, MODES, ACCENTS, currentLook, setLook } from './theme.js';

// One of a group: only the chosen one is in the tab order (arrows move: onLookKey).
const radio = (on) => html`role="radio" aria-checked="${on}" tabindex="${on ? 0 : -1}"`;

function styleCard(style, { mode, accent }, on) {
  const [page, panel, own] = style[mode];
  return html`<button type="button" class="pr-theme-card" ${radio(on)} data-look="look" data-value="${style.id}" data-selected="${on}">
    <span class="pr-theme-preview" style="background:${page}"><i style="background:${panel}"></i><i style="background:${panel}"></i><b style="background:${(on && accent) || own}"></b></span>
    <span class="pr-theme-name">${t(`look.style.${style.id}`)}</span>
  </button>`;
}

function accentsHtml({ style, mode, accent }) {
  const own = style[mode][2];
  const custom = accent && !ACCENTS.includes(accent) ? accent : null;
  return html`<div class="pr-swatches">
    <div class="pr-swatches" role="radiogroup" aria-labelledby="pr-look-accent">
      <button type="button" class="pr-swatch-default" role="radio" aria-checked="${!accent}" tabindex="${accent && !custom ? -1 : 0}" data-look="accent" data-value=""><i style="background:${own}"></i>${t('look.default')}</button>
      ${ACCENTS.map((c) => html`<button type="button" class="pr-swatch" ${radio(accent === c)} data-look="accent" data-value="${c}" aria-label="${t(`look.color.${c}`)}" title="${t(`look.color.${c}`)}" style="--swatch:${c}"></button>`)}
    </div>
    <label class="pr-swatch is-custom" data-on="${!!custom}" title="${t('look.custom')}" style="--swatch:${custom || 'transparent'}">${custom ? '' : icon('plus', 12)}<input type="color" data-look-custom value="${custom || own}" aria-label="${t('look.custom')}" /></label>
  </div>`;
}

export function lookHtml() {
  const look = currentLook();
  const { mode } = state.prefs;
  return html`<section class="pr-set-card">
    <div class="pr-set-card-title">${icon('palette', 14)}<span id="pr-look-style">${t('look.style')}</span></div>
    <div class="pr-theme-grid" role="radiogroup" aria-labelledby="pr-look-style">${STYLES.map((s) => styleCard(s, look, s === look.style))}</div>
    <div class="pr-look-head" id="pr-look-mode">${t('look.mode')}</div>
    <div class="pr-seg pr-mode-pick" role="radiogroup" aria-labelledby="pr-look-mode">${MODES.map((m) => html`<button type="button" ${radio(mode === m)} data-look="mode" data-value="${m}" data-active="${mode === m}">${t(`look.mode.${m}`)}</button>`)}</div>
    <div class="pr-look-head" id="pr-look-accent">${t('look.accent')}</div>
    ${accentsHtml(look)}
  </section>`;
}

/** A click in the card; true when it was one of its own. */
export function onLookClick(e) {
  const b = e.target.closest('[data-look]');
  if (!b) return false;
  setLook({ [b.dataset.look]: b.dataset.value || null });
  return true;
}

export function onLookInput(e) {
  if (e.target.matches('[data-look-custom]')) setLook({ accent: e.target.value });
}

/** Arrows move and choose within a radio group. */
export function onLookKey(e) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  const one = step && e.target.closest?.('[data-look][role=radio]');
  if (!one) return;
  const list = [...one.closest('[role=radiogroup]').querySelectorAll('[role=radio]')];
  const next = list[(list.indexOf(one) + step + list.length) % list.length];
  e.preventDefault();
  next.focus();
  next.click();
}
