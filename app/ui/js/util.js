// Small DOM / formatting helpers. All dynamic text goes through `esc` (or the
// `html` tagged template) — model output is never injected as raw HTML.

export function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Characters that can make a text read differently from what it is: control
// characters, the ones that turn the writing direction, and invisible ones.
// (A joiner between two emoji is part of the picture.)
const HIDDEN = /\r(?!\n)|[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\xad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb\u{1d173}-\u{1d17a}\u{e0000}-\u{e007f}]|(?<!\p{Extended_Pictographic}[\ufe0f\u{1f3fb}-\u{1f3ff}]?)\u200d|\u200d(?!\p{Extended_Pictographic})/gu;
/** `text` with its hidden characters written out, such as ⟨U+202E⟩: for what a person is asked to approve. */
export const showHidden = (text) => String(text ?? '').replace(HIDDEN, (c) => `⟨U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);

const RAW = Symbol('raw');
/** Mark a trusted HTML string (built by our own templates) to skip escaping. */
export function raw(s) {
  return { [RAW]: true, s: String(s ?? '') };
}

/** Tagged template: escapes every interpolation unless wrapped in raw(); arrays are joined. */
export function html(strings, ...vals) {
  let out = '';
  strings.forEach((str, i) => {
    out += str;
    if (i < vals.length) out += fmtVal(vals[i]);
  });
  return raw(out);
}

function fmtVal(v) {
  if (v == null) return '';
  if (typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(fmtVal).join('');
  if (typeof v === 'object' && v[RAW]) return v.s;
  return esc(v);
}

/** Set innerHTML from an html`` result. */
export function setHtml(el, tpl) {
  el.innerHTML = typeof tpl === 'object' && tpl && tpl[RAW] ? tpl.s : esc(tpl);
}

export function toNode(tpl) {
  const t = document.createElement('template');
  t.innerHTML = tpl[RAW] ? tpl.s : esc(tpl);
  return t.content.firstElementChild;
}

/** What has the focus, also inside a shadow root (a theme's part). */
export function deepActive() {
  let a = document.activeElement;
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  return a;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function fmtTokens(n) {
  if (n == null || !Number.isFinite(+n)) return '—';
  n = +n;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(n));
}

export function fmtUsd(v) {
  if (v == null || !Number.isFinite(+v)) return '—';
  v = +v;
  if (v === 0) return '$0';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(v < 1 ? 3 : 2)}`;
}

export function fmtDuration(ms) {
  if (ms == null) return '';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

/** "12s", "4m", "2h" since an RFC 3339 time (for live things). */
export function timeAgo(iso) {
  const ms = Date.now() - Date.parse(iso || '');
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}

/**
 * A shared Intl.DateTimeFormat per language + options. toLocale*String()
 * builds a new formatter on every call, which shows up when lists of times
 * render once per frame.
 */
const dateFmts = new Map();
export function dateFmt(lang, opts) {
  const k = `${lang || ''}|${JSON.stringify(opts)}`;
  let f = dateFmts.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat(lang || undefined, opts);
    dateFmts.set(k, f);
  }
  return f;
}

/** Formats `d` (Date, ms or ISO string); '' for a date that isn't one. */
export function fmtDate(d, lang, opts) {
  const x = d instanceof Date ? d : new Date(d ?? '');
  if (Number.isNaN(+x)) return '';
  try {
    return dateFmt(lang, opts).format(x);
  } catch {
    return '';
  }
}

export function fmtTime(iso, lang) {
  return fmtDate(iso, lang, { hour: '2-digit', minute: '2-digit' });
}

export function fmtDateTime(iso, lang) {
  return fmtDate(iso, lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function basename(p) {
  if (!p) return '';
  const parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function debounce(fn, ms) {
  let t = 0;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

export function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * The "settles in" entrance of a place (motion.css .pr-view-in: 220 ms,
 * opacity + 4 px rise, --pr-ease-out) played with the Web Animations API, so
 * a later morph of the element's class or a display toggle can't cut or
 * replay it. Nothing with reduced motion or motion off.
 */
export function settleIn(el, { y = 4, ms = 220 } = {}) {
  if (!el?.animate || stillNow()) return;
  const own = themed('--motion-enter-from'); // as the style sheets' entrances (motion.css)
  const from = { opacity: 0, transform: own || `translateY(${y}px)`, ...(own && { filter: themed('--motion-enter-filter') || 'none' }) };
  const time = millis(themed('--motion-enter-time'));
  el.animate([from, { opacity: 1, transform: 'none', ...(own && { filter: 'none' }) }], { duration: Number.isFinite(time) ? time : pace(ms), easing: easeOut() });
}

const T_EXPAND = 320;
const T_IN = 220;
const T_OUT = 130;

const themed = (name) => getComputedStyle(document.getElementById('stage')).getPropertyValue(name).trim();
const millis = (v) => (v.endsWith('ms') ? parseFloat(v) : parseFloat(v) * 1000);

/** `ms` at the speed of the theme in use, and never longer than it allows
 *  (--motion-speed and --motion-longest, as in the style sheets). */
export function pace(ms) {
  const n = parseFloat(themed('--motion-speed'));
  const most = millis(themed('--motion-longest'));
  return Math.min(Number.isFinite(n) ? ms * n : ms, Number.isFinite(most) ? most : Infinity);
}

/** A curve of the theme in use, by its variable: '--pr-ease-out' (settle in), '--pr-ease-resize' (expand, collapse),
 *  '--motion-open-ease' (a card that asks, a title that changes). */
export function curve(name, own) {
  const v = themed(name);
  return v && (!globalThis.CSS?.supports || CSS.supports('transition-timing-function', v)) ? v : own;
}
const easeOut = () => curve('--pr-ease-out', 'cubic-bezier(0.23, 1, 0.32, 1)');
const easeResize = () => curve('--pr-ease-resize', 'cubic-bezier(0.4, 0, 0.1, 1)');

let quiet = 0;
const stillNow = () => quiet > 0 || prefersReducedMotion() || document.getElementById('stage')?.dataset.motion === 'off';

/** Run `fn` with every reveal inside it instant: a place being swapped in
 *  (another conversation, another room) settles in as a whole, its parts don't
 *  animate on top of it. */
export function still(fn) {
  quiet++;
  try {
    return fn();
  } finally {
    quiet--;
  }
}

/**
 * Reveal: a part of a box that comes or goes (a row, a chip) opens and closes
 * its own room instead of making the box jump. `open`: grow from nothing to
 * its size, fade in and slide a few px; else shrink back and fade out, then
 * `done()` (hide or remove it there). `axis`: 'y' (rows: height, vertical
 * padding and margins; --pr-t-expand in, about half out) or 'x' (inline
 * chips: width, horizontal ones; --pr-t-in in, --pr-t-out out). Both on
 * --pr-ease-resize, the curve of every expand / collapse; `ms` overrides
 * ([in, out]), `ease` the curve. `fade: false` keeps the opacity (a sheet
 * that slides out from behind the box). A reveal that turns while it runs
 * starts from where it is. Instant with reduced motion, motion off, inside still(), or when the
 * element isn't laid out (a hidden view).
 */
const reveals = new WeakMap();
export function reveal(el, open, { axis = 'y', fade = true, ms = null, ease = easeResize(), done = null } = {}) {
  if (!el) return;
  const cur = reveals.get(el);
  if (cur && cur.open === open) {
    if (done) cur.done = done;
    return;
  }
  let from = null;
  if (cur) {
    from = frameOf(getComputedStyle(el), el, axis, fade);
    stopReveal(el);
  }
  if (!el.animate || stillNow() || !el.getClientRects().length) {
    done?.();
    return;
  }
  const full = frameOf(getComputedStyle(el), el, axis, fade);
  const zero = Object.fromEntries(Object.keys(full).map((k) => [k, k === 'opacity' ? 0 : k === 'transform' ? (axis === 'y' ? 'translateY(-4px)' : 'scale(0.96)') : '0px']));
  const overflow = el.style.overflow;
  el.style.overflow = 'hidden';
  const anim = el.animate([from || (open ? zero : full), open ? full : zero], {
    duration: pace((ms || (axis === 'y' ? [T_EXPAND, 180] : [T_IN, T_OUT]))[open ? 0 : 1]),
    easing: ease,
    fill: open ? 'none' : 'forwards',
  });
  const rec = { anim, open, done, overflow };
  reveals.set(el, rec);
  anim.onfinish = () => {
    if (reveals.get(el) !== rec) return;
    reveals.delete(el);
    el.style.overflow = rec.overflow;
    rec.done?.();
    if (!open) anim.cancel();
  };
}

/** `el` was `from` px tall ('y') or wide ('x') before a change (a box that
 *  empties as it sends, a key whose label changed): ease it to its size now
 *  instead of jumping (--pr-ease-resize). */
export function easeSize(el, from, { axis = 'y', ms = 180 } = {}) {
  if (!el?.animate || !from || stillNow() || !el.getClientRects().length) return;
  const dim = axis === 'y' ? 'height' : 'width';
  const to = axis === 'y' ? el.offsetHeight : el.offsetWidth;
  if (Math.abs(to - from) < 2) return;
  const overflow = el.style.overflow;
  el.style.overflow = 'hidden';
  const anim = el.animate([{ [dim]: `${from}px` }, { [dim]: `${to}px` }], { duration: pace(ms), easing: easeResize() });
  anim.onfinish = anim.oncancel = () => {
    el.style.overflow = overflow;
  };
}

/** Stop a running reveal where it stands (no `done`): the element is shown or
 *  hidden at once by its owner. */
export function stopReveal(el) {
  const cur = el && reveals.get(el);
  if (!cur) return;
  reveals.delete(el);
  cur.anim.onfinish = null;
  cur.anim.cancel();
  el.style.overflow = cur.overflow;
}

function frameOf(cs, el, axis, fade) {
  const f = axis === 'y'
    ? { height: `${el.offsetHeight}px`, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop, marginBottom: cs.marginBottom }
    : { width: `${el.offsetWidth}px`, paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight, marginLeft: cs.marginLeft, marginRight: cs.marginRight };
  if (fade) Object.assign(f, { opacity: +cs.opacity, transform: cs.transform === 'none' ? 'none' : cs.transform });
  return f;
}

export function lsGet(key, fallback) {
  try {
    const v = localStorage.getItem(`prism.${key}`);
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}

export function lsSet(key, value) {
  try { localStorage.setItem(`prism.${key}`, JSON.stringify(value)); } catch {}
}

/** Model "brand" used for glyph colors / mascot camp. */
export function modelBrand(provider, model) {
  const s = `${provider || ''} ${model || ''}`.toLowerCase();
  if (/claude|anthropic/.test(s)) return 'claude';
  if (/gemini|google/.test(s)) return 'gemini';
  if (/gpt|openai|o\d|codex/.test(s)) return 'openai';
  if (/deepseek/.test(s)) return 'deepseek';
  if (/qwen|dashscope|alibaba/.test(s)) return 'qwen';
  if (/llama|meta|ollama|mistral|local/.test(s)) return 'local';
  return 'other';
}

export function mascotCamp(brand) {
  return { claude: 'claude', openai: 'gpt', deepseek: 'deepseek' }[brand] || 'gemini';
}

// ── morph: patch a subtree in place instead of replacing it ─────────────────
// Re-rendering with innerHTML destroys nodes, which kills hover state, focus,
// running CSS transitions and animations. `morph(el, html``…``)` parses the new
// markup and reconciles it into `el`: matching nodes (same tag, or same
// `data-key` / `data-id`) are kept and only changed attributes / text are
// written. Nodes marked `data-exit` play a leave animation (`data-leaving`)
// before removal. `data-morph="skip"` keeps a node's subtree untouched.
// `data-reveal` ('' or 'y': a row, 'x': an inline chip) opens with reveal()
// when morph inserts it into a box that is already there, and closes the
// same way before it goes (`data-leaving` meanwhile); 'fade': it only fades
// in (an icon or a word that changed). Nodes that come in with their parent
// are part of a new place and don't animate.

const LEAVE_MS = 170;
let revealQ = null; // [node, open] collected during a morph, played after it

function flushReveals() {
  const q = revealQ;
  revealQ = null;
  for (const [n, open] of q || []) {
    const kind = n.getAttribute('data-reveal');
    if (kind === 'fade') {
      if (open) settleIn(n, { y: 2, ms: 180 });
      else n.remove();
    } else reveal(n, open, { axis: kind === 'x' ? 'x' : 'y', done: open ? null : () => n.remove() });
  }
}

function keyOf(n) {
  if (n.nodeType !== 1) return null;
  const k = n.getAttribute('data-key');
  if (k) return `k:${k}`;
  const id = n.getAttribute('data-id');
  return id ? `${n.nodeName}:${id}` : null;
}

// Nodes morph ignores: leaving popovers and JS-owned overlays (data-persist).
const leaving = (n) => n.nodeType === 1 && (n.hasAttribute('data-leaving') || n.hasAttribute('data-persist'));

function removeNode(n) {
  if (n.nodeType === 1 && n.hasAttribute('data-reveal') && !n.hasAttribute('data-leaving') && revealQ) {
    n.setAttribute('data-leaving', '');
    revealQ.push([n, false]);
    return;
  }
  if (n.nodeType === 1 && n.hasAttribute('data-exit') && !n.hasAttribute('data-leaving')) {
    n.setAttribute('data-leaving', '');
    setTimeout(() => n.remove(), LEAVE_MS);
    return;
  }
  if (!leaving(n)) n.remove();
}

function patchNode(a, b) {
  if (a.nodeType !== 1) {
    if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
    return;
  }
  if (b.getAttribute('data-morph') === 'skip' && a.getAttribute('data-morph') === 'skip') return;
  const keepStyle = a.hasAttribute('data-keep-style');
  // (A node reused as another thing gives up the place it was put in.)
  const samePiece = a.getAttribute('class') === b.getAttribute('class');
  for (const { name } of Array.from(a.attributes)) {
    // (`data-ui…` and `data-parted`: theme-hooks.js's, not the markup's. Taken away and put back at each render, they
    // would change the page's height in between, and with it where it is scrolled to.)
    if (!b.hasAttribute(name) && !name.startsWith('data-ui') && name !== 'data-parted' && !(name === 'slot' && samePiece && a.parentElement?.hasAttribute('data-ui')) && !(keepStyle && name === 'style')) a.removeAttribute(name);
  }
  for (const { name, value } of Array.from(b.attributes)) {
    if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  }
  if ((a.nodeName === 'INPUT' || a.nodeName === 'TEXTAREA') && a !== document.activeElement && a.value !== b.value) a.value = b.value;
  if (a.nodeName === 'TEXTAREA') return;
  morphChildren(a, b);
}

function morphChildren(from, to) {
  const olds = Array.from(from.childNodes).filter((n) => !leaving(n));
  const news = Array.from(to.childNodes);
  // A key that is not unique among the siblings (several buttons carrying the
  // same data-id) identifies nothing: those nodes match by position, else the
  // map keeps only the last one and every render re-creates the others.
  const keys = new Map();
  const dup = new Set();
  for (const list of [olds, news]) {
    const seen = new Set();
    for (const n of list) {
      const k = keyOf(n);
      if (!k) continue;
      keys.set(n, k);
      if (seen.has(k)) dup.add(k);
      seen.add(k);
    }
  }
  const kOf = (n) => {
    const k = keys.get(n);
    return k && !dup.has(k) ? k : null;
  };
  const keyed = new Map();
  for (const n of olds) {
    const k = kOf(n);
    if (k) keyed.set(k, n);
  }
  const kept = new Set(news.map(kOf).filter(Boolean));
  let cursor = from.firstChild;
  const nextLive = (n) => {
    while (n && leaving(n)) n = n.nextSibling;
    return n;
  };
  // A keyed node the new markup no longer has goes where it stands (so one
  // that leaves with an animation isn't pushed past the nodes after it).
  const dropGone = () => {
    cursor = nextLive(cursor);
    while (cursor && kOf(cursor) && !kept.has(kOf(cursor))) {
      const next = cursor.nextSibling;
      keyed.delete(kOf(cursor));
      removeNode(cursor);
      cursor = nextLive(next);
    }
  };
  for (const nb of news) {
    dropGone();
    const k = kOf(nb);
    let match = null;
    if (k) {
      match = keyed.get(k) || null;
      if (match) keyed.delete(k);
    } else if (cursor && !kOf(cursor) && cursor.nodeType === nb.nodeType && cursor.nodeName === nb.nodeName) {
      match = cursor;
    }
    if (match) {
      if (match !== cursor) from.insertBefore(match, cursor);
      else cursor = cursor.nextSibling;
      patchNode(match, nb);
    } else {
      from.insertBefore(nb, cursor);
      if (revealQ && nb.nodeType === 1 && nb.hasAttribute('data-reveal')) revealQ.push([nb, true]);
    }
  }
  // Whatever is left after the cursor (and unmatched keyed nodes) goes away.
  cursor = nextLive(cursor);
  while (cursor) {
    const next = cursor.nextSibling;
    removeNode(cursor);
    cursor = next;
  }
  for (const n of keyed.values()) if (n.parentNode === from) removeNode(n);
}

// Top-level entries collect the reveals of one morph and play them after it.
function withReveals(fn) {
  if (revealQ) return fn();
  revealQ = [];
  try {
    fn();
  } finally {
    flushReveals();
  }
}

/** Patch element `a` (attributes + subtree) to match element `b`. */
export function morphElement(a, b) {
  withReveals(() => patchNode(a, b));
}

/** Reconcile `el`'s children with an already-built node / fragment. */
export function morphNodes(el, frag) {
  withReveals(() => morphChildren(el, frag));
}

/** Reconcile `el`'s children with an html`` result (see above). */
export function morph(el, tpl) {
  const tmp = document.createElement('template');
  tmp.innerHTML = typeof tpl === 'object' && tpl && tpl[RAW] ? tpl.s : esc(tpl);
  withReveals(() => morphChildren(el, tmp.content));
}
