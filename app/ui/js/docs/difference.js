/** Where `next` differs from `old`: one replacement without the text both ends share (GPL-3.0-only). */
export function difference(old, next) {
  let start = 0;
  let end = 0;
  const most = Math.min(old.length, next.length);
  while (start < most && old[start] === next[start]) start++;
  while (end < most - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  return { from: start, to: old.length - end, insert: next.slice(start, next.length - end) };
}

// A word, one character of a script without spaces between words, a run of spaces, a sign.
const PIECES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}\p{M}_])+|\s+|[^]/gu;
const LONGEST = 4_000_000; // steps; more would be felt

/** What became of `old` in `next`, word by word: `[{ how: 0 | -1 | 1, text }]` (same, gone, new). Null: too long to compare. */
export function wordChanges(old, next) {
  const a = old.match(PIECES) || [];
  const b = next.match(PIECES) || [];
  let start = 0;
  let end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  if (x.length * y.length > LONGEST) return null;
  // How much two rests have in common, from their ends.
  const w = y.length + 1;
  const same = new Uint16Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) same[i * w + j] = x[i] === y[j] ? same[(i + 1) * w + j + 1] + 1 : Math.max(same[(i + 1) * w + j], same[i * w + j + 1]);
  }
  const out = [];
  let gone = '';
  let come = '';
  const flush = () => {
    if (gone) out.push({ how: -1, text: gone });
    if (come) out.push({ how: 1, text: come });
    gone = '';
    come = '';
  };
  const keep = (text) => {
    if (!text) return;
    flush();
    if (out.length && out[out.length - 1].how === 0) out[out.length - 1].text += text;
    else out.push({ how: 0, text });
  };
  keep(a.slice(0, start).join(''));
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      keep(x[i]);
      i++;
      j++;
    } else if (j >= y.length || (i < x.length && same[(i + 1) * w + j] >= same[i * w + j + 1])) gone += x[i++];
    else come += y[j++];
  }
  flush();
  keep(a.slice(a.length - end).join(''));
  return out;
}
