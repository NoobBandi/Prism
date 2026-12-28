// Settings › Appearance, the top card: the theme, then what is chosen inside it
// (colour style, light or dark, accent colour).

import { html, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { THEMES, themeName, lookOf, currentTheme, applyTheme, setLook } from './theme.js';
import { themesPageHtml } from './themes-page.js';
import { drawPart, updatePart, hasPart } from './parts.js';

const MODES = ['light', 'dark', 'system'];
const accentName = (a) => (a.name ? themeName(a) : t(`look.color.${a.id}`));
const colorOf = (th, id) => th.accents?.find((a) => a.id === id)?.color || id;

/** Page, panel, accent of a colour style of `th` (not said: the chosen one, as it looks now, accent and all). */
function swatch(th, style) {
  const { palette, mode, black, accent } = lookOf(th);
  const shown = style || palette;
  const [page, panel, own] = (shown[mode] || shown.dark || shown.light).swatch;
  return [black ? '#000000' : page, panel, accent && !style ? colorOf(th, accent) : own];
}

// One of a group: only the chosen one is in the tab order (arrows move: onLookKey).
const radio = (on) => html`role="radio" aria-checked="${on}" tabindex="${on ? 0 : -1}"`;

const themeCard = (th, on) => {
  const [page, panel, accent] = swatch(th);
  return html`<button type="button" class="pr-theme-card" ${radio(on)} data-action="theme" data-value="${th.id}" data-selected="${on}">
    <span class="pr-theme-preview" style="background:${page}"><i style="background:${panel}"></i><i style="background:${panel}"></i><b style="background:${accent}"></b></span>
    <span class="pr-theme-name">${themeName(th)}</span>
  </button>`;
};

const styleCard = (th, palette, on) => html`<button type="button" class="pr-theme-card is-style" ${radio(on)} data-action="look-palette" data-value="${palette.id}" data-selected="${on}">
  <span class="pr-style-dots" aria-hidden="true">${swatch(th, palette).map((c) => html`<i style="background:${c}"></i>`)}</span>
  <span class="pr-theme-name">${themeName(palette)}</span>
</button>`;

function modeHtml(th, { palette, asked }) {
  const list = th.black ? [...MODES, 'black'] : MODES;
  // A mode the colour style doesn't have can't be chosen.
  const lacks = (m) => (m === 'black' ? !palette.dark : m === 'system' ? !palette.dark || !palette.light : !palette[m]);
  return html`<div class="pr-seg pr-mode-pick" role="radiogroup" aria-labelledby="pr-look-mode">${list.map(
    (m) => html`<button type="button" ${radio(asked === m)} data-action="look-mode" data-value="${m}" data-active="${asked === m}" ${lacks(m) ? 'disabled' : ''}>${t(`look.mode.${m}`)}</button>`,
  )}</div>
  ${list.slice(0, 2).some(lacks) ? html`<div class="pr-set-desc">${t(palette.dark ? 'look.onlyDark' : 'look.onlyLight')}</div>` : ''}`;
}

const ownAccent = (th, { palette, mode } = lookOf(th)) => (palette[mode] || palette.dark).swatch[2];

function swatchesHtml(th, { palette, mode, accent }) {
  const own = ownAccent(th, { palette, mode });
  const custom = accent && !th.accents.some((a) => a.id === accent) ? accent : null;
  const dot = (id, color, name, on) => html`<button type="button" class="pr-swatch" ${radio(on)} data-action="look-accent" data-value="${id}" aria-label="${name}" title="${name}" style="--swatch:${color}"></button>`;
  return html`<div class="pr-swatches">
    <div class="pr-swatches" role="radiogroup" aria-labelledby="pr-look-accent">
      <button type="button" class="pr-swatch-default" role="radio" aria-checked="${!accent}" tabindex="${accent && !custom ? -1 : 0}" data-action="look-accent" data-value=""><i style="background:${own}"></i>${t('look.default')}</button>
      ${th.accents.map((a) => dot(a.id, a.color, accentName(a), accent === a.id))}
    </div>
    ${th.custom ? html`<label class="pr-swatch is-custom" data-on="${!!custom}" title="${t('look.custom')}" style="--swatch:${custom || 'transparent'}">${custom ? '' : icon('plus', 12)}<input type="color" data-look-custom value="${custom || own}" aria-label="${t('look.custom')}" /></label>` : ''}
  </div>`;
}

export function lookHtml() {
  const th = currentTheme();
  const look = lookOf(th);
  const own = !hasPart('swatches');
  return html`<section class="pr-set-card" data-card="look">
    <div class="pr-set-card-title">${icon('palette', 14)}<span id="pr-look-theme">${t('app.theme')}</span></div>
    <div class="pr-theme-grid" role="radiogroup" aria-labelledby="pr-look-theme">${THEMES.map((x) => themeCard(x, x === th))}</div>
    <div class="pr-look-head" id="pr-look-style">${t('look.style')}</div>
    <div class="pr-theme-grid pr-style-grid" role="radiogroup" aria-labelledby="pr-look-style">${th.palettes.map((p) => styleCard(th, p, p === look.palette))}</div>
    <div class="pr-look-head" id="pr-look-mode">${t('look.mode')}</div>
    <div>${modeHtml(th, look)}</div>
    <div class="pr-look-head" id="pr-look-accent">${t('look.accent')}</div>
    ${own ? html`<div data-key="accent-own">${swatchesHtml(th, look)}</div>` : html`<div data-key="accent-part" data-accent-part data-morph="skip"></div>`}
    ${themesPageHtml()}
  </section>`;
}

const pickAccent = (id) => setLook({ accent: id || null });

/** After the page is drawn: the accent row, when the theme draws it itself. False: draw the page again. */
export function mountLook(root) {
  const slot = $('[data-accent-part]', root);
  if (!slot) return true;
  const th = currentTheme();
  const props = {
    label: t('look.accent'),
    defaultLabel: t('look.default'),
    items: th.accents.map((a) => ({ id: a.id, color: a.color, name: accentName(a) })),
    value: lookOf(th).accent,
    // What none chosen is, and any colour at all, for the themes that take one.
    own: ownAccent(th),
    custom: th.custom ? { label: t('look.custom') } : null,
  };
  const act = { pick: (id) => { pickAccent(id); mountLook(root); } };
  const old = slot.firstElementChild;
  if (old?.dataset.part && updatePart(old, props, act)) return true;
  const el = drawPart('swatches', props, act);
  if (el) slot.replaceChildren(el);
  return !!el;
}

/** A click in the card; true when it was one of its own. */
export function onLookClick(e) {
  const b = e.target.closest('[data-action^="look-"], [data-action="theme"]');
  if (!b) return false;
  const { action, value } = b.dataset;
  if (action === 'theme') applyTheme(value);
  // (A colour style brings its own accent: a chosen one would hide most of it.)
  else if (action === 'look-palette') setLook({ palette: value, accent: null });
  else if (action === 'look-mode') setLook({ mode: value });
  else pickAccent(value);
  return true;
}

export function onLookInput(e) {
  if (e.target.matches('[data-look-custom]')) pickAccent(e.target.value);
}

/** Arrows move and choose within a radio group. */
export function onLookKey(e) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  const one = step && e.target.closest?.('[role=radio]');
  if (!one) return;
  const list = [...one.closest('[role=radiogroup]').querySelectorAll('[role=radio]:not(:disabled)')];
  const next = list[(list.indexOf(one) + step + list.length) % list.length];
  e.preventDefault();
  next.focus();
  next.click();
}
