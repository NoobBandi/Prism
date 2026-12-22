// Tables in rendered Markdown (answers, group rooms, Markdown files).
//
// - Numeric columns: a column whose cells are all numbers (placeholders such
//   as "—" aside) is right-aligned, header included, with tabular figures. An
//   alignment the Markdown asks for (`:---:`) is kept.
// - Copy: a small control at the table's top-right (on hover or focus). One
//   click puts the table on the clipboard twice: TSV as plain text (pastes
//   into Excel, Google Sheets and Numbers as cells) and a plain HTML <table>
//   (Docs, Notion, Word and Mail paste a real table). Its menu copies the
//   table as Markdown or CSV, or saves a CSV file.
//
// - Selecting: across cells, whole cells are selected and painted.
//
// Cells are copied as text: no Markdown syntax, a formula as its TeX source.

import { icon } from './icons.js';
import { t } from './i18n.js';
import { esc } from './util.js';
import { emit } from './state.js';
import { openMenuAt, writeClipboard } from './contextmenu.js';
import { saveText, fileName, convTitle } from './save.js';

// A number, maybe signed, with a currency before it or a unit after it:
// "1,024", "-3.5", "+12%", "$0.03", "NT$1,200", "45 tok/s", "3.2×", "12 ms", "8 秒".
const NUM = /^[+\-−±~≈]?\s*(?:[A-Z]{0,3}[$€£¥₩₹])?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:%|‰|×|x|[kKMGTB]|[a-zA-Zµμ]{1,4}(?:\/[a-zA-Z]{1,4})?|\p{Script=Han}{1,2})?$/u;
// Cells that say "nothing here" and don't decide a column's kind.
const BLANK = /^(?:|[-–—−·.…?]|n\/?a|N\/?A|null|none|無|-+)$/;

/** A cell's text, as copied: no markup, a formula as `$tex$`, line breaks kept. */
export function cellText(cell) {
  const c = cell.cloneNode(true);
  c.querySelectorAll('.pr-math[data-tex]').forEach((m) => m.replaceWith(m.classList.contains('pr-math-block') ? `$$${m.dataset.tex}$$` : `$${m.dataset.tex}$`));
  c.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  return c.textContent
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .trim();
}

const alignOf = (cell) => {
  const a = (cell?.getAttribute('align') || '').toLowerCase();
  return a === 'left' || a === 'right' || a === 'center' ? a : '';
};

/** Right-align numeric columns (header and body) and give them tabular figures. */
function markNumeric(table) {
  const head = table.tHead?.rows[0];
  const body = [...table.tBodies].flatMap((tb) => [...tb.rows]);
  if (!head || !body.length) return;
  [...head.cells].forEach((th, i) => {
    // The Markdown asked for left or centred: as asked.
    if (alignOf(th) === 'left' || alignOf(th) === 'center') return;
    let nums = 0;
    for (const tr of body) {
      // Plain text is enough here (a formula's text is never a number), and cheap while streaming.
      const v = (tr.cells[i]?.textContent || '').replace(/\s+/g, ' ').trim();
      if (BLANK.test(v)) continue;
      if (!NUM.test(v)) return;
      nums++;
    }
    if (!nums) return;
    th.classList.add('is-num');
    for (const tr of body) tr.cells[i]?.classList.add('is-num');
  });
}

function toolsHtml() {
  // Icons only (no text nodes): the streaming caret looks for the last words.
  return `<div class="pr-table-tools" role="group" aria-label="${esc(t('tbl.label'))}">
    <button type="button" class="pr-table-btn pr-table-copy" data-table="copy" data-tip="${esc(t('tbl.copy'))}" data-tip-desc="${esc(t('tbl.copyTip'))}" data-tip-keep aria-label="${esc(t('tbl.copy'))}">${icon('copy', 13).s}${icon('check', 13, 'pr-ok').s}</button>
    <button type="button" class="pr-table-btn pr-table-more" data-table="menu" aria-haspopup="menu" aria-expanded="false" data-tip="${esc(t('tbl.more'))}" aria-label="${esc(t('tbl.more'))}">${icon('chevron-down', 12).s}</button>
  </div>`;
}

/**
 * Decorate the tables of a rendered fragment: Prism's table class, numeric
 * columns, a scroll wrapper and (`tools`) the copy control. `name` names a
 * saved CSV (else the conversation's title does).
 */
export function decorateTables(frag, { tools = true, name = '' } = {}) {
  frag.querySelectorAll('table').forEach((tb) => {
    tb.classList.add('ag-v2-md-table');
    markNumeric(tb);
    const box = document.createElement('div');
    box.className = 'pr-table';
    if (name) box.dataset.name = name;
    const wrap = document.createElement('div');
    wrap.className = 'pr-table-wrap';
    tb.replaceWith(box);
    if (tools) box.insertAdjacentHTML('afterbegin', toolsHtml());
    box.appendChild(wrap);
    wrap.appendChild(tb);
  });
}

// ── Formats ─────────────────────────────────────────────────────────────────

/** The table as {head, rows, align}: cell texts, and each column's alignment. */
export function tableData(table) {
  const all = [...table.rows];
  const headRow = table.tHead?.rows[0] || all[0];
  if (!headRow) return { head: [], rows: [], align: [] };
  const head = [...headRow.cells].map(cellText);
  const rows = all.filter((r) => r !== headRow).map((r) => head.map((_, i) => (r.cells[i] ? cellText(r.cells[i]) : '')));
  const align = [...headRow.cells].map((c) => alignOf(c) || (c.classList.contains('is-num') ? 'right' : ''));
  return { head, rows, align };
}

/** Tab-separated, one row a line: tabs and line breaks in a cell become spaces. */
export function toTsv({ head, rows }) {
  const cell = (s) => s.replace(/[\t\r\n]+/g, ' ');
  return [head, ...rows].map((r) => r.map(cell).join('\t')).join('\n');
}

/** RFC 4180: comma-separated, CRLF between records, a field with a comma, quote or line break quoted ("" for "). */
export function toCsv({ head, rows }) {
  const cell = (s) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
}

/** A GFM table: pipes escaped, a line break as <br>, the columns' alignment kept. */
export function toMarkdown({ head, rows, align }) {
  const cell = (s) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const line = (r) => `| ${r.map(cell).join(' | ')} |`;
  const rule = head.map((_, i) => ({ right: '---:', center: ':---:', left: ':---' })[align[i]] || '---');
  return [line(head), `| ${rule.join(' | ')} |`, ...rows.map(line)].join('\n');
}

/** A plain HTML table (header cells as <th>, right-aligned columns kept). */
export function toHtml({ head, rows, align }) {
  const cell = (tag, s, i) => `<${tag}${align[i] === 'right' || align[i] === 'center' ? ` style="text-align:${align[i]}"` : ''}>${esc(s).replace(/\n/g, '<br>')}</${tag}>`;
  const tr = (r, tag) => `<tr>${r.map((s, i) => cell(tag, s, i)).join('')}</tr>`;
  return `<meta charset="utf-8"><table><thead>${tr(head, 'th')}</thead><tbody>${rows.map((r) => tr(r, 'td')).join('')}</tbody></table>`;
}

// ── Copy and save ───────────────────────────────────────────────────────────

/** Plain text and HTML on the clipboard together. */
async function writeRich(plain, html) {
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([plain], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ]);
      return;
    }
  } catch {
    // Fall through: a copy event carries both kinds as well.
  }
  const onCopy = (e) => {
    e.clipboardData.setData('text/plain', plain);
    e.clipboardData.setData('text/html', html);
    e.preventDefault();
  };
  const ta = document.createElement('textarea');
  ta.value = plain;
  document.body.appendChild(ta);
  ta.select();
  document.addEventListener('copy', onCopy);
  try {
    document.execCommand('copy');
  } finally {
    document.removeEventListener('copy', onCopy);
    ta.remove();
  }
}

/** The copy button says "Copied" for a moment (icon and tooltip). */
function flash(btn) {
  if (!btn) return;
  clearTimeout(btn._flash);
  btn.dataset.copied = 'true';
  btn.dataset.tip = t('msg.copied');
  btn._flash = setTimeout(() => {
    btn.dataset.copied = 'false';
    btn.dataset.tip = t('tbl.copy');
  }, 1400);
}

const tableOf = (el) => el.closest('.pr-table')?.querySelector('table');

/** One click: TSV + HTML. */
export async function copyTable(table, btn = null) {
  const d = tableData(table);
  await writeRich(toTsv(d), toHtml(d));
  flash(btn || table.closest('.pr-table')?.querySelector('.pr-table-copy'));
  emit('mascot', { event: 'code-copied' });
}

function menuItems(table) {
  const copyBtn = table.closest('.pr-table')?.querySelector('.pr-table-copy');
  return [
    { id: 'tblmd', label: t('tbl.copyMd'), icon: 'code', run: async () => { await writeClipboard(toMarkdown(tableData(table)), t('tbl.copiedMd')); flash(copyBtn); } },
    { id: 'tblcsv', label: t('tbl.copyCsv'), icon: 'clipboard', run: async () => { await writeClipboard(toCsv(tableData(table)), t('tbl.copiedCsv')); flash(copyBtn); } },
    'sep',
    // A BOM so Excel reads the file as UTF-8 (Chinese text stays readable).
    { id: 'tbldl', label: t('tbl.downloadCsv'), icon: 'download', run: () => saveText(fileName(table.closest('.pr-table')?.dataset.name || convTitle(), 'csv'), `\uFEFF${toCsv(tableData(table))}\r\n`, { mime: 'text/csv', ext: 'csv', label: 'CSV' }) },
  ];
}

// ── Selecting across cells ──────────────────────────────────────────────────
// The browser paints only the lines of text it selects: across cells that is a
// row of loose blocks, the first and last cut in half. A selection that leaves
// its cell takes whole cells instead, painted edge to edge ([data-sel],
// app.css), and what is copied is what is painted. Within one cell it stays the
// browser's own. Code diffs are tables too, but read as text: not these.
const SELECTABLE = '.ag-v2-md-table, .pr-docx table, .pr-sh-table table';
const cellOf = (node) => {
  const c = (node?.nodeType === 1 ? node : node?.parentElement)?.closest('td, th');
  return c?.closest('table')?.matches(SELECTABLE) ? c : null;
};
let marked = new Set();

/** Whether the range holds anything of this cell (an empty one: passes over it). */
function holds(range, cell) {
  const r = document.createRange();
  r.selectNodeContents(cell);
  if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
  return !r.collapsed && (r.toString().trim() !== '' || !cell.textContent.trim());
}

/** The cells a selection takes whole, in order; none while it stays inside one. */
function selectedCells(sel) {
  if (!sel?.rangeCount || sel.isCollapsed) return [];
  const range = sel.getRangeAt(0);
  const root = range.commonAncestorContainer;
  const el = root.nodeType === 1 ? root : root.parentElement;
  if (!el || cellOf(el)) return [];
  const own = el.closest('table');
  const tables = own ? (own.matches(SELECTABLE) ? [own] : []) : [...el.querySelectorAll(SELECTABLE)].filter((tb) => range.intersectsNode(tb));
  const first = cellOf(range.startContainer);
  const last = cellOf(range.endContainer);
  const cells = tables.flatMap((tb) => [...tb.rows].filter((tr) => range.intersectsNode(tr)).flatMap((tr) => [...tr.cells]))
    // Only the cells at the two ends can be touched without being selected.
    .filter((c) => range.intersectsNode(c) && ((c !== first && c !== last) || holds(range, c)));
  return cells;
}

function paintSelection() {
  const next = new Set(selectedCells(window.getSelection()));
  marked.forEach((c) => next.has(c) || c.removeAttribute('data-sel'));
  next.forEach((c) => marked.has(c) || c.setAttribute('data-sel', ''));
  marked = next;
}

/** Move the selection's ends out to the edges of the cells they are in. */
function snapSelection() {
  const sel = window.getSelection();
  const cells = selectedCells(sel);
  if (!cells.length) return;
  const range = sel.getRangeAt(0);
  const from = cellOf(range.startContainer);
  const to = cellOf(range.endContainer);
  const out = document.createRange();
  out.setStart(range.startContainer, range.startOffset);
  out.setEnd(range.endContainer, range.endOffset);
  if (from) out.setStart(cells[0], 0);
  if (to) out.setEnd(cells.at(-1), cells.at(-1).childNodes.length);
  if (out.compareBoundaryPoints(Range.START_TO_START, range) === 0 && out.compareBoundaryPoints(Range.END_TO_END, range) === 0) return;
  // The same direction, so ⇧ + arrows go on from the end that was moving.
  const back = sel.anchorNode === range.endContainer && sel.anchorOffset === range.endOffset;
  if (back) sel.setBaseAndExtent(out.endContainer, out.endOffset, out.startContainer, out.startOffset);
  else sel.setBaseAndExtent(out.startContainer, out.startOffset, out.endContainer, out.endOffset);
}

function initSelection() {
  let frame = 0;
  document.addEventListener('selectionchange', () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      paintSelection();
    });
  });
  // When the drag ends (the browser settles the selection first), and when ⇧ is let go.
  document.addEventListener('pointerup', (e) => e.button === 0 && setTimeout(snapSelection), true);
  document.addEventListener('keyup', (e) => e.key === 'Shift' && snapSelection(), true);
}

let ready = false;

/** The copy controls' clicks, for every rendered table (once). */
export function initTables() {
  if (ready) return;
  ready = true;
  initSelection();
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-table]');
    if (!btn) return;
    const table = tableOf(btn);
    if (!table) return;
    e.preventDefault();
    if (btn.dataset.table === 'copy') copyTable(table, btn);
    // A keyboard click (Enter / Space) has no pointer: the menu's first item takes focus.
    else if (btn.dataset.table === 'menu') openMenuAt(btn, menuItems(table), { focus: e.detail === 0 });
  });
}

/** Right-click menu items for a table under the pointer. */
export function tableMenuItems(target) {
  const table = target.closest?.('.pr-table')?.querySelector('table');
  if (!table) return [];
  return [{ id: 'tblcopy', label: t('tbl.copy'), icon: 'copy', run: () => copyTable(table) }, ...menuItems(table).filter((x) => x !== 'sep')];
}
