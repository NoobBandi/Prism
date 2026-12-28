// The theme preview: the app itself, on sample data, in every scene a theme can
// change, dark and light side by side (preview-frame.js is inside each frame).
// The same frames are measured for the theme checker: what a theme does to the
// text and controls, compared with Prism's own look.

import { html, setHtml, $, $$ } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { transport } from './transport.js';
import { THEMES, themeName, lookOf, currentTheme, loadUserThemes } from './theme.js';
import { toolLayer } from './theme-tool-layer.js';

const SCENES = ['chat', 'approval', 'menus', 'home', 'workbench', 'inspector', 'projects', 'groups', 'newgroup', 'works', 'settings', 'appearance', 'features', 'providers', 'hosts', 'mcp', 'skills', 'about', 'dialog'];
const WIDTH = 1100;
const HEIGHT = 700;

/** The frames read the installed themes from this window. */
async function share() {
  window.__prismThemes = await transport.call('list_themes', {});
  return window.__prismThemes;
}

function frame(scene) {
  const el = document.createElement('iframe');
  el.title = t(`ck.ui.sc.${scene}`);
  // Looked at, never used: nothing in it takes the focus or a key.
  el.inert = true;
  el.width = WIDTH;
  el.height = HEIGHT;
  el.loaded = new Promise((ok) => el.addEventListener('load', ok, { once: true }));
  el.src = `index.html?preview-frame=${scene}&lang=${getLang()}`;
  return el;
}

async function dress(el, look) {
  await el.loaded;
  for (let i = 0; i < 200 && !el.contentWindow.prismPreview; i++) await new Promise((ok) => setTimeout(ok, 50));
  await el.contentWindow.prismPreview.show(look);
}

// ── Measuring ───────────────────────────────────────────────────────────────

const CONTROLS = 'button, input:not([type="hidden"]), select, textarea, a[href], [role="button"], [role="switch"], [role="tab"], summary';
const parentOf = (el) => el.parentElement || el.getRootNode().host || null;

function* elements(root) {
  for (const el of root.querySelectorAll('*')) {
    if (el instanceof el.ownerDocument.defaultView.SVGElement) continue;
    yield el;
    if (el.shadowRoot) yield* elements(el.shadowRoot);
  }
}

const ownText = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();

// One small canvas reads every colour (thousands of them): any CSS colour as sRGB.
const known = new Map();
let pen;
function rgba(color) {
  let out = known.get(color);
  if (!out) {
    pen ||= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = color;
    pen.fillRect(0, 0, 1, 1);
    const d = pen.getImageData(0, 0, 1, 1).data;
    known.set(color, (out = [d[0], d[1], d[2], d[3] / 255]));
  }
  return out;
}

const over = ([r, g, b, a], under) => [r, g, b].map((x, i) => x * a + under[i] * (1 - a));
const lum = (c) => c.map((x) => (x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4)).reduce((n, x, i) => n + x * [0.2126, 0.7152, 0.0722][i], 0);

/** Contrast of `el`'s text as it lies on what is behind it (null: a picture or gradient is). */
function textContrast(el, style, view) {
  const layers = [];
  let alpha = 1;
  for (let e = el; e; e = parentOf(e)) {
    const s = view.getComputedStyle(e);
    alpha *= +s.opacity;
    const layer = rgba(s.backgroundColor);
    if (layer[3] > 0) layers.push(layer);
    if (layer[3] === 1) break;
    if (s.backgroundImage !== 'none') return null;
  }
  const back = layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255]);
  const [r, g, b, a] = rgba(style.color);
  const [x, y] = [lum(over([r, g, b, a * alpha], back)), lum(back)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** What shows: every element with words of its own, every control, every place. */
function snapshot(doc) {
  const view = doc.defaultView;
  const out = new Map();
  for (const el of elements(doc.body)) {
    const text = ownText(el);
    const control = el.matches(CONTROLS);
    if (!text && !control && !el.dataset.ui) continue;
    const rect = el.getBoundingClientRect();
    const style = view.getComputedStyle(el);
    // (What a closed <details> holds has a size in Chromium.)
    let shown = rect.width > 1 && rect.height > 1 && style.visibility === 'visible' && (el.checkVisibility?.() ?? true);
    for (let e = el; e && shown; e = parentOf(e)) shown = +view.getComputedStyle(e).opacity > 0.05;
    const clips = (axis) => /hidden|clip/.test(style[`overflow${axis}`]);
    out.set(el, {
      text: text || el.getAttribute('aria-label') || el.title || el.textContent.trim(),
      words: !!text,
      control,
      rect,
      shown,
      sight: shown && text ? inSight(el, rect) : null,
      ratio: shown && text && !el.disabled ? textContrast(el, style, view) : null,
      cut: shown && !!text && ((clips('X') && el.scrollWidth > el.clientWidth + 1) || (clips('Y') && el.scrollHeight > el.clientHeight + 2)),
    });
  }
  return out;
}

/** The place (`data-ui`) `el` is in. */
const placeOf = (el) => {
  for (let e = el; e; e = parentOf(e)) {
    if (e.dataset.ui) return e.dataset.ui;
  }
  return '';
};

/** The part of `rect` that isn't clipped or scrolled away, or null. */
function inSight(el, rect) {
  let { left, top, right, bottom } = rect;
  for (let e = parentOf(el); e; e = parentOf(e)) {
    const s = e.ownerDocument.defaultView.getComputedStyle(e);
    if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
    const box = e.getBoundingClientRect();
    left = Math.max(left, box.left);
    top = Math.max(top, box.top);
    right = Math.min(right, box.right);
    bottom = Math.min(bottom, box.bottom);
  }
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

/** What `el` floats in (a menu, a toast, a dock): text over the page from there is meant to be. */
function layerOf(el) {
  for (let e = el; e; e = parentOf(e)) {
    const s = e.ownerDocument.defaultView.getComputedStyle(e);
    if (s.position === 'fixed' || s.position === 'sticky' || (s.position === 'absolute' && s.zIndex !== 'auto')) return e;
  }
  return null;
}

function overlaps(snap) {
  const words = [...snap].filter(([, i]) => i.sight && i.words);
  const out = [];
  for (let a = 0; a < words.length; a++) {
    for (let b = a + 1; b < words.length; b++) {
      const [x, p] = words[a];
      const [y, q] = words[b];
      const w = Math.min(p.sight.right, q.sight.right) - Math.max(p.sight.left, q.sight.left);
      const h = Math.min(p.sight.bottom, q.sight.bottom) - Math.max(p.sight.top, q.sight.top);
      if (w > 4 && h > 4 && !x.contains(y) && !y.contains(x) && layerOf(x) === layerOf(y)) out.push([x, y]);
    }
  }
  return out;
}

/** What `after` (the theme) does that `before` (Prism's own) doesn't. */
function compare(before, after) {
  const found = [];
  const say = (code, el, params) => found.push({ code, severity: 'warning', params: { name: placeOf(el) || params.text, ...params } });
  const short = (s) => s.replace(/\s+/g, ' ').slice(0, 40);
  for (const [el, was] of before) {
    const now = after.get(el);
    if (!now || !was.shown) continue;
    if (!now.shown) {
      say('seen-hidden', el, { text: short(was.text || placeOf(el) || el.tagName) });
      continue;
    }
    if (now.ratio !== null && was.ratio !== null && now.ratio < 4 && now.ratio < was.ratio - 0.5) {
      say('seen-contrast', el, { text: short(now.text), ratio: now.ratio.toFixed(1), before: was.ratio.toFixed(1) });
    }
    if (now.cut && !was.cut) say('seen-cut', el, { text: short(now.text) });
    const { width: w, height: h } = now.rect;
    if (now.control && ((w < 23.5 && was.rect.width >= 24) || (h < 23.5 && was.rect.height >= 24))) say('seen-small', el, { text: short(now.text), size: `${Math.round(w)}×${Math.round(h)}` });
  }
  const had = overlaps(before);
  for (const [x, y] of overlaps(after)) {
    if (!had.some(([a, b]) => a === x && b === y)) say('seen-overlap', x, { text: short(after.get(x).text), other: short(after.get(y).text) });
  }
  return found;
}

/** Findings from the screen for the installed theme `id` (`user-…`): each palette and mode against Prism's own. */
export async function measureTheme(id, progress = () => {}) {
  await share();
  await loadUserThemes();
  const theme = THEMES.find((x) => x.id === id);
  if (!theme) return null;
  const box = document.createElement('div');
  box.className = 'pr-tp-measure';
  box.setAttribute('aria-hidden', 'true');
  document.body.append(box);
  const found = new Map();
  try {
    // A few scenes at a time: each is the whole app in a frame.
    const left = [...SCENES];
    let done = 0;
    const measure = async () => {
      const scene = left.shift();
      if (!scene) return;
      const el = frame(scene);
      box.append(el);
      for (const palette of theme.palettes) {
        for (const mode of ['dark', 'light']) {
          if (!palette[mode]) continue;
          await dress(el, { id: 'prism', palette: palette.base, mode });
          const before = snapshot(el.contentDocument);
          await dress(el, { id, palette: palette.id, mode });
          for (const f of compare(before, snapshot(el.contentDocument))) {
            const key = [f.code, f.params.name, palette.id, mode].join();
            if (!found.has(key)) found.set(key, { ...f, file: '', palette: palette.id, mode });
          }
        }
      }
      el.remove();
      progress(++done, SCENES.length);
      await measure();
    };
    progress(0, SCENES.length);
    await Promise.all([measure(), measure(), measure(), measure()]);
  } finally {
    box.remove();
  }
  // (In the same order whichever scene was ready first.)
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, f]) => f);
}

// ── The page ────────────────────────────────────────────────────────────────

let close = null;

export const closeThemePreview = () => close?.();

/** Over the whole window. `id`: the theme shown first; `compare`: one beside it. */
export async function openThemePreview({ id = currentTheme().id, compare: other = '' } = {}) {
  close?.();
  await share();
  await loadUserThemes();
  const has = (x) => THEMES.some((th) => th.id === x);
  const pick = { id: has(id) ? id : currentTheme().id, compare: has(other) ? other : '', palette: '' };
  const { el, remove } = toolLayer('pr-tp');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('ck.ui.pv'));

  const themeOf = (x) => THEMES.find((th) => th.id === x);
  const options = (list, chosen, none) => html`${none ? html`<option value="">${none}</option>` : ''}${list.map((x) => html`<option value="${x.id}" ${x.id === chosen ? 'selected' : ''}>${themeName(x)}</option>`)}`;
  setHtml(el, html`<div class="pr-tp-head">
      <strong>${t('ck.ui.pv')}</strong>
      <label>${t('ck.ui.pvTheme')}<select data-pv="id"></select></label>
      <label>${t('ck.ui.pvStyle')}<select data-pv="palette"></select></label>
      <label>${t('ck.ui.pvCompare')}<select data-pv="compare"></select></label>
      <label><input type="checkbox" data-pv="zoom" />${t('ck.ui.pvZoom')}</label>
      <button type="button" class="pr-icon-btn" data-pv-close aria-label="${t('ck.ui.close')}" title="${t('ck.ui.close')}">${icon('x', 15)}</button>
    </div>
    <div class="pr-tp-body" tabindex="0"></div>`);
  const body = $('.pr-tp-body', el);

  const lists = () => {
    setHtml($('[data-pv="id"]', el), options(THEMES, pick.id));
    setHtml($('[data-pv="compare"]', el), options(THEMES, pick.compare, t('ck.ui.pvNone')));
    setHtml($('[data-pv="palette"]', el), options(themeOf(pick.id).palettes, pick.palette || lookOf(themeOf(pick.id)).palette.id));
  };

  // Frames are made as they come into view, and go when they are far from it:
  // each is the whole app.
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const there = e.target.firstElementChild?.tagName === 'IFRAME';
      if (!e.isIntersecting && there) e.target.replaceChildren();
      if (!e.isIntersecting || there) continue;
      const { scene, theme, mode } = e.target.dataset;
      const th = themeOf(theme);
      const wanted = theme === pick.id && pick.palette ? pick.palette : lookOf(th).palette.id;
      const palette = th.palettes.find((p) => p.id === wanted) || th.palettes[0];
      const view = frame(scene);
      e.target.replaceChildren(view);
      dress(view, { id: theme, palette: palette.id, mode }).catch((err) => console.error('[prism] preview', err));
    }
  }, { root: body, rootMargin: '500px' });
  // Scaled to its column.
  const sized = new ResizeObserver((entries) => {
    for (const e of entries) e.target.style.setProperty('--pv-scale', Math.min(1, e.contentRect.width / WIDTH));
  });

  const draw = () => {
    seen.disconnect();
    sized.disconnect();
    const themes = [pick.id, ...(pick.compare ? [pick.compare] : [])];
    const modesOf = (x) => ['dark', 'light'].filter((m) => themeOf(x).palettes.some((p) => p[m]));
    setHtml(body, html`${SCENES.map((scene) => html`<section class="pr-tp-scene">
      <h3>${t(`ck.ui.sc.${scene}`)}</h3>
      ${themes.map((x) => html`<div class="pr-tp-row">${modesOf(x).map((mode) => html`<figure>
        <figcaption>${themeName(themeOf(x))} · ${t(mode === 'dark' ? 'ck.ui.pvDark' : 'ck.ui.pvLight')}</figcaption>
        <div class="pr-tp-view" data-scene="${scene}" data-theme="${x}" data-mode="${mode}"></div>
      </figure>`)}</div>`)}
    </section>`)}`);
    for (const view of $$('.pr-tp-view', body)) {
      sized.observe(view);
      seen.observe(view);
    }
  };

  el.addEventListener('change', (e) => {
    const key = e.target.dataset.pv;
    if (key === 'zoom') return void el.toggleAttribute('data-full', e.target.checked);
    if (!key) return;
    pick[key] = e.target.value;
    if (key === 'id') pick.palette = '';
    lists();
    draw();
  });
  const onKey = (e) => {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  };
  window.addEventListener('keydown', onKey, true);
  close = () => {
    close = null;
    window.removeEventListener('keydown', onKey, true);
    seen.disconnect();
    sized.disconnect();
    remove();
  };
  $('[data-pv-close]', el).addEventListener('click', () => close());
  lists();
  draw();
  body.focus();
}
