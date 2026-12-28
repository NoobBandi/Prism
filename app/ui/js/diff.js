// Colored unified-diff renderer (old/new line numbers, hunk headers).

import { html, showHidden } from './util.js';
import { t } from './i18n.js';

export function parseUnifiedDiff(diff) {
  const lines = String(diff || '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const rows = [];
  let oldNo = 0;
  let newNo = 0;
  let stats = { add: 0, del: 0 };
  // Lines of the hunk still to come: in it, `+++ x` is an added `++ x`, not a file's name.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of lines) {
    const inHunk = oldLeft > 0 || newLeft > 0;
    if (!inHunk && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      rows.push({ type: 'file', text: line });
      continue;
    }
    if (!inHunk && (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file'))) {
      rows.push({ type: 'meta', text: line });
      continue;
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (h) {
      oldNo = +h[1];
      newNo = +h[3];
      oldLeft = +(h[2] ?? 1);
      newLeft = +(h[4] ?? 1);
      rows.push({ type: 'hunk', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ type: 'add', old: '', new: newNo++, text: line.slice(1) });
      stats.add++;
      newLeft--;
    } else if (line.startsWith('-')) {
      rows.push({ type: 'del', old: oldNo++, new: '', text: line.slice(1) });
      stats.del++;
      oldLeft--;
    } else if (line.startsWith('\\')) {
      rows.push({ type: 'meta', text: line });
    } else {
      oldLeft--;
      newLeft--;
      rows.push({ type: 'ctx', old: oldNo++, new: newNo++, text: line.startsWith(' ') ? line.slice(1) : line });
    }
  }
  return { rows, stats };
}

/** The files of a diff, each with its name, what happens to it and its own counts. */
export function filesOf(rows) {
  const files = [];
  let was = '';
  for (const r of rows) {
    if (r.type === 'file' && r.text.startsWith('--- ')) was = r.text.slice(4);
    else if (r.type === 'file') {
      const now = r.text.slice(4);
      const gone = now === '/dev/null';
      files.push({ row: r, name: (gone ? was : now).replace(/^[ab]\//, ''), note: gone ? 'approval.goneFile' : was === '/dev/null' ? 'approval.newFile' : '', add: 0, del: 0, lines: 0 });
    } else if (files.length) {
      files.at(-1).lines++;
      if (r.type === 'add' || r.type === 'del') files.at(-1)[r.type]++;
    }
  }
  return files;
}

/** The diff as a table. With several files in it, each one's changes come under its name. */
export function diffHtml(diff) {
  const { rows, stats } = parseUnifiedDiff(diff);
  const files = filesOf(rows);
  const heads = new Map(files.length > 1 ? files.map((f) => [f.row, f]) : []);
  const body = rows
    .filter((r) => r.type !== 'file' || heads.has(r))
    .map((r) => {
      const f = heads.get(r);
      if (f) {
        return html`<tr class="pr-diff-file"><td colspan="3"><div><span class="pr-diff-name">${showHidden(f.name)}</span>${f.note ? html`<span class="pr-diff-note">${t(f.note)}</span>` : ''}<span class="pr-diff-stats"><b class="is-add">+${f.add}</b><b class="is-del">−${f.del}</b></span></div></td></tr>`;
      }
      if (r.type === 'hunk' || r.type === 'meta') {
        return html`<tr class="pr-diff-${r.type}"><td class="pr-diff-no" colspan="2"></td><td class="pr-diff-code">${showHidden(r.text)}</td></tr>`;
      }
      const sign = r.type === 'add' ? '+' : r.type === 'del' ? '−' : ' ';
      return html`<tr class="pr-diff-${r.type}"><td class="pr-diff-no">${r.old}</td><td class="pr-diff-no">${r.new}</td><td class="pr-diff-code"><span class="pr-diff-sign">${sign}</span>${showHidden(r.text)}</td></tr>`;
    });
  return { html: html`<table class="pr-diff"><tbody>${body}</tbody></table>`, stats };
}
