// The Prism logo on a new conversation: a book of light.
//   coming in  the closed book springs up, falls open, a point of white light wakes
//              in its fold, shoots up the pages and spreads into every colour;
//   at ease    the pages and the light breathe a little; every few seconds the book
//              does one small number (a page turns, the light is drawn together and
//              spreads again, the book flaps its pages like wings);
//   pointer    near it, the light leans towards the pointer; pointing at the book
//              draws the light together and lets it go, a click riffles the pages.
//
// It is painted on a small canvas. While another window is in front or the page is
// out of sight it holds still; in battery saver and with motion off it is simply
// the logo (js/power.js).

import { raw, prefersReducedMotion } from './util.js';
import { state, on } from './state.js';
import { isFocused, powerSaver } from './power.js';

// Coming in, in seconds; each step begins while the one before is still settling.
const OPEN = 0.32; // the covers fall open
const SPARK = 0.72; // the white point in the fold
const BEAM = 0.92; // it shoots up the pages, still white
const SPREAD = 1.14; // and spreads into the colours
const ARRIVE = 2.6; // until everything has settled
const PAUSE = 6; // of breathing between two numbers
const FIRST = 0.8; // the first number follows on from the coming in
const AWAY = 120000; // ms without a hand on the mouse or keys: nobody is watching, it holds still
const REACH = 260; // px from the mark within which the pointer is noticed

// The book in its own units: the fold runs from [0, −H] down to [0, 0], a page is W wide.
const W = 335;
const H = 427;
const TILT = 0.56; // how much of a page's height above the table shows as height on screen
const LIGHTS = [[232, 96, 76], [242, 163, 60], [246, 211, 91], [95, 191, 140], [76, 151, 230], [90, 95, 208]];
const FAN = 1.04; // half the angle of the light when it has spread
const PAGE = '#46557d';
const SHEETS = [['#5468ad', 22, 40], ['#1d2438', 12, 28], ['#5b6a96', 9, 20], ['#1d2438', 4, 9]]; // colour, wider by, lower by

/* ── Curves ──────────────────────────────────────────────── */

const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const ease = (p) => { const x = clamp(p); return x * x * (3 - 2 * x); };
/** 0 → 1 as a spring: `w` how quick, `z` how damped (below 1 it swings past). */
function spring(t, w, z) {
  if (t <= 0) return 0;
  const d = w * Math.sqrt(1 - z * z);
  return 1 - Math.exp(-z * w * t) * (Math.cos(d * t) + ((z * w) / d) * Math.sin(d * t));
}
/** A knock that dies away. */
const knock = (t, w = 13) => (t <= 0 ? 0 : Math.exp(-5 * t) * Math.sin(w * t));

/* ── The numbers ─────────────────────────────────────────── */
// Each takes the seconds since it began and adds to the pose.

const NUMBERS = {
  // One page turns over, from right to left.
  leaf: { secs: 1.5, draw(t, k) {
    k.leaves.push(180 * ease(t / 1.15));
    k.lift += 5 * knock(t - 1.1, 12);
  } },
  // The light is drawn together to one white beam, looks left and right, and is let go.
  fan: { secs: 2.3, draw(t, k) {
    k.spread *= 1 - 0.93 * (ease(t / 0.4) - spring(t - 1.25, 9, 0.45));
    k.aim += 0.5 * Math.sin(2 * Math.PI * clamp((t - 0.3) / 1.05)) * ease((t - 0.3) / 0.2);
  } },
  // It crouches, flaps its pages twice in the air and lands.
  fly: { secs: 2, draw(t, k) {
    const air = clamp((t - 0.2) / 1.05);
    k.y -= 95 * Math.sin(Math.PI * air);
    k.lift += 34 * Math.sin(Math.PI * air) * (0.5 - 0.5 * Math.cos(6 * Math.PI * air)) + 7 * knock(t - 1.25, 13);
    k.squash += 0.1 * Math.sin(Math.PI * clamp(t / 0.24)) + 0.13 * knock(t - 1.25, 15);
    k.turn += 5 * Math.sin(2 * Math.PI * air);
  } },
  // Three pages, one close behind the other.
  riffle: { secs: 1.6, draw(t, k) {
    for (let i = 0; i < 3; i++) k.leaves.push(180 * ease((t - 0.17 * i) / 0.85));
    k.lift += 6 * knock(t - 1.1, 12);
  } },
};
const ORDER = ['leaf', 'fly', 'fan'];

/* ── State ───────────────────────────────────────────────── */

let time = 0; // seconds since it began to come in; holds while paused
let number = null; // { name, at } the number being played
let next = 0; // its place in ORDER
let since = 0; // when the last one ended (or, coming in, stands for it)
let shown = null; // the mark that is on screen
let last = 0;
let touched = 0; // the last input
let frame = 0; // the waiting requestAnimationFrame
const lean = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 }; // towards the pointer, −1 … 1

const lively = () => time < ARRIVE || !!number || [lean.x, lean.y, lean.vx, lean.vy, lean.tx, lean.ty].some((v) => Math.abs(v) > 0.005);
const resting = () => powerSaver() || state.prefs.motion === 'off' || prefersReducedMotion();

export function homeMarkHtml() {
  touched = performance.now();
  // Drawn again in place (another language): it carries on, it does not come in again.
  if (!document.querySelector('.pr-home-mark')) { time = 0; since = ARRIVE + FIRST - PAUSE; next = 0; number = null; }
  queueMicrotask(watch);
  setTimeout(watch);
  return raw(`<span class="pr-home-mark" data-testid="home-mark" role="img" aria-label="Prism"><canvas></canvas></span>`);
}

let watched = null;
const eye = new IntersectionObserver((list) => {
  const e = list.at(-1);
  shown = e.isIntersecting ? e.target : null;
  sync();
});
function watch() {
  const m = document.querySelector('.pr-home-mark');
  if (!m || m === watched) return;
  eye.disconnect();
  watched = m;
  shown = null;
  eye.observe(m);
  pose(m);
}

/* ── Clock ───────────────────────────────────────────────── */

/** Start, carry on or stop, whichever fits now. */
function sync() {
  cancelAnimationFrame(frame);
  frame = 0;
  if (!shown?.isConnected) return;
  if (resting()) { number = null; time = Math.max(time, ARRIVE); since = time; pose(shown); return; }
  // Something begun is finished even when another window comes to the front.
  if (!isFocused() && time >= ARRIVE && !number) return;
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

function tick() {
  frame = 0;
  if (!shown?.isConnected) return;
  const now = performance.now();
  // Breathing moves some 0.1 px a picture: one in three is enough for it.
  if (!lively() && now - last < 46) { frame = requestAnimationFrame(tick); return; }
  const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
  last = now;
  time += dt;
  if (number && time - number.at > NUMBERS[number.name].secs) { number = null; since = time; }
  if ((!isFocused() || now - touched > AWAY) && time >= ARRIVE && !number) return;
  if (!number && time > ARRIVE && time - since > PAUSE) number = { name: ORDER[next++ % ORDER.length], at: time };
  // The pointer's pull, in small steps so a slow frame cannot make it fly off.
  for (let left = dt; left > 0; left -= 1 / 120) {
    const h = Math.min(left, 1 / 120);
    lean.vx += (90 * (lean.tx - lean.x) - 10 * lean.vx) * h; lean.x += lean.vx * h;
    lean.vy += (90 * (lean.ty - lean.y) - 10 * lean.vy) * h; lean.y += lean.vy * h;
  }
  pose(shown);
  frame = requestAnimationFrame(tick);
}

function play(name) {
  if (number || time < ARRIVE || resting() || !shown) return;
  number = { name, at: time };
  if (!frame) sync();
}

/* ── Pose ────────────────────────────────────────────────── */

function pose(m) {
  // lift: degrees the open pages stand up; leaves: pages on their way over, 0 right … 180 left;
  // light: how bright, how far up the pages (reach), how far apart (spread, 1 = the logo), which way (aim).
  const k = { x: 0, y: 0, turn: 0, size: 1, squash: 0, lift: 0, leaves: [], light: 1, reach: 1, spread: 1, aim: 0 };
  if (!resting()) {
    if (time < ARRIVE) arrive(time, k);
    breathe(time - SPREAD, k);
    if (number) NUMBERS[number.name].draw(time - number.at, k);
    k.aim += 0.42 * lean.x; k.turn += 4 * lean.x; k.lift += 5 * Math.max(0, -lean.y);
  }
  m.pose = { time, number: number?.name ?? null, ...k }; // for the checks
  paint(m, k);
}

function arrive(t, k) {
  k.size = spring(t, 13, 0.6);
  k.turn = -14 * (1 - spring(t, 9, 0.45));
  k.lift = 72 * (1 - spring(t - OPEN, 8.5, 0.5));
  k.squash = 0.09 * knock(t - OPEN - 0.2, 13);
  k.light = ease((t - SPARK) / 0.2);
  k.reach = 0.1 + 0.9 * ease((t - BEAM) / 0.42);
  k.spread = 0.06 + 0.94 * spring(t - SPREAD, 7, 0.55);
}

/** Slow and small. It begins while the light is still spreading, so there is no
    moment in between at which everything stands. */
function breathe(t, k) {
  const wave = (size, secs) => size * ease(t / 1.4) * Math.sin((2 * Math.PI * t) / secs);
  k.y += wave(-7, 5.2); k.turn += wave(1.2, 8.4); k.lift += 2.5 * ease(t / 1.4) + wave(2.5, 5.2);
  k.aim += wave(0.07, 7.4); k.spread += wave(0.05, 6.1);
}

/* ── Paint ───────────────────────────────────────────────── */

// What the canvas shows, in the book's units: room for upright pages and for flying.
const VIEW = { x: -430, y: -720, w: 860, h: 800 };
const SCALE = 96 / 712; // the book is 96 px wide (styles/home-mark.css)
const STEPS = 10; // straight pieces a page's curve is made of …
const along = (i) => (i / STEPS) ** 1.7; // … shorter near the fold, where it bends most
const flat = document.createElement('canvas'); // both pages, laid flat, with the light on them
const beam = document.createElement('canvas'); // the light alone
let lit = null; // the light `flat` was painted with

/** A point on a page turned by `deg` (0 flat to the right, 180 to the left), `u` of the way out. */
function edge(deg, u, wide = W) {
  const a = (deg * Math.PI) / 180;
  const hump = 46 * Math.sin(Math.PI * u ** 0.62) * (1 - 0.35 * u);
  return [wide * u * Math.cos(a), -wide * u * Math.sin(a) * TILT - hump * Math.abs(Math.cos(a))];
}

/** Rounded at the outer corners only: the fold is straight. */
function pageShape(g, side) {
  const r = 18;
  const x = W + side * W;
  g.beginPath(); g.moveTo(W, 0); g.arcTo(x, 0, x, r, r); g.arcTo(x, H, x - side * r, H, r); g.lineTo(W, H); g.closePath();
}

/** The two pages with the light on them, in `flat`. */
function light(k, f) {
  // Costly, and while it breathes the light hardly changes: only when it can be seen to.
  const now = [k.light, k.reach, k.spread * FAN, k.aim, f];
  if (lit && now.every((v, i) => Math.abs(v - lit[i]) < 0.012)) return;
  lit = now;
  const [w, h] = [Math.ceil(2 * W * f), Math.ceil(H * f)];
  for (const c of [flat, beam]) if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = flat.getContext('2d');
  g.setTransform(f, 0, 0, f, 0, 0);
  g.clearRect(0, 0, 2 * W, H);
  g.fillStyle = PAGE;
  for (const side of [-1, 1]) { pageShape(g, side); g.fill(); }
  if (k.light > 0) {
    const b = beam.getContext('2d');
    b.globalCompositeOperation = 'source-over';
    b.setTransform(f, 0, 0, f, 0, 0);
    b.clearRect(0, 0, 2 * W, H);
    const foot = H + 12;
    const half = FAN * Math.max(0.05, k.spread);
    const soft = Math.min(0.16, half * 0.5);
    const white = 1 - ease((k.spread - 0.08) / 0.5);
    const mix = ([r, gr, bl], a) => `rgba(${[r, gr, bl].map((v) => Math.round(v + (255 - v) * white)).join(',')},${a})`;
    // Round the source: nothing, the colours from one side to the other, nothing.
    const c = b.createConicGradient(Math.PI / 2, W, foot); // begins straight down, out of sight
    const at = (angle) => clamp((Math.PI + k.aim + angle) / (2 * Math.PI));
    c.addColorStop(at(-half - soft), mix(LIGHTS[0], 0));
    LIGHTS.forEach((v, i) => c.addColorStop(at(-half + soft + ((2 * (half - soft)) * i) / (LIGHTS.length - 1)), mix(v, 1)));
    c.addColorStop(at(half + soft), mix(LIGHTS.at(-1), 0));
    b.fillStyle = c;
    b.fillRect(0, 0, 2 * W, H);
    if (k.reach < 1) {
      const far = b.createRadialGradient(W, foot, 0, W, foot, 640 * k.reach);
      far.addColorStop(0.55, '#000'); far.addColorStop(1, 'rgba(0,0,0,0)');
      b.globalCompositeOperation = 'destination-in'; b.fillStyle = far; b.fillRect(0, 0, 2 * W, H);
      b.globalCompositeOperation = 'source-over';
    }
    g.globalCompositeOperation = 'source-atop'; g.globalAlpha = k.light;
    g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(beam, 0, 0); g.setTransform(f, 0, 0, f, 0, 0);
    g.globalAlpha = 1;
  }
  // The paper dips into the fold and falls away a little towards the outside.
  g.globalCompositeOperation = 'source-atop';
  const dip = g.createLinearGradient(0, 0, 2 * W, 0);
  for (const [p, a] of [[0, 0.12], [0.3, 0], [0.42, 0.02], [0.5, 0.26], [0.58, 0.02], [0.7, 0], [1, 0.12]]) dip.addColorStop(p, `rgba(16,20,31,${a})`);
  g.fillStyle = dip; g.fillRect(0, 0, 2 * W, H);
  // The source itself, white hot, over everything.
  if (k.light > 0) {
    const hot = g.createRadialGradient(W, H, 0, W, H, 74);
    for (const [p, a] of [[0, 1], [0.32, 0.92], [0.62, 0.4], [1, 0]]) hot.addColorStop(p, `rgba(255,252,240,${a * k.light})`);
    g.fillStyle = hot; g.fillRect(0, 0, 2 * W, H);
  }
  g.globalCompositeOperation = 'source-over';
}

function paint(m, k) {
  const c = m.firstElementChild;
  const f = SCALE * devicePixelRatio;
  const [w, h] = [Math.round(VIEW.w * f), Math.round(VIEW.h * f)];
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, w, h);
  if (k.size < 0.01) return;
  light(k, f);
  const base = new DOMMatrix([f, 0, 0, f, -VIEW.x * f, -VIEW.y * f]).translateSelf(k.x, k.y).rotateSelf(k.turn)
    .scaleSelf(k.size * (1 + k.squash), k.size * (1 - k.squash));

  // The cover and the pages below: the same curve, wider and lower.
  g.setTransform(base);
  for (const [colour, wide, low] of SHEETS) {
    g.fillStyle = colour;
    for (const deg of [180 - k.lift, k.lift]) {
      g.beginPath();
      const line = Array.from({ length: STEPS + 1 }, (_, i) => edge(deg, along(i), W + wide));
      line.forEach(([x, y]) => g.lineTo(x, y - H + low * 0.35));
      line.reverse().forEach(([x, y]) => g.lineTo(x, y + low));
      g.closePath(); g.fill();
    }
  }
  const page = (deg) => {
    const side = deg > 90 ? -1 : 1;
    for (let i = 0; i < STEPS; i++) {
      const [p, q] = [edge(deg, along(i)), edge(deg, along(i + 1))];
      const from = W + side * W * along(i);
      const wide = side * W * (along(i + 1) - along(i));
      const [a, b] = [(q[0] - p[0]) / wide, (q[1] - p[1]) / wide];
      g.setTransform(base.multiply(new DOMMatrix([a, b, 0, 1, p[0] - a * from, p[1] - b * from - H])));
      // A hair over the next piece, so no gap shows between them.
      const over = i < STEPS - 1 ? 1.6 / f : 0;
      const x = side > 0 ? from : from + wide - over;
      const s = flat.width / (2 * W);
      g.drawImage(flat, x * s, 0, (Math.abs(wide) + over) * s, flat.height, x, 0, Math.abs(wide) + over, H);
    }
  };
  page(180 - k.lift);
  page(k.lift);
  // Those on the left lie below those still to come over.
  for (const deg of [...k.leaves].sort((a, b) => (a > 90 ? a - 180 : 90 - a) - (b > 90 ? b - 180 : 90 - b))) {
    if (deg <= k.lift || deg >= 180 - k.lift) continue;
    page(deg);
    // Its outer edge, darker the further it stands up.
    const [x, y] = edge(deg, 1);
    g.setTransform(base);
    g.fillStyle = `rgba(16,20,31,${0.5 * Math.sin((deg * Math.PI) / 180) + 0.12})`;
    g.fillRect(x - 3, y - H + 14, 6, H - 28);
  }
  g.setTransform(base);
  g.fillStyle = 'rgba(16,20,31,.85)';
  g.fillRect(-2, -H, 4, H - 26);
}

/* ── Events ──────────────────────────────────────────────── */

addEventListener('focus', () => { touched = performance.now(); sync(); });
for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel']) {
  addEventListener(ev, () => { touched = performance.now(); if (!frame && shown) sync(); }, { capture: true, passive: true });
}
addEventListener('blur', () => { lean.tx = lean.ty = 0; sync(); });
document.addEventListener('visibilitychange', sync);
on('power', sync);
on('motion', sync);

function pull(x, y) {
  if (lean.tx === x && lean.ty === y) return;
  lean.tx = x; lean.ty = y;
}
document.addEventListener('pointermove', (e) => {
  if (!shown || time < ARRIVE || resting()) return;
  const r = shown.getBoundingClientRect();
  const dx = e.clientX - r.x - r.width / 2;
  const dy = e.clientY - r.y - r.height / 2;
  const far = Math.hypot(dx, dy);
  // Full pull half way out, fading to none at the edge of its reach.
  const f = far < REACH ? Math.min(1, far / 90) * ease((REACH - far) / 130) / (far || 1) : 0;
  pull(dx * f, dy * f);
}, { passive: true });
document.documentElement.addEventListener('pointerleave', () => pull(0, 0));
document.addEventListener('pointerover', (e) => {
  const m = e.target.closest?.('.pr-home-mark');
  if (m && !m.contains(e.relatedTarget)) play('fan');
});
document.addEventListener('click', (e) => { if (e.target.closest?.('.pr-home-mark')) play('riffle'); });
