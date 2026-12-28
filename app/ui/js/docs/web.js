// Addresses of web pages in a note (GPL-3.0-only): which words are one, with
// or without https:// in front, and where they lead.

// Endings that make "filmai.ai" an address. A name can look like one and be a
// file or the end of a sentence, so some need more: a path or a subdomain
// ("youtu.be/x", not "libfoo.so"), .app always a subdomain ("Prism.app" is an
// app), and what is mostly a file (.md, .rs, .sh, .py, .zip…) needs https://.
const SURE = new Set(('com net org edu gov ai io co dev xyz tech wiki tv fm gg '
  + 'tw cn hk mo jp kr sg th vn ph uk eu de fr es nl ch se fi dk cz pt gr ie ru ua tr br mx ar cl ca au nz za il ae').split(' '));
const UNSURE = new Set(('me us to be at in it is no so my id cc ly pl ml la gl la im sh app '
  + 'info name link page site online store shop blog cloud design studio art world live news media video games space run').split(' '));

// Letters of other scripts only right after a "/" or the like: Chinese goes on
// after an address without a space.
const REST = String.raw`(?:[/=#_-](?:(?![\0-\x7f])[\p{L}\p{N}])+|[\w\-.~:/?#[\]@!$&'()*+,;=%])*`;
const FULL = new RegExp(String.raw`^https?://[a-z0-9[]${REST}`, 'iu');
const BARE = new RegExp(String.raw`^(?:[a-z0-9][a-z0-9-]{0,62}\.)+([a-z]{2,})(?![\w@-]|\.\w)(?::\d{1,5}(?!\d))?(?:[/?#]${REST})?`, 'iu');
const INSIDE = /[\w@/.\-:#=%&?~+]/; // before it: the middle of a word, a path or an e-mail address

/** Without the punctuation of the sentence around it. */
function trimmed(s) {
  for (;;) {
    const last = s.at(-1);
    const closes = { ')': '(', ']': '[' }[last];
    if (closes ? s.split(last).length <= s.split(closes).length : !/[.,:;!?'*_~]/.test(last)) return s;
    s = s.slice(0, -1);
  }
}

/** The address `text` starts with, or ''. `before`: the character in front of it. */
export function addressAt(text, before = '') {
  if (before && INSIDE.test(before)) return '';
  const full = FULL.exec(text);
  if (full) return trimmed(full[0]);
  const m = BARE.exec(text);
  if (!m) return '';
  const [all, end] = m;
  const domain = all.split(/[:/?#]/)[0];
  const deep = domain.split('.').length > 2;
  if (SURE.has(end) || (UNSURE.has(end) && (deep || (end !== 'app' && end !== 'sh' && all[domain.length] === '/')))) return trimmed(all);
  return '';
}

/** Every address in `text`: `[{ from, to }]`. */
export function addressesIn(text) {
  const found = [];
  for (const word of text.matchAll(/[a-z0-9]+/gi)) {
    const from = word.index;
    if (from < (found.at(-1)?.to ?? 0)) continue;
    const address = addressAt(text.slice(from, from + 2000), text[from - 1]);
    if (address) found.push({ from, to: from + address.length });
  }
  return found;
}

/** Where the target of a link leads: a web page (or an e-mail address) as an address to open, or ''. */
export function webPage(target) {
  if (/^(https?:\/\/|mailto:)\S/i.test(target)) return target;
  return !/\s/.test(target) && addressAt(target) === target ? `https://${target}` : '';
}
