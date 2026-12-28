// All works (GPL-3.0-only): everything that was generated, by day, with a
// search, stars and a selection for several at once. Pictures are read as
// previews, and only when they come near the window.

import { html, setHtml, morph, $, dateFmt } from './util.js';
import { icon } from './icons.js';
import { t, getLang, onLang } from './i18n.js';
import { on } from './state.js';
import { transport } from './transport.js';
import { confirmDialog } from './dialogs.js';
import { preview, cachedPreview, shapeOf, countText, star, removeImages, download, fileName } from './images-data.js';
import { openViewer } from './images-viewer.js';
import { isVideo, clock } from './images-media.js';
import { describe, redraw } from './theme-hooks.js';

const EDGE = 640;
/** Nothing in the wall is narrower or wider than this for its height. */
const clampShape = ([w, h]) => Math.min(2.6, Math.max(0.5, w / h));

let root = null;
let works = null; // null: not read yet
let failed = false;
let shows = 'all'; // 'image', 'video' (once there is one) or 'stars'
let query = '';
let picking = false;
const picked = new Set(); // image paths
let near = null; // IntersectionObserver

export function initWorks(el) {
  root = el;
  setHtml(
    root,
    html`<div class="ig-works-bar"></div><div class="ag-v2-scroll ig-works-scroll"><div class="ig-wall" data-testid="image-works-wall"></div></div>`,
  );
  near = new IntersectionObserver(
    (es) => {
      for (const e of es) {
        if (!e.isIntersecting) continue;
        near.unobserve(e.target);
        load(e.target);
      }
    },
    { root: $('.ig-works-scroll', root), rootMargin: '600px 0px' },
  );
  root.addEventListener('click', onClick);
  root.addEventListener('input', (e) => {
    if (!e.target.matches('.ig-works-find')) return;
    query = e.target.value;
    drawWall();
  });
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    if (picking) endPick();
    else if (query && e.target.matches('.ig-works-find')) {
      query = '';
      e.target.value = '';
      drawWall();
    }
  });
  describe('works-grid', () => ({ props: wallModel(), act: wallActs }));
  on('images-changed', () => shown() && refreshWorks());
  onLang(() => works && draw());
}

const SHOWS = { all: 'ig.all', image: 'ig.v.images', video: 'ig.v.videos', stars: 'ig.starred' };
const shown = () => root?.offsetParent != null;

export function openWorks() {
  endPick();
  draw();
  refreshWorks();
}

export async function refreshWorks() {
  try {
    works = (await transport.call('image_library')) || [];
    failed = false;
  } catch {
    failed = !works;
  }
  const there = new Set((works || []).flatMap((w) => w.images));
  for (const p of [...picked]) if (!there.has(p)) picked.delete(p);
  draw();
}

/** One cell: a generation (its pictures together), or one starred picture. */
function cells() {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = (works || []).filter((w) => {
    if (shows === 'image' ? isVideo(w.images[0]) : shows === 'video' && !isVideo(w.images[0])) return false;
    const s = `${w.prompt} ${w.model} ${w.session_title}`.toLowerCase();
    return words.every((q) => s.includes(q));
  });
  if (shows === 'stars') return found.flatMap((w) => w.images.filter((p) => w.starred?.includes(p)).map((p) => ({ w, cover: p, paths: [p] })));
  return found.map((w) => ({ w, cover: w.starred?.find((p) => w.images.includes(p)) || w.images[0], paths: w.images }));
}

function dayOf(iso) {
  const d = new Date(iso);
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(new Date()) - start(d)) / 86400_000);
  if (days <= 0) return t('ig.today');
  if (days === 1) return t('ig.yesterday');
  const year = d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' };
  return dateFmt(getLang(), { month: 'long', day: 'numeric', ...year }).format(d);
}

function draw() {
  drawBar();
  drawWall();
}

function drawBar() {
  const n = picked.size;
  morph(
    $('.ig-works-bar', root),
    picking
      ? html`<div class="ig-works-inner" data-key="pick">
          <b class="ig-works-n" aria-live="polite">${t(n === 1 ? 'ig.picked1' : 'ig.picked', { n })}</b>
          <button type="button" class="pr-btn" data-wk="pick-star" ${n ? '' : 'disabled'}>${icon('star', 13)}${t('ig.star')}</button>
          <button type="button" class="pr-btn" data-wk="pick-download" ${n ? '' : 'disabled'}>${icon('download', 13)}${t('ig.download')}</button>
          <button type="button" class="pr-btn is-danger-ghost" data-wk="pick-delete" ${n ? '' : 'disabled'}>${icon('trash', 13)}${t('ig.deleteDo')}</button>
          <button type="button" class="pr-btn is-primary" data-wk="pick-end">${t('ig.done')}</button>
        </div>`
      : html`<div class="ig-works-inner" data-key="bar">
          <div class="pr-seg" role="group" aria-label="${t('ig.show')}">
            ${['all', ...(works?.some((w) => isVideo(w.images[0])) ? ['image', 'video'] : []), 'stars'].map((k) => html`<button type="button" data-wk="show" data-v="${k}" data-active="${shows === k}" aria-pressed="${shows === k}">${k === 'stars' ? icon('star', 12) : ''}${t(SHOWS[k])}</button>`)}
          </div>
          <input class="pr-input-field ig-works-find" type="search" spellcheck="false" placeholder="${t('ig.find')}" aria-label="${t('ig.find')}" value="${query}" />
          <button type="button" class="pr-btn" data-wk="pick-start" ${works?.length ? '' : 'disabled'}>${t('ig.pick')}</button>
        </div>`,
  );
}

function cellHtml({ w, cover, paths }) {
  const src = cachedPreview(cover, EDGE);
  const starred = !!w.starred?.includes(cover);
  const on = paths.every((p) => picked.has(p));
  return html`<div class="ig-work" data-key="${cover}" data-path="${cover}" data-gen="${w.id}" data-on="${picking && on}" data-starred="${starred}" style="--ar:${clampShape(shapeOf(w, w.images.indexOf(cover))).toFixed(4)}">
    <button type="button" class="ig-work-open" data-wk="open" title="${w.prompt}" aria-label="${w.prompt}" ${picking ? html`aria-pressed="${on}"` : ''}>${src ? html`<img alt="" src="${src}" />` : html`<img alt="" />`}</button>
    ${isVideo(cover) ? html`<span class="ig-work-n is-film">${icon('play', 11)}${clock(w.seconds || 0)}</span>` : paths.length > 1 ? html`<span class="ig-work-n">${countText(paths.length)}</span>` : ''}
    ${picking
      ? html`<span class="ig-work-tick" aria-hidden="true">${on ? icon('check', 12) : ''}</span>`
      : html`<button type="button" class="ig-work-star" data-wk="star" aria-pressed="${starred}" aria-label="${t(starred ? 'ig.unstar' : 'ig.star')}" title="${t(starred ? 'ig.unstar' : 'ig.star')}">${icon('star', 14)}</button>`}
  </div>`;
}

const emptyNote = () => (works == null ? (failed ? t('ig.worksFailed') : '') : !works.length ? t('ig.worksNone') : query.trim() ? t('ig.worksNoHit', { q: query.trim() }) : t(shows === 'stars' ? 'ig.worksNoStar' : 'ig.worksNone'));

function byDay(list) {
  const days = [];
  for (const c of list) {
    const d = dayOf(c.w.created_at);
    if (days[days.length - 1]?.d !== d) days.push({ d, cells: [] });
    days[days.length - 1].cells.push(c);
  }
  return days;
}

// A theme's `works-grid`. It reads pictures as it needs them (`load`).
function wallModel() {
  const list = cells();
  return {
    note: list.length ? '' : emptyNote(),
    picking,
    days: byDay(list).map((x) => ({
      label: x.d,
      cells: x.cells.map(({ w, cover, paths }) => ({
        gen: w.id,
        path: cover,
        at: w.created_at,
        src: cachedPreview(cover, EDGE) || '',
        ratio: clampShape(shapeOf(w, w.images.indexOf(cover))),
        prompt: w.prompt,
        starred: !!w.starred?.includes(cover),
        selected: picking && paths.every((p) => picked.has(p)),
        video: isVideo(cover),
        mark: isVideo(cover) ? clock(w.seconds || 0) : paths.length > 1 ? countText(paths.length) : '',
      })),
    })),
    labels: { star: t('ig.star'), unstar: t('ig.unstar') },
  };
}

/** Presses `what` in the cell of a picture; `box`: where the theme drew it (the viewer grows out of it). */
function pressCell(path, gen, what, box) {
  const el = [...root.querySelectorAll('.ig-work')].find((c) => c.dataset.path === path && c.dataset.gen === gen);
  if (!el) return;
  if (box) el.getBoundingClientRect = () => DOMRect.fromRect(box);
  el.querySelector(`[data-wk="${what}"]`)?.click();
  delete el.getBoundingClientRect;
}

const wallActs = {
  /** The picture's address; fails when it can't be read. */
  load: (path) => preview(path, EDGE),
  open: (path, gen, box) => pressCell(path, gen, 'open', box),
  star: (path, gen) => pressCell(path, gen, 'star'),
  // Picks or unpicks one, starting to choose several if need be.
  select: (path, gen) => {
    if (!picking) {
      picking = true;
      draw();
    }
    pressCell(path, gen, 'open');
  },
};

function drawWall() {
  const wall = $('.ig-wall', root);
  const list = cells();
  if (!list.length) {
    const text = emptyNote();
    morph(wall, text ? html`<p class="ig-works-note" data-key="note">${text}</p>` : html``);
    return;
  }
  const days = byDay(list);
  morph(wall, html`${days.map((x) => html`<section class="ig-day" data-key="day-${x.d}"><h2>${x.d}</h2><div class="ig-day-wall">${x.cells.map(cellHtml)}</div></section>`)}`);
  for (const el of wall.querySelectorAll('.ig-work')) if (!el.querySelector('img').getAttribute('src')) near.observe(el);
}

async function load(el) {
  const { path } = el.dataset;
  try {
    const src = await preview(path, EDGE);
    if (el.dataset.path === path) el.querySelector('img').src = src;
  } catch {
    el.dataset.broken = 'true';
  }
}

function endPick() {
  picking = false;
  picked.clear();
  if (works) draw();
}

const nameOf = (path) => {
  const w = works.find((x) => x.images.includes(path));
  return { path, name: w ? fileName(w, w.images.indexOf(path)) : undefined };
};

async function onClick(e) {
  const act = e.target.closest('[data-wk]')?.dataset.wk;
  const el = e.target.closest('.ig-work');
  const cell = el && cells().find((c) => c.cover === el.dataset.path && c.w.id === el.dataset.gen);
  switch (act) {
    case 'show':
      shows = e.target.closest('[data-wk]').dataset.v;
      draw();
      $('.ig-works-scroll', root).scrollTop = 0;
      break;
    case 'open':
      if (!cell) break;
      if (picking) {
        const all = cell.paths.every((p) => picked.has(p));
        for (const p of cell.paths) picked[all ? 'delete' : 'add'](p);
        draw();
      } else {
        openViewer(cell.paths.map((path) => ({ path, gen: { ...cell.w }, session: cell.w.session_id })), cell.paths.indexOf(cell.cover), { from: el });
      }
      break;
    case 'star':
      if (cell) star([cell.cover], !cell.w.starred?.includes(cell.cover));
      break;
    case 'pick-start':
      picking = true;
      draw();
      break;
    case 'pick-end':
      endPick();
      break;
    case 'pick-star': {
      if (await star([...picked], true)) endPick();
      break;
    }
    case 'pick-download':
      await download([...picked].map(nameOf));
      endPick();
      break;
    case 'pick-delete': {
      const n = picked.size;
      const ok = await confirmDialog({ title: t('ig.deleteDo'), body: [...picked].some(isVideo) ? t(n === 1 ? 'ig.v.deleteOne' : 'ig.v.deleteMany', { n }) : n === 1 ? t('ig.deleteOne') : t('ig.deleteMany', { n }), confirm: t('ig.deleteDo'), danger: true });
      if (ok && (await removeImages([...picked]))) endPick();
      break;
    }
    default:
  }
}
