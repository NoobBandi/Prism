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
  .replace(/<\/?(?:span|font|mark|u)(?:\s[^<>]*)?>/gi, '')
  .replace(/==[🔴🟠🟡🟢🔵🟣](?=[^=])/gu, '==')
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
  return headingAt(headingsOf(lines), [...path, last])?.line || 0;
}

/** The one of `headings` that a link's `['Heading', 'Deeper']` leads to. */
function headingAt(headings, path) {
  path = [...path];
  const last = path.pop();
  const found = headings.filter((h) => sameWords(h.text) === sameWords(last));
  // Of several with these words, the one under the headings that are named before it.
  const under = (h) => {
    const over = above(headings, h).map((x) => sameWords(x.text));
    return path.every((s) => over.includes(sameWords(s)));
  };
  return found.find(under) || found[0];
}

/**
 * Heading `i` of `was` is heading `j` of `now`, with other words. Of the parts
 * that links use (`used`), those that have to change, each with its new words.
 */
export function renamedParts(was, now, i, j, used) {
  const words = inLink(now[j].text);
  const parts = {};
  if (!words) return parts;
  const links = linksOf(now);
  for (const part of used) {
    const path = part.split('#').map((s) => s.trim()).filter(Boolean);
    const h = path.length ? headingAt(was, path) : null;
    if (!h) continue;
    const old = sameWords(was[i].text);
    const mine = h === was[i];
    const passes = !mine && above(was, h).includes(was[i]);
    const next = path.map((s, k) => (sameWords(s) === old && (k === path.length - 1 ? mine : mine || passes) ? words : s));
    const to = headingAt(now, next);
    let link = next.join('#');
    // The new words may be those of another heading, too.
    if (mine && to !== now[j]) link = links[j];
    else if (!mine && to === now[j]) link = links[now.findIndex((x, k) => k !== j && x.level === h.level && x.text === h.text)] || part;
    if (link !== path.join('#')) parts[part] = link;
  }
  return parts;
}

const ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const TABLE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * What a `^block` can name, in the order of the text: paragraphs, list items,
 * and tables, quotes, code and formulas, which have theirs on a line of its
 * own (`apart`). `from` and `to` are the lines it takes, `at` the line of its name.
 */
export function blocksOf(lines) {
  const heads = new Set();
  for (const { line } of headingsOf(lines)) {
    heads.add(line);
    if (!/^ {0,3}#/.test(lines[line - 1])) heads.add(line + 1); // underlined
  }
  const text = (n) => lines[n - 1];
  const blank = (n) => !text(n).trim();
  const quote = (n) => /^ {0,3}>/.test(text(n));
  const wall = (n) => /^ {0,3}(`{3,}|~{3,})/.exec(text(n))?.[1];
  const table = (n) => n < lines.length && text(n).includes('|') && text(n + 1).includes('|') && TABLE.test(text(n + 1));
  const alone = (n) => /^\s*\^[\w-]+\s*$/.test(text(n));
  const starts = (n) => blank(n) || heads.has(n) || quote(n) || !!wall(n) || ITEM.test(text(n)) || alone(n) || RULE.test(text(n)) || /^\s*\$\$/.test(text(n));
  const out = [];
  let n = 1;
  if (lines[0]?.trimEnd() === '---') {
    const end = lines.findIndex((s, i) => i && /^(---|\.\.\.)\s*$/.test(s));
    n = end < 0 ? lines.length + 1 : end + 2;
  }
  while (n <= lines.length) {
    const from = n;
    if (alone(n)) {
      // It names what stands before it, when that has no name yet.
      const before = out.at(-1);
      if (before && !before.id && lines.slice(before.to, n - 1).every((s) => !s.trim())) Object.assign(before, { id: BLOCK.exec(text(n))[1], at: n });
      n++;
      continue;
    }
    if (blank(n) || heads.has(n) || RULE.test(text(n))) {
      n++;
      continue;
    }
    let apart = true;
    const fence = wall(n);
    if (fence) {
      const close = new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}\\s*$`);
      while (n < lines.length && !close.test(text(n + 1))) n++;
      n++;
    } else if (/^\s*\$\$/.test(text(n))) {
      if (!/\$\$\s*$/.test(text(n).replace(/^\s*\$\$/, ''))) while (n < lines.length && !/\$\$\s*$/.test(text(++n)));
    } else if (quote(n)) while (n < lines.length && quote(n + 1)) n++;
    else if (table(n)) while (n < lines.length && !blank(n + 1) && !alone(n + 1) && text(n + 1).includes('|')) n++;
    else {
      apart = false;
      while (n < lines.length && !starts(n + 1) && !table(n + 1)) n++;
    }
    n = Math.min(n, lines.length);
    out.push({ from, to: n, apart, id: apart ? '' : BLOCK.exec(text(n))?.[1] || '', at: n });
    n++;
  }
  return out;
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
  const { from, to } = blocksOf(lines).find((x) => x.id && x.at === n) || { from: n, to: n };
  const own = lines.slice(from - 1, to);
  if (to === n) own[own.length - 1] = own.at(-1).replace(BLOCK, '');
  return own.join('\n').trimEnd();
}

/** The change that gives a block of `lines` the name `id`: what to put at the end of line `line`. */
export const nameFor = ({ to, apart }, id) => ({ line: to, insert: apart ? `\n\n^${id}` : ` ^${id}` });
/** A name no block of the note has yet. */
export function newName(lines) {
  const has = new Set(lines.map((s) => BLOCK.exec(s)?.[1]));
  let id;
  do id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => (x % 36).toString(36)).join('');
  while (has.has(id));
  return id;
}

/** What stands before the words of a line: quote marks, a bullet, a box to tick, a fence. */
const LEAD = /^\s*(?:>\s?)*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?(?:`{3,}|~{3,}|\$\$|\|)?\s*/;
const inLink = (s) => s.replace(/[#|[\]^]+/g, ' ').replace(/\s+/g, ' ').trim();

/** How a link names each of the headings; '' for one without words. */
function linksOf(headings) {
  const count = new Map(); // words → how many headings have them
  const key = (h) => sameWords(inLink(h.text));
  for (const h of headings) count.set(key(h), (count.get(key(h)) || 0) + 1);
  const past = new Set();
  return headings.map((h) => {
    const link = inLink(h.text);
    const under = link && underOf(headings, h, count.get(key(h)));
    if (!under) return link;
    // From the second one of the same words on, the link names the heading it stands under.
    const first = !past.has(key(h));
    past.add(key(h));
    return first ? link : `${under}#${link}`;
  });
}
const underOf = (headings, h, same = headings.filter((x) => sameWords(inLink(x.text)) === sameWords(inLink(h.text))).length) =>
  (same > 1 ? inLink(above(headings, h)[0]?.text || '') : '');

/** What can be written after `[[Note#`: the headings and the blocks, each with its `link`; a block without a name has none. */
export function partsOf(lines) {
  const headings = headingsOf(lines);
  const top = Math.min(...headings.map((h) => h.level));
  const links = linksOf(headings);
  const out = headings.map((h, i) => ({ text: h.text, depth: h.level - top, under: links[i] && underOf(headings, h), link: links[i] })).filter((h) => h.link);
  const blocks = [];
  for (const block of blocksOf(lines)) {
    // The first line with words of its own: not a fence, nor `> [!tip]`.
    const code = /^\s*(`{3,}|~{3,})/.test(lines[block.from - 1]);
    const says = lines.slice(block.from - (code && block.to > block.from ? 0 : 1), block.to)
      .map((s) => (code ? s.trim() : plain(s.replace(BLOCK, '').replace(LEAD, '').replace(/^\[![\w-]+\][+-]?/, '').replace(/\s*(\||\$\$)\s*$/, '').replace(/\s*\|\s*/g, block.apart ? ' · ' : '$&'))));
    const words = says.find((s) => /[\p{L}\p{N}]/u.test(s)) || says.find(Boolean) || '';
    if (words || block.id) blocks.push({ ...block, text: (words || block.id).slice(0, 120), link: block.id && `^${block.id}` });
  }
  return { headings: out, blocks };
}
