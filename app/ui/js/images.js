// Images: a view next to chat for the image and video models of the providers
// that have them (DashScope, OpenRouter, OpenAI, Gemini). A session is a feed of
// generations: a prompt, its images, and what can be done next. Reference images go in the box (picked, dropped,
// pasted, or taken from a result) and the prompt calls them 圖1, 圖2 …. The
// box offers what the chosen model takes (images-data.js `fit`); several
// generations may run at once. A switch in the box turns it to videos, with
// their own choices and price; their jobs belong to the engine and their cards
// are images-video.js. History lives in the sidebar's list; the page
// of all works is images-works.js.
//
// Motion (calm, like the rest of Prism's working signals): while waiting,
// each aspect-correct card is a photograph out of focus (images-wait.js); the
// head has the stage in words, the time, and a neutral hairline that never
// passes 90% on its own. The images come into focus out of it, staggered.

import { describe, redraw, pressOn } from './theme-hooks.js';
import { state, emit, on } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, morph, $, lsGet, lsSet, pace, curve } from './util.js';
import { icon, modelLogo } from './icons.js';
import { t, onLang } from './i18n.js';
import { parseErr, providerLabel } from './providers/core.js';
import { sendKeyHtml } from './composer-parts.js';
import { pending as pendingFile, readFile, readPath, classify, errorText } from './attachments.js';
import {
  preview, imageThumb, cachedThumb, newId, capsOf, fit, refsOf, shapeOf, sizeText, countText, qualityText, usdText, promptParts, withoutRef, imageError, copyImage, download, fileName, star,
} from './images-data.js';
import { openViewer, CARD_EDGE } from './images-viewer.js';
import { initWorks, openWorks } from './images-works.js';
import { wait, handOver, settle } from './images-wait.js';
import { isFilm, isActive, fitVideo, lengths, secsText, costText, usualText, learnFilm, filmBatch, updateFilm, filmError } from './images-video.js';
import { videoIn, stopPreview, keepFrame, keepFirstFrame } from './images-media.js';
import { tellFilm } from './notify.js';
import { isFocused } from './power.js';

export { imageThumb, cachedThumb };

// Style presets: a bundled designed thumbnail + the phrase appended to the prompt.
const STYLES = [
  { k: 'cinema', art: 'url(/assets/styles/cinema.svg)' },
  { k: 'watercolor', art: 'url(/assets/styles/watercolor.svg)' },
  { k: 'render3d', art: 'url(/assets/styles/render3d.svg)' },
  { k: 'flat', art: 'url(/assets/styles/flat.svg)' },
  { k: 'film', art: 'url(/assets/styles/film.svg)' },
  { k: 'neon', art: 'url(/assets/styles/neon.svg)' },
];
/** Generations running at once, at most (providers limit them as well). */
const AT_ONCE = 4;

const STAGES = [
  [0, 'ig.s.compose'],
  [0.3, 'ig.s.light'],
  [0.65, 'ig.s.develop'],
  [1.1, 'ig.s.refine'],
  [1.8, 'ig.s.still'],
  [3.0, 'ig.s.long'],
];

let root;
let feed;
let dock;
let models = []; // [{provider, id, name, caps}]
let modelsReady = false; // the first listing came back: only then can we say there are none
let modelsRun = 0;
let session = null; // current ImageSession (or null for a new one)
// What the person asked for; `now()` is what the chosen model makes of it.
let opts = { model: null, ratio: 'auto', tier: '2K', n: 1, quality: null, seed: null, negative: '' };
// The same for videos. `mode`: what the box makes, 'image' or 'video'.
let mode = 'image';
let film = { model: null, tier: null, ratio: 'auto', seconds: null, audio: true };
let starting = false; // a video is on its way to the engine
let refs = []; // reference images in the box: { id, name, path?, w?, h? } (no path: being read)
let dragging = false; // files are being dragged over the window
let pop = null; // open popover of the box: 'model' | 'size' | 'more' | 'film'
let find = ''; // what is looked for among the models

const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';
/** The box makes videos. */
const filming = () => state.videoModels.length > 0 && (mode === 'video' || !models.length);
const model = () => modelOf(opts.model);
const caps = () => capsOf(model());
const now = () => fit(opts, caps(), refs.length);
const filmModel = () => filmModelOf(film.model);
const filmNow = () => fitVideo(film, filmModel().caps, refs.length);
/** How many pictures the box takes; until the models are known, whatever comes. */
const limits = () => (!modelsReady ? { min: 0, max: 16 } : filming() ? { min: 0, max: filmModel().caps.frames } : caps().refs);

// ── Data ────────────────────────────────────────────────────────────────────

export async function loadImageSessions() {
  try {
    state.imageSessions = (await transport.call('image_sessions')) || [];
  } catch {
    state.imageSessions = [];
  }
  emit('image-sessions');
}

async function loadModels() {
  const run = ++modelsRun;
  // None: the page says so and offers to check again.
  const [list, films] = await Promise.all(['image_models', 'video_models'].map((m) => transport.call(m).then((x) => x || [], () => [])));
  if (run !== modelsRun) return;
  const had = modelsReady && !noModels();
  const first = !modelsReady;
  models = list;
  state.videoModels = films;
  root.dataset.films = String(films.length > 0);
  modelsReady = true;
  const saved = lsGet('imageOpts', null);
  if (saved && first) opts = { ...opts, ...Object.fromEntries(['model', 'ratio', 'tier', 'n', 'quality'].filter((k) => saved[k] != null).map((k) => [k, saved[k]])) };
  if (saved && first) {
    mode = saved.mode === 'video' ? 'video' : 'image';
    film = { ...film, ...saved.film };
  }
  // First of all one that needs nothing but words.
  if (!modelOf(opts.model)) opts.model = models[0] ? key(models.find((m) => !m.caps?.refs.min) || models[0]) : null;
  if (!filmModelOf(film.model)) film.model = films[0] ? key(films[0]) : null;
  renderDock();
  if (root.dataset.empty === 'true' && (first || had === noModels())) renderFeed();
}

const noModels = () => modelsReady && !models.length && !state.videoModels.length;

const key = (m) => `${m.provider}::${m.id}`;
const modelOf = (k) => models.find((m) => key(m) === k) || null;
const filmModelOf = (k) => state.videoModels.find((m) => key(m) === k) || null;

// Learned typical duration per model×count (rolling median of the last 10).
function typicalMs(model, n) {
  const hist = (lsGet('imageTimes', {}) || {})[`${model}|${n}`] || [];
  if (hist.length) {
    const s = [...hist].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }
  const base = /pro/i.test(model || '') ? 25000 : 15000;
  return base * (1 + 0.15 * (n - 1));
}
function learnMs(model, n, ms) {
  const all = lsGet('imageTimes', {}) || {};
  const k = `${model}|${n}`;
  all[k] = [...(all[k] || []), ms].slice(-10);
  lsSet('imageTimes', all);
}

// ── View ────────────────────────────────────────────────────────────────────

export function initImages(el) {
  describe('image-composer', () => ({ props: composerModel(), act: composerActs }));
  root = el;
  setHtml(
    root,
    html`<div class="ag-v2-scroll ig-feed" id="ig-feed"><div class="ig-inner"></div></div>
      <div class="ig-dock"><div class="ig-dock-inner"></div></div>
      <div class="ig-works" data-testid="image-works"></div>
      <input type="file" class="ig-file" accept="image/*" multiple hidden tabindex="-1" data-testid="image-file" />`,
  );
  feed = $('.ig-inner', root);
  dock = $('.ig-dock-inner', root);
  initWorks($('.ig-works', root));
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKey);
  document.addEventListener('keydown', onEscape, true);
  root.addEventListener('input', onInput);
  $('.ig-file', root).addEventListener('change', (e) => {
    addFiles([...e.target.files]);
    e.target.value = '';
  });
  initDrop();
  on('images-reference', (paths) => useAsRefs(paths));
  on('images-animate', (path) => animate(path));
  transport.on((p) => {
    if (!p?.thread_id && p?.event?.type === 'image_job') onJob(p.event.session_id, p.event.generation);
  });
  on('images-open', (id) => emit('open-image', id));
  on('images-changed', async (c) => {
    if (c.removed) refs = refs.filter((r) => !c.removed.includes(r.path));
    renderDock();
    const id = state.activeImage;
    if (id && session) {
      const next = await transport.call('image_session', { id }).catch(() => null);
      if (state.activeImage !== id) return;
      if (next || !pendingFor(id).length) session = next && current(next);
      if (session) renderFeed({ stay: true });
      else newImageSession();
    }
    if (c.removed) loadImageSessions();
  });
  onLang(() => {
    renderDock();
    if (root.dataset.empty === 'true') renderFeed();
    else if (films().length) renderFeed({ stay: true });
  });
  on('parts', () => queueMicrotask(() => { // (the icons may be the theme's; after its parts have gone)
    if (!root.firstElementChild) return;
    renderDock();
    renderFeed({ stay: true });
  }));
  // A provider added, removed or changed in Settings.
  let sig = '';
  on('config', () => {
    const next = JSON.stringify(state.config?.providers || {});
    if (next === sig) return;
    sig = next;
    loadModels();
  });
  loadModels();
  renderFeed();
  renderDock();
}

// The progress ticker only runs while a generation is pending (power: no
// 4 Hz wake-ups when nothing is being generated).
let pendingTimer = 0;
function ensurePendingTimer() {
  if (pendingTimer) return;
  pendingTimer = setInterval(() => {
    if (!state.imagePending.size && !films().length) { clearInterval(pendingTimer); pendingTimer = 0; return; }
    if (!document.hidden) updatePending();
  }, 250);
}

/** Which of its pages the view shows: 'session' or 'works'. */
function setPage(page) {
  state.imagesPage = page;
  root.dataset.page = page;
  pop = null;
}

export async function openImageSession(id) {
  setPage('session');
  state.activeImage = id;
  session = null;
  renderFeed();
  renderDock();
  if (!id) return;
  try {
    const got = current(await transport.call('image_session', { id }));
    if (state.activeImage === id) session = got;
  } catch (e) {
    // One whose first generation is still running isn't written yet.
    if (!pendingFor(id).length) emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
  if (state.activeImage === id) renderFeed();
  emit('image-active');
}

export function newImageSession({ keep = false } = {}) {
  setPage('session');
  state.activeImage = null;
  session = null;
  if (!keep) {
    refs = [];
    opts.seed = null;
    opts.negative = '';
  }
  if (noModels()) loadModels(); // a key added since, or back online
  renderFeed();
  renderDock();
  emit('image-active');
  requestAnimationFrame(() => $('.ig-input', dock)?.focus());
}

export function openImageWorks() {
  stopPreview();
  setPage('works');
  state.activeImage = null;
  session = null;
  emit('image-empty', false);
  openWorks();
  emit('image-active');
}

export function currentImageTitle() {
  if (state.imagesPage === 'works') return t('ig.works');
  return session?.title || pendingFor(state.activeImage)[0]?.prompt || t('ig.new');
}

/** Generations of a session still running, in the order they were sent. */
const pendingFor = (id) => (id ? [...state.imagePending.values()].filter((p) => p.sessionId === id) : []);

/** The open session's videos still being made. */
const films = () => (session?.generations || []).filter(isActive);

/** The prompt with the references it names marked. */
const promptHtml = (g, count) => promptParts(g.prompt, count).map((x) => (typeof x === 'string' ? x : html`<span class="ig-tag">${x.text}</span>`));

function batchHead(g, pending) {
  const m = modelOf(`${g.provider}::${g.model}`);
  const secs = g.elapsed_ms ? Math.round(g.elapsed_ms / 1000) : null;
  const used = refsOf(g);
  return html`
    <header class="ig-head">
      <div class="ig-user">
        ${used.length ? html`<div class="ig-used">${used.map((p, i) => html`<span class="ig-used-one" title="${t('ig.refN', { n: i + 1 })}"><img alt="" data-thumb="${p}" />${used.length > 1 ? html`<i>${i + 1}</i>` : ''}</span>`)}</div>` : ''}
        <p class="ig-prompt">${promptHtml(g, used.length)}</p>
        ${pending ? '' : html`<span class="ig-head-acts">
          <button type="button" class="pr-icon-btn" data-ig="reuse" title="${t('ig.reuse')}" aria-label="${t('ig.reuse')}">${icon('edit', 13)}</button>
          <button type="button" class="pr-icon-btn" data-ig="copy-prompt" title="${t('ig.copyPrompt')}" aria-label="${t('ig.copyPrompt')}">${icon('copy', 13)}</button>
        </span>`}
      </div>
      <div class="ig-meta">
        <span class="ig-model">${modelLogo(g.provider, g.model, 12)}${m?.name || g.model}</span>
        <span>${sizeText(g)}</span><span>${countText(pending || !g.images.length ? g.n : g.images.length)}</span>
        ${g.seed != null ? html`<span title="${g.seed}">${t('ig.seedN', { n: g.seed })}</span>` : ''}
        ${g.negative ? html`<span title="${g.negative}">${t('ig.hasNegative')}</span>` : ''}
        ${g.quality && g.quality !== 'auto' ? html`<span>${t('ig.qualityN', { q: qualityText(g.quality) })}</span>` : ''}
        ${pending ? html`<span class="ig-stage" data-k="ig.s.compose">${t('ig.s.compose')}</span><time class="ig-time"></time>` : ''}
        ${secs != null && !pending && g.images.length ? html`<span>${t('ig.secs', { s: secs })}</span>` : ''}
        ${g.cost ? html`<span title="${t('ig.costTip')}">US$${usdText(g.cost)}</span>` : ''}
      </div>
      ${pending ? html`<div class="ig-bar"><i></i></div>` : ''}
    </header>`;
}

function pendingCard(i, [w, h]) {
  return html`
    <figure class="ig-card" data-state="pending" style="--ar:${w}/${h};--i:${i}" aria-busy="true">
    </figure>`;
}

function doneCard(g, path, i) {
  const [w, h] = shapeOf(g, i);
  const on = !!g.starred?.includes(path);
  return html`
    <figure class="ig-card" data-state="loading" data-path="${path}" data-starred="${on}" style="--ar:${w}/${h};--i:${i}">
      <div class="ig-acts">
        <button type="button" data-ig="star" aria-pressed="${on}" title="${t(on ? 'ig.unstar' : 'ig.star')}" aria-label="${t(on ? 'ig.unstar' : 'ig.star')}">${icon('star', 13)}</button>
        <button type="button" data-ig="reference" title="${t('ig.useRef')}" aria-label="${t('ig.useRef')}">${icon('image', 13)}</button>
        <button type="button" class="ig-animate" data-ig="animate" title="${t('ig.v.animate')}" aria-label="${t('ig.v.animate')}">${icon('film', 13)}</button>
        <button type="button" data-ig="download" title="${t('ig.download')}" aria-label="${t('ig.download')}">${icon('download', 13)}</button>
        <button type="button" data-ig="copy" title="${t('ig.copy')}" aria-label="${t('ig.copy')}">${icon('copy', 13)}</button>
      </div>
    </figure>`;
}

const NEXT = { retry: ['retry', 'ig.retry'], edit: ['reuse', 'ig.editPrompt'], setup: ['setup', 'ig.setup'] };
function errorBlock(g) {
  const e = imageError(g.error);
  const [act, label] = NEXT[e.next];
  return html`<div class="ig-error">${icon('alert-triangle', 14)}<span>${e.text}</span>
    <button type="button" class="pr-btn-ghost" data-ig="${act}">${t(label)}</button></div>`;
}

function batchNode(g, { pending = false, reveal = false } = {}) {
  const sec = document.createElement('section');
  sec.className = 'ig-batch';
  sec.dataset.gen = g.id;
  const n = pending ? g.n : Math.max(1, g.images.length);
  const [w, h] = pending ? g.shape : shapeOf(g);
  setHtml(
    sec,
    html`${batchHead(g, pending)}
      ${g.status === 'error' ? errorBlock(g) : html`<div class="ig-grid" data-n="${n}" data-wide="${w > h}" style="--ratio:${w / h}">
        ${pending ? Array.from({ length: g.n }, (_, i) => pendingCard(i, [w, h])) : g.images.map((p, i) => doneCard(g, p, i))}
      </div>
      ${pending ? '' : html`<div class="ig-next">
        <button type="button" class="pr-btn" data-ig="again" title="${t('ig.againTip')}">${icon('refresh', 13)}${t('ig.again')}</button>
        <button type="button" class="pr-btn" data-ig="refs-all">${icon('image', 13)}${t('ig.asRef')}</button>
      </div>`}`}`,
  );
  if (pending) sec.querySelectorAll('.ig-card').forEach((card, i) => wait(card, g, i, g.references.length ? imageThumb(g.references[0]) : null));
  else sec.querySelectorAll('.ig-card[data-path]').forEach((card, i) => hydrate(card, i, reveal));
  sec.querySelectorAll('img[data-thumb]').forEach((img) => imageThumb(img.dataset.thumb).then((u) => (img.src = u)).catch(() => (img.parentElement.dataset.gone = 'true')));
  return sec;
}

/** A video's node: made by images-video.js, with the page's own way of coming into focus. */
const filmNode = (g, reveal = false) =>
  filmBatch(g, { name: filmModelOf(`${g.provider}::${g.model}`)?.name, reveal: reveal && ((card, img) => (reduce() ? img.animate({ opacity: [0, 1] }, { duration: 200 }) : develop(card, img, 0))) });

async function hydrate(card, i, reveal) {
  try {
    const src = await preview(card.dataset.path, CARD_EDGE);
    const img = new Image();
    img.src = src;
    img.className = 'ig-img';
    img.alt = '';
    await img.decode();
    card.prepend(img);
    card.dataset.state = 'done';
    settle(card, img);
    if (reveal && !reduce()) develop(card, img, i);
    else if (reveal) img.animate({ opacity: [0, 1] }, { duration: 200 });
  } catch {
    card.dataset.state = 'broken';
    settle(card, null);
  }
}

/** Out of the blur of the same colours, into focus. */
function develop(card, img, i) {
  const d = i * 120;
  img.animate(
    [
      { opacity: 0, filter: 'blur(28px)', transform: 'scale(1.05)' },
      { opacity: 1, filter: 'blur(16px)', offset: 0.35 },
      { opacity: 1, filter: 'blur(0px)', transform: 'none' },
    ],
    { duration: 1100, delay: 160 + d, easing: curve('--pr-ease-out', 'cubic-bezier(.23,1,.32,1)'), fill: 'backwards' },
  );
}

function renderFeed({ stay = false } = {}) {
  if (!feed) return;
  const gens = session?.generations || [];
  const pend = pendingFor(state.activeImage);
  const sc = $('#ig-feed', root);
  const top = sc.scrollTop;
  const empty = !gens.length && !pend.length;
  stopPreview();
  if (!empty || !$('.ig-home', feed)) feed.replaceChildren();
  root.dataset.empty = String(empty);
  root.dataset.nomodels = String(noModels());
  if (state.imagesPage !== 'works') emit('image-empty', empty);
  if (empty && noModels()) {
    // Nothing here could be generated: say what is missing and where to add it.
    setHtml(
      feed,
      html`<div class="pr-home ig-home" data-testid="image-nomodels">
        <div class="pr-home-badge"><span class="pr-home-dots"><i></i><i></i><i></i><i></i></span>IMAGE STUDIO</div>
        <h1 class="pr-home-greet">${t('ig.noModelsTitle')}</h1>
        <p class="pr-home-sub">${t('ig.noModels')}</p>
        <div class="ig-setup">
          <button type="button" class="pr-btn is-primary" data-ig="setup">${t('ig.setup')}</button>
          <button type="button" class="pr-btn" data-ig="recheck">${t('ig.recheck')}</button>
        </div>
      </div>`,
    );
    return;
  }
  if (empty) {
    // Same language as the chat home: badge · display greeting · cards, plus
    // image-specific style presets painted in CSS. Only its words change with
    // the switch between images and videos.
    const v = filming() ? 'ig.v.' : 'ig.';
    morph(
      feed,
      html`<div class="pr-home ig-home" data-testid="image-home">
        <div class="pr-home-badge"><span class="pr-home-dots"><i></i><i></i><i></i><i></i></span>IMAGE STUDIO</div>
        <h1 class="pr-home-greet">${t(`${v}hero`)}</h1>
        <p class="pr-home-sub">${t(`${v}heroSub`)}</p>
        <div class="ig-styles" role="list">
          ${STYLES.map(
            (s, i) => html`<button type="button" class="ig-style" role="listitem" data-ig="style" data-k="${s.k}" style="--art:${s.art};--i:${i}">
              <span class="ig-style-art" aria-hidden="true"></span><span class="ig-style-name">${t(`ig.st.${s.k}`)}</span></button>`,
          )}
        </div>
        <div class="pr-home-suggest">${[1, 2, 3, 4].map((n) => html`<button type="button" class="pr-suggest" data-ig="suggest">${icon('sparkle', 13)}<span>${t(`${v}sg${n}`)}</span></button>`)}</div>
      </div>`,
    );
    return;
  }
  // In the order they were sent, the running ones in their places.
  const all = [...gens.map((g) => [Date.parse(g.created_at) || 0, g, false]), ...pend.map((p) => [p.started, p, true])];
  for (const [, g, pending] of all.sort((a, b) => a[0] - b[0])) feed.appendChild(isFilm(g) ? filmNode(g) : batchNode(g, { pending }));
  if (films().length) ensurePendingTimer();
  if (stay) sc.scrollTop = top;
  else scrollBottom();
}

/** At the end of the feed (nearly): only then does it follow what arrives. */
function atBottom() {
  const sc = $('#ig-feed', root);
  return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 48;
}

function scrollBottom() {
  const sc = $('#ig-feed', root);
  requestAnimationFrame(() => (sc.scrollTop = sc.scrollHeight));
}

function updatePending() {
  if (state.view !== 'images' || state.imagesPage === 'works') return;
  for (const p of pendingFor(state.activeImage)) updateOne(p);
  for (const g of films()) {
    const el = batchEl(g.id);
    if (el) updateFilm(el, g);
  }
}

const batchEl = (id) => feed?.querySelector(`.ig-batch[data-gen="${id}"]`);

function updateOne(pend) {
  const el = batchEl(pend.id);
  if (!el) return;
  const ms = Date.now() - pend.started;
  const m = pend.typical;
  // asymptotic: 60% at the typical time, never past 90% on its own
  const p = Math.min(0.9, 0.9 * (1 - Math.exp((-ms * Math.log(3)) / m)));
  const bar = el.querySelector('.ig-bar');
  if (bar) {
    bar.style.setProperty('--p', p.toFixed(3));
    bar.dataset.long = String(ms > 2.5 * m);
  }
  let stage = STAGES[0][1];
  for (const [f, k] of STAGES) if (ms >= f * m) stage = k;
  const secs = Math.floor(ms / 1000);
  const timeTxt = secs >= 60 ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : t('ig.secs', { s: secs });
  const st = el.querySelector('.ig-stage');
  if (st.dataset.k !== stage) {
    st.dataset.k = stage;
    st.textContent = t(stage);
    if (!reduce()) st.animate([{ opacity: 0 }, { opacity: 1 }], { duration: pace(240), easing: 'ease-out' });
  }
  const tm = el.querySelector('.ig-time');
  tm.textContent = timeTxt;
  tm.classList.toggle('on', ms > 3000);
}

// ── The box ─────────────────────────────────────────────────────────────────

/** Why the references don't fit the model, or ''. */
function refProblem() {
  const { min, max } = limits();
  if (filming()) return refs.length <= max ? '' : max ? t(max > 1 ? 'ig.v.framesOver' : 'ig.v.framesOver1', { n: max, k: refs.length - max }) : t('ig.v.framesNone');
  if (refs.length > max) return max ? t('ig.refsOver', { n: max, k: refs.length - max }) : t('ig.refsNone');
  if (refs.length < min) return t('ig.refsMin', { n: min });
  return '';
}

const optHtml = (act, v, label, on, off = '') => html`<button type="button" data-ig="${act}" data-v="${v}" aria-pressed="${on}" ${off ? html`disabled title="${off}"` : ''}>${label}</button>`;

function sizePopHtml() {
  const c = caps();
  const s = now();
  const ratios = c.ratios.length ? [...(c.auto ? ['auto'] : []), ...c.ratios] : [];
  const usd = !s.free && c.tiers.find((x) => x.id === s.tier)?.usd;
  const glyph = (r) => {
    const [w, h] = r.split(':').map(Number);
    return html`<i class="ig-ratio-glyph" style="--rw:${w};--rh:${h}"></i>`;
  };
  return html`<div class="ig-menu ig-pop" role="dialog" aria-label="${t('ig.sizePop')}" data-key="pop-size" data-testid="image-size-pop">
    ${ratios.length ? html`<section><h5>${t('ig.ratio')}</h5><div class="ig-opts">${ratios.map((r) => optHtml('pick-ratio', r, r === 'auto' ? t('ig.auto') : html`${glyph(r)}${r}`, s.ratio === r))}</div>
      ${s.ratio === 'auto' ? html`<small>${t(refs.length && c.auto === 'tier' ? 'ig.autoRef' : 'ig.autoFree')}</small>` : ''}</section>` : ''}
    ${c.tiers.length > 1
      ? html`<section><h5>${t('ig.tier')}</h5><div class="ig-opts">${c.tiers.map((x) => {
          const off = s.free ? t('ig.tierFree') : x.text_only && refs.length ? t('ig.tierText', { t: x.id }) : '';
          return optHtml('pick-tier', x.id, x.id, !s.free && s.tier === x.id, off);
        })}</div>
        ${s.free ? html`<small>${t('ig.tierFree')}</small>` : refs.length && c.tiers.some((x) => x.text_only) ? html`<small>${t('ig.tierText', { t: c.tiers.find((x) => x.text_only).id })}</small>` : ''}</section>`
      : ''}
    ${c.count > 1 ? html`<section><h5>${t('ig.countLabel')}</h5><div class="ig-opts">${Array.from({ length: c.count }, (_, i) => optHtml('pick-count', i + 1, i + 1, s.n === i + 1))}</div></section>` : ''}
    ${usd ? html`<small class="ig-pop-note">${t('ig.costEach', { usd: usdText(usd) })}</small>` : ''}
    ${c.known ? '' : html`<small class="ig-pop-note">${t('ig.unknown')}</small>`}
  </div>`;
}

function morePopHtml() {
  const c = caps();
  return html`<div class="ig-menu ig-pop" role="dialog" aria-label="${t('ig.more')}" data-key="pop-more" data-testid="image-more-pop">
    ${c.quality?.length
      ? html`<section><h5>${t('ig.quality')}</h5><div class="ig-opts">${c.quality.map((q) => optHtml('pick-quality', q, qualityText(q), now().quality === q))}</div>
          <small>${t('ig.qualityTip')}</small></section>`
      : ''}
    ${c.seed
      ? html`<section><h5>${t('ig.seed')}</h5>
          <div class="ig-seed"><input class="pr-input-field ig-seed-in" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="10" placeholder="${t('ig.seedAny')}" aria-label="${t('ig.seed')}" value="${opts.seed ?? ''}" />
            <button type="button" class="pr-btn" data-ig="${opts.seed == null ? 'seed-roll' : 'seed-clear'}">${t(opts.seed == null ? 'ig.seedRoll' : 'ig.seedClear')}</button></div>
          <small>${t('ig.seedTip')}</small></section>`
      : ''}
    ${c.negative
      ? html`<section><h5>${t('ig.negative')}</h5>
          <textarea class="pr-input-field ig-negative" rows="2" maxlength="${c.negative}" spellcheck="false" placeholder="${t('ig.negativePh')}" aria-label="${t('ig.negative')}">${opts.negative}</textarea></section>`
      : ''}
  </div>`;
}

function filmPopHtml() {
  const m = filmModel();
  const c = m.caps;
  const s = filmNow();
  const glyph = (r) => {
    const [w, h] = r.split(':').map(Number);
    return html`<i class="ig-ratio-glyph" style="--rw:${w};--rh:${h}"></i>`;
  };
  const { min, max, only } = lengths(c, refs.length);
  return html`<div class="ig-menu ig-pop" role="dialog" aria-label="${t('ig.v.sizePop')}" data-key="pop-film" data-testid="video-size-pop">
    <section><h5>${t('ig.ratio')}</h5><div class="ig-opts">${['auto', ...c.ratios].map((r) => optHtml('pick-ratio', r, r === 'auto' ? t(refs.length ? 'ig.v.asFrame' : 'ig.auto') : html`${glyph(r)}${r}`, s.ratio === r))}</div></section>
    <section><h5>${t('ig.tier')}</h5><div class="ig-opts">${c.tiers.map((x) => optHtml('pick-tier', x.id, x.id, s.tier === x.id))}</div></section>
    ${only
      ? html`<section data-key="only"><h5>${t('ig.v.length')}</h5><div class="ig-opts">${only.map((n) => optHtml('pick-seconds', n, secsText(n), s.seconds === n))}</div></section>`
      : html`<section data-key="range"><h5>${t('ig.v.length')}<output>${secsText(s.seconds)}</output></h5>
      <input type="range" class="ig-range" min="${min}" max="${max}" step="1" value="${s.seconds}" aria-label="${t('ig.v.length')}" aria-valuetext="${secsText(s.seconds)}" style="--at:${(s.seconds - min) / (max - min)}" />
      ${max < c.seconds.max ? html`<small>${t('ig.v.between', { n: max })}</small>` : ''}</section>`}
    ${c.loud ? html`<small class="ig-pop-note">${t('ig.v.loud')}</small>` : ''}
    <small class="ig-pop-note">${costText(m, s) ? `${costText(m, s)}${m.price === 'listed' ? ` · ${t('ig.v.costNote')}` : ''}` : t('ig.v.costUnknown')}</small>
  </div>`;
}

/** The first and the last picture of a video, each in its place. */
function framesHtml() {
  const { max } = limits();
  if (!max && !refs.length) return '';
  const problem = refProblem();
  const label = (i) => (i ? t('ig.v.last') : t('ig.v.first'));
  // The last one has a meaning only after a first.
  const free = refs.length < max && (!refs.length || refs[refs.length - 1].path);
  return html`<div class="ig-tray is-frames" data-key="frames" data-problem="${!!problem}" data-testid="video-frames">
    ${refs.map((r, i) => {
      const src = r.path && cachedThumb(r.path);
      return html`<figure class="ig-frame" data-key="ref-${r.id}"><div class="ig-ref" data-ref="${r.id}" data-state="${r.path ? 'ready' : 'loading'}" data-over="${i >= max}">
        <span class="ig-ref-pic">${src ? html`<img alt="" src="${src}" />` : html`<img alt="" />`}</span>
        <button type="button" class="ig-ref-x" data-ig="ref-remove" aria-label="${t('ig.refRemove', { n: label(i) })}" title="${t('ig.refRemove', { n: label(i) })}">${icon('x', 10)}</button>
      </div><figcaption>${i < max ? label(i) : ''}</figcaption></figure>`;
    })}
    ${free ? html`<figure class="ig-frame" data-key="ref-add"><button type="button" class="ig-ref-add" data-ig="ref-add" title="${t('ig.v.add', { n: label(refs.length) })}" aria-label="${t('ig.v.add', { n: label(refs.length) })}">${icon('plus', 16)}</button>
      <figcaption>${label(refs.length)}<em>${t('ig.v.optional')}</em></figcaption></figure>` : ''}
    ${problem ? html`<span class="ig-tray-note" data-key="note" role="status">${problem}</span>` : ''}
  </div>`;
}

function trayHtml() {
  if (filming()) return framesHtml();
  const { min, max } = limits();
  if (!refs.length && !min) return '';
  const problem = refProblem();
  return html`<div class="ig-tray" data-key="tray" data-problem="${!!problem}" data-testid="image-tray">
    ${refs.map((r, i) => {
      const src = r.path && cachedThumb(r.path);
      const name = t('ig.refN', { n: i + 1 });
      return html`<div class="ig-ref" data-key="ref-${r.id}" data-ref="${r.id}" data-state="${r.path ? 'ready' : 'loading'}" data-over="${i >= max}">
        <button type="button" class="ig-ref-pic" data-ig="ref-name" title="${t('ig.refInsert', { n: name })}" aria-label="${t('ig.refInsert', { n: name })}" ${r.path ? '' : 'disabled'}>${src ? html`<img alt="" src="${src}" />` : html`<img alt="" />`}</button>
        <i aria-hidden="true">${i + 1}</i>
        <button type="button" class="ig-ref-x" data-ig="ref-remove" aria-label="${t('ig.refRemove', { n: name })}" title="${t('ig.refRemove', { n: name })}">${icon('x', 10)}</button>
      </div>`;
    })}
    ${refs.length < max ? html`<button type="button" class="ig-ref-add" data-key="ref-add" data-ig="ref-add" title="${t('ig.refAdd')}" aria-label="${t('ig.refAdd')}">${icon('plus', 16)}</button>` : ''}
    <span class="ig-tray-note" data-key="note" role="status">${problem || (modelsReady ? t('ig.refsCount', { k: refs.length, n: max }) : '')}</span>
  </div>`;
}

/** The models: with a search when there are many, under their providers when several. */
function modelMenuHtml(list, m) {
  const q = find.trim().toLowerCase();
  const hits = list.filter((x) => `${x.maker || ''} ${x.name || ''} ${x.id} ${providerLabel(x.provider)}`.toLowerCase().includes(q));
  const several = new Set(list.map((x) => x.provider)).size > 1;
  const from = (pid) => hits.filter((x) => x.provider === pid);
  const row = (x) => html`<button type="button" role="menuitemradio" aria-checked="${x === m}" data-key="${key(x)}" data-glide-row data-ig="pick-model" data-v="${key(x)}" data-on="${x === m}" title="${x.id}">
    ${modelLogo(x.provider, x.id, 15)}<span>${x.name || x.id}</span>${x.maker ? html`<em>${x.maker}</em>` : ''}${x === m ? icon('check', 13) : ''}</button>`;
  return html`<div class="ig-menu ig-models" data-key="pop-model">
    ${list.length > 10 ? html`<input class="pr-input-field ig-find" data-key="find" type="text" autocomplete="off" spellcheck="false" placeholder="${t('ig.findModel')}" aria-label="${t('ig.findModel')}" value="${find}" data-testid="image-model-find" />` : ''}
    <div class="ig-models-list" role="menu" data-key="list" data-glide-host>
      ${[...new Set(hits.map((x) => x.provider))].map((pid) => html`${several ? html`<h6 data-key="h-${pid}">${providerLabel(pid)}</h6>` : ''}${from(pid).map(row)}`)}
      ${hits.length ? '' : html`<p data-key="none">${t('ig.worksNoHit', { q: find.trim() })}</p>`}
    </div>
  </div>`;
}

const chipHtml = (id, label, cls, title) => html`<button type="button" class="pr-composer__chip ${cls}" data-ig="pop" data-v="${id}" aria-haspopup="dialog" aria-expanded="${pop === id}" title="${title}">${label}</button>`;

/** The bar's right side for images: size, Advanced, send. */
function imageEndHtml(m, blocked) {
  const c = caps();
  const s = now();
  const full = state.imagePending.size >= AT_ONCE;
  const typical = Math.round(typicalMs(m?.id, s.n) / 1000);
  const good = !!s.quality && s.quality !== c.quality[0];
  const changed = (s.seed != null) + !!s.negative + good;
  const sizeLabel = [!c.ratios.length ? '' : s.ratio === 'auto' ? t('ig.auto') : s.ratio, c.tiers.length > 1 && !s.free ? s.tier : '', c.count > 1 ? countText(s.n) : ''].filter(Boolean).join(' · ');
  const more = [c.quality?.length && 'ig.quality', c.seed && 'ig.seed', c.negative && 'ig.negative'].filter(Boolean);
  return html`${sizeLabel ? html`<div class="ig-model-wrap" data-key="size">${chipHtml('size', html`<span>${sizeLabel}</span>`, 'ig-size-btn', t('ig.sizePop'))}${pop === 'size' ? sizePopHtml() : ''}</div>` : ''}
    ${more.length ? html`<div class="ig-model-wrap" data-key="more">${chipHtml('more', html`<span>${changed ? t('ig.moreN', { n: changed }) : t('ig.more')}</span>`, 'ig-more-btn', more.map((k) => t(k)).join(t('ig.comma')))}${pop === 'more' ? morePopHtml() : ''}</div>` : ''}
    ${sendKeyHtml({
      hook: 'data-ig="generate"',
      testid: 'image-generate',
      label: full ? t('ig.full', { n: AT_ONCE }) : t('ig.generate'),
      title: full ? t('ig.full', { n: AT_ONCE }) : `${t('ig.generate')} · ${t('ig.typical', { s: typical })} · Enter`,
      disabled: blocked || full,
    })}`;
}

/** And for videos: what it costs and takes, its choices, its sound, send. */
function filmEndHtml(m, blocked) {
  const s = filmNow();
  const facts = [costText(m, s), usualText(m.id, s.tier, s.seconds)].filter(Boolean);
  const label = [s.ratio === 'auto' ? t(refs.length ? 'ig.v.asFrame' : 'ig.auto') : s.ratio, s.tier, secsText(s.seconds)].join(' · ');
  return html`<span class="ig-facts" data-key="facts" data-testid="video-facts">${facts.map((x) => html`<span>${x}</span>`)}</span>
    <div class="ig-model-wrap" data-key="film">${chipHtml('film', html`<span>${label}</span>`, 'ig-size-btn', t('ig.v.sizePop'))}${pop === 'film' ? filmPopHtml() : ''}</div>
    ${m.caps.audio ? html`<button type="button" class="pr-composer__chip ig-sound" data-key="sound" data-ig="sound" aria-pressed="${s.audio}" title="${t('ig.v.soundTip')}"><span>${t(s.audio ? 'ig.v.soundOn' : 'ig.v.soundOff')}</span></button>` : ''}
    ${sendKeyHtml({ hook: 'data-ig="generate"', testid: 'image-generate', label: t('ig.generate'), title: [t('ig.generate'), ...facts, 'Enter'].join(' · '), disabled: blocked || starting })}`;
}

// ── A theme's message box (part `image-composer`) ───────────────────────────

/** The choices of the size pop-overs, as data. */
function choices() {
  const v = filming();
  const m = v ? filmModel() : model();
  if (!m) return [];
  const row = (id, label, value, options) => ({ id, label, value, options });
  const opt = (value, label, off = '') => ({ value, label, disabled: !!off, why: off });
  if (v) {
    const c = m.caps;
    const s = filmNow();
    const { min, max, only } = lengths(c, refs.length);
    return [
      row('ratio', t('ig.ratio'), s.ratio, ['auto', ...c.ratios].map((r) => opt(r, r === 'auto' ? t(refs.length ? 'ig.v.asFrame' : 'ig.auto') : r))),
      row('tier', t('ig.tier'), s.tier, c.tiers.map((x) => opt(x.id, x.id))),
      only
        ? row('seconds', t('ig.v.length'), s.seconds, only.map((n) => opt(n, secsText(n))))
        : { ...row('seconds', t('ig.v.length'), s.seconds, []), min, max, text: secsText(s.seconds) },
    ];
  }
  const c = caps();
  const s = now();
  const ratios = c.ratios.length ? [...(c.auto ? ['auto'] : []), ...c.ratios] : [];
  return [
    ratios.length && row('ratio', t('ig.ratio'), s.ratio, ratios.map((r) => opt(r, r === 'auto' ? t('ig.auto') : r))),
    c.tiers.length > 1 && row('tier', t('ig.tier'), s.free ? '' : s.tier, c.tiers.map((x) => opt(x.id, x.id, s.free ? t('ig.tierFree') : x.text_only && refs.length ? t('ig.tierText', { t: x.id }) : ''))),
    c.count > 1 && row('count', t('ig.countLabel'), s.n, Array.from({ length: c.count }, (_, i) => opt(i + 1, String(i + 1)))),
    c.quality?.length && row('quality', t('ig.quality'), s.quality, c.quality.map((q) => opt(q, qualityText(q)))),
  ].filter(Boolean);
}

function composerModel() {
  const v = filming();
  const m = v ? filmModel() : model();
  const list = v ? state.videoModels : models;
  const c = v ? null : caps();
  const full = state.imagePending.size >= AT_ONCE;
  const maxRefs = limits().max;
  return {
    mode: v ? 'video' : 'image',
    modes: models.length && state.videoModels.length ? [{ value: 'image', label: t('ig.v.images') }, { value: 'video', label: t('ig.v.videos') }] : null,
    prompt: $('.ig-input', dock)?.value || '',
    placeholder: $('.ig-input', dock)?.placeholder || '',
    busy: pendingFor(state.activeImage).length > 0,
    canSend: !!m && !refProblem() && refs.every((r) => r.path) && !(v ? starting : full),
    models: list.map((x) => ({ value: key(x), label: x.name || x.id, icon: modelLogo(x.provider, x.id, 16).s, group: providerLabel(x.provider), current: x === m })),
    options: choices(),
    seed: c?.seed ? { value: opts.seed } : null,
    negative: c?.negative ? { value: opts.negative, max: c.negative } : null,
    sound: v && m?.caps.audio ? filmNow().audio : null,
    refs: refs.map((r, i) => ({ index: i, src: (r.path && cachedThumb(r.path)) || '', loading: !r.path })),
    canAddRef: refs.length < maxRefs,
    dragging,
    problem: refProblem() || '',
    labels: {
      send: full ? t('ig.full', { n: AT_ONCE }) : t('ig.generate'), model: t(v ? 'ig.v.model' : 'ig.model'), setup: t('ig.setup'), addRef: t('ig.refAdd'),
      seed: t('ig.seed'), seedAny: t('ig.seedAny'), seedRoll: t('ig.seedRoll'), seedClear: t('ig.seedClear'), negative: t('ig.negative'), negativePlaceholder: t('ig.negativePh'),
      sound: t('ig.v.soundTip'), size: t(v ? 'ig.v.sizePop' : 'ig.sizePop'), more: t('ig.more'), drop: t(v ? 'ig.v.drop' : 'ig.drop'),
    },
  };
}

/** What Prism's own click handler is asked for, without its button. */
const press = (data) => pressOn(root, data);

/** The same as typing in Prism's own field. */
function type(selector, value) {
  const el = $(selector, dock);
  if (!el) return false;
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

const composerActs = {
  setPrompt: (text) => type('.ig-input', text),
  send: () => generate(),
  setMode,
  model(value) {
    (filming() ? film : opts).model = value;
    saveOpts();
    renderDock();
  },
  option: (id, value) => press({ ig: `pick-${id}`, v: String(value) }),
  sound: () => press({ ig: 'sound' }),
  seed(value) {
    opts.seed = value === '' || value == null ? null : Math.min(2147483647, +value);
    renderDock();
  },
  seedRoll: () => press({ ig: 'seed-roll' }),
  negative(text) {
    opts.negative = String(text);
    renderDock();
  },
  addRef: () => press({ ig: 'ref-add' }),
  removeRef: (i) => refs[i] && removeRef(refs[i].id),
  setup: () => press({ ig: 'setup' }),
};

function renderDock() {
  if (!dock) return;
  const v = filming();
  const m = v ? filmModel() : model();
  const list = v ? state.videoModels : models;
  const running = pendingFor(state.activeImage).length > 0;
  const draft = $('.ig-input', dock)?.value || '';
  const blocked = !m || !!refProblem() || refs.some((r) => !r.path);
  const follow = root.dataset.empty !== 'true' && atBottom();
  const seg = (k, label) => html`<button type="button" data-ig="mode" data-v="${k}" data-active="${v === (k === 'video')}" aria-pressed="${v === (k === 'video')}">${label}</button>`;
  morph(
    dock,
    html`
      <div class="ig-composer ag-prism-rim pr-composer" data-keep-style data-prism-tier="1" data-busy="${running}" data-mode="${v ? 'video' : 'image'}" data-testid="image-composer">
        ${trayHtml()}
        <textarea class="ig-input pr-composer__input" data-key="input" data-keep-style rows="1" spellcheck="false" placeholder="${t(v ? (refs.length ? 'ig.v.phFrame' : 'ig.v.ph') : refs.length ? 'ig.phEdit' : 'ig.ph')}">
${draft}</textarea>
        <div class="ig-tools pr-composer__bar" data-key="bar">
          ${models.length && state.videoModels.length ? html`<div class="pr-seg ig-mode" role="group" data-key="mode" aria-label="${t('ig.v.switch')}" data-testid="image-mode">${seg('image', t('ig.v.images'))}${seg('video', t('ig.v.videos'))}</div>` : ''}
          ${!v && caps().refs.max ? html`<button type="button" class="pr-composer__plus" data-key="plus" data-ig="ref-add" data-testid="image-plus" title="${t('ig.refAdd')}" aria-label="${t('ig.refAdd')}">${icon('plus', 16)}</button>` : ''}
          <div class="ig-model-wrap" data-key="model">
            <button type="button" class="pr-composer__chip is-pill ig-model-btn" data-ig="${list.length ? 'pop' : 'setup'}" data-v="model" aria-expanded="${pop === 'model'}" ${list.length ? html`aria-haspopup="menu"` : ''} title="${t(v ? 'ig.v.model' : 'ig.model')}" ${modelsReady ? '' : 'disabled'}>
              ${m ? modelLogo(m.provider, m.id, 14) : icon('palette', 13)}<span>${m?.name || m?.id || t(modelsReady ? 'ig.setup' : 'ig.model')}</span>${m ? icon('chevron-down', 11) : ''}
            </button>
            ${pop === 'model'
              ? modelMenuHtml(list, m)
              : ''}
          </div>
          <div class="pr-composer__end ig-tools-end" data-key="end">
            ${v ? filmEndHtml(m, blocked) : imageEndHtml(m, blocked)}
          </div>
        </div>
        <div class="pr-drop-veil" data-key="veil" aria-hidden="true"><span>${icon('image', 15)}${t(v ? 'ig.v.drop' : 'ig.drop')}</span></div>
      </div>`,
  );
  autosize($('.ig-input', dock));
  redraw('image-composer');
  if (follow) scrollBottom(); // the box may have grown
  for (const r of refs) if (r.path && !cachedThumb(r.path) && !r.asked) {
    r.asked = true;
    imageThumb(r.path).then(renderDock).catch(() => {});
  }
}

/** The box makes images or videos; what is written and put in stays. */
function setMode(next) {
  if (mode === next) return;
  mode = next;
  pop = null;
  saveOpts();
  renderDock();
  if (root.dataset.empty === 'true') renderFeed();
}

function setPrompt(text) {
  const ta = $('.ig-input', dock);
  ta.value = text;
  autosize(ta);
  ta.focus();
}

// ── Reference images ────────────────────────────────────────────────────────

const fullText = (max) => (filming() ? t(max > 1 ? 'ig.v.framesFull' : max ? 'ig.v.framesFull1' : 'ig.v.framesNone') : max ? t('ig.refsFull', { n: max }) : t('ig.refsNone'));

/** How many more may be added; says why when none. */
function room() {
  const { max } = limits();
  if (refs.length >= max) emit('toast', { level: 'warning', text: fullText(max) });
  return Math.max(0, max - refs.length);
}

/** Images already in the library (results). */
function useAsRefs(paths) {
  if (state.imagesPage === 'works') newImageSession({ keep: true });
  const add = paths.filter((p) => !refs.some((r) => r.path === p));
  if (add.length) {
    const left = room();
    refs.push(...add.slice(0, left).map((path) => ({ id: newId(), path })));
    if (left && add.length > left) emit('toast', { level: 'warning', text: fullText(limits().max) });
  }
  renderDock();
  $('.ig-input', dock).focus();
}

/** A picture of the library as the first frame of a video. */
function animate(path) {
  if (state.imagesPage === 'works') newImageSession({ keep: true });
  refs = [{ id: newId(), path }];
  // Not every one starts from a picture.
  if (!filmModel()?.caps.frames) film.model = key(state.videoModels.find((m) => m.caps.frames) || state.videoModels[0]);
  setMode('video');
  renderDock();
  $('.ig-input', dock).focus();
}

function addFiles(files) {
  addRefs(files.map((f) => ({ name: f.name, size: f.size, mime: f.type, read: () => readFile(f) })));
}
function addPaths(paths) {
  addRefs(paths.map((p) => ({ name: String(p).split(/[\\/]/).pop(), read: () => readPath(p) })));
}
async function addRefs(list) {
  const pics = list.filter((f) => classify(f.name || 'x.png', f.mime || '') === 'image');
  if (pics.length < list.length) emit('toast', { level: 'warning', text: t('ig.onlyImages') });
  if (!pics.length) return;
  const left = room();
  if (left && pics.length > left) emit('toast', { level: 'warning', text: fullText(limits().max) });
  const items = pics.slice(0, left).map((f) => ({ ...pendingFile(f.name, f.size, f.mime), read: f.read }));
  refs.push(...items);
  renderDock();
  await Promise.all(
    items.map(async (r) => {
      try {
        const f = await r.read();
        const kept = await transport.call('image_add_reference', { data: f.data });
        // The same picture twice is one.
        if (refs.some((x) => x !== r && x.path === kept.path)) refs = refs.filter((x) => x !== r);
        else Object.assign(r, { path: kept.path, w: kept.width, h: kept.height });
      } catch (e) {
        refs = refs.filter((x) => x !== r);
        const s = e?.message ?? String(e);
        const why = /too_small/.test(s) ? t('ig.refSmall') : /too_narrow/.test(s) ? t('ig.refNarrow') : errorText(e?.code || 'read_failed');
        emit('toast', { level: 'error', text: `${r.name}：${why}` });
      }
      renderDock();
    }),
  );
}

function removeRef(id) {
  const i = refs.findIndex((r) => r.id === id);
  if (i < 0) return;
  const ta = $('.ig-input', dock);
  if (!filming()) ta.value = withoutRef(ta.value, i + 1, refs.length);
  refs.splice(i, 1);
  renderDock();
}

/** Puts 「圖2」 where the cursor is. */
function nameRef(id) {
  const n = refs.findIndex((r) => r.id === id) + 1;
  if (!n) return;
  const ta = $('.ig-input', dock);
  const before = ta.value.slice(0, ta.selectionStart);
  const text = t('ig.refN', { n });
  const latin = /[a-z]$/i.test(text.replace(/\s?\d+$/, ''));
  ta.setRangeText(latin && before && !/\s$/.test(before) ? ` ${text} ` : latin ? `${text} ` : text, ta.selectionStart, ta.selectionEnd, 'end');
  autosize(ta);
  ta.focus();
}

// Files dragged over the window or pasted. The browser gives DOM files; the
// Tauri window takes file drops itself and gives their paths.
function initDrop() {
  let last = 0;
  let depth = 0;
  const here = () => state.view === 'images' && state.imagesPage !== 'works' && !noModels() && !document.querySelector('.ig-lightbox');
  const veil = (on) => {
    $('.ig-composer', dock)?.setAttribute('data-drop', String(!!on));
    if (dragging === !!on) return;
    dragging = !!on;
    redraw('image-composer');
  };
  const files = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const take = (add, list) => {
    if (!here() || !list.length || Date.now() - last < 600) return;
    last = Date.now();
    add(list);
    $('.ig-input', dock).focus();
  };
  document.addEventListener('dragenter', (e) => {
    if (!files(e) || !here()) return;
    e.preventDefault();
    depth++;
    veil(true);
  });
  document.addEventListener('dragover', (e) => {
    if (!files(e) || !here()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('dragleave', (e) => {
    if (!files(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth || !e.relatedTarget) {
      depth = 0;
      veil(false);
    }
  });
  document.addEventListener('drop', (e) => {
    if (!files(e)) return;
    depth = 0;
    veil(false);
    if (!here()) return;
    e.preventDefault();
    take(addFiles, [...e.dataTransfer.files]);
  });
  root.addEventListener('paste', (e) => {
    const list = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!list.length || !here()) return;
    e.preventDefault();
    addFiles(list);
  });
  const ev = window.__TAURI__?.event;
  if (ev?.listen) {
    ev.listen('tauri://drag-enter', (e) => here() && (e.payload?.paths?.length ?? 1) && veil(true)).catch(() => {});
    ev.listen('tauri://drag-leave', () => veil(false)).catch(() => {});
    ev.listen('tauri://drag-drop', (e) => {
      veil(false);
      take(addPaths, e.payload?.paths || []);
    }).catch(() => {});
  }
}

function autosize(ta) {
  ta.style.height = 'auto';
  // Grows to the composer's own limit (composer-box.css), as every box does.
  const max = parseFloat(getComputedStyle(ta).maxHeight) || 380;
  ta.style.height = `${Math.min(max, ta.scrollHeight)}px`;
}

function saveOpts() {
  lsSet('imageOpts', { model: opts.model, ratio: opts.ratio, tier: opts.tier, n: opts.n, quality: opts.quality, mode, film });
}

/** The shape to wait with: what was asked, else the last reference's. */
function waitShape(g) {
  if (g.ratio !== 'auto') return shapeOf(g);
  const r = refs[refs.length - 1];
  return r?.w ? [r.w, r.h] : [1, 1];
}

/** Sends what is in the box, or `redo`: an earlier generation once more. */
async function generate(redo = null) {
  if (redo ? isFilm(redo) : filming()) return generateFilm(redo);
  const ta = $('.ig-input', dock);
  const m = redo ? modelOf(`${redo.provider}::${redo.model}`) : model();
  const prompt = (redo ? redo.prompt : ta.value).trim();
  if (redo && !m) {
    emit('toast', { level: 'warning', text: t('ig.modelGone', { m: redo.model }) });
    return;
  }
  if (!prompt || !m) return;
  if (state.imagePending.size >= AT_ONCE) {
    emit('toast', { level: 'info', text: t('ig.full', { n: AT_ONCE }) });
    return;
  }
  const references = redo ? refsOf(redo) : refs.map((r) => r.path);
  if (!redo && (refProblem() || references.some((p) => !p))) return;
  // An older generation has no resolution; its size said the shape.
  const wish = redo ? { ratio: redo.ratio || sizeText(redo), tier: redo.tier || '1K', n: redo.n, negative: redo.negative, quality: redo.quality } : opts;
  const s = fit(wish, capsOf(m), references.length);
  const sessionId = state.activeImage || newId();
  const fresh = !state.activeImage;
  state.activeImage = sessionId;
  const pend = {
    id: `tmp-${newId()}`, sessionId, prompt, provider: m.provider, model: m.id, size: s.free ? '' : s.tier, tier: s.tier, ratio: s.ratio, n: s.n, references,
    seed: s.seed, negative: s.negative, quality: s.quality, started: Date.now(), typical: typicalMs(m.id, s.n), images: [],
  };
  pend.shape = redo?.dims?.[0] || waitShape(pend);
  state.imagePending.set(pend.id, pend);
  ensurePendingTimer();
  emit('image-busy', true);
  if (!redo) {
    ta.value = '';
    refs = [];
  }
  pop = null;
  renderDock();
  if (!session?.generations?.length && pendingFor(sessionId).length === 1) renderFeed();
  else {
    feed.appendChild(batchNode(pend, { pending: true }));
    scrollBottom();
  }
  if (fresh) emit('image-active');
  emit('image-sessions');
  const viewing = () => state.activeImage === sessionId && state.imagesPage !== 'works';
  try {
    const res = await transport.call('image_generate', {
      session_id: sessionId, provider: m.provider, model: m.id, prompt, tier: s.tier, ratio: s.ratio, n: s.n, references, seed: s.seed, negative: s.negative || null, quality: s.quality,
    });
    state.imagePending.delete(pend.id);
    const g = res.generation;
    const got = g.images.length;
    if (g.status === 'done') learnMs(m.id, s.n, g.elapsed_ms);
    if (viewing()) {
      const follow = atBottom();
      session = current(res.session);
      const node = batchEl(pend.id);
      const done = batchNode(g, { reveal: true });
      if (node) {
        const was = node.querySelectorAll('.ig-card');
        done.querySelectorAll('.ig-card').forEach((card, i) => handOver(was[i], card));
        node.replaceWith(done);
      }
      else feed.appendChild(done);
      if (follow) scrollBottom();
      emit('image-active');
    }
    const seen = viewing() && state.view === 'images'; // its card says it
    if (g.status === 'error') seen || emit('toast', { level: 'error', text: imageError(g.error).text });
    else if (got < s.n) emit('toast', { level: 'warning', text: t('ig.partial', { k: got, n: s.n }) });
    else if (!seen) emit('toast', { level: 'success', text: t(got === 1 ? 'ig.readyToast1' : 'ig.readyToast', { n: got }) });
    if (state.imagesPage === 'works' && got) emit('images-changed', {});
  } catch (e) {
    // Turned down before it was sent: nothing is in the history, so what was
    // written goes back into the box.
    state.imagePending.delete(pend.id);
    batchEl(pend.id)?.remove();
    if (viewing()) {
      if (!feed.children.length) {
        state.activeImage = null;
        renderFeed();
      }
      const now = $('.ig-input', dock);
      if (!redo && !now.value && !refs.length) {
        now.value = prompt;
        refs = references.map((path) => ({ id: newId(), path }));
      }
    }
    const msg = e?.message ?? String(e);
    const info = /^\s*\{/.test(msg) ? parseErr(msg) : null;
    emit('toast', { level: 'error', text: info ? imageError(msg).text : t('err.generic', { e: msg }) });
  }
  emit('image-busy', state.imagePending.size > 0);
  await loadImageSessions();
  renderDock();
}

// ── Videos ──────────────────────────────────────────────────────────────────

/** Videos being made, as last told: newer than a session read meanwhile. */
const latest = new Map();
const current = (s) => s && { ...s, generations: s.generations.map((g) => (isActive(g) && latest.get(g.id)) || g) };

/** Hands a video to the engine, which answers at once and tells the rest. */
async function generateFilm(redo) {
  const ta = $('.ig-input', dock);
  const m = redo ? filmModelOf(`${redo.provider}::${redo.model}`) : filmModel();
  if (!m) {
    emit('toast', { level: 'warning', text: t('ig.modelGone', { m: redo.model }) });
    return;
  }
  const prompt = (redo ? redo.prompt : ta.value).trim();
  const frames = redo ? refsOf(redo) : refs.map((r) => r.path);
  if (!prompt || starting || (!redo && (refProblem() || frames.some((p) => !p)))) return;
  const s = fitVideo(redo || film, m.caps, frames.length);
  const was = state.activeImage;
  starting = true;
  pop = null;
  renderDock();
  try {
    const res = await transport.call('video_generate', { session_id: was, provider: m.provider, model: m.id, prompt, tier: s.tier, ratio: s.ratio, seconds: s.seconds, audio: s.audio, frames });
    // Still where it was sent from: its card, and an empty box.
    if (state.activeImage === was && state.imagesPage !== 'works') {
      const first = !session?.generations?.length && !pendingFor(was).length;
      state.activeImage = res.session.id;
      session = current(res.session);
      if (!redo) {
        ta.value = '';
        refs = [];
      }
      const g = session.generations.find((x) => x.id === res.generation.id);
      if (first) renderFeed();
      else {
        feed.appendChild(filmNode(g));
        scrollBottom();
      }
      ensurePendingTimer();
      emit('image-active');
    }
  } catch (e) {
    // Nothing was sent: what is in the box stays there.
    const msg = e?.message ?? String(e);
    emit('toast', { level: 'error', text: /^\s*\{/.test(msg) ? imageError(msg).text : t('err.generic', { e: msg }) });
  }
  starting = false;
  await loadImageSessions();
  renderDock();
}

/** A video moved on, wherever it is. */
function onJob(id, g) {
  const ended = !isActive(g);
  if (ended) latest.delete(g.id);
  else latest.set(g.id, g);
  if (g.status === 'done') learnFilm(g);
  const here = state.activeImage === id && state.imagesPage !== 'works';
  const at = here && session?.id === id ? session.generations.findIndex((x) => x.id === g.id) : -1;
  if (at >= 0) {
    session.generations[at] = g;
    const el = batchEl(g.id);
    if (!el) renderFeed({ stay: true });
    else if (!ended) updateFilm(el, g);
    else {
      const follow = atBottom();
      const node = filmNode(g, true);
      const card = node.querySelector('.ig-card');
      if (card) handOver(el.querySelector('.ig-card'), card);
      el.replaceWith(node);
      if (follow) scrollBottom();
    }
  }
  if (ended || g.status === 'sending') loadImageSessions();
  if (!ended || g.status === 'canceled') return;
  if (g.status === 'done' && state.imagesPage === 'works') emit('images-changed', {});
  if (here && state.view === 'images' && isFocused()) return; // its card says it
  const done = g.status === 'done';
  tellFilm({ session: id, title: g.prompt.trim().slice(0, 40), kind: done ? 'done' : 'failed', text: done ? t('ig.v.ready') : filmError(g).text });
}

async function cancelFilm(g, button) {
  button.disabled = true;
  try {
    await transport.call('video_cancel', { session_id: session.id, generation_id: g.id });
  } catch (e) {
    const s = e?.message ?? String(e);
    emit('toast', { level: 'warning', text: /already_running/.test(s) ? t('ig.v.tooLate') : t('err.generic', { e: s }) });
    button.disabled = false;
  }
}

/** What a video's card shows, as a picture for the box. */
async function frameToBox(card, path, button) {
  button.disabled = true;
  try {
    const v = videoIn(card);
    useAsRefs([(await (v?.readyState >= 2 ? keepFrame(v) : keepFirstFrame(path))).path]);
  } catch (e) {
    emit('toast', { level: 'error', text: t('ig.v.noFrame') });
  }
  button.disabled = false;
}

/** An earlier generation back in the box, with everything it was made from. */
function reuse(g) {
  const k = `${g.provider}::${g.model}`;
  if (isFilm(g)) {
    film = { model: filmModelOf(k) ? k : film.model, tier: g.tier, ratio: g.ratio, seconds: g.seconds, audio: g.audio !== false };
    refs = refsOf(g).map((path) => ({ id: newId(), path }));
    setMode('video');
    renderDock();
    setPrompt(g.prompt);
    return;
  }
  setMode('image');
  if (modelOf(k)) opts.model = k;
  opts.ratio = g.ratio || sizeText(g) || opts.ratio;
  if (g.tier) opts.tier = g.tier;
  opts.n = g.n;
  opts.seed = g.seed ?? null;
  opts.negative = g.negative || '';
  opts.quality = g.quality || null;
  refs = refsOf(g).map((path) => ({ id: newId(), path }));
  renderDock();
  setPrompt(g.prompt);
}

// ── Actions ─────────────────────────────────────────────────────────────────

function setPop(next) {
  if (pop === next) return;
  pop = next;
  find = '';
  renderDock();
  if (pop !== 'model') return;
  $('.ig-find', dock)?.focus();
  $('.ig-models [data-on="true"]', dock)?.scrollIntoView({ block: 'nearest' });
}

function onInput(e) {
  const el = e.target;
  if (el.matches('.ig-input')) autosize(el);
  else if (el.matches('.ig-range')) {
    film.seconds = +el.value;
    saveOpts();
    renderDock();
  }
  else if (el.matches('.ig-find')) {
    find = el.value;
    renderDock();
    $('.ig-models-list', dock).scrollTop = 0;
  }
  else if (el.matches('.ig-seed-in')) {
    const digits = el.value.replace(/\D/g, '');
    const v = digits ? Math.min(2147483647, +digits) : null;
    if (el.value !== String(v ?? '')) el.value = v ?? '';
    opts.seed = v;
    renderDock();
  } else if (el.matches('.ig-negative')) {
    opts.negative = el.value;
    renderDock();
  }
}

async function onClick(e) {
  if (e.target.closest('.ig-works')) return; // its own page
  const a = e.target.closest('[data-ig]');
  if (pop && !e.target.closest('.ig-menu') && a?.dataset.ig !== 'pop') setPop(null);
  const batch = e.target.closest('.ig-batch');
  const gen = batch && session?.generations?.find((g) => g.id === batch.dataset.gen);
  const card = e.target.closest('.ig-card');
  const path = card?.dataset.path ?? (isFilm(gen) ? gen.images[0] : undefined);
  if (!a) {
    if (gen && card?.dataset.state === 'done') openViewer(gen.images.map((p) => ({ path: p, gen })), gen.images.indexOf(path), { from: card });
    return;
  }
  const refId = a.closest('.ig-ref')?.dataset.ref;
  switch (a.dataset.ig) {
    case 'generate':
      generate();
      break;
    case 'setup':
      emit('open-settings', 'providers');
      break;
    case 'works':
      emit('open-works');
      break;
    case 'recheck':
      a.disabled = true;
      await loadModels();
      if (a.isConnected) {
        a.disabled = false;
        emit('toast', { level: 'info', text: t('ig.stillNone') });
      }
      break;
    case 'style': {
      const ta = $('.ig-input', dock);
      const phrase = t(`ig.sp.${a.dataset.k}`);
      setPrompt(ta.value.trim() ? `${ta.value.trim().replace(/[，,。.]$/, '')}，${phrase}` : phrase);
      ta.setSelectionRange(0, 0);
      a.animate([{ transform: 'scale(.96)' }, { transform: 'none' }], { duration: pace(220), easing: curve('--pr-ease-out', 'cubic-bezier(.23,1,.32,1)') });
      break;
    }
    case 'suggest':
      setPrompt(a.textContent.trim());
      break;
    case 'pop':
      setPop(pop === a.dataset.v ? null : a.dataset.v);
      if (pop === 'more') $('.ig-pop :is(input, textarea)', dock)?.focus();
      break;
    case 'pick-model':
      (filming() ? film : opts).model = a.dataset.v;
      saveOpts();
      setPop(null);
      break;
    // The size popover stays open: its three choices belong together.
    case 'pick-ratio':
      (filming() ? film : opts).ratio = a.dataset.v;
      saveOpts();
      renderDock();
      break;
    case 'pick-tier':
      (filming() ? film : opts).tier = a.dataset.v;
      saveOpts();
      renderDock();
      break;
    case 'pick-quality':
      opts.quality = a.dataset.v;
      saveOpts();
      renderDock();
      break;
    case 'pick-seconds':
      film.seconds = +a.dataset.v;
      saveOpts();
      renderDock();
      break;
    case 'mode':
      setMode(a.dataset.v);
      break;
    case 'sound':
      film.audio = !filmNow().audio;
      saveOpts();
      renderDock();
      break;
    case 'pick-count':
      opts.n = +a.dataset.v;
      saveOpts();
      renderDock();
      break;
    case 'seed-roll':
      opts.seed = crypto.getRandomValues(new Uint32Array(1))[0] >>> 1;
      renderDock();
      break;
    case 'seed-clear':
      opts.seed = null;
      renderDock();
      break;
    case 'ref-add':
      if (room()) $('.ig-file', root).click();
      break;
    case 'ref-remove':
      removeRef(refId);
      break;
    case 'ref-name':
      nameRef(refId);
      break;
    case 'star':
      if (gen) star([path], !gen.starred?.includes(path));
      break;
    case 'reference':
      useAsRefs([path]);
      break;
    case 'animate':
      animate(path);
      break;
    case 'v-open':
      if (gen) openViewer([{ path, gen }], 0, { from: card });
      break;
    case 'v-frame':
      if (gen) frameToBox(batch.querySelector('.ig-card'), path, a);
      break;
    case 'v-cancel':
      if (gen) cancelFilm(gen, a);
      break;
    case 'v-task':
      if (gen) navigator.clipboard?.writeText(gen.task).then(() => emit('toast', { level: 'success', text: t('ctx.copied') }));
      break;
    case 'refs-all':
      if (gen) useAsRefs(gen.images);
      break;
    case 'download':
      download([{ path, name: gen ? fileName(gen, gen.images.indexOf(path)) : undefined }]);
      break;
    case 'copy':
      copyImage(path);
      break;
    case 'copy-prompt':
      if (gen) navigator.clipboard?.writeText(gen.prompt).then(() => emit('toast', { level: 'success', text: t('ctx.copied') }));
      break;
    case 'reuse':
      if (gen) reuse(gen);
      break;
    case 'again':
    case 'retry':
      if (gen) generate(gen);
      break;
    default:
  }
}

/** On the document: WebKit gives a clicked button no focus. */
function onEscape(e) {
  if (e.key !== 'Escape' || !pop || e.isComposing || state.view !== 'images') return;
  e.preventDefault();
  e.stopPropagation();
  const chip = `[data-ig="pop"][data-v="${pop}"]`;
  setPop(null);
  $(chip, dock)?.focus();
}

function onKey(e) {
  if (e.target.matches('.ig-input') && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    generate();
  }
  const menu = e.target.closest('.ig-models');
  if (!menu || e.isComposing || e.keyCode === 229) return;
  const rows = [...menu.querySelectorAll('[data-glide-row]')];
  const at = rows.indexOf(e.target);
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step) {
    e.preventDefault();
    (at + step < 0 ? $('.ig-find', menu) || rows[rows.length - 1] : rows[(at + step) % rows.length])?.focus();
  } else if (e.key === 'Enter' && at < 0) {
    e.preventDefault();
    if (find.trim()) rows[0]?.click();
  }
}

export function refreshImagesView() {
  renderDock();
}
