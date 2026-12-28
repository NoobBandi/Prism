// A form control in a page that is drawn as HTML strings can be a theme's part
// (parts.js) without the page knowing. The native control stays in the page,
// hidden beside the part (app.css), and stays the truth: the part's props are
// read from it, and a change is played back on it, so the page's own handlers
// run as for a click or a choice by hand.

import { drawPart, updatePart, hasPart, dropPart } from './parts.js';
import { on, state } from './state.js';
import { modelLogo } from './icons.js';
import { logoHtml } from './providers/core.js';

// (A count in an element of its own stays apart from the words.)
const text = (el) => [...el.childNodes].map((n) => n.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');

/** What it is called: its own aria-label, else its row's name. */
const labelOf = (el) => el.getAttribute('aria-label') || el.closest('.pr-set-row, .pv-field')?.querySelector('.pr-set-label, .pv-field-label')?.textContent.trim() || '';

/** The logo of an option of a list of models or providers (`data-kind` on the select). */
function logoOf(kind, el, o) {
  if (!o.value) return '';
  if (kind === 'provider') return logoHtml({ ...state.config?.providers?.[o.value], id: o.value }, 16).s;
  if (kind === 'model') return modelLogo(o.dataset.provider || el.dataset.provider || '', o.dataset.model || o.value, 16).s;
  return '';
}

/** An option's own words: `data-name` and `data-detail` where its text holds both. */
const optionOf = (kind, el, o) => ({
  value: o.value,
  label: o.dataset.name || text(o),
  detail: o.dataset.detail || '',
  icon: logoOf(kind, el, o),
  group: o.parentElement.tagName === 'OPTGROUP' ? o.parentElement.label : '',
  disabled: o.disabled,
});
// "Choose one…": shown while nothing is chosen, never a choice.
const isPrompt = (o) => o.disabled && !o.value;

/** What a list offers, as a theme's part gets it. */
export const choicesOf = (el) => [...el.options].filter((o) => !isPrompt(o)).map((o) => optionOf(el.dataset.kind || '', el, o));

const segments = (el) => [...el.children].filter((c) => c.tagName === 'BUTTON');
const isChosen = (b) => ['data-active', 'aria-pressed', 'aria-checked'].some((a) => b.getAttribute(a) === 'true');

const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
function enter(el, value) {
  el.value = value;
  fire(el, 'input');
  fire(el, 'change');
}

const KINDS = [
  {
    name: 'select',
    match: 'select:not([multiple])',
    props: (el) => {
      const kind = el.dataset.kind || '';
      const all = [...el.options];
      const prompt = all.find(isPrompt);
      return { kind, value: el.value, options: choicesOf(el), placeholder: prompt ? text(prompt) : '', disabled: el.disabled, label: labelOf(el) };
    },
    act: (el) => ({ change: (v) => v !== el.value && enter(el, v) }),
    // As wide as the native one is, measured while it still shows.
    width: (el) => el.offsetWidth,
  },
  {
    name: 'segmented',
    match: '.pr-seg, .pv-seg',
    // Words only: a segment with a picture or a tooltip of its own stays native.
    fits: (el) => segments(el).length > 1 && segments(el).length === el.children.length && !el.querySelector('svg, img, [data-tip], button:disabled'),
    props: (el) => ({ value: String(segments(el).findIndex(isChosen)), options: segments(el).map((b, i) => ({ value: String(i), label: text(b) })), wide: el.classList.contains('is-wide'), label: labelOf(el) }),
    act: (el) => ({ change: (v) => segments(el)[+v]?.click() }),
  },
  {
    // (`switch` is the place itself, theme-hooks.js.)
    name: 'toggle',
    match: 'button.pr-switch',
    props: (el) => ({ on: el.dataset.on === 'true' || el.getAttribute('aria-checked') === 'true', disabled: el.disabled, label: labelOf(el) }),
    act: (el) => ({ toggle: () => el.click() }),
  },
  {
    name: 'number',
    match: 'input[type="number"]',
    props: (el) => {
      const num = (v) => (v === '' || v == null ? null : +v);
      return { value: num(el.value), min: num(el.getAttribute('min')), max: num(el.getAttribute('max')), step: num(el.getAttribute('step')), disabled: el.disabled, label: labelOf(el) };
    },
    act: (el) => ({ change: (v) => String(v) !== el.value && enter(el, v) }),
  },
  {
    name: 'press',
    match: '.pv-btn, .pr-btn, .pr-set-ctrl .pr-btn-ghost, .gp-team-chip, .pr-mcp-link, .pr-ab-ext, .pr-about-link',
    // What answers a decision is Prism's own button, whatever the theme.
    fits: (el) => !el.hidden && !!text(el) && !el.closest('.pr-ap-opt, .pr-approve, .pr-sp, .pr-confirm, .pr-file-chip'),
    props: (el) => {
      const is = (...c) => c.some((x) => el.classList.contains(x));
      const mark = [...el.children].find((c) => c.matches('svg, .pr-ico, .pr-logo'));
      return {
        label: el.dataset.face ? el.querySelector('span:not([class])').textContent : text(el),
        note: el.dataset.face ? el.querySelector('small')?.textContent || '' : '',
        icon: mark?.outerHTML || '',
        iconLast: !!mark && mark === el.lastElementChild && !!mark.previousSibling?.textContent.trim(),
        kind: el.dataset.face ? 'person' : is('pr-mcp-link', 'pr-ab-ext', 'pr-about-link') ? 'link' : is('is-danger', 'is-danger-ghost') ? 'danger' : is('is-ink', 'is-primary') ? 'main' : is('is-quiet') ? 'quiet' : '',
        small: is('is-sm'),
        wide: is('is-block'),
        busy: !!el.querySelector('.pr-spin') || el.getAttribute('aria-busy') === 'true',
        disabled: !!el.disabled,
        title: el.title || '',
        person: el.dataset.face ? { id: el.dataset.face, color: el.dataset.tint || '' } : null,
      };
    },
    act: (el) => ({ press: () => el.click() }),
  },
];
/** The element of a part that takes the focus. */
const inner = (el) => el.querySelector(':scope > *')?.shadowRoot?.querySelector('button, input, [tabindex]') || el;

const shown = new Map(); // native control → { el, json }

function mount({ native, kind, width }) {
  const props = kind.props(native);
  const el = drawPart(kind.name, props, kind.act(native));
  if (!el) return;
  el.dataset.partControl = kind.name;
  el.dataset.persist = ''; // the page's morph leaves it alone
  if (width) el.style.width = `${width}px`;
  if (props.wide) el.dataset.wide = '';
  if (props.kind) el.dataset.kind = props.kind; // (also for the page's layout: app.css)
  for (const a of ['data-tip', 'data-tip-desc']) if (native.hasAttribute(a)) el.setAttribute(a, native.getAttribute(a));
  // Its clicks are its own: what the page hears is the native control's.
  el.addEventListener('click', (e) => e.stopPropagation());
  // (A page that puts the focus on its control means the one that is seen.)
  native.focus = (o) => inner(el).focus(o);
  // (And a menu hung from it hangs from where that one is.)
  native.getBoundingClientRect = () => el.getBoundingClientRect();
  shown.set(native, { el, kind, json: JSON.stringify(props) });
  native.after(el);
}

function forget(native) {
  dropPart(shown.get(native).el);
  shown.get(native).el.remove();
  delete native.focus;
  delete native.getBoundingClientRect;
  shown.delete(native);
}

/** Draws the parts of `root`'s controls, and keeps them as the controls are. */
function sync(root) {
  for (const [native, s] of shown) {
    if (!native.isConnected || !hasPart(s.kind.name) || (s.kind.fits && !s.kind.fits(native))) {
      forget(native);
      continue;
    }
    const props = s.kind.props(native);
    const json = JSON.stringify(props);
    if (json !== s.json) {
      s.json = json;
      if (!updatePart(s.el, props, s.kind.act(native))) {
        forget(native);
        continue;
      }
    }
    if (native.nextSibling !== s.el) native.after(s.el);
  }
  const found = [];
  for (const kind of KINDS) {
    if (!hasPart(kind.name)) continue;
    for (const native of root.querySelectorAll(kind.match)) {
      if (!shown.has(native) && !native.closest('[data-part]') && (!kind.fits || kind.fits(native))) found.push({ native, kind });
    }
  }
  // All widths before the first part goes in: the page is laid out once.
  for (const f of found) f.width = f.kind.width?.(f.native);
  found.forEach(mount);
}

/** The controls inside `root`, from now on. */
export function partControls(root) {
  // Before the next frame, so a new page never shows the native control first.
  const watch = new MutationObserver(() => sync(root));
  const start = () => watch.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-active', 'data-on', 'aria-pressed', 'aria-checked', 'disabled', 'selected', 'value', 'class', 'aria-label', 'aria-busy', 'hidden', 'title'] });
  // Another theme: all anew. (parts.js has let go of the old ones.)
  on('parts', () => {
    const had = [...shown].find(([, s]) => s.el.contains(document.activeElement))?.[0];
    for (const native of [...shown.keys()]) forget(native);
    sync(root);
    had?.focus({ preventScroll: true });
  });
  start();
  sync(root);
}

// ── File chips (the `attachment` part) ──────────────────────────────────────
// Chips are drawn as HTML in several places, so the same way: the native chip
// stays (hidden, app.css) and stays the truth, the part is drawn beside it.

const CHIP = '.pr-file-chip';
const chips = new Map(); // chip → { el, json }

function chipProps(chip) {
  const x = chip.querySelector('[data-att="remove"]');
  return {
    name: chip.querySelector('b')?.textContent || '',
    meta: chip.querySelector('small')?.textContent || '',
    title: chip.title,
    status: chip.dataset.state === 'error' ? 'error' : chip.dataset.state === 'loading' ? 'loading' : 'idle',
    icon: chip.querySelector('.pr-file-ico')?.innerHTML || '',
    removeLabel: x?.getAttribute('aria-label') || '',
  };
}

function forgetChip(chip) {
  const s = chips.get(chip);
  if (!s) return;
  chips.delete(chip);
  dropPart(s.el);
  s.el.remove();
}

function dressChip(chip) {
  if (chip.hasAttribute('data-leaving')) return forgetChip(chip);
  const props = chipProps(chip);
  const json = JSON.stringify(props);
  let s = chips.get(chip);
  if (!s) {
    const el = drawPart('attachment', props, { remove: () => chip.querySelector('[data-att="remove"]')?.click() });
    if (!el) return;
    el.dataset.persist = '';
    el.addEventListener('click', (e) => e.stopPropagation());
    chips.set(chip, (s = { el, json }));
  } else if (json !== s.json) {
    s.json = json;
    if (!updatePart(s.el, props, { remove: () => chip.querySelector('[data-att="remove"]')?.click() })) return forgetChip(chip);
  }
  if (chip.nextSibling !== s.el) chip.after(s.el);
}

/** The file chips inside `root`, from now on (looks only at what changes). */
export function partChips(root) {
  const watch = new MutationObserver((changes) => {
    const found = new Set();
    for (const m of changes) {
      const at = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      const own = at?.closest(CHIP);
      if (own) found.add(own);
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches(CHIP)) found.add(n);
        else if (n.firstElementChild) for (const c of n.querySelectorAll(CHIP)) found.add(c);
      }
    }
    for (const chip of chips.keys()) if (!chip.isConnected) forgetChip(chip);
    for (const chip of found) if (chip.isConnected) dressChip(chip);
  });
  const start = () => {
    watch.disconnect();
    for (const chip of [...chips.keys()]) forgetChip(chip);
    if (!hasPart('attachment')) return;
    watch.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-state', 'data-leaving'] });
    for (const chip of root.querySelectorAll(CHIP)) dressChip(chip);
  };
  on('parts', start);
  start();
}
