// The parts of a note a link can lead to (GPL-3.0-only): `[[Note#Heading]]`,
// `[[Note#Heading#Deeper]]` and `[[Note#^block]]`, a line that ends in `^block`.

const fold = (s) => s.normalize('NFC').toLowerCase();
/** As a heading is compared with the link to it: punctuation and case make no difference. */
const sameWords = (s) => fold(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || fold(s).trim();
const BLOCK = /(?:^|\s)\^([\w-]+)\s*$/;

/** The words of a heading without the signs that format them. */
const plain = (s) => s
  .replace(/!?\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, name, words) => words || name)
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/(\*\*|__|~~|==|`)(.+?)\1/g, '$2')
  .replace(/(^|\W)([*_])(\S(?:.*?\S)?)\2(?=\W|$)/g, '$1$3')
  .replace(/\s\^[\w-]+$/, '')
  .trim();

/** The headings in the order of the text: `{ level, text, line }`. */
export function headingsOf(lines) {
  const out = [];
  let fence = '';
  let n = 0;
  let front = false;
  let before = '';
  for (const text of lines) {
    n++;
    if (n === 1 && text.trimEnd() === '---') front = true;
    else if (front) front = !/^(---|\.\.\.)\s*$/.test(text);
    else {
      const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
      if (fence) {
        if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = '';
      } else if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) [, fence] = mark;
      else {
        const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(text);
        if (m) out.push({ level: m[1].length, text: plain(m[2] || ''), line: n });
        // A line of === or --- under words makes them a heading, too.
        else if (/^ {0,3}(=+|-{2,})\s*$/.test(text) && before.trim() && !/^\s*([>#|*+-]|\d+[.)])/.test(before)) out.push({ level: text.includes('=') ? 1 : 2, text: plain(before), line: n - 1 });
      }
    }
    before = fence || front ? '' : text;
  }
  return out;
}

/** The headings a heading stands under, the nearest one first. */
function above(headings, h) {
  const out = [];
  let { level } = h;
  for (let i = headings.indexOf(h) - 1; i >= 0; i--) {
    if (headings[i].level < level) {
      out.push(headings[i]);
      ({ level } = headings[i]);
    }
  }
  return out;
}

/** The line of a part: `Heading`, `Heading#Deeper` or `^block`; 0: there is none. */
export function lineOfPart(lines, part) {
  const path = part.split('#').map((s) => s.trim()).filter(Boolean);
  const last = path.pop();
  if (!last) return 0;
  if (last.startsWith('^')) return lines.findIndex((s) => BLOCK.exec(s)?.[1] === last.slice(1)) + 1;
  const headings = headingsOf(lines);
  const found = headings.filter((h) => sameWords(h.text) === sameWords(last));
  // Of several with these words, the one under the headings that are named before it.
  const under = (h) => {
    const over = above(headings, h).map((x) => sameWords(x.text));
    return path.every((s) => over.includes(sameWords(s)));
  };
  return (found.find(under) || found[0])?.line || 0;
}

/** Only that part of a text: a heading with what stands under it, or the paragraph of a `^block`; null: there is none. */
export function sectionOf(text, part) {
  const lines = text.split('\n');
  const n = lineOfPart(lines, part);
  if (!n) return null;
  if (!part.split('#').pop().trim().startsWith('^')) {
    const headings = headingsOf(lines);
    const at = headings.findIndex((h) => h.line === n);
    const next = headings.slice(at + 1).find((h) => h.level <= headings[at].level);
    return lines.slice(n - 1, next ? next.line - 1 : undefined).join('\n').trimEnd();
  }
  const own = lines[n - 1].replace(BLOCK, '');
  let from = n - 1;
  // `^block` on a line of its own names what stands before it, a table or a quote.
  if (!own.trim()) while (from > 0 && !lines[from - 1].trim()) from--;
  if (!/^\s*([-*+]|\d+[.)])\s|^#{1,6}\s/.test(own)) {
    while (from > 0 && lines[from - 1].trim() && !/^#{1,6}\s/.test(lines[from - 1])) from--;
  }
  return [...lines.slice(from, n - 1), own].join('\n').trimEnd();
}

const inLink = (s) => s.replace(/[#|[\]^]+/g, ' ').replace(/\s+/g, ' ').trim();

/** What can be written after `[[Note#`: the headings and the blocks that have a name, each with its `link`. */
export function partsOf(lines) {
  const headings = headingsOf(lines);
  const top = Math.min(...headings.map((h) => h.level));
  const seen = new Map(); // words → how many headings have them, and how many came by
  for (const h of headings) {
    const key = sameWords(inLink(h.text));
    seen.set(key, { all: (seen.get(key)?.all || 0) + 1, past: 0 });
  }
  const out = [];
  for (const h of headings) {
    const link = inLink(h.text);
    if (!link) continue;
    const same = seen.get(sameWords(link));
    const under = same.all > 1 ? inLink(above(headings, h)[0]?.text || '') : '';
    // From the second one of the same words on, the link names the heading it stands under.
    out.push({ text: h.text, depth: h.level - top, under, link: under && same.past++ ? `${under}#${link}` : link });
  }
  const blocks = [];
  for (const s of lines) {
    const id = BLOCK.exec(s)?.[1];
    if (!id) continue;
    const words = plain(s.replace(BLOCK, '')).replace(/^\s*(?:[-*+]|\d+[.)]|>)\s+(?:\[[ xX]\]\s+)?/, '');
    blocks.push({ text: words || id, id, link: `^${id}` });
  }
  return { headings: out, blocks };
}
