// Generated videos in the page (GPL-3.0-only): played from their files, never
// held in memory. Prism has no decoder of its own, so the picture that stands
// for a video is a frame drawn here once and kept by the engine.

import { transport } from './transport.js';
import { powerSaver } from './power.js';
import { lsGet, lsSet } from './util.js';

export const isVideo = (path) => /\.mp4$/i.test(path || '');

/** The address a `<video>` plays a library file from. */
export function mediaUrl(path) {
  const core = window.__TAURI__?.core;
  return core?.convertFileSrc ? core.convertFileSrc(path, 'prism-media') : `/media/${encodeURIComponent(path)}`;
}

export function videoNode(path, { muted = true } = {}) {
  const v = document.createElement('video');
  v.crossOrigin = 'anonymous'; // or no frame of it could be drawn
  v.playsInline = true;
  v.loop = true;
  v.muted = muted;
  v.preload = 'auto';
  v.src = mediaUrl(path);
  return v;
}

const event = (el, name, ms) =>
  new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`video: no ${name}`)), ms);
    el.addEventListener(name, () => (clearTimeout(timer), done()), { once: true });
    el.addEventListener('error', () => (clearTimeout(timer), fail(new Error('video: cannot be played'))), { once: true });
  });

/** The frame a video shows, as `{ canvas, dark }`. */
function frame(v) {
  const canvas = document.createElement('canvas');
  canvas.width = v.videoWidth;
  canvas.height = v.videoHeight;
  canvas.getContext('2d').drawImage(v, 0, 0);
  const small = document.createElement('canvas');
  small.width = small.height = 16;
  const x = small.getContext('2d', { willReadFrequently: true });
  x.drawImage(canvas, 0, 0, 16, 16);
  const d = x.getImageData(0, 0, 16, 16).data;
  return { canvas, dark: d.every((c, i) => i % 4 === 3 || c < 14) };
}

const base64 = (canvas, type, q) => canvas.toDataURL(type, q).split(',')[1];

/** What `v` shows now, kept as a picture that can be used like any other. */
export async function keepFrame(v) {
  return transport.call('image_add_reference', { data: base64(frame(v).canvas, 'image/png') });
}

/** Opens a video unseen, at `at` seconds, with a frame there to draw. */
async function open(path, at = 0) {
  const v = videoNode(path);
  // In the page: WebKit gives a detached video no frames.
  v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:.01;pointer-events:none;z-index:-1';
  v.setAttribute('aria-hidden', 'true');
  document.body.append(v);
  try {
    if (v.readyState < 2) await event(v, 'loadeddata', 15000);
    if (at) {
      v.currentTime = Math.min(at, Math.max(0, v.duration - 0.05));
      await event(v, 'seeked', 8000);
    }
    // WebKit says "ready" a little before the frame can be drawn.
    for (let i = 0; i < 8 && frame(v).dark; i++) await new Promise((r) => setTimeout(r, 60));
    return v;
  } catch (e) {
    drop(v);
    throw e;
  }
}

function drop(v) {
  v.pause();
  v.removeAttribute('src');
  v.load();
  v.remove();
}

/** The first frame of a video as a kept picture. */
export async function keepFirstFrame(path) {
  const v = await open(path);
  try {
    return await keepFrame(v);
  } finally {
    drop(v);
  }
}

let queue = Promise.resolve(); // one decoder at a time
const making = new Map();

/** Makes the picture that stands for a video (its first frame that isn't black). */
export function makePoster(path) {
  if (making.has(path)) return making.get(path);
  const job = queue.then(async () => {
    let v = await open(path);
    try {
      if (frame(v).dark) {
        drop(v);
        v = await open(path, 1);
      }
      await transport.call('video_poster', { path, data: base64(frame(v).canvas, 'image/jpeg', 0.92) });
    } finally {
      drop(v);
    }
  });
  queue = job.catch(() => {});
  making.set(path, job);
  job.finally(() => making.delete(path)).catch(() => {});
  return job;
}

// ── Playing in a card while the pointer is on it ────────────────────────────

let playing = null; // { card, v }: only ever one
const still = () => powerSaver() || matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';

/** The video in this card, if it was played: it still shows where it stopped. */
export const videoIn = (card) => (playing?.card === card ? playing.v : null);

export function stopPreview() {
  if (!playing) return;
  delete playing.card.dataset.playing;
  drop(playing.v);
  playing = null;
}

/** Plays a card's video without sound while it is pointed at. */
export function hoverPlay(card, path) {
  let timer = 0;
  card.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'touch' || still()) return;
    timer = setTimeout(async () => {
      if (playing?.card !== card) {
        stopPreview();
        const v = videoNode(path);
        v.className = 'ig-video';
        v.setAttribute('aria-hidden', 'true');
        v.addEventListener('playing', () => (card.dataset.playing = 'true'), { once: true });
        card.append(v);
        playing = { card, v };
      }
      playing.v.play().catch(() => {});
    }, 140);
  });
  card.addEventListener('pointerleave', () => {
    clearTimeout(timer);
    videoIn(card)?.pause(); // on the frame it reached
  });
}

// ── Sound, as it was left ───────────────────────────────────────────────────

/** Gives a player the volume of the last one, and remembers what is changed. */
export function withVolume(v) {
  const kept = lsGet('videoVolume', null);
  v.volume = Math.min(1, Math.max(0, Number(kept?.volume ?? 0.5)));
  v.muted = !!kept?.muted;
  v.addEventListener('volumechange', () => lsSet('videoVolume', { volume: v.volume, muted: v.muted }));
}

/** 65 → "1:05" */
export const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** With the system's player, where the page can't play it (the desktop app). */
export const canHandOver = () => transport.kind === 'tauri';
export const openOutside = (path) => transport.call('media_open', { path });
export const showInFolder = (path) => window.__TAURI__.opener.revealItemInDir(path);
