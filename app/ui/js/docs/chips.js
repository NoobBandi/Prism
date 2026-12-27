// `[[Note]]` in a text box, shown as the note's name on a tag. The text stays
// as it is (that is what gets sent, and what an input method works on): the
// tags are painted over it, as wide as what they cover, so the brackets become
// the room for the book and the sides. The caret and the delete keys take a
// tag as one.

import { html, setHtml } from '../util.js';
import { icon } from '../icons.js';
import { noteRanges } from './names.js';

const COPIED = ['font', 'letterSpacing', 'textAlign', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'];

/** Paints the tags of `ta` in `mirror`, a layer over it (`.pr-note-mirror`). */
export function paintNotes(ta, mirror) {
  const text = ta.value;
  const found = noteRanges(text);
  mirror.hidden = !found.length;
  if (!found.length) {
    mirror.replaceChildren();
    return;
  }
  const cs = getComputedStyle(ta);
  for (const k of COPIED) mirror.style[k] = cs[k];
  mirror.style.top = `${ta.offsetTop}px`;
  mirror.style.left = `${ta.offsetLeft}px`;
  mirror.style.width = `${ta.offsetWidth}px`;
  const out = [];
  let at = 0;
  for (const r of found) {
    out.push(
      text.slice(at, r.from),
      html`<span class="pr-note-tag" data-from="${r.from}" data-to="${r.to}"><i>[[${icon('book', 12)}</i><span class="pr-note-name">${r.dir ? html`<small>${r.dir}</small>` : ''}${r.name}</span><b>]]</b></span>`,
    );
    at = r.to;
  }
  out.push(text.slice(at));
  setHtml(mirror, html`${out}`);
  // A name over two lines stays exactly on its words (docs.css moves the others over for the book).
  for (const el of mirror.querySelectorAll('.pr-note-name')) el.parentElement.dataset.wrap = String(el.getClientRects().length > (el.querySelector('small') ? 2 : 1) || el.offsetHeight > 1.6 * parseFloat(cs.fontSize));
  markSelected(ta, mirror);
}

/** The tags inside the selection look selected; one with the caret before it leaves it room. */
export function markSelected(ta, mirror) {
  if (mirror.hidden) return;
  const on = document.activeElement === ta;
  const { selectionStart: a, selectionEnd: b } = ta;
  for (const el of mirror.querySelectorAll('.pr-note-tag')) {
    const from = Number(el.dataset.from);
    el.dataset.on = String(on && a < b && a < Number(el.dataset.to) && b > from);
    el.dataset.caret = String(on && a === b && a === from);
  }
}

/** Arrow and delete keys at a tag. True: the key is done with. */
export function noteKey(e, ta) {
  if (e.isComposing || e.metaKey || e.ctrlKey) return false;
  const { selectionStart: a, selectionEnd: b } = ta;
  const back = e.key === 'Backspace' || e.key === 'ArrowLeft';
  if (!back && e.key !== 'Delete' && e.key !== 'ArrowRight') return false;
  const arrow = e.key.startsWith('Arrow');
  if (a !== b && !(arrow && e.shiftKey)) return false;
  const backward = ta.selectionDirection === 'backward';
  const caret = a === b || backward ? a : b;
  const r = noteRanges(ta.value).find((x) => (back ? caret > x.from && caret <= x.to : caret >= x.from && caret < x.to));
  if (!r) return false;
  if (!arrow) {
    ta.setSelectionRange(r.from, r.to); // the key itself takes it away, so ⌘Z brings it back
    return false;
  }
  const to = back ? r.from : r.to;
  const anchor = !e.shiftKey ? to : a === b ? a : backward ? b : a;
  ta.setSelectionRange(Math.min(anchor, to), Math.max(anchor, to), to < anchor ? 'backward' : 'forward');
  e.preventDefault();
  return true;
}

/** Moves a caret or a selection's end that landed inside a tag to its side
 *  (`dir`: the way it was going; 0: the nearer one). */
export function snapNotes(ta, dir = 0) {
  const { selectionStart: a, selectionEnd: b } = ta;
  const inside = (p) => found.find((x) => p > x.from && p < x.to);
  const found = noteRanges(ta.value);
  if (!found.length) return;
  if (a === b) {
    const r = inside(a);
    if (!r) return;
    const p = dir < 0 || (!dir && a - r.from < r.to - a) ? r.from : r.to;
    ta.setSelectionRange(p, p);
    return;
  }
  const from = inside(a)?.from ?? a;
  const to = inside(b)?.to ?? b;
  if (from !== a || to !== b) ta.setSelectionRange(from, to, ta.selectionDirection);
}

/** The way a key moves the caret, for `snapNotes`. */
export const keyDir = (e) => (['ArrowLeft', 'ArrowUp', 'Home'].includes(e.key) ? -1 : ['ArrowRight', 'ArrowDown', 'End'].includes(e.key) ? 1 : 0);

/** A box of its own (a sent message being edited, a group's): `mirror` follows `ta` until both go.
 *  Gives what paints it again, for when the text or the names changed from outside. */
export function tagBox(ta, mirror) {
  const paint = () => {
    mirror._text = ta.value;
    paintNotes(ta, mirror);
    mirror.style.transform = `translateY(${-ta.scrollTop}px)`;
  };
  const mark = () => (ta.isConnected ? markSelected(ta, mirror) : document.removeEventListener('selectionchange', mark));
  ta.addEventListener('input', paint);
  ta.addEventListener('scroll', paint);
  ta.addEventListener('keydown', (e) => noteKey(e, ta) && mark());
  ta.addEventListener('keyup', (e) => e.isComposing || snapNotes(ta, keyDir(e)));
  ta.addEventListener('mouseup', () => requestAnimationFrame(() => snapNotes(ta)));
  document.addEventListener('selectionchange', mark);
  new ResizeObserver(paint).observe(ta);
  paint();
  return paint;
}
