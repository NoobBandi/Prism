// Keep working (持續工作) in the box (GPL-3.0-only), shared by a chat's
// composer (composer.js) and a group's room (groups-view.js). After ChatGPT's
// mode chips and Claude's research toggle: the mode is switched on from the +
// menu; while it is on, the box shows one quiet chip ("∞ Keep working · CI is
// green", then ×); the done-when and the limits live in the chip's popover.
// Clicks on the chip are `data-gp="kw-chip"` / `data-gp="kw-off"`: each view
// handles them and opens the popover with openKeepPop().
//
// The popover: the done-when, then the run's limits. A chat chooses its own
// (per run, or no limit; how long; a self-hosted model only how long), each a
// row that opens its choices under it, like the group panel's property rows. A
// group's room shows the group's limits with a way to its panel, where they
// are set. Enter or Esc closes it and hands the focus back to the message box
// (Enter never sends; during IME composition it does nothing; Esc first folds
// an open row); a press outside closes it.

import { html, setHtml, morph } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { on } from './state.js';
import { describe } from './theme-hooks.js';

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// A theme's `keep-chip`: the box's chip, or the pill in a group's header.
describe('keep-chip', (el) => {
  const said = (sel) => {
    const at = el.querySelector(sel);
    return at && !at.hidden ? at.textContent.trim() : '';
  };
  if (el.matches('.gp-kw-pill')) {
    const props = { kind: 'pill', state: el.dataset.state || '', text: said('[data-kw-text]'), icon: el.querySelector('svg')?.outerHTML || '', open: el.getAttribute('aria-expanded') === 'true' };
    return { props, act: {} };
  }
  const press = (sel) => () => el.querySelector(sel)?.click();
  const props = { kind: 'chip', label: said('.pr-kw-chip-name'), done: said('.pr-kw-chip-done'), limits: said('.pr-kw-chip-lim'), open: el.dataset.open === 'true', offLabel: t('kw.off'), tip: el.querySelector('[data-gp="kw-chip"]')?.title || '' };
  return { props, act: { open: press('[data-gp="kw-chip"]'), off: press('[data-gp="kw-off"]') } };
});

// ── Limits ──────────────────────────────────────────────────────────────────

/** The engine's defaults for a chat's run (no per-day cap unless config.toml
 *  sets one; the popover doesn't offer it). `no_spend_limit`: 無上限, only
 *  ever an explicit choice (the engine lifts the run's money and token caps). */
const LIMIT_DEFAULTS = { max_cost_usd: 10, deadline_hours: 24, no_spend_limit: false };
export const MONEY = [1, 3, 5, 10, 20];
/** How long a run may go: up to 7 days (the engine's renewable maximum). */
export const HOURS = [6, 12, 24, 48, 72, 168];
const MAX_HOURS = 168;

/** "$3", "$2.5", "$10": whole dollars stay whole. */
export const dollars = (n) => `$${+(+n || 0).toFixed(2)}`;
/** "12 小時", "24 小時", "3 天". */
export const hoursLabel = (h) => (h % 24 || h === 24 ? t('kw.p.hours', { n: h }) : t('kw.p.days', { n: h / 24 }));

/** Where a chat's limits start: config.toml's `[persistent]` keys, else $10 / 24 h. */
export function chatLimitDefaults(config) {
  const p = config?.persistent || {};
  const pos = (v, d) => (+v > 0 && Number.isFinite(+v) ? +v : d);
  return {
    max_cost_usd: pos(p.max_cost_usd, LIMIT_DEFAULTS.max_cost_usd),
    deadline_hours: Math.min(MAX_HOURS, Math.round(pos(p.deadline_hours, LIMIT_DEFAULTS.deadline_hours))),
    no_spend_limit: false,
  };
}

/** The chip's few words for the limits that differ from `def` ("$20 · 3 天",
 *  "無上限 · 3 天"), '' when none do. `free`: a self-hosted model, the time only. */
export function limitsChipText(lim, def, free = false) {
  if (!lim || !def) return '';
  const bits = [];
  if (!free && lim.no_spend_limit) bits.push(t('kw.lim.none'));
  else if (!free && lim.max_cost_usd !== def.max_cost_usd) bits.push(dollars(lim.max_cost_usd));
  if (lim.deadline_hours !== def.deadline_hours) bits.push(hoursLabel(lim.deadline_hours));
  return bits.join(' · ');
}

// ── The chip ────────────────────────────────────────────────────────────────

/** The chip in the box's toolbar while Keep working is on. `open`: its popover
 *  is up. `lim`: the limits chosen that differ from the defaults, in a few words. */
export function keepChipHtml(done, open = false, lim = '') {
  const d = oneLine(done);
  // data-reveal: it opens its room in the toolbar as it comes, folds it as it goes.
  return html`<span class="pr-kw-chip" data-key="kw-chip" data-reveal="x" data-open="${!!open}">
    <button type="button" class="pr-kw-chip-main" data-gp="kw-chip" aria-haspopup="dialog" aria-expanded="${!!open}" title="${chipTitle(d, lim)}" data-testid="kw-chip">
      ${icon('infinity', 15)}<span class="pr-kw-chip-name">${t('kw.toggle')}</span><span class="pr-kw-chip-done" ${d ? '' : 'hidden'}>${d}</span><span class="pr-kw-chip-lim" ${lim ? '' : 'hidden'} data-testid="kw-chip-lim">${lim}</span>
    </button>
    <button type="button" class="pr-kw-chip-x" data-gp="kw-off" aria-label="${t('kw.off')}" title="${t('kw.off')}" data-testid="kw-chip-off">${icon('x', 11)}</button>
  </span>`;
}

const chipTitle = (d, lim = '') => (d || lim ? [t('kw.toggle'), d, lim].filter(Boolean).join(' · ') : t('kw.chip.tip'));

// ── The popover ─────────────────────────────────────────────────────────────

let pop = null; // the open popover element
// { owner, anchor, onInput, onOff, onDone, onLimits, hint, edit, lim, def, free, open, own }
let cfg = null;

// A theme's `keep-popover`.
describe('keep-popover', (el) => el === pop && { props: popModel(), act: popActs });

function popModel() {
  const l = cfg.lim;
  const none = !!l && !cfg.free && !!l.no_spend_limit;
  const money = l && !cfg.free && {
    id: 'cost',
    label: t('kw.p.cost'),
    value: none ? t('kw.lim.none') : dollars(l.max_cost_usd),
    options: [...MONEY.map((v) => ({ value: v, label: dollars(v), checked: !none && l.max_cost_usd === v })), { value: 'none', label: t('kw.lim.none'), checked: none }],
    custom: { label: t('kw.lim.custom'), aria: t('kw.lim.customAria'), value: none || MONEY.includes(l.max_cost_usd) ? null : l.max_cost_usd },
  };
  const time = l && {
    id: 'time',
    label: t('kw.lim.time'),
    value: hoursLabel(l.deadline_hours),
    options: HOURS.map((h) => ({ value: h, label: hoursLabel(h), checked: l.deadline_hours === h })),
    custom: null,
  };
  return {
    label: t('kw.pop.label'),
    value: pop.querySelector('#kw-done-in')?.value || '',
    placeholder: t('kw.pop.ph'),
    rows: [money, time].filter(Boolean),
    notes: [l && cfg.free ? t('kw.lim.free') : '', none ? t('kw.lim.noneNote') : ''].filter(Boolean),
    hint: l ? '' : cfg.hint,
    editLabel: l ? '' : cfg.edit?.label || '',
    offLabel: t('kw.off'),
  };
}

const popActs = {
  type(text) {
    const input = pop?.querySelector('#kw-done-in');
    if (!input) return;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  },
  set(row, value) {
    const quiet = { refocus: false };
    if (value === 'none') setNoLimit(quiet);
    else setLimit(row === 'cost' ? 'max_cost_usd' : 'deadline_hours', +value, quiet);
  },
  custom(amount) {
    if (!cfg) return;
    cfg.own = 'max_cost_usd';
    commitOwn(cfg.own, amount, { refocus: false });
  },
  edit() {
    pop?.querySelector('[data-lim-edit]')?.click();
  },
  off() {
    pop?.querySelector('.pr-kw-pop-off')?.click();
  },
  close: () => closeKeepPop({ refocus: true }),
};

/** Whether the popover is open (for `owner` — 'chat' | 'group' — when given). */
export function isKeepPopOpen(owner) {
  return !!pop && (!owner || cfg?.owner === owner);
}

/**
 * Open the popover above `anchor` (the chip), the done-when field focused.
 * `value`: the done-when so far; `onInput(text)` as it is typed; `onOff()`
 * from its "Turn off" button; `onDone()` when Enter or Esc closes it (focus
 * the message box).
 * A chat: `limits` (what the run will start with), `defaults` (to tell the
 * chip what differs), `free` (a self-hosted model: how long only),
 * `onLimits(limits)` when one changes.
 * A group: `hint`, the group's limits in one muted line, and `edit` —
 * `{ label, run }` — the way to where they are set.
 */
export function openKeepPop(anchor, { owner, value = '', limits = null, defaults = null, free = false, onLimits, hint = '', edit = null, onInput, onOff, onDone } = {}) {
  closeKeepPop({ instant: true });
  if (!anchor?.isConnected) return;
  cfg = { owner, anchor, onInput, onOff, onDone, onLimits, hint, edit, lim: limits ? { ...limits } : null, def: defaults || LIMIT_DEFAULTS, free: !!free, open: null, own: null };
  pop = document.createElement('div');
  pop.className = 'pr-ctx pr-kw-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', t('kw.toggle'));
  pop.dataset.testid = 'kw-done-pop';
  setHtml(
    pop,
    html`<label class="pr-kw-pop-label" for="kw-done-in">${t('kw.pop.label')}</label>
      <input id="kw-done-in" class="pr-kw-pop-in pr-selectable" type="text" maxlength="300" spellcheck="false" autocomplete="off" placeholder="${t('kw.pop.ph')}" value="${value}" data-testid="kw-done-input" />
      <div class="pr-kw-lims" data-testid="kw-lims"></div>
      <div class="pr-ctx-sep" role="separator"></div>
      <button type="button" class="pr-kw-pop-off" data-testid="kw-pop-off">${t('kw.off')}</button>`,
  );
  paintLimits();
  (document.getElementById('stage') || document.body).appendChild(pop);
  place();
  expanded(true);
  const input = pop.querySelector('#kw-done-in');
  input.addEventListener('input', () => {
    paintChip(input.value);
    cfg?.onInput?.(input.value);
  });
  pop.addEventListener('keydown', onKey);
  pop.addEventListener('click', onClick);
  // A custom amount is kept when the field is left (Enter keeps it too).
  pop.addEventListener('focusout', (e) => {
    const own = e.target.closest?.('[data-lim-own-in]');
    if (own && cfg?.own === own.dataset.limOwnIn) commitOwn(own.dataset.limOwnIn, own.value, { refocus: false });
  });
  input.focus({ preventScroll: true });
  input.setSelectionRange(input.value.length, input.value.length);
}

/** Close the popover. `refocus`: hand the focus back (its `onDone`). */
export function closeKeepPop({ refocus = false, instant = false } = {}) {
  if (!pop) return;
  const p = pop;
  const c = cfg;
  pop = null;
  cfg = null;
  expanded(false, c.anchor);
  if (p.contains(document.activeElement)) document.activeElement.blur();
  if (instant) p.remove();
  else {
    p.setAttribute('data-leaving', '');
    setTimeout(() => p.remove(), 140);
  }
  if (refocus) c.onDone?.();
}

/**
 * After a view repaints its box: `anchor` is its chip now (null: gone). The
 * popover follows the chip, and closes with it. `free`: the model changed
 * between a priced and a self-hosted one (a chat): the limits follow.
 */
export function syncKeepPop(owner, anchor, { free } = {}) {
  if (!pop || cfg.owner !== owner) return;
  if (!anchor?.isConnected) return closeKeepPop();
  cfg.anchor = anchor;
  if (cfg.lim && free !== undefined && !!free !== cfg.free) {
    cfg.free = !!free;
    cfg.open = null;
    cfg.own = null;
    paintLimits();
  }
  expanded(true);
  paintChip(pop.querySelector('#kw-done-in')?.value || '');
  place();
}

function expanded(open, anchor = cfg?.anchor) {
  const chip = anchor?.closest?.('.pr-kw-chip') || anchor;
  chip?.setAttribute('data-open', String(open));
  chip?.querySelector('[data-gp="kw-chip"]')?.setAttribute('aria-expanded', String(open));
}

/** The chip shows the done-when as it is typed, and the limits as they are
 *  chosen (the view's next paint agrees). */
function paintChip(value) {
  const chip = cfg?.anchor;
  if (!chip) return;
  const d = oneLine(value);
  const lim = cfg.lim ? limitsChipText(cfg.lim, cfg.def, cfg.free) : '';
  const done = chip.querySelector('.pr-kw-chip-done');
  if (done) {
    done.textContent = d;
    done.hidden = !d;
  }
  const l = chip.querySelector('.pr-kw-chip-lim');
  if (l) {
    l.textContent = lim;
    l.hidden = !lim;
  }
  chip.querySelector('[data-gp="kw-chip"]')?.setAttribute('title', chipTitle(d, lim));
}

// ── The limits in the popover ───────────────────────────────────────────────

function limitsHtml() {
  if (!cfg.lim) {
    return html`<p class="pr-kw-pop-limits" data-testid="kw-limits">${cfg.hint}</p>
      ${cfg.edit ? html`<button type="button" class="pr-kw-pop-link" data-lim-edit data-testid="kw-lim-edit"><span>${cfg.edit.label}</span>${icon('chevron-right', 11)}</button>` : ''}`;
  }
  const l = cfg.lim;
  const none = !cfg.free && !!l.no_spend_limit;
  return html`${cfg.free ? '' : rowHtml('cost', t('kw.p.cost'), none ? t('kw.lim.none') : dollars(l.max_cost_usd), () => moneyChoices('max_cost_usd'))}
    ${rowHtml('time', t('kw.lim.time'), hoursLabel(l.deadline_hours), hourChoices)}
    ${cfg.free ? html`<p class="pr-kw-pop-limits" data-key="free" data-testid="kw-free">${t('kw.lim.free')}</p>` : ''}
    ${none ? html`<p class="pr-kw-pop-limits" data-key="none" data-reveal data-testid="kw-unlimited-note">${t('kw.lim.noneNote')}</p>` : ''}`;
}

/** A limit: its name and value; open, its choices in a row under it. */
function rowHtml(which, label, value, choices) {
  const open = cfg.open === which;
  return html`<div class="pr-kw-lim" data-key="lim-${which}" data-open="${open}">
    <button type="button" class="pr-kw-lim-head" data-lim="${which}" aria-expanded="${open}" data-testid="kw-lim-${which}">
      <span class="pr-kw-lim-l">${label}</span><span class="pr-kw-lim-v" data-testid="kw-lim-${which}-v">${value}</span>${icon('chevron-down', 11)}
    </button>
    ${open ? html`<div class="pr-kw-lim-opts" role="radiogroup" aria-label="${label}" data-key="opts-${which}" data-reveal>${choices()}</div>` : ''}
  </div>`;
}

/** The amounts, then 無上限 and 自訂 on a line of their own (in either language). */
function moneyChoices(key) {
  const cur = cfg.lim[key];
  const none = !!cfg.lim.no_spend_limit;
  const own = !none && !MONEY.includes(cur);
  return html`${MONEY.map((v) => html`<button type="button" class="pr-kw-lim-b" role="radio" aria-checked="${!none && cur === v}" data-lim-set="${key}" data-v="${v}">${dollars(v)}</button>`)}
    <span class="pr-kw-lim-br" aria-hidden="true"></span>
    <button type="button" class="pr-kw-lim-b" role="radio" aria-checked="${none}" data-key="none-${key}" data-lim-none data-testid="kw-lim-none">${t('kw.lim.none')}</button>
    ${cfg.own === key
      ? html`<span class="pr-kw-lim-own" data-key="own-${key}"><span aria-hidden="true">$</span><input type="text" inputmode="decimal" maxlength="7" spellcheck="false" autocomplete="off" value="${cur}" data-lim-own-in="${key}" aria-label="${t('kw.lim.customAria')}" data-testid="kw-lim-own-in" /></span>`
      : html`<button type="button" class="pr-kw-lim-b" role="radio" aria-checked="${own}" data-key="ownb-${key}" data-lim-own="${key}" data-testid="kw-lim-own">${own ? dollars(cur) : t('kw.lim.custom')}</button>`}`;
}

const hourChoices = () => html`${HOURS.map((h) => html`<button type="button" class="pr-kw-lim-b" role="radio" aria-checked="${cfg.lim.deadline_hours === h}" data-lim-set="deadline_hours" data-v="${h}">${hoursLabel(h)}</button>`)}`;

const ROW_OF = { max_cost_usd: 'cost', deadline_hours: 'time' };

function paintLimits() {
  const box = pop?.querySelector('.pr-kw-lims');
  if (box) morph(box, limitsHtml());
}

const headOf = (which) => pop?.querySelector(`[data-lim="${which}"]`);

/** Change the limits (`next`: some of them), fold the row, tell the view and
 *  the chip. `refocus`: back to the row's head (not when the focus left for
 *  another control). An amount clears 無上限. */
function applyLimits(key, next, { refocus = true } = {}) {
  if (!cfg?.lim) return;
  const was = JSON.stringify(cfg.lim);
  Object.assign(cfg.lim, next);
  if (JSON.stringify(cfg.lim) !== was) cfg.onLimits?.({ ...cfg.lim });
  cfg.open = null;
  cfg.own = null;
  paintLimits();
  paintChip(pop.querySelector('#kw-done-in')?.value || '');
  if (refocus) headOf(ROW_OF[key])?.focus({ preventScroll: true });
}

function setLimit(key, v, opts) {
  if (!(v > 0)) return;
  applyLimits(key, key === 'max_cost_usd' ? { max_cost_usd: v, no_spend_limit: false } : { [key]: v }, opts);
}

/** 無上限: no money limit for the run (its time still bounds it). */
const setNoLimit = (opts) => applyLimits('max_cost_usd', { no_spend_limit: true }, opts);

/** A custom amount: dollars, more than nothing (cents at most); 0 is 無上限.
 *  Anything else keeps what was there. */
function commitOwn(key, raw, { refocus = true } = {}) {
  if (!cfg || cfg.own !== key) return;
  const typed = parseFloat(String(raw).replace(/[$,\s]/g, ''));
  const n = Math.round(typed * 100) / 100;
  if (typed === 0 && key === 'max_cost_usd') return setNoLimit({ refocus });
  if (Number.isFinite(n) && n > 0 && n <= 10000) return setLimit(key, n, { refocus });
  cfg.own = null;
  paintLimits();
  if (refocus) pop.querySelector(`[data-lim-own="${key}"]`)?.focus({ preventScroll: true });
}

function onClick(e) {
  const b = e.target.closest('button');
  if (!b || !cfg) return;
  if (b.matches('.pr-kw-pop-off')) {
    const off = cfg.onOff;
    closeKeepPop();
    off?.();
  } else if (b.dataset.lim) {
    cfg.open = cfg.open === b.dataset.lim ? null : b.dataset.lim;
    cfg.own = null;
    paintLimits();
    headOf(b.dataset.lim)?.focus({ preventScroll: true });
  } else if (b.dataset.limSet) {
    setLimit(b.dataset.limSet, +b.dataset.v);
  } else if (b.hasAttribute('data-lim-none')) {
    setNoLimit();
  } else if (b.dataset.limOwn) {
    cfg.own = b.dataset.limOwn;
    paintLimits();
    const input = pop.querySelector(`[data-lim-own-in="${cfg.own}"]`);
    input?.focus({ preventScroll: true });
    input?.select();
  } else if (b.hasAttribute('data-lim-edit')) {
    const run = cfg.edit?.run;
    closeKeepPop();
    run?.();
  }
}

function onKey(e) {
  const own = e.target.closest?.('[data-lim-own-in]');
  if (own && (e.key === 'Enter' || e.key === 'Escape')) {
    // The amount field: Enter keeps it, Esc puts the choices back. While an IME composes, it is the IME's.
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (e.key === 'Enter') commitOwn(own.dataset.limOwnIn, own.value);
    else {
      const key = cfg.own;
      cfg.own = null;
      paintLimits();
      pop.querySelector(`[data-lim-own="${key}"]`)?.focus({ preventScroll: true });
    }
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    // An open row folds first; then the popover closes.
    if (cfg?.open) {
      const which = cfg.open;
      cfg.open = null;
      cfg.own = null;
      paintLimits();
      headOf(which)?.focus({ preventScroll: true });
    } else closeKeepPop({ refocus: true });
  } else if (e.key === 'Enter' && e.target.matches('#kw-done-in')) {
    // Enter closes; it never sends. While an IME composes, it is the IME's.
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    closeKeepPop({ refocus: true });
  } else if (e.key === 'Tab' && !pop.shadowRoot?.querySelector('[data-part]')) {
    // Around the popover's own stops: the field, the limits and their choices, "Turn off".
    e.preventDefault();
    const stops = [...pop.querySelectorAll('input, button')].filter((x) => !x.closest('[data-leaving]'));
    const i = stops.indexOf(document.activeElement);
    stops[(i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
  }
}

// Above the chip when there is room (the box sits low), else below. Above, it
// hangs from its bottom edge, so a limit's choices open upward, away from the chip.
function place() {
  if (!pop || !cfg?.anchor?.isConnected) return;
  const r = cfg.anchor.getBoundingClientRect();
  const h = pop.offsetHeight;
  const w = pop.offsetWidth;
  const above = r.top - 8 - h >= 8;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  pop.style.left = `${left}px`;
  if (above) {
    pop.style.top = 'auto';
    pop.style.bottom = `${Math.round(window.innerHeight - r.top + 8)}px`;
  } else {
    pop.style.bottom = 'auto';
    pop.style.top = `${Math.min(r.bottom + 8, window.innerHeight - h - 8)}px`;
  }
  pop.style.transformOrigin = `${Math.max(12, Math.round(r.left - left + 16))}px ${above ? 'bottom' : 'top'}`;
}

// A press outside the popover and its chip closes it (the chip toggles it).
document.addEventListener('pointerdown', (e) => {
  if (!pop) return;
  if (pop.contains(e.target) || cfg.anchor?.contains(e.target)) return;
  closeKeepPop();
});
addEventListener('resize', place);
on('view', () => closeKeepPop({ instant: true }));
