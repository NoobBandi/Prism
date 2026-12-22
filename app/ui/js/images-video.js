// Videos on the image page (GPL-3.0-only): what a model takes, what it will
// cost, and the cards: one that waits for minutes and one that plays.
//
// A job belongs to the engine: it is on disk from the start, goes on without
// this page and is told about by `image_job` events. The provider gives no
// percentage, so the wait says only what is known: queued or being made, how
// long already, how long it usually takes.

import { html, setHtml, lsGet, lsSet } from './util.js';
import { icon, modelLogo } from './icons.js';
import { t } from './i18n.js';
import { imageThumb, preview, refsOf, shapeOf, sizeText, imageError } from './images-data.js';
import { hoverPlay, clock } from './images-media.js';
import { wait, settle } from './images-wait.js';

export const isFilm = (g) => g?.kind === 'video';
export const isActive = (g) => isFilm(g) && ['sending', 'queued', 'running'].includes(g.status);

// ── What would be sent, and its price ───────────────────────────────────────

export function fitVideo(wish, caps) {
  const { min, max, start } = caps.seconds;
  return {
    tier: caps.tiers.some((x) => x.id === wish.tier) ? wish.tier : caps.tier,
    ratio: caps.ratios.includes(wish.ratio) ? wish.ratio : 'auto',
    seconds: Math.min(max, Math.max(min, Math.round(wish.seconds || start))),
    audio: caps.audio ? wish.audio !== false : true,
  };
}

export const secsText = (n) => t('ig.secs', { s: n });

/** What it costs, as far as that is known. */
export function costText(model, s) {
  if (model.price === 'plan') return t('ig.v.plan');
  const usd = model.price === 'listed' && model.caps.tiers.find((x) => x.id === s.tier)?.usd;
  return usd ? t('ig.v.cost', { usd: (usd * s.seconds).toFixed(2) }) : '';
}

const timesKey = (model, tier, seconds) => `${model}|${tier}|${seconds}`;
/** How long such a video took lately, or null. */
function learned(model, tier, seconds) {
  const h = (lsGet('videoTimes', {}) || {})[timesKey(model, tier, seconds)];
  return h?.length ? [...h].sort((a, b) => a - b)[Math.floor(h.length / 2)] : null;
}
export function learnFilm(g) {
  if (g.status !== 'done' || !g.elapsed_ms) return;
  const all = lsGet('videoTimes', {}) || {};
  const k = timesKey(g.model, g.tier, g.seconds);
  all[k] = [...(all[k] || []), g.elapsed_ms].slice(-10);
  lsSet('videoTimes', all);
}
export function usualText(model, tier, seconds) {
  const ms = learned(model, tier, seconds);
  return ms ? t('ig.v.usual', { m: Math.max(1, Math.round(ms / 60000)) }) : t('ig.v.usualDoc');
}

/** "1 分 12 秒" */
export function sinceText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return h ? t('ig.v.hm', { h, m }) : m ? t('ig.v.ms', { m, s: s % 60 }) : secsText(s);
}

// ── Cards ───────────────────────────────────────────────────────────────────

const LONG = 10 * 60_000;
const STAGE = { sending: 'ig.v.sending', queued: 'ig.v.queued', running: 'ig.v.running' };

function noteText(g) {
  if (g.trouble) {
    // A key that no longer works is for the person to mend; the rest passes.
    const why = imageError(g.trouble);
    return why.next === 'setup' ? t('ig.v.troubleKey', { e: why.text }) : t('ig.v.trouble');
  }
  if (Date.now() - Date.parse(g.created_at) > LONG) return t('ig.v.long');
  return `${usualText(g.model, g.tier, g.seconds)}${t('ig.v.leave')}`;
}

function headHtml(g, name) {
  const used = refsOf(g);
  const busy = isActive(g);
  return html`
    <header class="ig-head">
      <div class="ig-user">
        ${used.length ? html`<div class="ig-used">${used.map((p, i) => html`<span class="ig-used-one" title="${t(i ? 'ig.v.last' : 'ig.v.first')}"><img alt="" data-thumb="${p}" /></span>`)}</div>` : ''}
        <p class="ig-prompt">${g.prompt}</p>
        ${busy ? '' : html`<span class="ig-head-acts">
          <button type="button" class="pr-icon-btn" data-ig="reuse" title="${t('ig.reuse')}" aria-label="${t('ig.reuse')}">${icon('edit', 13)}</button>
          <button type="button" class="pr-icon-btn" data-ig="copy-prompt" title="${t('ig.copyPrompt')}" aria-label="${t('ig.copyPrompt')}">${icon('copy', 13)}</button>
        </span>`}
      </div>
      <div class="ig-meta">
        <span class="ig-model">${modelLogo(g.provider, g.model, 12)}${name || g.model}</span>
        <span>${sizeText(g)}</span><span>${secsText(g.seconds)}</span>
        ${g.audio == null ? '' : html`<span>${t(g.audio ? 'ig.v.sound' : 'ig.v.silent')}</span>`}
        ${busy ? html`<span class="ig-stage" data-k="${STAGE[g.status]}">${t(STAGE[g.status])}</span><time class="ig-time on"></time>` : ''}
        ${g.status === 'done' && g.elapsed_ms ? html`<span title="${t('ig.v.tookTip')}">${t('ig.v.took', { t: sinceText(g.elapsed_ms) })}</span>` : ''}
      </div>
    </header>`;
}

function waitHtml(g) {
  return html`<figure class="ig-card ig-film" data-state="pending" aria-busy="true"></figure>
    <div class="ig-v-note"><span class="ig-v-text" role="status">${noteText(g)}</span>
      ${g.status === 'queued' ? html`<button type="button" class="pr-btn-ghost" data-ig="v-cancel">${t('ig.v.cancel')}</button>` : ''}</div>`;
}

function doneHtml(g) {
  const path = g.images[0];
  const on = !!g.starred?.includes(path);
  const act = (id, ic, label, more = '') => html`<button type="button" data-ig="${id}" title="${label}" aria-label="${label}" ${more}>${icon(ic, 13)}</button>`;
  return html`<figure class="ig-card ig-film" data-state="loading" data-path="${path}" data-starred="${on}">
      <div class="ig-acts">
        ${act('star', 'star', t(on ? 'ig.unstar' : 'ig.star'), html`aria-pressed="${on}"`)}
        ${act('download', 'download', t('ig.download'))}
      </div>
      <button type="button" class="ig-play" data-ig="v-open" aria-label="${t('ig.v.play')}" title="${t('ig.v.play')}">${icon('play', 20)}</button>
      <span class="ig-len">${clock(g.seconds || 0)}</span>
    </figure>
    <div class="ig-next">
      <button type="button" class="pr-btn" data-ig="again" title="${t('ig.againTip')}">${icon('refresh', 13)}${t('ig.again')}</button>
      <button type="button" class="pr-btn" data-ig="v-frame" title="${t('ig.v.frameTip')}">${icon('image', 13)}${t('ig.v.frame')}</button>
      <button type="button" class="pr-btn" data-ig="download">${icon('download', 13)}${t('ig.v.download')}</button>
    </div>`;
}

/** What went wrong with a video, in words. */
export function filmError(g) {
  if (g.status === 'unsure') return { text: t('ig.v.err.unsure'), next: 'retry' };
  if (g.status === 'expired') return { text: t('ig.v.err.expired'), next: 'retry' };
  if (g.status === 'canceled') return { text: t('ig.v.err.canceled'), next: 'retry', calm: true };
  if (/could not be reached/.test(g.error || '')) return { text: t('ig.v.err.reach'), next: 'retry' };
  return imageError(g.error);
}

function errorHtml(g) {
  const e = filmError(g);
  const [act, label] = { retry: ['retry', 'ig.retry'], edit: ['reuse', 'ig.editPrompt'], setup: ['setup', 'ig.setup'] }[e.next];
  return html`<div class="ig-error" data-calm="${!!e.calm}">${icon(e.calm ? 'info' : 'alert-triangle', 14)}<span>${e.text}</span>
    ${g.task && !e.calm ? html`<button type="button" class="pr-btn-ghost" data-ig="v-task" title="${t('ig.v.taskTip')}">${t('ig.v.task')}</button>` : ''}
    <button type="button" class="pr-btn-ghost" data-ig="${act}">${t(label)}</button></div>`;
}

/** A video's part of the feed. `reveal(card, img)`: how a finished picture arrives. */
export function filmBatch(g, { name = '', reveal = null } = {}) {
  const sec = document.createElement('section');
  sec.className = 'ig-batch';
  sec.dataset.gen = g.id;
  const busy = isActive(g);
  const done = g.status === 'done' && g.images.length;
  setHtml(sec, html`${headHtml(g, name)}${busy || done ? html`<div class="ig-grid" data-n="1">${busy ? waitHtml(g) : doneHtml(g)}</div>` : errorHtml(g)}`);
  // The note and the buttons are not cells of the grid.
  const grid = sec.querySelector('.ig-grid');
  if (grid) [...grid.children].slice(1).reverse().forEach((el) => grid.after(el));
  const card = sec.querySelector('.ig-card');
  const shape = (w, h) => {
    card.style.setProperty('--ar', `${w}/${h}`);
    grid.style.setProperty('--ratio', w / h);
    grid.dataset.wide = String(w > h);
  };
  if (card) shape(...(g.ratio === 'auto' && !g.dims?.length ? [16, 9] : shapeOf(g)));
  if (busy) {
    const first = refsOf(g)[0];
    const look = first ? imageThumb(first) : null;
    wait(card, { id: g.id, prompt: g.prompt, shape: shapeOf(g), started: Date.parse(g.created_at), typical: learned(g.model, g.tier, g.seconds) || 180_000 }, 0, look);
    // Left to the model, the video takes the first picture's shape.
    if (look && g.ratio === 'auto') look.then(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      shape(img.naturalWidth, img.naturalHeight);
    }).catch(() => {});
    updateFilm(sec, g);
  } else if (done) hydrate(card, g.images[0], reveal);
  sec.querySelectorAll('img[data-thumb]').forEach((img) => imageThumb(img.dataset.thumb).then((u) => (img.src = u)).catch(() => (img.parentElement.dataset.gone = 'true')));
  return sec;
}

async function hydrate(card, path, reveal) {
  try {
    const img = new Image();
    img.src = await preview(path, 1024);
    img.className = 'ig-img';
    img.alt = '';
    await img.decode();
    card.prepend(img);
    settle(card, img);
    reveal?.(card, img);
    hoverPlay(card, path);
  } catch {
    // It can't be shown here; the card still opens, and says so there.
    card.dataset.plain = 'true';
    settle(card, null);
  }
  card.dataset.state = 'done';
}

/** The words of a waiting card, as they are now. */
export function updateFilm(sec, g) {
  const st = sec.querySelector('.ig-stage');
  if (!st) return;
  const k = STAGE[g.status];
  if (st.dataset.k !== k) {
    st.dataset.k = k;
    st.textContent = t(k);
  }
  const time = sec.querySelector('.ig-time');
  const since = sinceText(Date.now() - Date.parse(g.created_at));
  if (time.textContent !== since) time.textContent = since;
  const note = sec.querySelector('.ig-v-text');
  const text = noteText(g);
  if (note.textContent !== text) note.textContent = text;
  const cancel = sec.querySelector('[data-ig="v-cancel"]');
  if (g.status === 'queued' && !cancel) note.insertAdjacentHTML('afterend', `<button type="button" class="pr-btn-ghost" data-ig="v-cancel">${t('ig.v.cancel')}</button>`);
  else if (g.status !== 'queued') cancel?.remove();
}
