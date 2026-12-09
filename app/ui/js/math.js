// Math in chat messages (KaTeX). Formulas are cut out of the markdown before
// marked sees it (so `_` and `*` inside them are not taken as emphasis),
// replaced by placeholders, and rendered after DOMPurify: KaTeX builds its own
// markup from the TeX source (trust off, so no links, classes or styles come
// from the model), and that markup needs the inline styles DOMPurify removes.
//
// Delimiters, as models write them: $$…$$ and \[…\] (display), $…$ and \(…\)
// (inline). A single $ only opens math when a non-space follows, and only
// closes it when a non-space precedes and no digit follows — so "$5 and $10"
// stays text. \$ is a literal dollar. Code spans and fenced code are left alone.

import katex from '../vendor/katex/katex.mjs';

const OPEN = '';
const CLOSE = '';
const TOKEN = /(\d+)/g;

/**
 * Cut math out of markdown source.
 * @returns {{ src: string, math: { tex: string, display: boolean }[] }}
 */
export function extractMath(src) {
  const math = [];
  if (!/[$\\]/.test(src)) return { src, math };
  let out = '';
  let i = 0;
  const n = src.length;
  const put = (tex, display) => {
    math.push({ tex, display });
    return `${OPEN}${math.length - 1}${CLOSE}`;
  };
  let lineStart = true;
  while (i < n) {
    const c = src[i];
    // Fenced code: copy through to the closing fence (or the end).
    if (lineStart) {
      const m = /^( {0,3})(`{3,}|~{3,})[^\n]*/.exec(src.slice(i, i + 400));
      if (m) {
        const fence = m[2];
        const re = new RegExp(`\\n {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*(?=\\n|$)`, 'g');
        re.lastIndex = i + m[0].length;
        const end = re.exec(src);
        const stop = end ? end.index + end[0].length : n;
        out += src.slice(i, stop);
        i = stop;
        lineStart = false;
        continue;
      }
    }
    if (c === '\n') {
      out += c;
      i++;
      lineStart = true;
      continue;
    }
    lineStart = false;
    // Inline code: copy the span (same number of backticks closes it).
    if (c === '`') {
      let k = i;
      while (src[k] === '`') k++;
      const ticks = src.slice(i, k);
      const end = src.indexOf(ticks, k);
      if (end > -1 && src[end + ticks.length] !== '`') {
        out += src.slice(i, end + ticks.length);
        i = end + ticks.length;
      } else {
        out += ticks;
        i = k;
      }
      continue;
    }
    if (c === '\\') {
      const d = src[i + 1];
      if (d === '[' || d === '(') {
        const close = d === '[' ? '\\]' : '\\)';
        const end = src.indexOf(close, i + 2);
        const tex = end > -1 ? src.slice(i + 2, end) : '';
        if (end > -1 && tex.trim() && (d === '[' || !tex.includes('\n\n'))) {
          out += put(tex.trim(), d === '[');
          i = end + 2;
          continue;
        }
      }
      // Keep escapes (\$, \\, …) for marked.
      if (d === undefined || d === '\n') {
        out += c;
        i++;
      } else {
        out += c + d;
        i += 2;
      }
      continue;
    }
    if (c === '$') {
      if (src[i + 1] === '$') {
        const end = src.indexOf('$$', i + 2);
        const tex = end > -1 ? src.slice(i + 2, end) : '';
        if (end > -1 && tex.trim()) {
          out += put(tex.trim(), true);
          i = end + 2;
          continue;
        }
        out += '$$';
        i += 2;
        continue;
      }
      const end = inlineEnd(src, i);
      if (end > -1) {
        out += put(src.slice(i + 1, end), false);
        i = end + 1;
        continue;
      }
    }
    out += c;
    i++;
  }
  return { src: out, math };
}

// Index of the $ closing an inline formula opened at `i`, or -1.
function inlineEnd(src, i) {
  const first = src[i + 1];
  if (!first || /\s|\$/.test(first)) return -1;
  for (let k = i + 1; k < src.length; k++) {
    const ch = src[k];
    if (ch === '\\') {
      k++;
      continue;
    }
    if (ch === '\n' && src[k + 1] === '\n') return -1; // not across paragraphs
    if (ch === '$') {
      if (/\s/.test(src[k - 1]) || /\d/.test(src[k + 1] || '')) return -1;
      return k;
    }
  }
  return -1;
}

// Rendered HTML per formula: streaming re-renders the message on every chunk.
const cache = new Map();
function toHtml(tex, display) {
  const key = `${display ? 'D' : 'I'}${tex}`;
  let h = cache.get(key);
  if (h === undefined) {
    try {
      h = katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: 'ignore', trust: false, output: 'htmlAndMathml', maxExpand: 500, maxSize: 20 });
    } catch {
      h = null; // KaTeX itself failed (not a TeX error): show the source
    }
    if (cache.size > 400) cache.delete(cache.keys().next().value);
    cache.set(key, h);
  }
  return h;
}

function mathNode(m) {
  const el = document.createElement(m.display ? 'div' : 'span');
  el.className = m.display ? 'pr-math pr-math-block' : 'pr-math';
  el.dataset.tex = m.tex;
  const h = toHtml(m.tex, m.display);
  // KaTeX's own output (it escapes the TeX it was given; trust is off).
  if (h) el.innerHTML = h;
  else el.textContent = m.display ? `$$${m.tex}$$` : `$${m.tex}$`;
  return el;
}

/** Put the formulas back into the sanitized fragment. */
export function insertMath(frag, math) {
  if (!math.length) return;
  const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT);
  const hits = [];
  for (let t = walker.nextNode(); t; t = walker.nextNode()) if (t.nodeValue.includes(OPEN)) hits.push(t);
  for (const t of hits) {
    const inCode = !!t.parentElement?.closest('pre, code');
    const parts = t.nodeValue.split(TOKEN);
    const nodes = [];
    parts.forEach((p, k) => {
      if (k % 2 === 0) {
        if (p) nodes.push(document.createTextNode(p));
        return;
      }
      const m = math[Number(p)];
      if (!m) return;
      // Inside code (a placeholder that marked moved there): the source again.
      if (inCode) nodes.push(document.createTextNode(m.display ? `$$${m.tex}$$` : `$${m.tex}$`));
      else nodes.push(mathNode(m));
    });
    t.replaceWith(...nodes);
  }
  // A display formula stands on its own between paragraphs: the paragraph
  // around it is split (text before, the formula, text after).
  for (const block of frag.querySelectorAll('p > .pr-math-block')) {
    const p = block.parentElement;
    const after = document.createElement('p');
    while (block.nextSibling) after.appendChild(block.nextSibling);
    p.after(block);
    if (hasContent(after)) block.after(after);
    if (!hasContent(p)) p.remove();
  }
}

function hasContent(el) {
  for (const n of el.childNodes) {
    if (n.nodeType === 1 && n.nodeName !== 'BR') return true;
    if (n.nodeType === 3 && n.nodeValue.trim()) return true;
  }
  return false;
}
