// Splitting a pasted command line into words the way a shell does. Pure.

/** Words of a command line; quotes and backslashes as a shell reads them. */
export function words(s, { win = false } = {}) {
  const out = [];
  let cur = null;
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = '';
      else if (c === '\\' && q === '"' && /["\\$`]/.test(s[i + 1] || '')) cur += s[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      cur ??= '';
    } else if (win && c === '\\' && !/["'\s]/.test(s[i + 1] || ' ')) {
      cur = (cur ?? '') + c; // a Windows path
    } else if (c === '\\' && /[\r\n]/.test(s[i + 1] || '')) {
      i++; // a line continued on the next one
    } else if (c === '\\' && i + 1 < s.length) {
      cur = (cur ?? '') + s[++i];
    } else if (/\s/.test(c)) {
      if (cur != null) out.push(cur);
      cur = null;
    } else cur = (cur ?? '') + c;
  }
  if (cur != null) out.push(cur);
  return out;
}
