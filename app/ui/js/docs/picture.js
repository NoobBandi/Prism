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

/**
 * `picture`: the host's `{ url, ready }` for this source; url is undefined
 * until it is known, null when there is none. One from the web that is not
 * here has `web` ('ask', 'loading', 'failed') and `load()` instead.
 * `sized()`: the picture is there and has another height now.
 */
export function pictureEl(src, alt, picture, sized) {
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
    img.onload = sized;
    img.onerror = () => {
      picture.url = null;
      fill();
    };
    img.src = picture.url;
    el.replaceChildren(img);
  };
  if (picture.url === undefined) picture.ready.then(fill);
  else fill();
  return el;
}
