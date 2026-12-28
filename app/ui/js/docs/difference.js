/** Where `next` differs from `old`: one replacement without the text both ends share (GPL-3.0-only). */
export function difference(old, next) {
  let start = 0;
  let end = 0;
  const most = Math.min(old.length, next.length);
  while (start < most && old[start] === next[start]) start++;
  while (end < most - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  return { from: start, to: old.length - end, insert: next.slice(start, next.length - end) };
}
