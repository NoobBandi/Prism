// Document viewers for the workbench (read-only): PDF through pdf.js (loaded
// on first use), Word / spreadsheets / slide decks through the bridge's
// `file_preview` (converted in Rust, see crates/bridge/src/preview.rs), CSV /
// TSV parsed here from the text `file_read` already returned.
//
// mountDocument(el, tb) fills `el` and returns { destroy() }.

import { transport } from './transport.js';
import { html, raw, setHtml } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import DOMPurify from '../vendor/dompurify/purify.es.mjs';

const nf = (n) => Number(n || 0).toLocaleString();

function noteHtml(text, bad = false) {
  return html`<div class="pr-wb-note${bad ? ' is-bad' : ''}">${icon(bad ? 'x-circle' : 'file', 16)}<span>${text}</span></div>`;
}

function errText(e) {
  const code = String(e?.message || e || '').replace(/^Error:\s*/, '');
  const k = `doc.err.${code}`;
  return t(k) !== k ? t(k) : t('doc.err.generic', { e: code });
}

export async function mountDocument(el, tb) {
  const info = tb.info || {};
  const kind = info.doc;
  setHtml(el, html`<div class="pr-wb-note"><span class="pr-spin is-sm"></span><span>${t('wb.loading')}</span></div>`);
  const ctl = { destroyed: false, cleanup: [], destroy() { this.destroyed = true; for (const f of this.cleanup) try { f(); } catch {} } };
  try {
    if (kind === 'csv') {
      if (info.text == null) throw new Error('too_large');
      const sep = /\.tsv$/i.test(info.name || '') ? '\t' : sniffSep(info.text);
      const { rows, more } = parseCsv(info.text, sep, MAX_ROWS);
      mountSheet(el, ctl, [{ name: info.name, rows, n_rows: rows.length + more, n_cols: rows[0]?.length || 0, truncated: more > 0 }]);
      return ctl;
    }
    const p = await transport.call('file_preview', { path: tb.path });
    if (ctl.destroyed) return ctl;
    if (p.kind === 'pdf') await mountPdf(el, ctl, p);
    else if (p.kind === 'docx') mountDocx(el, p);
    else if (p.kind === 'sheet') mountSheet(el, ctl, p.sheets || [], p);
    else if (p.kind === 'slides') mountSlides(el, p);
    else setHtml(el, noteHtml(t('wb.docSoon')));
  } catch (e) {
    if (!ctl.destroyed) setHtml(el, noteHtml(errText(e), true));
  }
  return ctl;
}

// ── CSV ─────────────────────────────────────────────────────────────────────

const MAX_ROWS = 2000;
const MAX_COLS = 100;

function sniffSep(text) {
  const line = text.slice(0, 4096).split(/\r?\n/, 1)[0] || '';
  const count = (c) => line.split(c).length - 1;
  return count(';') > count(',') && count(';') > count('\t') ? ';' : count('\t') > count(',') ? '\t' : ',';
}

/** RFC 4180 with quotes; stops after `limit` rows and counts the rest. */
function parseCsv(text, sep, limit) {
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  let more = 0;
  const end = () => {
    row.push(cell);
    cell = '';
    if (rows.length < limit) rows.push(row.slice(0, MAX_COLS));
    else more++;
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += c;
    } else if (c === '"' && cell === '') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      end();
    } else cell += c;
  }
  if (cell !== '' || row.length) end();
  while (rows.length && rows.at(-1).every((s) => s === '')) rows.pop();
  const w = Math.max(0, ...rows.map((r) => r.length));
  for (const r of rows) while (r.length < w) r.push('');
  return { rows, more };
}

// ── Spreadsheet grid (virtualised rows) ─────────────────────────────────────

const ROW_H = 26;

function colName(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function textWidth(s) {
  let w = 0;
  for (const ch of String(s).slice(0, 80)) w += ch.charCodeAt(0) > 0x2e80 ? 2 : 1;
  return w;
}

const isNum = (s) => /^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?%?$/.test(s) && /\d/.test(s);

function mountSheet(el, ctl, sheets, meta = {}) {
  let cur = 0;
  let sel = null; // [row, col]
  setHtml(el, html`<div class="pr-sheet">
    <div class="pr-sheet-bar"><span class="pr-sheet-ref"></span><span class="pr-sheet-val"></span></div>
    <div class="pr-sheet-scroll" tabindex="0"><div class="pr-sheet-canvas"></div></div>
    <div class="pr-sheet-foot"><div class="pr-sheet-tabs" role="tablist"></div><span class="pr-sheet-info"></span></div>
  </div>`);
  const scroll = el.querySelector('.pr-sheet-scroll');
  const canvas = el.querySelector('.pr-sheet-canvas');
  let widths = [];
  let range = [-1, -1];

  function tabsHtml() {
    if (sheets.length < 2 && !meta.truncated) return '';
    return html`${sheets.map((s, i) => html`<button type="button" class="pr-sheet-tab" role="tab" data-sheet="${i}" aria-selected="${i === cur}">${s.name}</button>`)}${meta.truncated ? html`<span class="pr-sheet-more">${t('doc.moreSheets', { n: nf(meta.n_sheets - sheets.length) })}</span>` : ''}`;
  }

  function show(i) {
    cur = i;
    sel = null;
    const s = sheets[i] || { rows: [] };
    const rows = s.rows || [];
    const nCols = Math.max(0, ...rows.map((r) => r.length));
    widths = Array.from({ length: nCols }, (_, c) => {
      let w = 3;
      for (let r = 0; r < Math.min(rows.length, 300); r++) w = Math.max(w, textWidth(rows[r][c] ?? ''));
      return Math.round(Math.min(Math.max(w * 7.4 + 18, 64), 320));
    });
    const rowHeadW = Math.max(40, String(rows.length).length * 8 + 20);
    canvas.style.setProperty('--cols', `${rowHeadW}px ${widths.map((w) => `${w}px`).join(' ')}`);
    canvas.style.width = `${rowHeadW + widths.reduce((a, b) => a + b, 0)}px`;
    setHtml(canvas, html`<div class="pr-sheet-row is-head"><div class="pr-sheet-corner"></div>${widths.map((_, c) => html`<div class="pr-sheet-ch">${colName(c)}</div>`)}</div>
      <div class="pr-sheet-body" style="height:${rows.length * ROW_H}px"><div class="pr-sheet-slice"></div></div>`);
    setHtml(el.querySelector('.pr-sheet-tabs'), tabsHtml());
    const info = s.truncated ? t('doc.sheetCut', { shown: nf(rows.length), rows: nf(s.n_rows), cols: nf(s.n_cols) }) : t('doc.sheetSize', { rows: nf(s.n_rows ?? rows.length), cols: nf(s.n_cols ?? nCols) });
    el.querySelector('.pr-sheet-info').textContent = rows.length ? info : t('doc.sheetEmpty');
    range = [-1, -1];
    scroll.scrollTop = 0;
    scroll.scrollLeft = 0;
    paint();
    bar();
  }

  function paint() {
    const rows = sheets[cur]?.rows || [];
    const top = Math.max(0, scroll.scrollTop - ROW_H);
    const a = Math.max(0, Math.floor(top / ROW_H) - 8);
    const b = Math.min(rows.length, a + Math.ceil(scroll.clientHeight / ROW_H) + 16);
    if (a === range[0] && b === range[1]) return;
    range = [a, b];
    const slice = canvas.querySelector('.pr-sheet-slice');
    if (!slice) return;
    slice.style.transform = `translateY(${a * ROW_H}px)`;
    const out = [];
    for (let r = a; r < b; r++) {
      const row = rows[r];
      out.push(html`<div class="pr-sheet-row" data-r="${r}"><div class="pr-sheet-rh">${r + 1}</div>${widths.map((_, c) => {
        const v = row[c] ?? '';
        const on = sel && sel[0] === r && sel[1] === c;
        return html`<div class="pr-sheet-c${isNum(v) ? ' is-num' : ''}${on ? ' is-sel' : ''}" data-c="${c}">${v}</div>`;
      })}</div>`);
    }
    setHtml(slice, html`${out}`);
  }

  function bar() {
    const rows = sheets[cur]?.rows || [];
    el.querySelector('.pr-sheet-ref').textContent = sel ? `${colName(sel[1])}${sel[0] + 1}` : '';
    el.querySelector('.pr-sheet-val').textContent = sel ? rows[sel[0]]?.[sel[1]] ?? '' : '';
  }

  let raf = 0;
  const onScroll = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; paint(); });
  };
  scroll.addEventListener('scroll', onScroll, { passive: true });
  const ro = new ResizeObserver(() => { range = [-1, -1]; paint(); });
  ro.observe(scroll);
  ctl.cleanup.push(() => ro.disconnect());
  el.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-sheet]');
    if (tab) return show(+tab.dataset.sheet);
    const c = e.target.closest('.pr-sheet-c');
    if (!c) return;
    sel = [+c.parentElement.dataset.r, +c.dataset.c];
    for (const x of canvas.querySelectorAll('.is-sel')) x.classList.remove('is-sel');
    c.classList.add('is-sel');
    bar();
  });
  scroll.addEventListener('keydown', (e) => {
    if (!sel) return;
    const rows = sheets[cur]?.rows || [];
    const d = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
      navigator.clipboard?.writeText(rows[sel[0]]?.[sel[1]] ?? '').catch(() => {});
      return;
    }
    if (!d) return;
    e.preventDefault();
    sel = [Math.min(Math.max(sel[0] + d[0], 0), rows.length - 1), Math.min(Math.max(sel[1] + d[1], 0), widths.length - 1)];
    const y = sel[0] * ROW_H;
    if (y < scroll.scrollTop) scroll.scrollTop = y;
    else if (y + ROW_H * 2 > scroll.scrollTop + scroll.clientHeight) scroll.scrollTop = y + ROW_H * 2 - scroll.clientHeight;
    range = [-1, -1];
    paint();
    bar();
  });
  show(0);
}

// ── Word ────────────────────────────────────────────────────────────────────

function mountDocx(el, p) {
  const clean = DOMPurify.sanitize(p.html || '', {
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'svg', 'math'],
    FORBID_ATTR: ['style', 'id', 'srcset'],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|data:image\/(?:png|jpeg|gif|webp|bmp);base64,)/i,
  });
  setHtml(el, html`<div class="pr-doc-scroll"><article class="pr-doc-page pr-docx">${raw(clean || `<p class="pr-doc-empty">${t('doc.empty')}</p>`)}</article>
    ${p.truncated ? html`<div class="pr-doc-cut">${t('doc.docCut')}</div>` : ''}</div>`);
}

// ── Slides ──────────────────────────────────────────────────────────────────

const EMU_PT = 12700;
const PH_SIZE = { title: 36, ctrTitle: 44, subTitle: 24, body: 18 };
const okImg = (s) => typeof s === 'string' && /^data:image\/(png|jpeg|gif|webp|bmp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(s);

function mountSlides(el, p) {
  const W = p.width || 12192000;
  const H = p.height || 6858000;
  const wPt = W / EMU_PT;
  const pct = (v, of) => `${((v / of) * 100).toFixed(3)}%`;
  const box = (s) => (s.x == null ? '' : `left:${pct(s.x, W)};top:${pct(s.y, H)};width:${pct(s.w, W)};height:${pct(s.h, H)}`);
  const para = (q, ph) => {
    const size = q.size || PH_SIZE[ph] || 18;
    const st = `--fs:${(size / wPt).toFixed(5)};${q.align && q.align !== 'l' ? `text-align:${{ ctr: 'center', r: 'right', just: 'justify', dist: 'justify' }[q.align] || 'left'};` : ''}${q.level ? `padding-left:${q.level * 1.4}em;` : ''}`;
    return html`<p class="${q.bullet ? 'is-bullet' : ''}${q.bold ? ' is-bold' : ''}" style="${st}">${q.text || raw('&nbsp;')}</p>`;
  };
  const shape = (s) => {
    const flow = s.x == null ? ' is-flow' : '';
    if (s.type === 'image') return okImg(s.src) ? html`<img class="pr-sh${flow}" style="${box(s)}" src="${s.src}" alt="" draggable="false" />` : '';
    if (s.type === 'table') {
      return html`<div class="pr-sh pr-sh-table${flow}" style="${box(s)};--fs:${(12 / wPt).toFixed(5)}"><table>${(s.rows || []).map((r) => html`<tr>${r.map((c) => html`<td>${c}</td>`)}</tr>`)}</table></div>`;
    }
    const center = s.ph === 'title' || s.ph === 'ctrTitle' || s.ph === 'subTitle';
    return html`<div class="pr-sh pr-sh-text${flow}${center ? ' is-mid' : ''}" style="${box(s)}">${(s.paras || []).map((q) => para(q, s.ph))}</div>`;
  };
  const slides = p.slides || [];
  setHtml(el, html`<div class="pr-doc-scroll pr-slides">
    ${slides.length ? slides.map((sl) => {
      const placed = (sl.shapes || []).filter((s) => s.x != null);
      const flow = (sl.shapes || []).filter((s) => s.x == null);
      return html`<figure class="pr-slide">
        <div class="pr-slide-box" style="aspect-ratio:${W} / ${H}">${placed.map(shape)}${flow.length ? html`<div class="pr-slide-flow">${flow.map(shape)}</div>` : ''}</div>
        <figcaption><span class="pr-slide-n">${sl.n}</span>${sl.notes ? html`<details class="pr-slide-notes"><summary>${t('doc.notes')}</summary><div>${sl.notes}</div></details>` : ''}</figcaption>
      </figure>`;
    }) : html`<p class="pr-doc-empty">${t('doc.empty')}</p>`}
  </div>`);
}

// ── PDF (pdf.js) ────────────────────────────────────────────────────────────

let pdfMod = null;
const PDF_BASE = new URL('../vendor/pdfjs/', import.meta.url).href;
async function loadPdf() {
  if (!pdfMod) {
    pdfMod = import('../vendor/pdfjs/pdf.min.mjs').then((m) => {
      m.GlobalWorkerOptions.workerSrc = `${PDF_BASE}pdf.worker.min.mjs`;
      return m;
    });
  }
  return pdfMod;
}

function b64bytes(b64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(b64);
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

async function mountPdf(el, ctl, p) {
  const pdfjs = await loadPdf();
  const task = pdfjs.getDocument({
    data: b64bytes(p.data),
    cMapUrl: `${PDF_BASE}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDF_BASE}standard_fonts/`,
    wasmUrl: `${PDF_BASE}wasm/`,
    isEvalSupported: false,
    enableXfa: false,
  });
  ctl.cleanup.push(() => task.destroy());
  let doc;
  try {
    doc = await task.promise;
  } catch (e) {
    if (e?.name !== 'PasswordException') console.warn('[docview] pdf.js:', e);
    throw new Error(e?.name === 'PasswordException' ? 'pdf_password' : 'bad_file');
  }
  if (ctl.destroyed) return;
  const n = doc.numPages;
  const first = await doc.getPage(1);
  const base = first.getViewport({ scale: 1 });
  let zoom = 'fit'; // or a number from ZOOMS
  setHtml(el, html`<div class="pr-pdf">
    <div class="pr-doc-bar">
      <button type="button" class="pr-wb-tool" data-pdf="prev" data-tip="${t('doc.prevPage')}">${icon('chevron-up', 14)}</button>
      <button type="button" class="pr-wb-tool" data-pdf="next" data-tip="${t('doc.nextPage')}">${icon('chevron-down', 14)}</button>
      <span class="pr-doc-page-n"><span class="pr-pdf-cur">1</span> / ${n}</span>
      <span class="pr-wb-grow"></span>
      <button type="button" class="pr-wb-tool" data-pdf="out" data-tip="${t('doc.zoomOut')}">−</button>
      <button type="button" class="pr-doc-zoom" data-pdf="fit" data-tip="${t('doc.fitWidth')}"></button>
      <button type="button" class="pr-wb-tool" data-pdf="in" data-tip="${t('doc.zoomIn')}">+</button>
    </div>
    <div class="pr-doc-scroll pr-pdf-scroll" tabindex="0">${Array.from({ length: n }, (_, i) => html`<div class="pr-pdf-page" data-page="${i + 1}" style="aspect-ratio:${base.width} / ${base.height}"></div>`)}</div>
  </div>`);
  const scroll = el.querySelector('.pr-pdf-scroll');
  const pages = [...scroll.querySelectorAll('.pr-pdf-page')];
  const rendered = new Map(); // page no -> { scale, task }
  const sizes = new Map([[1, base]]);

  const fitScale = () => Math.max(0.2, (scroll.clientWidth - 40) / base.width);
  const scale = () => (zoom === 'fit' ? fitScale() : zoom);
  const zoomLabel = () => { el.querySelector('.pr-doc-zoom').textContent = `${Math.round(scale() * 100)}%`; };

  function layout() {
    const s = scale();
    for (const pg of pages) {
      const v = sizes.get(+pg.dataset.page) || base;
      pg.style.width = `${Math.round(v.width * s)}px`;
    }
    zoomLabel();
  }

  async function draw(pg) {
    const no = +pg.dataset.page;
    const s = scale();
    const have = rendered.get(no);
    if (have && have.scale === s) return;
    have?.task?.cancel();
    const entry = { scale: s, task: null };
    rendered.set(no, entry);
    const page = no === 1 ? first : await doc.getPage(no);
    if (ctl.destroyed || rendered.get(no) !== entry) return;
    const v1 = page.getViewport({ scale: 1 });
    if (!sizes.has(no)) {
      sizes.set(no, v1);
      pg.style.aspectRatio = `${v1.width} / ${v1.height}`;
      pg.style.width = `${Math.round(v1.width * s)}px`;
    }
    const vp = page.getViewport({ scale: s });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = Math.min(dpr, Math.sqrt(16e6 / (vp.width * vp.height)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * px);
    canvas.height = Math.floor(vp.height * px);
    const text = document.createElement('div');
    text.className = 'textLayer';
    entry.task = page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: vp, transform: px !== 1 ? [px, 0, 0, px, 0, 0] : null });
    try {
      await entry.task.promise;
    } catch {
      return;
    }
    if (ctl.destroyed || rendered.get(no) !== entry) return;
    pg.style.setProperty('--scale-factor', s);
    pg.style.setProperty('--total-scale-factor', s);
    pg.replaceChildren(canvas, text);
    try {
      const tl = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport: vp });
      await tl.render();
    } catch {}
  }

  function drop(pg) {
    const no = +pg.dataset.page;
    rendered.get(no)?.task?.cancel();
    rendered.delete(no);
    pg.replaceChildren();
  }

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) draw(e.target);
      else drop(e.target);
    }
  }, { root: scroll, rootMargin: '1200px 0px' });
  for (const pg of pages) io.observe(pg);
  ctl.cleanup.push(() => io.disconnect());

  function redrawVisible() {
    layout();
    const r = scroll.getBoundingClientRect();
    for (const pg of pages) {
      const b = pg.getBoundingClientRect();
      if (b.bottom > r.top - 1200 && b.top < r.bottom + 1200) draw(pg);
      else if (rendered.has(+pg.dataset.page)) drop(pg);
    }
  }

  function curPage() {
    const mid = scroll.getBoundingClientRect().top + scroll.clientHeight / 3;
    let best = 1;
    for (const pg of pages) {
      if (pg.getBoundingClientRect().top <= mid) best = +pg.dataset.page;
      else break;
    }
    return best;
  }
  const goto = (no) => pages[Math.min(Math.max(no, 1), n) - 1]?.scrollIntoView({ block: 'start' });

  /** Keep the page in view while the zoom changes. */
  function setZoom(z) {
    const no = curPage();
    const pg = pages[no - 1];
    const off = pg ? (scroll.scrollTop - pg.offsetTop) / Math.max(1, pg.offsetHeight) : 0;
    zoom = z;
    layout();
    if (pg) scroll.scrollTop = pg.offsetTop + off * pg.offsetHeight;
    redrawVisible();
  }

  el.querySelector('.pr-doc-bar').addEventListener('click', (e) => {
    const a = e.target.closest('[data-pdf]')?.dataset.pdf;
    if (!a) return;
    const s = scale();
    if (a === 'prev') goto(curPage() - 1);
    else if (a === 'next') goto(curPage() + 1);
    else if (a === 'fit') setZoom('fit');
    else if (a === 'in') setZoom(ZOOMS.find((z) => z > s + 0.01) ?? ZOOMS.at(-1));
    else if (a === 'out') setZoom([...ZOOMS].reverse().find((z) => z < s - 0.01) ?? ZOOMS[0]);
  });
  let raf = 0;
  scroll.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; el.querySelector('.pr-pdf-cur').textContent = curPage(); });
  }, { passive: true });
  scroll.addEventListener('keydown', (e) => {
    if (e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) { /* native scroll */ }
    if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); el.querySelector('[data-pdf="in"]').click(); }
    if ((e.metaKey || e.ctrlKey) && e.key === '-') { e.preventDefault(); el.querySelector('[data-pdf="out"]').click(); }
    if ((e.metaKey || e.ctrlKey) && e.key === '0') { e.preventDefault(); setZoom('fit'); }
  });
  let lastW = 0;
  let rt = 0;
  const ro = new ResizeObserver(() => {
    const w = scroll.clientWidth;
    if (!w || w === lastW) return;
    lastW = w;
    if (zoom !== 'fit') return;
    layout();
    clearTimeout(rt);
    rt = setTimeout(redrawVisible, 160);
  });
  ro.observe(scroll);
  ctl.cleanup.push(() => { ro.disconnect(); clearTimeout(rt); doc.destroy(); });
  layout();
}
