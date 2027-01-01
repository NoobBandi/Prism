// Changes an AI proposes, one place at a time (GPL-3.0-only): where they
// stand in a note, and which of them are taken. ask.js shows them.

const LETTER = /.$/su; // the last one, also outside the BMP

/** wordChanges() as `[{ same } | { old, next }]`: what goes and what comes in its place is one. */
export function hunksOf(parts) {
  const out = [];
  for (const { how, text } of parts) {
    if (!how) out.push({ same: text });
    else {
      let last = out.at(-1);
      if (!last || 'same' in last) out.push(last = { old: '', next: '' });
      last[how < 0 ? 'old' : 'next'] += text;
    }
  }
  return out;
}
/** The text with all changes but the ones in `off` (their places in the list). */
export const textWith = (hunks, off) => hunks.map((h, i) => h.same ?? (off.has(i) ? h.old : h.next)).join('');

/** The same as edits: `{ from, to, at }`. Each has words to stand on, so one that only adds takes a letter next to it. */
export function editsOf(hunks) {
  const out = [];
  let at = 0;
  hunks.forEach((h, i) => {
    if ('same' in h) at += h.same.length;
    else {
      if (h.old) out.push({ from: h.old, to: h.next, at });
      else if (i) {
        const [beside] = LETTER.exec(hunks[i - 1].same);
        out.push({ from: beside, to: beside + h.next, at: at - beside.length });
      } else if (hunks[1]) {
        const [beside] = hunks[1].same;
        out.push({ from: beside, to: h.next + beside, at });
      }
      at += h.old.length;
    }
  });
  return out.filter((e) => e.from.trim() || e.to.trim());
}

/** Whether less than a third of the text is other: parts of wordChanges(). */
export function isSmall(parts) {
  const long = (list) => list.reduce((n, x) => n + x.text.length, 0);
  return !!parts && long(parts.filter((x) => x.how)) < long(parts) / 3;
}

const meet = (a, b) => a.at < b.at + b.from.length && b.at < a.at + a.from.length;
const near = (text, words, at) => {
  const [before, after] = [text.lastIndexOf(words, at), text.indexOf(words, at)];
  return before < 0 || (after >= 0 && after - at < at - before) ? after : before;
};

/** A line that is deleted goes with its end, a paragraph with the empty line behind it: no gap is left. */
function wholeLine(e, text) {
  e.whole = true;
  const end = e.at + e.from.length;
  if (e.at < 0 || e.from.endsWith('\n') || (e.at && text[e.at - 1] !== '\n') || text[end] !== '\n') return;
  const alone = (!e.at || text[e.at - 2] === '\n') && text[end + 1] === '\n';
  e.from += alone ? '\n\n' : '\n';
}

/**
 * Gives each edit its place `at` in `text`, and says whether its words are
 * `there`. They come in the order of the text, so the same words twice are two
 * places. What lies before `start` (the properties) is not touched.
 * An edit that has a place keeps it, also when its words are gone: the same
 * words elsewhere were not meant. `anew`: the text was changed unseen, so look
 * close by. `state`: 'open', 'in' (made) or 'out' (not wanted); what was made
 * and is taken back in the note (⌘Z) is open again.
 */
export function place(edits, text, start = 0, anew = false) {
  for (const e of edits) {
    if (e.state !== 'in') continue;
    const back = e.to.startsWith(e.from) ? !text.startsWith(e.to, e.at) : text.startsWith(e.from, e.at);
    if (back) e.state = 'open';
  }
  const taken = edits.filter((e) => e.state === 'in').map(({ at, to }) => ({ at, from: to }));
  const free = (e, at) => at >= 0 && !taken.some((x) => meet(x, { at, from: e.from }));
  let after = 0;
  for (const e of edits) {
    if (e.state === 'in') continue;
    if (e.at === undefined) {
      const next = (at) => {
        while (at >= 0 && !free(e, at)) at = text.indexOf(e.from, at + 1);
        return at;
      };
      e.at = next(text.indexOf(e.from, after));
      if (e.at < 0) e.at = next(text.indexOf(e.from));
    } else if (anew && e.at >= 0 && !text.startsWith(e.from, e.at)) e.at = near(text, e.from, e.at);
    if (!e.to && !e.whole) wholeLine(e, text);
    const words = text.startsWith(e.from, e.at) && free(e, e.at);
    e.there = words && e.at >= start;
    if (!words) continue;
    taken.push(e);
    after = e.at + e.from.length;
  }
  return edits;
}

/** The words around an edit, in its line. */
export function around(text, { at, state, from, to }, most = 12) {
  const end = at + (state === 'in' ? to : from).length;
  const line = text.slice(text.lastIndexOf('\n', at - 1) + 1, at).replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+(?:\[[ xX]\]\s+)?/, '');
  const stop = text.indexOf('\n', end);
  const rest = text.slice(end, stop < 0 ? undefined : stop);
  return [line.length > most ? `…${line.slice(-most)}` : line, rest.length > most ? `${rest.slice(0, most)}…` : rest];
}

/** Words as they are read, without the marks of Markdown. */
export const plain = (s) => s.replace(/\*\*|~~|==[\p{S}]?|`|<\/?\w[^<>]*>|!?\[\[(?:[^\]|]*\|)?|\]\]/gu, '').replace(/ *\| */g, '  ').replace(/\n+/g, ' ');
