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
  if (!el?.animate || prefersReducedMotion() || document.getElementById('stage')?.dataset.motion === 'off') return;
  el.animate([{ opacity: 0, transform: `translateY(${y}px)` }, { opacity: 1, transform: 'none' }], { duration: ms, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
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

const LEAVE_MS = 170;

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
  for (const { name } of Array.from(a.attributes)) {
    if (!b.hasAttribute(name) && !(keepStyle && name === 'style')) a.removeAttribute(name);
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
  let cursor = from.firstChild;
  const nextLive = (n) => {
    while (n && leaving(n)) n = n.nextSibling;
    return n;
  };
  for (const nb of news) {
    cursor = nextLive(cursor);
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

/** Patch element `a` (attributes + subtree) to match element `b`. */
export function morphElement(a, b) {
  patchNode(a, b);
}

/** Reconcile `el`'s children with an already-built node / fragment. */
export function morphNodes(el, frag) {
  morphChildren(el, frag);
}

/** Reconcile `el`'s children with an html`` result (see above). */
export function morph(el, tpl) {
  const tmp = document.createElement('template');
  tmp.innerHTML = typeof tpl === 'object' && tpl && tpl[RAW] ? tpl.s : esc(tpl);
  morphChildren(el, tmp.content);
}
