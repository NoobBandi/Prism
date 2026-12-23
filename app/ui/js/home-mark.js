// The Prism logo on a new conversation, moving like cut paper on a table:
//   coming in  the prism springs up from its foot with the two sheets small
//              inside it, then they jump out one after the other and swing into
//              place, taking on their own colour as they leave;
//   at ease    everything breathes a little; every few seconds the sheets do one
//              small number (a turn around the prism, a hop, opening up);
//   pointer    near it, the sheets lean towards the pointer on springs; pointing
//              at the mark opens it, a click sends the sheets round.
//
// Quick movement is drawn at the screen's rate. The breathing is so slow (some
// 3 px a second) that 12 pictures a second look the same and cost far less. While another
// window is in front or the page is out of sight it holds still; in battery saver
// and with motion off it is simply the logo (js/power.js).

import { raw, prefersReducedMotion } from './util.js';
import { bareMark } from './brand.js';
import { state, on } from './state.js';
import { isFocused, powerSaver } from './power.js';

const ARRIVE = 2.6; // seconds until everything has come in and settled
const PAUSE = 6; // seconds of breathing between two numbers
const REACH = 260; // px from the mark within which the pointer is noticed

// Middle of each shape, in the logo's own units; the prism turns on its foot.
const FOOT = [420, 676];
const HEART = [440, 500];
const CORAL = [656, 455];
const BLUE = [575, 663];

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
/** 0 → 1, drawing back a little first and going a little too far. */
function swing(p) {
  const x = clamp(p) * 2;
  const s = 1.1;
  return x < 1 ? (x * x * ((s + 1) * x - s)) / 2 : ((x - 2) ** 2 * ((s + 1) * (x - 2) + s) + 2) / 2;
}

/* ── The numbers ─────────────────────────────────────────── */
// Each takes the seconds since it began and adds to the pose.

const NUMBERS = {
  // Round the prism once, the blue sheet a moment ahead so they spread out.
  turn: { secs: 2.7, draw(t, k) {
    k.coral.orbit += 360 * swing((t - 0.2) / 2.4);
    k.blue.orbit += 360 * swing(t / 2.4);
    k.stone.turn += 4 * Math.sin(Math.PI * clamp(t / 2.6)) * Math.sin(4.4 * t);
  } },
  // One after the other: crouch, jump, land; the prism nods.
  hop: { secs: 1.9, draw(t, k) {
    const jump = (s, from, high) => {
      const u = t - from;
      const air = clamp((u - 0.14) / 0.46);
      s.y -= high * 4 * air * (1 - air);
      s.squash += 0.13 * Math.sin(Math.PI * clamp(u / 0.14)) - 0.1 * Math.sin(Math.PI * air) + 0.16 * knock(u - 0.6, 15);
      s.turn += 10 * Math.sin(2 * Math.PI * air);
    };
    jump(k.coral, 0, 96);
    jump(k.blue, 0.24, 78);
    k.stone.squash += 0.09 * knock(t - 0.66, 15) + 0.07 * knock(t - 0.9, 15);
    k.stone.turn += 3 * knock(t - 0.66);
  } },
  // Apart, so the prism stands alone for a moment, and back with a spring.
  open: { secs: 1.9, draw(t, k) {
    const out = (u) => ease(u / 0.42) - spring(u - 0.62, 11, 0.42);
    const c = out(t);
    const b = out(t - 0.08);
    k.coral.x += 118 * c; k.coral.y -= 74 * c; k.coral.turn += 24 * c;
    k.blue.x += 84 * b; k.blue.y += 92 * b; k.blue.turn -= 20 * b;
    k.stone.turn -= 5 * c;
  } },
};
const ORDER = ['turn', 'hop', 'open'];

/* ── State ───────────────────────────────────────────────── */

let time = 0; // seconds since it began to come in; holds while paused
let number = null; // { name, at } the number being played
let next = 0; // its place in ORDER
let since = 0; // when the last one ended
let shown = null; // the mark that is on screen
let last = 0;
let frame = 0; // the waiting requestAnimationFrame …
let timer = 0; // … or the slower timer
const lean = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 }; // towards the pointer, −1 … 1

const resting = () => powerSaver() || state.prefs.motion === 'off' || prefersReducedMotion();
const lively = () => time < ARRIVE || !!number || Math.abs(lean.tx) + Math.abs(lean.ty) + Math.abs(lean.x) + Math.abs(lean.y) + Math.abs(lean.vx) + Math.abs(lean.vy) > 0.02;

export function homeMarkHtml() {
  // Drawn again in place (another language): it carries on, it does not come in again.
  if (!document.querySelector('.pr-home-mark')) { time = 0; since = 0; next = 0; number = null; }
  queueMicrotask(watch);
  setTimeout(watch);
  return raw(`<span class="pr-home-mark" data-testid="home-mark">${bareMark('pr-hm')}</span>`);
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
  clearTimeout(timer);
  frame = timer = 0;
  if (!shown?.isConnected) return;
  if (resting()) { number = null; time = Math.max(time, ARRIVE); since = time; pose(shown); return; }
  // Something begun is finished even when another window comes to the front.
  if (!isFocused() && time >= ARRIVE && !number) return;
  last = performance.now();
  wait();
}
function wait() {
  if (lively()) frame = requestAnimationFrame(tick);
  else timer = setTimeout(tick, 1000 / 12);
}

function tick() {
  if (!shown?.isConnected) return;
  const now = performance.now();
  const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
  last = now;
  time += dt;
  if (number && time - number.at > NUMBERS[number.name].secs) { number = null; since = time; }
  if (!isFocused() && time >= ARRIVE && !number) return;
  if (!number && time - Math.max(since, ARRIVE) > PAUSE) play(ORDER[next++ % ORDER.length]);
  // The pointer's pull, in small steps so a slow frame cannot make it fly off.
  for (let left = dt; left > 0; left -= 1 / 120) {
    const h = Math.min(left, 1 / 120);
    lean.vx += (90 * (lean.tx - lean.x) - 10 * lean.vx) * h; lean.x += lean.vx * h;
    lean.vy += (90 * (lean.ty - lean.y) - 10 * lean.vy) * h; lean.y += lean.vy * h;
  }
  pose(shown);
  wait();
}

function play(name) {
  if (number || time < ARRIVE || resting() || !shown) return;
  number = { name, at: time };
  sync();
}

/* ── Pose ────────────────────────────────────────────────── */

function pose(m) {
  const part = () => ({ x: 0, y: 0, turn: 0, orbit: 0, size: 1, squash: 0 });
  const k = { stone: part(), coral: part(), blue: part() };
  if (!resting()) {
    if (time < ARRIVE) arrive(time, k);
    breathe(time, k);
    if (number) NUMBERS[number.name].draw(time - number.at, k);
    // The nearer sheet moves more than the one below it, the prism only leans.
    k.coral.x += 64 * lean.x; k.coral.y += 54 * lean.y; k.coral.turn += 7 * lean.x;
    k.blue.x += 38 * lean.x; k.blue.y += 32 * lean.y; k.blue.turn -= 5 * lean.x;
    k.stone.turn += 6 * lean.x; k.stone.squash += 0.03 * lean.y;
  }
  put(m, 'lg-stone', k.stone, FOOT);
  put(m, 'lg-coral', k.coral, CORAL);
  put(m, 'lg-blue', k.blue, BLUE);
}

function arrive(t, k) {
  k.stone.size = spring(t, 12, 0.58);
  k.stone.squash = 0.5 * (spring(t - 0.05, 12, 0.5) - spring(t, 12, 0.58));
  k.stone.turn = -18 * (1 - spring(t, 9, 0.42));
  inside(k.coral, t - 0.3, t - 1, [-226, -20], 130, -100);
  inside(k.blue, t - 0.42, t - 1.42, [-172, -78], 96, 100);
  // Each jump pushes the prism the other way.
  for (const u of [t - 1, t - 1.42]) {
    k.stone.turn -= 7 * knock(u, 11);
    k.stone.squash += 0.07 * Math.sin(Math.PI * clamp((u + 0.2) / 0.24)) - 0.08 * knock(u, 15);
  }
}

/** A sheet that pops up small inside the prism (`born`, seconds since), waits,
    crouches and jumps out (`out`) to its place, `high` over the straight line. */
function inside(s, born, out, [x, y], high, turn) {
  const small = 0.4;
  const go = spring(out, 9, 0.56);
  const air = clamp(out / 0.4);
  const crouch = Math.sin(Math.PI * clamp((out + 0.22) / 0.26));
  const bob = 9 * ease(born / 0.3) * (1 - ease((out + 0.25) / 0.2)) * Math.sin(9 * born);
  s.x = x * (1 - go) - 20 * crouch;
  s.y = y * (1 - go) - high * 4 * air * (1 - air) + 12 * crouch + bob;
  s.turn = turn * (1 - spring(out, 8, 0.5));
  s.size = small * spring(born, 14, 0.5) + (1 - small) * spring(out, 10, 0.55);
  s.squash = 0.2 * crouch - 0.16 * Math.sin(Math.PI * air) + 0.14 * knock(out - 0.38, 15);
}

function breathe(t, k) {
  const grow = ease((t - 1.9) / 1.6);
  const wave = (size, secs) => size * grow * Math.sin((2 * Math.PI * (t - 1.9)) / secs);
  k.coral.x += wave(24, 6.8); k.coral.y += wave(-20, 5.2); k.coral.turn += wave(5, 7.6);
  k.blue.x += wave(-26, 8.2); k.blue.y += wave(17, 6); k.blue.turn += wave(-5, 9);
  k.stone.turn += wave(1.8, 9.2); k.stone.squash += wave(0.012, 4.6);
}

/** One shape, everywhere it is drawn (js/brand.js). */
function put(m, name, s, [cx, cy]) {
  const n = (v) => +v.toFixed(3);
  const sx = Math.max(0, s.size * (1 + s.squash));
  const sy = Math.max(0, s.size * (1 - s.squash));
  const at = `${s.orbit ? `rotate(${n(s.orbit)} ${HEART[0]} ${HEART[1]}) ` : ''}translate(${n(cx + s.x)} ${n(cy + s.y)}) rotate(${n(s.turn)}) scale(${n(sx)} ${n(sy)}) translate(${-cx} ${-cy})`;
  for (const el of m.getElementsByClassName(name)) el.setAttribute('transform', at);
}

/* ── Events ──────────────────────────────────────────────── */

addEventListener('focus', sync);
addEventListener('blur', () => { lean.tx = lean.ty = 0; sync(); });
document.addEventListener('visibilitychange', sync);
on('power', sync);
on('motion', sync);

function pull(x, y) {
  if (lean.tx === x && lean.ty === y) return;
  const idle = !lively();
  lean.tx = x; lean.ty = y;
  if (idle) sync();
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
  if (m && !m.contains(e.relatedTarget)) play('open');
});
document.addEventListener('click', (e) => { if (e.target.closest?.('.pr-home-mark')) play('turn'); });
