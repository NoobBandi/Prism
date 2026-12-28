// Parts: pieces of the interface a theme may draw itself, with components of
// its own (themes/README.md). Each has a name, plain data (its props) and
// actions; Prism's own drawing is what is used when the theme has none, or
// when the theme's fails.
//
// A theme's part is { draw(el, props, act), drop?(el) }. `draw` is called with
// the same `el` for the first drawing and for every change.

import { emit, on } from './state.js';
import { html, deepActive } from './util.js';

let own = {};
const live = new Map(); // el → name
const broken = new Set();
const told = new WeakMap(); // el → the props it was last drawn with
/** Counts the changes of theme: markup made before one is stale (a cache includes it). */
export let partsGen = 0;

/** The parts of the theme now shown ({} for Prism's own). Everything drawn is drawn again. */
export function useParts(parts) {
  const next = parts || {};
  if (next === own) return;
  if (!Object.keys(next).length && !Object.keys(own).length) return;
  for (const el of [...live.keys()]) drop(el);
  slots.clear();
  partsGen++;
  own = next;
  broken.clear();
  emit('parts');
}

export const hasPart = (name) => !!own[name] && !broken.has(name);

/** Markup from a part that has no element of its own: `markup(who)` instead of `draw`. Null: Prism's own. */
function markupOf(name, who) {
  if (!hasPart(name)) return null;
  try {
    return own[name].markup(who) || null;
  } catch (e) {
    console.error(`[prism] the theme's part '${name}' failed; Prism's own is used`, e);
    broken.add(name);
    return null;
  }
}
/** The picture of a maker or a service. `kind`: 'model' or 'provider'; `names`: what to know it by, the best first. */
export const themeLogo = (who) => markupOf('logo', who);
/** A line icon, by Prism's name for it (icons.js). */
export const themeIcon = (who) => markupOf('icon', who);

/** The theme's element for `name`, or null: draw Prism's own. */
export function drawPart(name, props, act) {
  if (!hasPart(name)) return null;
  sweep();
  const el = document.createElement('div');
  el.dataset.part = name;
  el.dataset.morph = 'skip';
  live.set(el, name);
  el.partFailed = (e) => lost(name, e);
  return updatePart(el, props, act) ? el : null;
}

/** A part that was drawn failed by itself since (`el.partFailed(error)`): Prism's own everywhere it stood. */
function lost(name, e) {
  if (broken.has(name)) return;
  console.error(`[prism] the theme's part '${name}' failed; Prism's own is used`, e);
  broken.add(name);
  partsGen++;
  queueMicrotask(() => {
    for (const [el, n] of [...live]) if (n === name) drop(el);
    emit('parts');
  });
}

/** Draws `el` (from drawPart) again. False when it can't: replace it with Prism's own. */
export function updatePart(el, props, act) {
  const name = live.get(el);
  if (!name) return false;
  try {
    told.set(el, props);
    own[name].draw(el, props, act);
    return true;
  } catch (e) {
    console.error(`[prism] the theme's part '${name}' failed; Prism's own is used`, e);
    broken.add(name);
    drop(el);
    return false;
  }
}

/** The props of every part `name` that is drawn now (for theme authors). */
export const partProps = (name) => [...live].filter(([el, n]) => n === name && el.isConnected).map(([el]) => told.get(el));

/** Done with `el` before it leaves the page. */
export function dropPart(el) {
  if (el && live.has(el)) drop(el);
}

/**
 * A piece that stays up (a dialog, a menu, a list of toasts): the theme's part
 * `name` in `box` when it has one, else `native(box)`; drawn again when the
 * theme changes. `update()` is false while Prism's own is there (the caller
 * redraws that); `end()` when the piece is gone.
 */
export function surface(box, name, { props, act, native }) {
  let el = null;
  const update = () => !!el && updatePart(el, props(), act);
  const paint = () => {
    if (update()) return;
    box.replaceChildren();
    el = drawPart(name, props(), act);
    if (el) box.append(el);
    else native(box);
  };
  const off = on('parts', paint);
  paint();
  return {
    update() {
      if (update()) return true;
      if (el) {
        el = null;
        paint();
      }
      return false;
    },
    get parted() { return !!el && live.has(el); },
    end() {
      off();
      dropPart(el);
      el = null;
    },
  };
}

/**
 * A menu the theme draws over the page (part `name`; it closes itself on Esc
 * and on a press outside). Null when the theme has none: open Prism's own.
 * `props` get `open`; false while it leaves. `.pr-ctx-part` marks one that is up.
 */
export function floating(name, props, act) {
  if (!hasPart(name)) return null;
  const box = document.createElement('div');
  box.className = 'pr-ctx-part';
  let open = true;
  const data = () => ({ ...props(), open });
  const el = drawPart(name, data(), act);
  if (!el) return null;
  box.append(el);
  (document.getElementById('stage') || document.body).appendChild(box);
  return {
    update: () => updatePart(el, data(), act),
    close() {
      open = false;
      updatePart(el, data(), act);
      box.setAttribute('data-leaving', '');
      setTimeout(() => {
        dropPart(el);
        box.remove();
      }, 160);
    },
  };
}

function drop(el) {
  const part = own[live.get(el)];
  live.delete(el);
  try { part?.drop?.(el); } catch (e) { console.error('[prism] theme part', e); }
}

/** Lets go of elements that left the page (a little later: one just made isn't on it yet). */
let sweeping = 0;
function sweep() {
  sweeping ||= setTimeout(() => {
    sweeping = 0;
    for (const el of [...live.keys()]) if (!el.isConnected && !el.dataset.kept) drop(el);
  }, 20000);
}

// ── Parts inside Prism's own markup ─────────────────────────────────────────
// Markup that is rebuilt (innerHTML or morph) says where the part goes; its
// element moves there, so what it holds (an unfolded row) stays.

const slots = new Map(); // id → { name, el, props, act, focus }
let filling = false;

/** The place of part `name` in an html`` template; `key` tells its places apart. */
export function partSlot(name, key, props, act) {
  const id = `${name}:${key}`;
  const rec = slots.get(id) || { name };
  Object.assign(rec, { props, act, focus: rec.el?.contains(document.activeElement) ? deepActive() : null });
  slots.set(id, rec);
  if (!filling) {
    filling = true;
    queueMicrotask(fill);
  }
  return html`<div data-slot="${id}" data-key="${id}" data-morph="skip"></div>`;
}

function fill() {
  filling = false;
  for (const slot of document.querySelectorAll('[data-slot]')) {
    const rec = slots.get(slot.dataset.slot);
    if (!rec) continue;
    // A room's reader at the end stays there when the part takes its room (the
    // chat's conversation keeps itself pinned).
    const feed = !slot.firstChild && slot.closest('.gp-feed');
    const stick = feed && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
    // Nothing to change (most repaints).
    const json = JSON.stringify(rec.props);
    if (rec.el && live.has(rec.el) && rec.el.parentNode === slot && rec.json === json) {
      rec.focus = null;
      continue;
    }
    rec.json = json;
    const ok = rec.el && live.has(rec.el) ? updatePart(rec.el, rec.props, rec.act) : !!(rec.el = drawPart(rec.name, rec.props, rec.act));
    // It failed: everything draws again, this time Prism's own.
    if (!ok) return emit('parts');
    // Moved into new markup: the focus it had is given back.
    if (rec.el.parentNode !== slot) {
      slot.replaceChildren(rec.el);
      if (rec.focus?.isConnected) rec.focus.focus({ preventScroll: true });
    }
    rec.focus = null;
    if (stick) feed.scrollTop = feed.scrollHeight;
  }
}

// ── Shadow roots ────────────────────────────────────────────────────────────

/** `closest` from where an event began: a part's buttons carry the `data-*`
 *  attributes Prism's own click handlers look for. */
export const closestOf = (e, selector) => e.composedPath()[0].closest?.(selector) || e.target.closest?.(selector);

/** `root.querySelectorAll`, also inside the parts under it. */
export function partQuery(root, selector) {
  const found = [...root.querySelectorAll(selector)];
  for (const el of root.querySelectorAll('[data-part], [data-part] > *')) if (el.shadowRoot) found.push(...el.shadowRoot.querySelectorAll(selector));
  return found;
}
