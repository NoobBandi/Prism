import { morphNodes, esc } from './util.js';
import { highlightLines, langName, normLang } from './highlight.js';
// Markdown -> sanitized DOM. Model output is parsed with marked, sanitized with
// DOMPurify (no raw model HTML ever reaches the page), then decorated with
// Prism's code-card / table / quote classes.

import { Marked } from '../vendor/marked/marked.esm.js';
import DOMPurify from '../vendor/dompurify/purify.es.mjs';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { extractMath, insertMath } from './math.js';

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

function codeCard(pre) {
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
  return card;
}

/** Render markdown into `el` (replacing its content). */
export function renderMarkdown(el, text, { streaming = false } = {}) {
  let src = text || '';
  // Close an unterminated code fence while streaming so the tail renders as code.
  if (streaming && (src.match(/^```/gm) || []).length % 2 === 1) src += '\n```';
  const { src: md, math } = extractMath(src);
  const htmlStr = marked.parse(md);
  const frag = DOMPurify.sanitize(htmlStr, PURIFY);
  insertMath(frag, math);
  frag.querySelectorAll('pre').forEach((pre) => pre.replaceWith(codeCard(pre)));
  frag.querySelectorAll('table').forEach((tb) => {
    tb.classList.add('ag-v2-md-table');
    const wrap = document.createElement('div');
    wrap.className = 'pr-table-wrap';
    tb.replaceWith(wrap);
    wrap.appendChild(tb);
  });
  frag.querySelectorAll('blockquote').forEach((q) => q.classList.add('ag-v2-md-quote'));
  frag.querySelectorAll('a[href]').forEach((a) => {
    a.setAttribute('rel', 'noopener noreferrer');
    a.setAttribute('target', '_blank');
    a.dataset.external = '1';
  });
  if (streaming) {
    const tail = splitTail(frag, 4);
    const caret = document.createElement('span');
    caret.className = 'ag-v2-stream-caret';
    if (tail) tail.after(caret);
    else (lastTextContainer(frag) || frag).appendChild(caret);
  }
  // Patch in place: earlier paragraphs keep their nodes, so streaming does not
  // flash, text selection survives, and code-card hover state is kept.
  morphNodes(el, frag);
}

/** Wrap the last few characters of the final text run in a blur-to-focus span. */
function splitTail(frag, n) {
  const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT, {
    acceptNode: (t) => (t.nodeValue.trim() && !t.parentElement?.closest('pre, code, table, .pr-math') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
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

/** Plain text with newlines preserved, safe. */
export function renderPlain(el, text) {
  el.textContent = text || '';
}
