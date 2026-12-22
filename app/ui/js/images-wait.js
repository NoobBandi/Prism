// What a card shows while its image is made (GPL-3.0-only): a photograph not
// yet in focus. A few muted colours (the reference image's own, or a set that
// suits the description) drift slowly under a fine, still grain and come up
// like a print as the usual time passes. When the image is there the colours
// move to the image's, which comes into focus on top.
//
// A field this soft needs few pixels: it is worked out on 48 of them and
// enlarged, twelve times a second for all cards together. It stands still with
// reduced motion and in Battery saver, and rests while nobody can see it.

import { powerSaver } from './power.js';

const EDGE = 48; // px of the long side
const GRID = 5; // colours across and down
const FRAME = 1000 / 12;

// Top to bottom, as a scene is lit. The first three are a time of day: they
// give the light when the description also names a place, which gives the rest.
// Without any of the words the description itself picks one.
const SCENES = [
  [/夜|星空|星雲|月光|銀河|太空|宇宙|\b(?:nights?|stars?|starry|moon|moonlight|galaxy|nebula|space)\b/i, ['#22366b', '#3f558c', '#5a4f7d', '#141a2e']],
  [/日落|夕陽|黃昏|傍晚|\b(?:sunset|dusk|golden hour)\b/i, ['#eeb27a', '#d4765a', '#84506c', '#2b2d4d']],
  [/清晨|早晨|日出|晨光|霧|\b(?:dawn|sunrise|morning|mist|misty|fog|foggy)\b/i, ['#e0ccb0', '#c99a88', '#7f7ba3', '#3c496b']],
  [/雪|冰(?!箱)|冬|\b(?:snow|snowy|ice|icy|winter)\b/i, ['#e2eaf0', '#b3c7d8', '#7f9ab4', '#4c6480']],
  [/海(?!報)|湖|河|水(?!彩|墨|果)|\b(?:sea|ocean|lake|river|water|beach)\b/i, ['#c9dad6', '#84b4bd', '#3f7f95', '#1d4660']],
  [/森|林|竹|草(?!稿|圖)|山|葉|\b(?:forest|bamboo|trees?|mountains?|garden|leaf|leaves)\b/i, ['#d0d3a0', '#86a56f', '#457055', '#1c3a30']],
  [/花|櫻|\b(?:flowers?|blossoms?|roses?|pink)\b/i, ['#ecc9cd', '#cf8c9c', '#8a6d8f', '#425a4c']],
  [/雨|街|城|霓虹|都市|\b(?:rain|rainy|streets?|city|neon|urban)\b/i, ['#566579', '#94786c', '#c08f55', '#242d3b']],
  [/室內|窗|午後|貓|狗|咖啡|木|\b(?:indoors?|windows?|afternoon|cats?|dogs?|coffee|wood|wooden)\b/i, ['#e6c795', '#c1935f', '#825c43', '#38291f']],
  [/極簡|圖示|標誌|\b(?:minimal|icons?|logo|studio)\b/i, ['#9a9cb0', '#727590', '#4c4f6b', '#262839']],
];

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const lerp = (a, b, k) => a + (b - a) * k;
const ease = (k) => 1 - (1 - k) ** 3;

function hash(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return h >>> 0;
}
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** A scene's colours laid out: its light somewhere above, its masses uneven. */
function sceneGrid(prompt, seed) {
  const time = SCENES.slice(0, 3).find(([re]) => re.test(prompt))?.[1];
  const place = SCENES.slice(3).find(([re]) => re.test(prompt))?.[1];
  const hexes = time && place ? [time[0], time[1], place[2], place[3]] : time || place || SCENES[hash(prompt) % SCENES.length][1];
  const stops = hexes.map(rgb);
  const r = random(seed);
  const lx = r() * (GRID - 1);
  const ly = r() * 1.8;
  const slope = (r() - 0.5) * 0.35;
  const g = new Float32Array(GRID * GRID * 3);
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const at = Math.min(2.999, Math.max(0, (y / (GRID - 1) + slope * (x / (GRID - 1) - 0.5) + (r() - 0.5) * 0.34) * 3));
      const i = Math.floor(at);
      const light = Math.exp(-((x - lx) ** 2 + (y - ly) ** 2) / 1.1) * 74 + (r() - 0.5) * 18;
      for (let c = 0; c < 3; c++) g[(y * GRID + x) * 3 + c] = Math.min(255, Math.max(0, lerp(stops[i][c], stops[i + 1][c], at - i) + light * [1, 0.93, 0.82][c]));
    }
  }
  return g;
}

/** An image's own colours, as few of them. */
function imageGrid(img) {
  const c = document.createElement('canvas');
  // Down in steps: one jump would only look at a few of its pixels.
  c.width = c.height = 40;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, 0, 0, 40, 40);
  const d = x.getImageData(0, 0, 40, 40).data;
  const g = new Float32Array(GRID * GRID * 3);
  const cell = 40 / GRID;
  for (let i = 0; i < 1600; i++) {
    const k = (Math.floor(Math.floor(i / 40) / cell) * GRID + Math.floor((i % 40) / cell)) * 3;
    for (let n = 0; n < 3; n++) g[k + n] += d[i * 4 + n] / (cell * cell);
  }
  return g;
}

const live = new Map(); // canvas → its state
let raf = 0;
let last = 0;

const still = () => powerSaver() || matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';

/**
 * Starts the wait on a pending card. `job`: { id, prompt, started, typical };
 * `i`: which of its images; `reference`: a preview (URL) of what it is made from.
 */
export function wait(card, job, i, reference = null) {
  const cv = document.createElement('canvas');
  cv.className = 'ig-wait';
  cv.setAttribute('aria-hidden', 'true');
  const [w, h] = job.shape;
  const k = EDGE / Math.max(w, h);
  cv.width = Math.max(8, Math.round(w * k));
  cv.height = Math.max(8, Math.round(h * k));
  const seed = hash(`${job.id}/${i}`);
  const r = random(seed ^ 0x5bd1e995);
  const s = { ctx: cv.getContext('2d'), job, grid: sceneGrid(job.prompt, seed), from: null, to: null, at: 0, phase: Array.from({ length: 6 }, () => r() * 6.283), drawn: 0 };
  s.data = s.ctx.createImageData(cv.width, cv.height);
  live.set(cv, s);
  card.style.setProperty('--grain', grain());
  card.prepend(cv);
  if (reference) {
    reference
      .then(async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        move(s, imageGrid(img), 700);
      })
      .catch(() => {});
  }
  draw(cv, s, performance.now());
  run();
}

function move(s, to, ms) {
  Object.assign(s, { from: s.grid.slice(), to, at: performance.now(), ms });
}

/** The card's wait goes over to the card of the finished image. */
export function handOver(from, to) {
  const cv = from?.querySelector('.ig-wait');
  if (!cv) return false;
  to.style.setProperty('--grain', from.style.getPropertyValue('--grain'));
  to.prepend(cv);
  return true;
}

/** The image is there: its colours first, then nothing is left of the wait. Without one it goes at once. */
export function settle(card, img) {
  const cv = card.querySelector('.ig-wait');
  const s = cv && live.get(cv);
  if (!s) return;
  if (!img) {
    live.delete(cv);
    cv.remove();
    return;
  }
  s.done = true;
  move(s, imageGrid(img), 420);
  run();
  setTimeout(() => {
    live.delete(cv);
    cv.remove();
  }, 2400); // after the last of a batch is sharp
}

function run() {
  if (!raf) raf = requestAnimationFrame(frame);
}

function frame(now) {
  raf = 0;
  for (const cv of live.keys()) if (!cv.isConnected) live.delete(cv);
  if (!live.size) return;
  raf = requestAnimationFrame(frame);
  if (now - last < FRAME) return;
  last = now;
  const calm = still();
  for (const [cv, s] of live) {
    // Standing still it only comes up, a step every two seconds.
    if (calm && !s.to && now - s.drawn < 2000) continue;
    const b = cv.getBoundingClientRect();
    if (b.width && b.bottom > 0 && b.top < innerHeight) draw(cv, s, now, calm);
  }
}

// Cubic B-spline weights: no corners between the colours, as in a real blur.
const W = new Float32Array(8);
function spline(f, o) {
  W[o] = ((1 - f) ** 3) / 6;
  W[o + 1] = (3 * f ** 3 - 6 * f * f + 4) / 6;
  W[o + 2] = (-3 * f ** 3 + 3 * f * f + 3 * f + 1) / 6;
  W[o + 3] = f ** 3 / 6;
}
const inside = (v) => (v < 0 ? 0 : v > GRID - 1 ? GRID - 1 : v);

function draw(cv, s, now, calm = still()) {
  s.drawn = now;
  if (s.to) {
    const k = Math.min(1, (now - s.at) / s.ms);
    for (let i = 0; i < s.grid.length; i++) s.grid[i] = lerp(s.from[i], s.to[i], ease(k));
    if (k === 1) s.to = null;
  }
  const ms = Date.now() - s.job.started;
  // How far it has come up: 60% at the usual time, whole only with the image.
  const up = s.done ? 1 : 0.5 + 0.44 * (1 - Math.exp((-ms * 1.1) / s.job.typical));
  const light = document.getElementById('stage')?.dataset.theme === 'light';
  const paper = light ? 236 : 30;
  const t = calm ? 0 : ms / 1000;
  const [a, b, c, d, e, f] = s.phase;
  const { width: w, height: h } = cv;
  const px = s.data.data;
  const g = s.grid;
  const amp = s.done ? 0 : 0.62;
  for (let y = 0, o = 0; y < h; y++) {
    for (let x = 0; x < w; x++, o += 4) {
      const u = x / (w - 1);
      const v = y / (h - 1);
      const gx = u * (GRID - 1) + amp * (Math.sin(v * 3.1 + t * 0.21 + a) + 0.6 * Math.sin((u + v) * 4.3 - t * 0.16 + b)) + amp * 0.5 * Math.sin(t * 0.11 + e);
      const gy = v * (GRID - 1) + amp * (Math.sin(u * 2.7 - t * 0.18 + c) + 0.6 * Math.sin((u - v) * 3.7 + t * 0.13 + d)) + amp * 0.4 * Math.sin(t * 0.09 + f);
      const ix = Math.floor(gx);
      const iy = Math.floor(gy);
      spline(gx - ix, 0);
      spline(gy - iy, 4);
      let R = 0;
      let G = 0;
      let B = 0;
      for (let j = 0; j < 4; j++) {
        const row = inside(iy + j - 1) * GRID;
        for (let i = 0; i < 4; i++) {
          const k = (row + inside(ix + i - 1)) * 3;
          const m = W[i] * W[4 + j];
          R += g[k] * m;
          G += g[k + 1] * m;
          B += g[k + 2] * m;
        }
      }
      // Not yet up: closer to grey, and to the paper.
      const grey = (R + G + B) / 3;
      const sat = 0.7 + 0.45 * up;
      px[o] = lerp(paper, grey + (R - grey) * sat, up);
      px[o + 1] = lerp(paper, grey + (G - grey) * sat, up);
      px[o + 2] = lerp(paper, grey + (B - grey) * sat, up);
      px[o + 3] = 255;
    }
  }
  s.ctx.putImageData(s.data, 0, 0);
}

/** A tile of fine grain, made once (it also hides the steps of the enlarged field). */
let tile = '';
function grain() {
  if (tile) return tile;
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const x = c.getContext('2d');
  const d = x.createImageData(256, 256);
  const r = random(7);
  for (let i = 0; i < d.data.length; i += 4) {
    // Two draws added: mostly faint, now and then a stronger one.
    const n = r() + r() - 1;
    d.data[i] = d.data[i + 1] = d.data[i + 2] = n > 0 ? 255 : 0;
    d.data[i + 3] = Math.abs(n) * 20;
  }
  x.putImageData(d, 0, 0);
  tile = `url(${c.toDataURL()})`;
  return tile;
}
