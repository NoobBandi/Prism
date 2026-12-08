// Image studio: a view next to chat for image-generation models (Wan / Qwen
// Image on DashScope). A session is a feed of generations — prompt → 1–4
// images — and a later prompt can refine an image used as a reference.
// History lives in the sidebar's chat list, mixed with conversations.
//
// Motion (researched from ChatGPT, Midjourney, LobeChat, Firefly…, made
// Prism-native): while waiting, each aspect-correct card shows a slow spectral
// light leak under frosted grain with honest stage words + elapsed time and an
// asymptotic hairline that never passes 90% on its own; when the images arrive
// they "develop" from blur/grey into focus with a spectral sheen, staggered.

import { state, emit } from './state.js';
import { transport } from './transport.js';
import { html, raw, setHtml, $, lsGet, lsSet } from './util.js';
import { icon, modelLogo } from './icons.js';
import { t } from './i18n.js';
import { parseErr, errorLine } from './providers/core.js';

const RATIOS = [
  { key: '1:1', size: '1024*1024', w: 1, h: 1 },
  { key: '4:3', size: '1280*960', w: 4, h: 3 },
  { key: '3:4', size: '960*1280', w: 3, h: 4 },
  { key: '16:9', size: '1280*720', w: 16, h: 9 },
  { key: '9:16', size: '720*1280', w: 9, h: 16 },
];
// Style presets: a bundled designed thumbnail + the phrase appended to the prompt.
const STYLES = [
  { k: 'cinema', art: 'url(/assets/styles/cinema.svg)' },
  { k: 'watercolor', art: 'url(/assets/styles/watercolor.svg)' },
  { k: 'render3d', art: 'url(/assets/styles/render3d.svg)' },
  { k: 'flat', art: 'url(/assets/styles/flat.svg)' },
  { k: 'film', art: 'url(/assets/styles/film.svg)' },
  { k: 'neon', art: 'url(/assets/styles/neon.svg)' },
];

// Generate-button glyph, picked from what the click will do:
//   reference attached → wand (edit an image)
//   1 image            → a single sparkle
//   2–4 images         → a prism splitting one beam into n spectral beams
const BEAMS = ['var(--p1,#4c8df6)', 'var(--p2,#9b72cb)', 'var(--p3,#d96570)', 'var(--p4,#f2b84b)'];
function prismGlyph(n, size = 17) {
  const face = (y) => 10.4 + ((y - 4.8) * 7) / 13.4; // x on the right face at height y
  const starts = { 2: [11.2, 14.2], 3: [10.8, 12.8, 14.8], 4: [10.4, 12, 13.6, 15.2] }[n];
  const ends = { 2: [9.4, 15.8], 3: [8.4, 12.6, 16.8], 4: [7.4, 10.8, 14.2, 17.6] }[n];
  const beams = starts
    .map((y, i) => `<path d="M${(face(y) + 0.6).toFixed(1)} ${y} 21.6 ${ends[i]}" stroke="${BEAMS[n === 4 ? i : [0, 2, 3][i] ?? i]}"/>`)
    .join('');
  return raw(
    `<svg class="pr-ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.4 4.8 17.4 18.2H3.4Z"/><path d="M1.4 13.4 6.9 11.9"/>${beams}</svg>`,
  );
}
function goGlyph() {
  if (opts.reference) return { k: 'wand', svg: icon('wand', 17) };
  if (opts.n <= 1) return { k: 'spark', svg: icon('spark-fill', 16) };
  return { k: `prism${opts.n}`, svg: prismGlyph(opts.n) };
}
let lastGlyph = '';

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
let models = []; // [{provider, id, name}]
let session = null; // current ImageSession (or null for a new one)
let opts = { model: null, ratio: '1:1', n: 1, reference: null };
const dataCache = new Map(); // path → data URL
const thumbCache = new Map(); // path → small data URL
let tick = 0;

const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';
const ratioOf = (size) => RATIOS.find((r) => r.size === size) || RATIOS[0];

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
  try {
    models = (await transport.call('image_models')) || [];
  } catch {
    models = [];
  }
  const saved = lsGet('imageOpts', null);
  if (saved) opts = { ...opts, ...saved, reference: null };
  if (!models.some((m) => key(m) === opts.model)) opts.model = models[0] ? key(models[0]) : null;
  renderDock();
}

const key = (m) => `${m.provider}::${m.id}`;
const modelOf = (k) => models.find((m) => key(m) === k) || null;

export async function imageData(path) {
  if (dataCache.has(path)) return dataCache.get(path);
  const p = transport.call('image_data', { path });
  dataCache.set(path, p);
  try {
    const url = await p;
    dataCache.set(path, url);
    return url;
  } catch (e) {
    dataCache.delete(path);
    throw e;
  }
}

/** Thumbnail already made (sync), for templates. */
export function cachedThumb(path) {
  return thumbCache.get(path) || null;
}

/** Small JPEG thumbnail (cached) for the sidebar. */
export async function imageThumb(path, size = 64) {
  if (thumbCache.has(path)) return thumbCache.get(path);
  const src = await imageData(path);
  const img = new Image();
  img.src = src;
  await img.decode();
  const c = document.createElement('canvas');
  const s = Math.min(img.naturalWidth, img.naturalHeight);
  c.width = c.height = size;
  c.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, size, size);
  const url = c.toDataURL('image/jpeg', 0.8);
  thumbCache.set(path, url);
  return url;
}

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
  root = el;
  setHtml(
    root,
    html`<div class="ag-v2-scroll ig-feed" id="ig-feed"><div class="ig-inner"></div></div>
      <div class="ig-dock"><div class="ig-dock-inner"></div></div>`,
  );
  feed = $('.ig-inner', root);
  dock = $('.ig-dock-inner', root);
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKey);
  root.addEventListener('input', (e) => {
    if (e.target.matches('.ig-input')) autosize(e.target);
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
    if (!state.imagePending.size) { clearInterval(pendingTimer); pendingTimer = 0; return; }
    if (!document.hidden) updatePending();
  }, 250);
}

export async function openImageSession(id) {
  state.activeImage = id;
  session = null;
  renderFeed();
  if (!id) return;
  try {
    session = await transport.call('image_session', { id });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
  if (state.activeImage === id) renderFeed();
  emit('image-active');
}

export function newImageSession() {
  state.activeImage = null;
  session = null;
  opts.reference = null;
  renderFeed();
  renderDock();
  emit('image-active');
  requestAnimationFrame(() => $('.ig-input', dock)?.focus());
}

export function currentImageTitle() {
  return session?.title || (pendingFor(state.activeImage)?.prompt ?? '') || t('ig.new');
}

// pending generations: key = session id, or 'new:<tmp>' for a session not created yet
function pendingFor(sessionId) {
  for (const p of state.imagePending.values()) if (p.sessionId === (sessionId || null) && (sessionId || p.viewNew)) return p;
  return null;
}

function batchHead(g, pending) {
  const m = modelOf(`${g.provider}::${g.model}`);
  const r = ratioOf(g.size);
  const secs = g.elapsed_ms ? Math.round(g.elapsed_ms / 1000) : null;
  return html`
    <header class="ig-head">
      <div class="ig-user">
        <p class="ig-prompt">${g.reference ? html`<span class="ig-ref-badge">${icon('palette', 11)}${t('ig.edit')}</span>` : ''}${g.prompt}</p>
        ${pending ? '' : html`<span class="ig-head-acts">
          <button type="button" class="pr-icon-btn" data-ig="reuse" title="${t('ig.reuse')}">${icon('refresh', 13)}</button>
          <button type="button" class="pr-icon-btn" data-ig="copy-prompt" title="${t('ig.copyPrompt')}">${icon('copy', 13)}</button>
        </span>`}
      </div>
      <div class="ig-meta">
        <span class="ig-model">${modelLogo(g.provider, g.model, 12)}${m?.name || g.model}</span>
        <span>${r.key}</span><span>${t('ig.count', { n: g.n })}</span>
        ${secs != null && !pending ? html`<span>${secs}s</span>` : ''}
      </div>
      ${pending ? html`<div class="ig-bar"><i></i></div>` : ''}
    </header>`;
}

function pendingCard(i, r) {
  return html`
    <figure class="ig-card" data-state="pending" style="--ar:${r.w}/${r.h};--i:${i}" aria-busy="true">
      <div class="ig-leak"><i></i></div><div class="ig-frost"></div><div class="ig-grain"></div><div class="ig-spec"></div>
      <figcaption class="ig-hud"><span class="ig-stage" aria-hidden="true">${t('ig.s.compose')}</span><time class="ig-time"></time></figcaption>
    </figure>`;
}

function doneCard(path, i, r) {
  return html`
    <figure class="ig-card" data-state="loading" data-path="${path}" style="--ar:${r.w}/${r.h};--i:${i}">
      <div class="ig-acts">
        <button type="button" data-ig="zoom" title="${t('ig.zoom')}">${icon('search', 13)}</button>
        <button type="button" data-ig="reference" title="${t('ig.useRef')}">${icon('palette', 13)}</button>
        <button type="button" data-ig="download" title="${t('ig.download')}">${icon('download', 13)}</button>
        <button type="button" data-ig="copy" title="${t('ig.copy')}">${icon('copy', 13)}</button>
      </div>
    </figure>`;
}

function errorBlock(g) {
  return html`<div class="ig-error">${icon('alert-triangle', 14)}<span>${friendlyError(g.error)}</span>
    <button type="button" class="pr-btn-ghost" data-ig="retry">${t('ig.retry')}</button></div>`;
}

function friendlyError(e = '') {
  const s = String(e);
  if (/DataInspection|inappropriate|sensitive|safety|green/i.test(s)) return t('ig.err.safety');
  if (/429|Throttl|rate/i.test(s)) return t('ig.err.rate');
  if (/timed? ?out|timeout/i.test(s)) return t('ig.err.timeout');
  if (/DashScope.*only|"code"\s*:\s*"unsupported"/i.test(s)) return t('ig.err.provider');
  // A stored ProviderErrorInfo JSON string: show its plain sentence, never the JSON.
  if (/^\s*\{/.test(s)) return errorLine(parseErr(s));
  return s.length > 180 ? `${s.slice(0, 180)}…` : s;
}

function batchNode(g, { pending = false, reveal = false } = {}) {
  const r = ratioOf(g.size);
  const sec = document.createElement('section');
  sec.className = 'ig-batch';
  sec.dataset.gen = g.id;
  const n = pending ? g.n : Math.max(1, g.images.length);
  setHtml(
    sec,
    html`${batchHead(g, pending)}
      ${g.status === 'error' ? errorBlock(g) : html`<div class="ig-grid" data-n="${n}" data-wide="${r.w > r.h}">
        ${pending ? Array.from({ length: g.n }, (_, i) => pendingCard(i, r)) : g.images.map((p, i) => doneCard(p, i, r))}
      </div>`}`,
  );
  if (!pending) sec.querySelectorAll('.ig-card[data-path]').forEach((card, i) => hydrate(card, i, reveal));
  return sec;
}

async function hydrate(card, i, reveal) {
  try {
    const src = await imageData(card.dataset.path);
    const img = new Image();
    img.src = src;
    img.className = 'ig-img';
    img.alt = '';
    await img.decode();
    card.prepend(img);
    card.dataset.state = 'done';
    if (reveal && !reduce()) develop(card, img, i);
    else if (reveal) img.animate({ opacity: [0, 1] }, { duration: 200 });
  } catch {
    card.dataset.state = 'broken';
  }
}

/** "Light develops the photo": blur/grey → sharp, then one spectral sheen. */
function develop(card, img, i) {
  const d = i * 120;
  img.animate(
    [
      { opacity: 0, filter: 'blur(24px) saturate(0) brightness(1.15)', transform: 'scale(1.06)' },
      { opacity: 1, filter: 'blur(14px) saturate(.3) brightness(1.1)', offset: 0.25 },
      { opacity: 1, filter: 'blur(0px) saturate(1) brightness(1)', transform: 'scale(1)' },
    ],
    { duration: 900, delay: d, easing: 'cubic-bezier(.23,1,.32,1)', fill: 'backwards' },
  );
  const sheen = document.createElement('i');
  sheen.className = 'ig-sheen';
  card.appendChild(sheen);
  sheen.animate({ transform: ['translateX(-110%)', 'translateX(110%)'] }, { duration: 700, delay: d + 200, easing: 'cubic-bezier(.77,0,.175,1)', fill: 'both' }).finished.then(() => sheen.remove());
  card.animate({ boxShadow: ['0 0 0 1px rgba(155,114,203,.0)', '0 0 0 1px rgba(155,114,203,.55)', '0 0 0 1px rgba(155,114,203,.0)'] }, { duration: 900, delay: d + 300 });
}

function renderFeed() {
  if (!feed) return;
  const gens = session?.generations || [];
  const pend = pendingFor(state.activeImage);
  feed.replaceChildren();
  const empty = !gens.length && !pend;
  root.dataset.empty = String(empty);
  emit('image-empty', empty);
  if (empty) {
    // Same language as the chat home: badge · display greeting · cards, plus
    // image-specific style presets painted in CSS.
    setHtml(
      feed,
      html`<div class="pr-home ig-home" data-testid="image-home">
        <div class="pr-home-badge"><span class="pr-home-dots"><i></i><i></i><i></i><i></i></span>IMAGE STUDIO</div>
        <h1 class="pr-home-greet">${t('ig.hero')}</h1>
        <p class="pr-home-sub">${models.length ? t('ig.heroSub') : t('ig.noModels')}</p>
        <div class="ig-styles" role="list">
          ${STYLES.map(
            (s, i) => html`<button type="button" class="ig-style" role="listitem" data-ig="style" data-k="${s.k}" style="--art:${s.art};--i:${i}">
              <span class="ig-style-art" aria-hidden="true"></span><span class="ig-style-name">${t(`ig.st.${s.k}`)}</span></button>`,
          )}
        </div>
        <div class="pr-home-suggest">${['ig.sg1', 'ig.sg2', 'ig.sg3', 'ig.sg4'].map((k) => html`<button type="button" class="pr-suggest" data-ig="suggest">${icon('sparkle', 13)}<span>${t(k)}</span></button>`)}</div>
      </div>`,
    );
    return;
  }
  for (const g of gens) feed.appendChild(batchNode(g));
  if (pend) feed.appendChild(batchNode(pend, { pending: true }));
  scrollBottom();
}

function scrollBottom() {
  const sc = $('#ig-feed', root);
  requestAnimationFrame(() => (sc.scrollTop = sc.scrollHeight));
}

function updatePending() {
  tick++;
  const pend = pendingFor(state.activeImage);
  if (!pend || state.view !== 'images') return;
  const el = feed?.querySelector(`.ig-batch[data-gen="${pend.id}"]`);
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
  const timeTxt = secs >= 60 ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : `${secs}s`;
  el.querySelectorAll('.ig-card[data-state="pending"]').forEach((c) => {
    const st = c.querySelector('.ig-stage');
    if (st && st.dataset.k !== stage) {
      st.dataset.k = stage;
      st.textContent = t(stage);
      if (!reduce()) st.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: 'ease-out' });
    }
    const tm = c.querySelector('.ig-time');
    if (tm) {
      tm.textContent = timeTxt;
      tm.classList.toggle('on', ms > 3000);
    }
  });
}

// ── Composer ────────────────────────────────────────────────────────────────

function renderDock() {
  if (!dock) return;
  const m = modelOf(opts.model);
  const running = !!pendingFor(state.activeImage);
  const typical = Math.round(typicalMs(m?.id, opts.n) / 1000);
  const draft = $('.ig-input', dock)?.value || '';
  const cur = RATIOS.find((r) => r.key === opts.ratio) || RATIOS[0];
  const glyph = goGlyph();
  setHtml(
    dock,
    html`
      <div class="ig-composer ag-prism-rim" data-prism-tier="1" data-testid="image-composer">
        ${opts.reference
          ? html`<div class="ig-refchip"><img alt="" data-ref-src="${opts.reference}" /><span>${t('ig.refLabel')}</span><button type="button" class="pr-icon-btn" data-ig="clear-ref" aria-label="${t('msg.cancel')}">${icon('x-circle', 13)}</button></div>`
          : ''}
        <textarea class="ig-input" rows="1" spellcheck="false" placeholder="${opts.reference ? t('ig.phEdit') : t('ig.ph')}"></textarea>
        <div class="ig-tools">
          <div class="ig-model-wrap">
            <button type="button" class="ig-chip ig-model-btn" data-ig="model-menu" ${models.length ? '' : 'disabled'}>
              ${m ? modelLogo(m.provider, m.id, 14) : icon('palette', 13)}<span>${m?.name || m?.id || t('ig.noModel')}</span>${icon('chevron-down', 11)}
            </button>
          </div>
          <span class="pr-tb-sep"></span>
          <div class="ig-model-wrap ig-ratio-wrap">
            <button type="button" class="ig-chip ig-ratio-btn" data-ig="ratio-menu" aria-haspopup="menu" title="${t('ig.ratio')}">
              <i class="ig-ratio-glyph" style="--rw:${cur.w};--rh:${cur.h}"></i><span>${cur.key}</span>${icon('chevron-down', 11)}
            </button>
          </div>
          <span class="pr-tb-sep"></span>
          <div class="ig-model-wrap ig-count-wrap">
            <button type="button" class="ig-chip ig-count-btn" data-ig="count-menu" aria-haspopup="menu" title="${t('ig.countLabel')}">
              ${icon('image', 13)}<span>${t('ig.count', { n: opts.n })}</span>${icon('chevron-down', 11)}
            </button>
          </div>
          <span class="ig-hint">${t('ig.typical', { s: typical })}</span>
          <button type="button" class="ig-go ${running ? 'is-running' : ''}" data-ig="generate" data-testid="image-generate" ${running || !m ? 'disabled' : ''}
            aria-label="${running ? t('ig.generating') : t('ig.generate')}" title="${running ? t('ig.generating') : `${t('ig.generate')} · Enter`}">
            <span class="ig-go-ico" data-glyph="${glyph.k}" aria-hidden="true">${glyph.svg}</span><span class="ig-go-label">${running ? t('ig.generating') : t('ig.generate')}</span>
          </button>
        </div>
      </div>`,
  );
  // Glyph swap (count / reference changed): a quick blur-scale morph.
  const ico = $('.ig-go-ico', dock);
  if (ico && lastGlyph && lastGlyph !== glyph.k && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    ico.animate(
      [{ opacity: 0, transform: 'scale(.5) rotate(-30deg)', filter: 'blur(3px)' }, { opacity: 1, transform: 'none', filter: 'blur(0)' }],
      { duration: 320, easing: 'cubic-bezier(.23,1,.32,1)' },
    );
  }
  lastGlyph = glyph.k;
  const ta = $('.ig-input', dock);
  ta.value = draft;
  autosize(ta);
  const refImg = dock.querySelector('[data-ref-src]');
  if (refImg) imageThumb(refImg.dataset.refSrc, 80).then((u) => (refImg.src = u)).catch(() => {});
}

function autosize(ta) {
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
}

function saveOpts() {
  lsSet('imageOpts', { model: opts.model, ratio: opts.ratio, n: opts.n });
}

async function generate(promptOverride, overrides = {}) {
  const ta = $('.ig-input', dock);
  const prompt = (promptOverride ?? ta.value).trim();
  const m = modelOf(overrides.model || opts.model);
  if (!prompt || !m) return;
  if (pendingFor(state.activeImage)) return;
  const ratio = RATIOS.find((r) => r.key === (overrides.ratio || opts.ratio)) || RATIOS[0];
  const n = overrides.n || opts.n;
  const reference = overrides.reference !== undefined ? overrides.reference : opts.reference;
  const sessionId = state.activeImage;
  const tmp = `tmp-${Date.now()}`;
  const pend = { id: tmp, sessionId, viewNew: !sessionId, prompt, provider: m.provider, model: m.id, size: ratio.size, n, reference, started: Date.now(), typical: typicalMs(m.id, n), images: [] };
  state.imagePending.set(tmp, pend);
  ensurePendingTimer();
  emit('image-busy', true);
  if (promptOverride == null) ta.value = '';
  opts.reference = null;
  renderDock();
  if (!session?.generations?.length) renderFeed();
  else {
    feed.querySelector('.ig-empty')?.remove();
    feed.appendChild(batchNode(pend, { pending: true }));
    scrollBottom();
  }
  emit('image-sessions');
  try {
    const res = await transport.call('image_generate', { session_id: sessionId, provider: m.provider, model: m.id, prompt, size: ratio.size, n, reference });
    state.imagePending.delete(tmp);
    const g = res.generation;
    if (g.status === 'done') learnMs(m.id, n, g.elapsed_ms);
    const viewing = state.view === 'images' && state.activeImage === sessionId;
    if (viewing) {
      state.activeImage = res.session.id;
      session = res.session;
      const node = feed.querySelector(`.ig-batch[data-gen="${tmp}"]`);
      const done = batchNode(g, { reveal: true });
      if (node) {
        node.querySelector('.ig-bar')?.style.setProperty('--p', '1');
        // let the pending layers fade while the images develop on top
        node.replaceWith(done);
      } else feed.appendChild(done);
      scrollBottom();
      emit('image-active');
    }
    if (g.status === 'error') emit('toast', { level: 'error', text: friendlyError(g.error) });
    else if (!viewing) emit('toast', { level: 'success', text: t('ig.readyToast', { n: g.images.length }) });
  } catch (e) {
    state.imagePending.delete(tmp);
    feed.querySelector(`.ig-batch[data-gen="${tmp}"]`)?.remove();
    // image_generate rejects with a ProviderErrorInfo JSON string.
    const msg = e?.message ?? String(e);
    const info = /^\s*\{/.test(msg) ? parseErr(msg) : null;
    emit('toast', { level: 'error', text: info?.code === 'unsupported' ? t('ig.err.provider') : info ? errorLine(info) : t('err.generic', { e: msg }) });
  }
  emit('image-busy', state.imagePending.size > 0);
  await loadImageSessions();
  renderDock();
}

// ── Actions ─────────────────────────────────────────────────────────────────

let menu = null;
function closeMenu() {
  menu?.remove();
  menu = null;
}

// Closes any open popover; true when it belonged to this chip (a toggle-off).
function swapMenu(chip) {
  const same = menu && menu.parentElement === chip.closest('.ig-model-wrap');
  closeMenu();
  return same;
}

async function onClick(e) {
  const a = e.target.closest('[data-ig]');
  if (!a) {
    if (menu && !e.target.closest('.ig-menu')) closeMenu();
    const done = e.target.closest('.ig-card[data-state="done"]');
    if (done) openLightbox(done);
    return;
  }
  const card = a.closest('.ig-card');
  const batch = a.closest('.ig-batch');
  const gen = batch && session?.generations?.find((g) => g.id === batch.dataset.gen);
  switch (a.dataset.ig) {
    case 'generate':
      generate();
      break;
    case 'style': {
      const ta = $('.ig-input', dock);
      const phrase = t(`ig.sp.${a.dataset.k}`);
      ta.value = ta.value.trim() ? `${ta.value.trim().replace(/[，,。.]$/, '')}，${phrase}` : phrase;
      autosize(ta);
      ta.focus();
      ta.setSelectionRange(0, 0);
      a.animate([{ transform: 'scale(.96)' }, { transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.23,1,.32,1)' });
      break;
    }
    case 'suggest':
      $('.ig-input', dock).value = a.textContent.trim();
      autosize($('.ig-input', dock));
      $('.ig-input', dock).focus();
      break;
    case 'ratio':
      opts.ratio = a.dataset.v;
      saveOpts();
      renderDock();
      break;
    case 'count-menu': {
      if (swapMenu(a)) return;
      menu = document.createElement('div');
      menu.className = 'ig-menu ig-count-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('data-glide-host', '');
      setHtml(
        menu,
        html`<div class="ig-menu-label">${t('ig.countLabel')}</div>${[1, 2, 3, 4].map(
          (n) => html`<button type="button" role="menuitemradio" aria-checked="${opts.n === n}" data-glide-row data-ig="pick-count" data-v="${n}" data-on="${opts.n === n}">
            <span>${t('ig.count', { n })}</span>${opts.n === n ? icon('check', 13) : ''}</button>`,
        )}`,
      );
      a.closest('.ig-model-wrap').appendChild(menu);
      break;
    }
    case 'pick-count':
      opts.n = +a.dataset.v;
      saveOpts();
      closeMenu();
      renderDock();
      break;
    case 'model-menu': {
      if (swapMenu(a)) return;
      menu = document.createElement('div');
      menu.className = 'ig-menu';
      menu.setAttribute('data-glide-host', '');
      setHtml(
        menu,
        html`${models.map(
          (m) => html`<button type="button" data-glide-row data-ig="pick-model" data-v="${key(m)}" data-on="${key(m) === opts.model}">
            ${modelLogo(m.provider, m.id, 15)}<span>${m.name || m.id}</span>${key(m) === opts.model ? icon('check', 13) : ''}</button>`,
        )}`,
      );
      a.closest('.ig-model-wrap').appendChild(menu);
      break;
    }
    case 'ratio-menu': {
      if (swapMenu(a)) return;
      menu = document.createElement('div');
      menu.className = 'ig-menu ig-ratio-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('data-glide-host', '');
      setHtml(
        menu,
        html`<div class="ig-menu-label">${t('ig.ratio')}</div>${RATIOS.map(
          (r) => html`<button type="button" role="menuitemradio" aria-checked="${r.key === opts.ratio}" data-glide-row data-ig="pick-ratio" data-v="${r.key}" data-on="${r.key === opts.ratio}">
            <span class="ig-ratio-box"><i class="ig-ratio-glyph" style="--rw:${r.w};--rh:${r.h}"></i></span>
            <span class="ig-ratio-text"><b>${r.key}</b><small>${t(`ig.rt.${r.key.replace(':', 'x')}`)}</small></span>
            <em>${r.size.replace('*', '×')}</em>${r.key === opts.ratio ? icon('check', 13) : html`<i class="ig-check-gap"></i>`}</button>`,
        )}`,
      );
      a.closest('.ig-model-wrap').appendChild(menu);
      break;
    }
    case 'pick-ratio':
      opts.ratio = a.dataset.v;
      saveOpts();
      closeMenu();
      renderDock();
      break;
    case 'pick-model':
      opts.model = a.dataset.v;
      saveOpts();
      closeMenu();
      renderDock();
      break;
    case 'clear-ref':
      opts.reference = null;
      renderDock();
      break;
    case 'reference':
      opts.reference = card.dataset.path;
      renderDock();
      $('.ig-input', dock).focus();
      break;
    case 'zoom':
      openLightbox(card);
      break;
    case 'download':
      try {
        const idx = [...card.parentElement.querySelectorAll('.ig-card')].indexOf(card);
        const name = gen ? `${gen.prompt.trim().slice(0, 30)}-${idx + 1}` : undefined;
        const p = await transport.call('image_download', { path: card.dataset.path, name });
        emit('toast', { level: 'success', text: t('ig.downloaded', { f: p.split(/[\\/]/).pop() }) });
      } catch (err) {
        emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
      }
      break;
    case 'export':
      try {
        const p = await transport.call('image_export', { path: card.dataset.path, cwd: state.cwd });
        emit('toast', { level: 'success', text: t('ig.exported', { p }) });
      } catch (err) {
        emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
      }
      break;
    case 'copy':
      copyImage(card.dataset.path);
      break;
    case 'copy-prompt':
      if (gen) navigator.clipboard?.writeText(gen.prompt).then(() => emit('toast', { level: 'success', text: t('ctx.copied') }));
      break;
    case 'reuse':
      if (gen) {
        const r = RATIOS.find((x) => x.size === gen.size);
        if (r) opts.ratio = r.key;
        opts.n = gen.n;
        if (modelOf(`${gen.provider}::${gen.model}`)) opts.model = `${gen.provider}::${gen.model}`;
        renderDock();
        $('.ig-input', dock).value = gen.prompt;
        autosize($('.ig-input', dock));
        $('.ig-input', dock).focus();
      }
      break;
    case 'retry':
      if (gen) generate(gen.prompt, { model: `${gen.provider}::${gen.model}`, ratio: RATIOS.find((x) => x.size === gen.size)?.key, n: gen.n, reference: gen.reference ?? null });
      break;
    default:
  }
}

function onKey(e) {
  if (e.key === 'Escape' && menu) {
    closeMenu();
    return;
  }
  if (e.target.matches('.ig-input') && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    generate();
  }
}

async function copyImage(path) {
  // Native first: the web clipboard rejects image writes once the click's
  // user-gesture is lost across the async image load (WebKit NotAllowedError).
  try {
    await transport.call('image_copy', { path });
    emit('toast', { level: 'success', text: t('ig.copied') });
    return;
  } catch {}
  try {
    const src = await imageData(path);
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    emit('toast', { level: 'success', text: t('ig.copied') });
  } catch (err) {
    emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
  }
}

// ── Lightbox (FLIP from the card) ───────────────────────────────────────────

let lb = null;
function openLightbox(card) {
  const cards = [...card.closest('.ig-batch').querySelectorAll('.ig-card[data-state="done"]')];
  let idx = cards.indexOf(card);
  lb = document.createElement('div');
  lb.className = 'ig-lightbox';
  setHtml(lb, html`<img alt="" /><button type="button" class="ig-lb-x" aria-label="close">${icon('x-circle', 18)}</button>`);
  document.getElementById('stage').appendChild(lb);
  const img = lb.querySelector('img');
  const show = (i, animate) => {
    const c = cards[i];
    img.src = c.querySelector('img')?.src || '';
    if (!animate || reduce()) return;
    const f = c.getBoundingClientRect();
    const l = img.getBoundingClientRect();
    if (!l.width) return;
    img.animate(
      [{ transform: `translate(${f.left - l.left}px,${f.top - l.top}px) scale(${f.width / l.width})`, borderRadius: `${(14 * l.width) / f.width}px` }, { transform: 'none', borderRadius: '10px' }],
      { duration: 420, easing: 'cubic-bezier(.23,1,.32,1)' },
    );
  };
  show(idx, true);
  lb.animate({ backgroundColor: ['rgba(0,0,0,0)', 'rgba(0,0,0,.78)'] }, { duration: 280, fill: 'forwards' });
  const close = () => {
    document.removeEventListener('keydown', onLbKey, true);
    const el = lb;
    lb = null;
    el.animate({ opacity: [1, 0] }, { duration: 180, fill: 'forwards' }).finished.then(() => el.remove());
  };
  const onLbKey = (e) => {
    if (e.key === 'Escape') close();
    if (e.key === 'ArrowRight' && idx < cards.length - 1) show(++idx, false);
    if (e.key === 'ArrowLeft' && idx > 0) show(--idx, false);
  };
  document.addEventListener('keydown', onLbKey, true);
  lb.addEventListener('click', (e) => {
    if (e.target === lb || e.target.closest('.ig-lb-x')) close();
  });
}

export function refreshImagesView() {
  renderDock();
}
