// Dragging a note or a folder of the list into another folder. Where it may go
// and what it looks like on the way; the move itself is up to the page
// (docs-view.js). With pointer events: the WebView keeps the drag and drop of
// the page to itself when files come from outside.

import { html, setHtml } from '../util.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { dirOf, nameOf, titleOf } from './tree.js';

const START = 6; // px before a press is a drag
const OPEN_MS = 600; // a closed folder opens when it is stayed on this long
const EDGE = 28; // px at the ends of the list that scroll it

/** Letting go of what was dragged is not a click on what lies there. */
export function notAClick() {
  const stop = (c) => (c.stopPropagation(), c.preventDefault());
  window.addEventListener('click', stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', stop, { capture: true }));
}

/** May `path` go into `dir`? Not where it is, nor a folder into itself. */
export const mayGo = (path, dir) => dir !== dirOf(path) && dir !== path && !dir.startsWith(`${path}/`);

/** `drop(path, dir)`: it was let go over a folder (''; the top). `unfold(dir)`: a closed one was stayed on. */
export function dragRows(root, { drop, unfold }) {
  root.addEventListener('pointerdown', (e) => {
    const row = e.button === 0 && e.pointerType !== 'touch' && !e.target.closest('.dv-row-more') && e.target.closest('.dv-row');
    if (!row) return;
    const { path } = row.dataset;
    const list = row.closest('.dv-rows');
    let ghost = null;
    let into = null; // the folder under the pointer, when it may go there
    let at = { x: e.clientX, y: e.clientY };
    let stay = 0;
    let stayed = null;
    let scroll = 0;

    /** The folder a point of the list means: a folder itself, or the one a note is in; null: none. */
    const folderAt = () => {
      const el = document.elementFromPoint(at.x, at.y);
      if (!el || !list.contains(el) || !list.querySelector('[data-key^="f-"]')) return null;
      const over = el.closest('.dv-row');
      if (!over) return '';
      if (!over.dataset.key.startsWith('f-')) return null;
      return over.dataset.kind === 'dir' ? over.dataset.path : dirOf(over.dataset.path);
    };
    const show = () => {
      const dir = folderAt();
      into = dir != null && mayGo(path, dir) ? dir : null;
      ghost.style.transform = `translate(${at.x + 12}px, ${at.y + 10}px)`;
      ghost.dataset.on = String(into != null);
      ghost.querySelector('small').textContent = into == null ? '' : t('dv.goTo', { dir: into ? nameOf(into) : t('dv.top') });
      list.dataset.drop = into === '' ? 'top' : into == null ? '' : 'in';
      // Lit is the folder with all that is in it.
      for (const r of list.querySelectorAll('[data-key^="f-"]')) {
        const p = r.dataset.path;
        r.toggleAttribute('data-carried', p === path || p.startsWith(`${path}/`));
        r.toggleAttribute('data-drop', !!into && (p === into || p.startsWith(`${into}/`)));
      }
      if (dir === stayed) return;
      stayed = dir;
      clearTimeout(stay);
      const closed = dir && dir !== path && list.querySelector(`[data-key="f-${CSS.escape(dir)}"] [aria-expanded="false"]`);
      if (closed) stay = setTimeout(() => {
        unfold(dir);
        show();
      }, OPEN_MS);
    };
    /** Scrolls while the pointer is at an end of the list. */
    const roll = () => {
      scroll = 0;
      const r = list.getBoundingClientRect();
      const inside = at.x >= r.left && at.x <= r.right;
      const by = !inside ? 0 : at.y < r.top + EDGE ? -8 : at.y > r.bottom - EDGE ? 8 : 0;
      const was = list.scrollTop;
      list.scrollTop += by;
      if (!ghost || list.scrollTop === was) return;
      show();
      scroll = requestAnimationFrame(roll);
    };
    const over = (m) => {
      at = { x: m.clientX, y: m.clientY };
      if (!ghost) {
        if (Math.hypot(at.x - e.clientX, at.y - e.clientY) < START) return;
        ghost = document.createElement('div');
        ghost.className = 'dv-ghost';
        setHtml(ghost, html`${icon(row.dataset.kind === 'dir' ? 'folder' : 'file', 14)}<span>${titleOf(path)}</span><small></small>`);
        (document.getElementById('stage') || document.body).append(ghost);
        document.documentElement.classList.add('dv-carrying');
      }
      show();
      if (!scroll) scroll = requestAnimationFrame(roll);
    };
    const end = (how) => {
      for (const [type, fn] of listeners) window.removeEventListener(type, fn, true);
      clearTimeout(stay);
      cancelAnimationFrame(scroll);
      if (!ghost) return;
      ghost.remove();
      ghost = null;
      document.documentElement.classList.remove('dv-carrying');
      delete list.dataset.drop;
      for (const r of list.querySelectorAll('.dv-row')) ['data-drop', 'data-carried'].forEach((x) => r.removeAttribute(x));
      if (how !== 'blur') notAClick();
      if (how === 'drop' && into != null) drop(path, into);
    };
    const key = (k) => {
      if (!ghost || k.key !== 'Escape') return;
      k.preventDefault();
      k.stopPropagation();
      // The button is still down: letting it go later must not click.
      window.addEventListener('pointerup', notAClick, { capture: true, once: true });
      end('escape');
    };
    const listeners = [['pointermove', over], ['pointerup', () => end('drop')], ['pointercancel', () => end('blur')], ['blur', (b) => b.target === window && end('blur')], ['keydown', key]];
    for (const [type, fn] of listeners) window.addEventListener(type, fn, true);
  });
}
