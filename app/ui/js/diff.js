// Colored unified-diff renderer (old/new line numbers, hunk headers).

import { html } from './util.js';

export function parseUnifiedDiff(diff) {
  const lines = String(diff || '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const rows = [];
  let oldNo = 0;
  let newNo = 0;
  let stats = { add: 0, del: 0 };
  for (const line of lines) {
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      rows.push({ type: 'file', text: line });
      continue;
    }
    if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file')) {
      rows.push({ type: 'meta', text: line });
      continue;
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (h) {
      oldNo = +h[1];
      newNo = +h[2];
      rows.push({ type: 'hunk', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ type: 'add', old: '', new: newNo++, text: line.slice(1) });
      stats.add++;
    } else if (line.startsWith('-')) {
      rows.push({ type: 'del', old: oldNo++, new: '', text: line.slice(1) });
      stats.del++;
    } else if (line.startsWith('\\')) {
      rows.push({ type: 'meta', text: line });
    } else {
      rows.push({ type: 'ctx', old: oldNo++, new: newNo++, text: line.startsWith(' ') ? line.slice(1) : line });
    }
  }
  return { rows, stats };
}

export function diffHtml(diff) {
  const { rows, stats } = parseUnifiedDiff(diff);
  const body = rows
    .filter((r) => r.type !== 'file')
    .map((r) => {
      if (r.type === 'hunk' || r.type === 'meta') {
        return html`<tr class="pr-diff-${r.type}"><td class="pr-diff-no" colspan="2"></td><td class="pr-diff-code">${r.text}</td></tr>`;
      }
      const sign = r.type === 'add' ? '+' : r.type === 'del' ? '−' : ' ';
      return html`<tr class="pr-diff-${r.type}"><td class="pr-diff-no">${r.old}</td><td class="pr-diff-no">${r.new}</td><td class="pr-diff-code"><span class="pr-diff-sign">${sign}</span>${r.text}</td></tr>`;
    });
  return { html: html`<table class="pr-diff"><tbody>${body}</tbody></table>`, stats };
}
