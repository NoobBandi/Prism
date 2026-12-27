// A picture in a note (GPL-3.0-only), for live.js and table.js. One from the
// web is asked for with a click: loading it tells its site who reads the note.
import { t } from '../i18n.js';
import { icon } from '../icons.js';
import { html, setHtml } from '../util.js';

export const PICTURE_FILE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i;

const siteOf = (src) => {
  try {
    return new URL(src).host;
  } catch {
    return src;
  }
};

const SIZE = /^\s*(\d{1,5})(?:x(\d{1,5}))?\s*$/;
const NARROW = 40;

/** What `![[picture|words|300]]` says after the picture, or `![words|300](address)` in its brackets
 *  (there only behind a bar): `{ alt, width, height }`. */
export function sizeIn(words, wiki) {
  if (!wiki && !words.includes('|')) return { alt: words, width: 0, height: 0 };
  const parts = words.split('|');
  const m = SIZE.exec(parts[parts.length - 1]);
  return m && +m[1] ? { alt: parts.slice(0, -1).join('|'), width: +m[1], height: +m[2] || 0 } : { alt: words, width: 0, height: 0 };
}

/** The change that gives the picture written at `pos` this width, 0: as wide as it is. */
export function widthChange(doc, pos, width) {
  const line = doc.lineAt(pos);
  const text = line.text.slice(pos - line.from);
  const m = /^!\[\[([^[\]|\n]+)(?:\|([^[\]\n]*))?\]\]/.exec(text) || /^!\[()([^[\]\n]*)\]\(/.exec(text);
  if (!m) return null;
  const { alt } = sizeIn(m[2] || '', !!m[1]);
  const words = [...(alt || !m[1] ? [alt] : []), ...(width ? [width] : [])].join('|');
  const from = pos + (m[1] ? 3 + m[1].length : 2);
  const old = m[1] ? (m[2] === undefined ? '' : `|${m[2]}`) : m[2];
  return { from, to: from + old.length, insert: m[1] && words ? `|${words}` : words };
}

/** The corner a picture is made wider or narrower with; a double click gives it its own width back. */
function grip(el, img, onWidth) {
  const g = document.createElement('span');
  g.className = 'lv-grip';
  g.title = t('de.resize');
  g.setAttribute('aria-hidden', 'true');
  g.onpointerdown = (e) => {
    if (e.button) return;
    e.preventDefault();
    e.stopPropagation();
    const was = img.style.cssText;
    const start = img.offsetWidth;
    let width = 0;
    el.dataset.sizing = '';
    img.style.height = 'auto';
    g.setPointerCapture(e.pointerId);
    const end = (take) => {
      delete el.dataset.sizing;
      g.onpointermove = g.onpointerup = g.onpointercancel = null;
      window.removeEventListener('keydown', esc, true);
      if (take && width && width !== start) onWidth(width);
      else img.style.cssText = was;
    };
    const esc = (k) => {
      if (k.key !== 'Escape') return;
      k.preventDefault();
      k.stopPropagation();
      end(false);
    };
    g.onpointermove = (m) => {
      const most = el.closest('.cm-line')?.clientWidth || Infinity;
      width = Math.round(Math.min(Math.max(NARROW, start + m.clientX - e.clientX), most));
      img.style.width = `${width}px`;
    };
    g.onpointerup = () => end(true);
    g.onpointercancel = () => end(false);
    window.addEventListener('keydown', esc, true);
  };
  g.ondblclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    onWidth(0);
  };
  return g;
}

/**
 * `picture`: the host's `{ url, ready }` for this source; url is undefined
 * until it is known, null when there is none. One from the web that is not
 * here has `web` ('ask', 'loading', 'failed') and `load()` instead.
 * `sized()`: the picture is there and has another height now. `size`: see
 * sizeIn(); with `onWidth(width)` it can be changed by hand.
 */
export function pictureEl(src, alt, picture, sized, size = null, onWidth = null) {
  const el = document.createElement('span');
  el.className = 'lv-img';
  if (picture.web) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lv-load';
    b.title = src;
    b.disabled = picture.web === 'loading';
    setHtml(b, html`${icon('image', 16)}<span>${t(`de.web.${picture.web}`)}</span><small>${siteOf(src)}</small>`);
    b.onmousedown = (e) => {
      e.preventDefault(); // the caret stays where it is
      e.stopPropagation(); // nor does a table open its cell
    };
    b.onclick = (e) => {
      e.stopPropagation();
      picture.load();
    };
    el.append(b);
    return el;
  }
  const fill = () => {
    if (!picture.url) {
      el.dataset.missing = '';
      el.textContent = t('de.imageMissing', { p: src });
      return;
    }
    const img = document.createElement('img');
    img.alt = alt;
    img.draggable = false;
    if (size?.width) img.style.width = `${size.width}px`;
    if (size?.height) img.style.height = `${size.height}px`;
    img.onload = sized;
    img.onerror = () => {
      picture.url = null;
      fill();
    };
    img.src = picture.url;
    el.replaceChildren(img, ...(onWidth ? [grip(el, img, onWidth)] : []));
  };
  if (picture.url === undefined) picture.ready.then(fill);
  else fill();
  return el;
}
