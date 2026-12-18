// Keep working (持續工作) in the box (GPL-3.0-only), shared by a chat's
// composer (composer.js) and a group's room (groups-view.js). After ChatGPT's
// mode chips and Claude's research toggle: the mode is switched on from the +
// menu; while it is on, the box shows one quiet chip ("∞ Keep working · CI is
// green", then ×); the done-when and the limits live in the chip's popover.
// Clicks on the chip are `data-gp="kw-chip"` / `data-gp="kw-off"`: each view
// handles them and opens the popover with openKeepPop().
//
// The popover: Enter or Esc closes it and hands the focus back to the message
// box (Enter never sends; during IME composition it does nothing); a press
// outside closes it.

import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { on } from './state.js';

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** The chip in the box's toolbar while Keep working is on. `open`: its popover is up. */
export function keepChipHtml(done, open = false) {
  const d = oneLine(done);
  // data-reveal: it opens its room in the toolbar as it comes, folds it as it goes.
  return html`<span class="pr-kw-chip" data-key="kw-chip" data-reveal="x" data-open="${!!open}">
    <button type="button" class="pr-kw-chip-main" data-gp="kw-chip" aria-haspopup="dialog" aria-expanded="${!!open}" title="${chipTitle(d)}" data-testid="kw-chip">
      ${icon('infinity', 15)}<span class="pr-kw-chip-name">${t('kw.toggle')}</span><span class="pr-kw-chip-done" ${d ? '' : 'hidden'}>${d}</span>
    </button>
    <button type="button" class="pr-kw-chip-x" data-gp="kw-off" aria-label="${t('kw.off')}" title="${t('kw.off')}" data-testid="kw-chip-off">${icon('x', 11)}</button>
  </span>`;
}

const chipTitle = (d) => (d ? `${t('kw.toggle')} · ${d}` : t('kw.chip.tip'));

// ── The popover ─────────────────────────────────────────────────────────────

let pop = null; // the open popover element
let cfg = null; // { owner, anchor, onInput, onOff, onDone }

/** Whether the popover is open (for `owner` — 'chat' | 'group' — when given). */
export function isKeepPopOpen(owner) {
  return !!pop && (!owner || cfg?.owner === owner);
}

/**
 * Open the done-when popover above `anchor` (the chip), its field focused.
 * `value`: the done-when so far; `limits`: the muted line with the run's
 * limits; `onInput(text)` as it is typed; `onOff()` from its "Turn off"
 * button; `onDone()` when Enter or Esc closes it (focus the message box).
 */
export function openKeepPop(anchor, { owner, value = '', limits = '', onInput, onOff, onDone } = {}) {
  closeKeepPop({ instant: true });
  if (!anchor?.isConnected) return;
  cfg = { owner, anchor, onInput, onOff, onDone };
  pop = document.createElement('div');
  pop.className = 'pr-ctx pr-kw-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', t('kw.pop.label'));
  pop.dataset.testid = 'kw-done-pop';
  setHtml(
    pop,
    html`<label class="pr-kw-pop-label" for="kw-done-in">${t('kw.pop.label')}</label>
      <input id="kw-done-in" class="pr-kw-pop-in pr-selectable" type="text" maxlength="300" spellcheck="false" autocomplete="off" placeholder="${t('kw.pop.ph')}" value="${value}" data-testid="kw-done-input" />
      <p class="pr-kw-pop-limits" data-testid="kw-limits">${limits}</p>
      <div class="pr-ctx-sep" role="separator"></div>
      <button type="button" class="pr-kw-pop-off" data-testid="kw-pop-off">${t('kw.off')}</button>`,
  );
  (document.getElementById('stage') || document.body).appendChild(pop);
  place();
  expanded(true);
  const input = pop.querySelector('input');
  input.addEventListener('input', () => {
    paintChip(input.value);
    cfg?.onInput?.(input.value);
  });
  pop.addEventListener('keydown', onKey);
  pop.querySelector('.pr-kw-pop-off').addEventListener('click', () => {
    const off = cfg?.onOff;
    closeKeepPop();
    off?.();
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
 * popover follows the chip, and closes with it.
 */
export function syncKeepPop(owner, anchor) {
  if (!pop || cfg.owner !== owner) return;
  if (!anchor?.isConnected) return closeKeepPop();
  cfg.anchor = anchor;
  expanded(true);
  place();
}

function expanded(open, anchor = cfg?.anchor) {
  const chip = anchor?.closest?.('.pr-kw-chip') || anchor;
  chip?.setAttribute('data-open', String(open));
  chip?.querySelector('[data-gp="kw-chip"]')?.setAttribute('aria-expanded', String(open));
}

/** The chip shows the done-when as it is typed (the view's next paint agrees). */
function paintChip(value) {
  const chip = cfg?.anchor;
  const d = oneLine(value);
  const done = chip?.querySelector('.pr-kw-chip-done');
  if (done) {
    done.textContent = d;
    done.hidden = !d;
  }
  chip?.querySelector('[data-gp="kw-chip"]')?.setAttribute('title', chipTitle(d));
}

function onKey(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeKeepPop({ refocus: true });
  } else if (e.key === 'Enter' && e.target.matches('input')) {
    // Enter closes; it never sends. While an IME composes, it is the IME's.
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    closeKeepPop({ refocus: true });
  } else if (e.key === 'Tab') {
    // Two stops: the field and "Turn off".
    e.preventDefault();
    const stops = [...pop.querySelectorAll('input, button')];
    const i = stops.indexOf(document.activeElement);
    stops[(i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
  }
}

// Above the chip when there is room (the box sits low), else below.
function place() {
  if (!pop || !cfg?.anchor?.isConnected) return;
  const r = cfg.anchor.getBoundingClientRect();
  const h = pop.offsetHeight;
  const w = pop.offsetWidth;
  const above = r.top - 8 - h >= 8;
  const top = above ? r.top - 8 - h : Math.min(r.bottom + 8, window.innerHeight - h - 8);
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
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
