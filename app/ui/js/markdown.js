import { morphNodes, esc } from './util.js';
import { highlightLines, langName, normLang } from './highlight.js';
// Markdown -> sanitized DOM. Model output is parsed with marked, sanitized with
// DOMPurify (no raw model HTML ever reaches the page), then decorated with
// Prism's code-card / table / quote classes (tables: tables.js).

import { Marked } from '../vendor/marked/marked.esm.js';
import DOMPurify from '../vendor/dompurify/purify.es.mjs';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { extractMath, insertMath } from './math.js';
import { decorateTables } from './tables.js';
import { zhFragment } from './zh.js';
import { markNotes } from './docs/names.js';
import { drawPart, hasPart } from './parts.js';
import { emit, on } from './state.js';

const marked = new Marked({ gfm: true, breaks: false });

const PURIFY = {
  RETURN_DOM_FRAGMENT: true,
  FORBID_TAGS: ['img', 'style', 'iframe', 'form', 'input', 'button', 'textarea', 'select', 'video', 'audio', 'source', 'object', 'embed', 'svg', 'math'],
  FORBID_ATTR: ['style', 'class', 'id', 'srcset'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#)/i,
};

// Keep the language marker that marked puts on <code class="language-x">.
DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
  if (data.attrName === 'class' && node.nodeName === 'CODE' && /^language-[\w+#.-]+$/.test(data.attrValue)) {
    data.forceKeepAttr = true;
  }
});

// Code block (beautifului CodeBlock, Prism-coloured): a quiet header — code
// glyph, language, text "Copy" button — over a numbered, highlighted listing.
// Line numbers are CSS counters, so copying never picks them up.
const NO_NUMBERS = new Set(['shell', 'text', 'diff', 'markdown']);

function codeCard(pre, i, done) {
  const code = pre.querySelector('code');
  const m = code && /language-([\w+#.-]+)/.exec(code.getAttribute('class') || '');
  const lang = normLang(m ? m[1] : 'text');
  const src = (code || pre).textContent || '';
  const lines = highlightLines(src, lang);
  const card = document.createElement('div');
  card.className = 'pr-code';
  card.dataset.lang = lang;
  const numbered = lines.length > 1 && !NO_NUMBERS.has(lang);
  card.dataset.numbers = String(numbered);
  card.style.setProperty('--gw', `${Math.max(2, String(lines.length).length) * 0.62 + 1.1}em`);
  // Our own trusted markup; every piece of code text went through esc().
  card.innerHTML = `
    <div class="pr-code-head">
      <span class="pr-code-name">${icon('code', 14).s}<span>${esc(langName(lang))}</span></span>
      <button type="button" class="pr-code-copy" data-action="copy-code" aria-label="${esc(t('common.copy'))}">
        <span class="pr-code-copy-ico">${icon('copy', 12).s}${icon('check', 12, 'pr-ok').s}</span><span class="ag-v2-copy-label">${esc(t('common.copy'))}</span>
      </button>
    </div>
    <div class="pr-code-body"><pre class="pr-code-pre"><code>${lines.join('')}</code></pre></div>`;
  // A theme's block (the `codeBlock` part) takes a finished one: drawn once it is on the page (mountCode).
  if (done && hasPart('codeBlock')) {
    card._code = { src: src.replace(/\n$/, ''), lang, numbered, native: card.innerHTML };
    card.classList.add('pr-code-part');
    card.dataset.morph = 'skip';
    card.dataset.key = `code-${i}-${lang}-${hash(src)}`;
    card.innerHTML = '';
  }
  return card;
}

function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** A block's highlighted lines for a theme: the markup of each, and what a diff's line is. */
function codeLines(src, lang) {
  if (lang === 'diff') {
    return src.split('\n').map((l) => {
      const kind = /^(\+\+\+|---)\s/.test(l) ? 'context' : l[0] === '+' ? 'add' : l[0] === '-' ? 'remove' : 'context';
      return { kind, html: esc(kind === 'context' ? l : l.slice(1)) };
    });
  }
  return highlightLines(src, lang).map((h) => ({ kind: 'context', html: h.slice(h.indexOf('>') + 1, -'</span>'.length) }));
}

function drawCode(card) {
  const { src, lang, numbered, native } = card._code;
  const lines = codeLines(src, lang);
  const el = drawPart('codeBlock', {
    code: src,
    name: langName(lang),
    numbered,
    lines,
    labels: {
      copy: t('common.copy'),
      copied: t('common.copied'),
      lines: t('code.lines', { n: lines.length }),
      scroll: t('code.scroll'),
      failed: t('code.copyFailed'),
      added: t('code.added'),
      removed: t('code.removed'),
    },
  }, { copied: () => emit('mascot', { event: 'code-copied' }) });
  if (el) card.replaceChildren(el);
  else {
    card.classList.remove('pr-code-part');
    delete card.dataset.morph;
    card.innerHTML = native;
  }
}

/** Draws the theme's blocks that are not drawn yet. */
function mountCode(el) {
  for (const card of el.querySelectorAll('.pr-code-part')) if (card._code && !card.firstChild) drawCode(card);
}

// Blocks that stay on the page over a change of theme (a file in the workbench).
on('parts', () => {
  for (const card of document.querySelectorAll('.pr-code-part')) if (card._code) drawCode(card);
});

/** `html` made safe, as this document's own nodes. (DOMPurify's are another document's: what is given its `innerHTML`
 *  and then put among those comes back empty from WebKit the next time the same HTML is set.) */
const clean = (html, how) => document.adoptNode(DOMPurify.sanitize(html, how));

/** Render markdown into `el` (replacing its content). `zh`: show its prose in
 *  台灣繁體 (zh.js; code, paths, URLs and commands untouched). */
export function renderMarkdown(el, text, { streaming = false, zh = false } = {}) {
  let src = text || '';
  // Close an unterminated code fence while streaming so the tail renders as code.
  const open = streaming && (src.match(/^```/gm) || []).length % 2 === 1;
  if (open) src += '\n```';
  const { src: md, math } = extractMath(src);
  const htmlStr = marked.parse(md);
  const frag = clean(htmlStr, PURIFY);
  insertMath(frag, math);
  // (The block still arriving is Prism's own until it ends.)
  frag.querySelectorAll('pre').forEach((pre, i, all) => pre.replaceWith(codeCard(pre, i, !open || i < all.length - 1)));
  decorateTables(frag);
  markNotes(frag);
  if (zh) zhFragment(frag);
  frag.querySelectorAll('blockquote').forEach((q) => q.classList.add('ag-v2-md-quote'));
  frag.querySelectorAll('a[href]').forEach((a) => {
    a.setAttribute('rel', 'noopener noreferrer');
    a.setAttribute('target', '_blank');
    a.dataset.external = '1';
  });
  if (streaming) {
    // The caret is in what is being written (code, a table, a quote still empty), never in the words before it.
    const end = frag.lastElementChild;
    const inside = lastCell(end);
    const tail = inside ? null : splitTail(end || frag, 4);
    const box = inside || lastTextContainer(frag);
    const caret = document.createElement('span');
    caret.className = 'ag-v2-stream-caret';
    if (tail) tail.after(caret);
    else if (box || !end) (box || frag).appendChild(caret);
  }
  // Patch in place: earlier paragraphs keep their nodes, so streaming does not
  // flash, text selection survives, and code-card hover state is kept.
  morphNodes(el, frag);
  mountCode(el);
}

/** The line of code or the cell of a table that text is arriving in, when `el` is one of those. */
function lastCell(el) {
  if (!el || !(el.matches('.pr-code, table') || el.querySelector(':scope > table, :scope > * > table'))) return null;
  const all = [...el.querySelectorAll('.pr-ln, th, td')];
  return all.filter((c) => c.textContent.trim()).pop() || all[0] || null;
}

/** Wrap the last few characters of the final text run in a blur-to-focus span. */
function splitTail(frag, n) {
  const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT, {
    acceptNode: (t) => (t.nodeValue.trim() && !t.parentElement?.closest('pre, code, table, button, .pr-code, .pr-math, .pr-table-tools') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
  });
  let last = null;
  for (let t = walker.nextNode(); t; t = walker.nextNode()) last = t;
  if (!last) return null;
  const chars = Array.from(last.nodeValue.replace(/\s+$/, ''));
  if (!chars.length) return null;
  const head = chars.slice(0, Math.max(0, chars.length - n)).join('');
  const span = document.createElement('span');
  span.className = 'pr-stream-tail';
  span.textContent = chars.slice(-n).join('');
  last.nodeValue = head;
  last.after(span);
  return span;
}

function lastTextContainer(frag) {
  let node = frag.lastElementChild;
  while (node && node.lastElementChild && !['PRE', 'TABLE', 'DIV'].includes(node.nodeName)) {
    if (['UL', 'OL', 'LI', 'BLOCKQUOTE', 'P'].includes(node.lastElementChild.nodeName)) node = node.lastElementChild;
    else break;
  }
  if (node && ['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'BLOCKQUOTE'].includes(node.nodeName)) return node;
  return null;
}

// A Markdown file opened in the workbench (README, notes …): the user's own
// file, so images, relative links, task lists and plain HTML such as
// <details> or <br> are shown. Scripts, styles, frames and forms are not, and
// only http(s), mailto, #anchors and relative paths survive as URLs.
const PURIFY_DOC = {
  RETURN_DOM_FRAGMENT: true,
  FORBID_TAGS: ['style', 'iframe', 'form', 'button', 'textarea', 'select', 'video', 'audio', 'source', 'object', 'embed', 'svg', 'math', 'link', 'meta', 'base'],
  FORBID_ATTR: ['style', 'class', 'id', 'srcset', 'name', 'formaction'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#|(?![a-z][a-z0-9+.-]*:))/i,
};

const isRelative = (u) => !!u && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(u);

/** GitHub-style heading anchor: lower case, spaces to dashes, punctuation dropped. */
function slug(text) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
}

/**
 * Render a Markdown document into `el`. `image(src)` resolves a relative image
 * path: it returns the URL right away when known, else a promise of it (null
 * when the file cannot be read). `name`: the file's, for a table saved as CSV.
 */
export function renderMarkdownDoc(el, text, { image, name = '' } = {}) {
  const { src: md, math } = extractMath(text || '');
  const frag = clean(marked.parse(md), PURIFY_DOC);
  insertMath(frag, math);
  frag.querySelectorAll('pre').forEach((pre, i) => pre.replaceWith(codeCard(pre, i, true)));
  decorateTables(frag, { name });
  frag.querySelectorAll('blockquote').forEach((q) => q.classList.add('ag-v2-md-quote'));
  frag.querySelectorAll('input').forEach((i) => {
    if (i.getAttribute('type') !== 'checkbox') return i.remove();
    i.setAttribute('disabled', '');
    i.closest('li')?.classList.add('pr-md-task');
  });
  const seen = new Map();
  frag.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => {
    const base = slug(h.textContent || '');
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    h.dataset.anchor = n ? `${base}-${n}` : base;
  });
  frag.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href');
    if (/^(?:https?:|mailto:)/i.test(href)) {
      a.setAttribute('rel', 'noopener noreferrer');
      a.setAttribute('target', '_blank');
      a.dataset.external = '1';
      return;
    }
    // In-document anchors and links to other files are handled by the workbench.
    a.removeAttribute('href');
    a.dataset.mdHref = href;
    a.setAttribute('role', 'link');
    a.setAttribute('tabindex', '0');
    a.title = href;
  });
  // An image that cannot be read becomes a quiet label naming it.
  const missing = (img, src) => {
    const span = document.createElement('span');
    span.className = 'pr-md-imgmiss';
    span.title = t('wb.mdImageMissing', { p: src });
    span.innerHTML = `${icon('image', 12).s}<span></span>`;
    span.lastChild.textContent = img.getAttribute('alt') || src;
    img.replaceWith(span);
  };
  const pending = [];
  frag.querySelectorAll('img').forEach((img) => {
    img.setAttribute('loading', 'lazy');
    const src = img.getAttribute('src') || '';
    if (!isRelative(src)) return;
    img.removeAttribute('src');
    img.dataset.mdSrc = src;
    const got = image ? image(src) : null;
    if (typeof got === 'string') img.setAttribute('src', got);
    else if (got && typeof got.then === 'function') pending.push([src, got]);
    else missing(img, src);
  });
  morphNodes(el, frag);
  mountCode(el);
  for (const [src, p] of pending) {
    p.then((url) => {
      el.querySelectorAll('img[data-md-src]').forEach((img) => {
        if (img.dataset.mdSrc !== src) return;
        if (url) img.setAttribute('src', url);
        else missing(img, src);
      });
    });
  }
}

/** Plain text with newlines preserved, safe. */
export function renderPlain(el, text) {
  el.textContent = text || '';
}
