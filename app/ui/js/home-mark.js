// The Prism logo on a new conversation, moving like cut paper on a table:
//   coming in  the prism springs up from its foot, the logo's six colours rise in
//              it layer by layer until it is full, and then the upper and the lower
//              half jump out one after the other and land as the two sheets;
//   at ease    everything breathes a little; every few seconds the sheets do one
//              small number (a turn around the prism, a hop, opening up);
//   pointer    near it, the sheets lean towards the pointer on springs; pointing
//              at the mark opens it, a click sends the sheets round.
//
// It is painted on a small canvas: moving the same shapes as SVG took a fifth of
// a processor core. While another window is in front or the page is out of sight
// it holds still; in battery saver and with motion off it is simply the logo
// (js/power.js).

import { raw, prefersReducedMotion } from './util.js';
import { SHAPES, PAPER } from './brand.js';
import { state, on } from './state.js';
import { isFocused, powerSaver } from './power.js';

// Coming in, in seconds. The prism stands alone for a moment, fills without
// hurry, is seen full, and only then lets go of one colour after the other.
const RISE = { from: 0.5, step: 0.08, secs: 0.65 }; // the first layer; how far apart they start; how long each takes
const OUT = { coral: 1.98, blue: 2.4 }; // when each half jumps out of the prism
const AIR = 0.46; // how long it flies, and then the little bounce after it
const BOUNCE = 0.22;
const LEAP = { coral: { up: 175, out: 30 }, blue: { up: 105, out: 105 } }; // how high, and how far to the side on the way
const ARRIVE = 3.9; // until everything has settled
const PAUSE = 6; // of breathing between two numbers
const FIRST = 0.8; // the first number follows on from the coming in, already drifting
const AWAY = 120000; // ms without a hand on the mouse or keys: nobody is watching, it holds still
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
  if (resting()) { number = null; time = Math.max(time, ARRIVE); since = time; ink = ''; pose(shown); return; }
  // Something begun is finished even when another window comes to the front.
  if (!isFocused() && time >= ARRIVE && !number) return;
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

function tick() {
  frame = 0;
  if (!shown?.isConnected) return;
  const now = performance.now();
  // Breathing moves some 0.1 px a picture: every other one is enough for it.
  if (!lively() && now - last < 30) { frame = requestAnimationFrame(tick); return; }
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
  const at = { stone: matrix(k.stone, FOOT), coral: matrix(k.coral, CORAL), blue: matrix(k.blue, BLUE) };
  m.pose = { time, number: number?.name ?? null, at }; // for the checks
  paint(m, at, resting() ? ARRIVE : time);
}

function arrive(t, k) {
  k.stone.size = spring(t, 12, 0.58);
  k.stone.squash = 0.5 * (spring(t - 0.05, 12, 0.5) - spring(t, 12, 0.58));
  k.stone.turn = -18 * (1 - spring(t, 9, 0.42));
  for (const [name, way] of [['coral', -1], ['blue', -0.7]]) {
    const u = t - OUT[name];
    // It crouches, throws the colour out and rocks back; the sheet lands, bounces and wobbles.
    k.stone.squash += 0.13 * Math.sin(Math.PI * clamp((u + 0.32) / 0.36)) - 0.09 * knock(u - 0.02, 13);
    k.stone.turn += way * 7 * knock(u, 9);
    k[name].squash += 0.2 * knock(u - AIR, 14) + 0.1 * knock(u - AIR - BOUNCE, 15);
  }
}

/** Slow and small. Each sheet begins while it is still swinging into place, so
    there is no moment in between at which everything stands. */
function breathe(t, k) {
  const wave = (from, size, secs) => size * ease((t - from) / 1.4) * Math.sin((2 * Math.PI * (t - from)) / secs);
  const c = OUT.coral + AIR;
  const b = OUT.blue + AIR;
  k.coral.x += wave(c, 30, 6.2); k.coral.y += wave(c, -24, 4.8); k.coral.turn += wave(c, 6, 7);
  k.blue.x += wave(b, -30, 7.4); k.blue.y += wave(b, 21, 5.4); k.blue.turn += wave(b, -6, 8.2);
  k.stone.turn += wave(b, 2.2, 8.4); k.stone.squash += wave(b, 0.014, 4.2);
}

function matrix(s, [cx, cy]) {
  const m = new DOMMatrix();
  if (s.orbit) m.translateSelf(...HEART).rotateSelf(s.orbit).translateSelf(-HEART[0], -HEART[1]);
  return m.translateSelf(cx + s.x, cy + s.y).rotateSelf(s.turn)
    .scaleSelf(Math.max(1e-3, s.size * (1 + s.squash)), Math.max(1e-3, s.size * (1 - s.squash))).translateSelf(-cx, -cy);
}

/* ── Shapes ──────────────────────────────────────────────── */

const N = 120; // points along an outline while it changes shape
let art = null; // outlines, made on first use

// The layers in the full prism: the top of each, and its colour. The first two
// become the coral sheet, the others the blue one.
const SPLIT = 470;
const LAYERS = [[120, 'coral'], [335, 'coralOnStone'], [SPLIT, 'blueOnStone'], [535, 'all'], [585, 'blue'], [636, 'both']];
/** Their edges are a little aslant and never quite straight. */
const aslant = (x) => (x - 420) * 0.16 + 12 * Math.sin((x - 210) / 62);

function outlines() {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  const round = (d) => {
    el.setAttribute('d', d);
    const len = el.getTotalLength();
    return Array.from({ length: 480 }, (_, i) => { const q = el.getPointAtLength((len * i) / 480); return [q.x, q.y]; });
  };
  const stone = round(SHAPES.stone);
  // The half of the prism above (or below) the split, as an outline of its own.
  const part = (above) => {
    const edge = (x) => SPLIT + aslant(x);
    const inside = ([x, y]) => (above ? y < edge(x) : y > edge(x));
    const first = stone.findIndex((q, i) => inside(q) && !inside(stone.at(i - 1)));
    const arc = [];
    for (let i = first; inside(stone[i % 480]); i++) arc.push(stone[i % 480]);
    const [from, to] = [arc.at(-1)[0], arc[0][0]];
    for (let i = 1; i < 40; i++) { const x = from + ((to - from) * i) / 40; arc.push([x, edge(x)]); }
    return arc;
  };
  const pair = (start, end) => {
    const a = even(start);
    return { a, b: even(end), mid: a.reduce((s, q) => [s[0] + q[0] / N, s[1] + q[1] / N], [0, 0]) };
  };
  return {
    stone: new Path2D(SHAPES.stone), coral: new Path2D(SHAPES.coral), blue: new Path2D(SHAPES.blue),
    lower: new Path2D(`M${part(false).map((q) => q.join(' ')).join('L')}Z`),
    out: { coral: pair(part(true), round(SHAPES.coral)), blue: pair(part(false), round(SHAPES.blue)) },
  };
}

/** N points at even distances, clockwise, from the topmost direction on. */
function even(q) {
  let area = 0;
  q.forEach(([x, y], i) => { const [u, v] = q[(i + 1) % q.length]; area += x * v - u * y; });
  const p = area < 0 ? [...q].reverse() : q;
  const cx = p.reduce((s, v) => s + v[0], 0) / p.length;
  let top = 0;
  p.forEach(([x, y], i) => { if (y < p[top][1] - 0.01 || (Math.abs(y - p[top][1]) < 0.01 && Math.abs(x - cx) < Math.abs(p[top][0] - cx))) top = i; });
  const r = [...p.slice(top), ...p.slice(0, top), p[top]];
  const at = [0];
  for (let i = 1; i < r.length; i++) at.push(at[i - 1] + Math.hypot(r[i][0] - r[i - 1][0], r[i][1] - r[i - 1][1]));
  let j = 0;
  return Array.from({ length: N }, (_, i) => {
    const d = (at.at(-1) * i) / N;
    while (at[j + 1] < d) j++;
    const f = (d - at[j]) / (at[j + 1] - at[j] || 1);
    return [r[j][0] + (r[j + 1][0] - r[j][0]) * f, r[j][1] + (r[j + 1][1] - r[j][1]) * f];
  });
}

/** Layer `i` rising in the prism: everything below its wavy top, in the prism's own space. */
function rising(t, i) {
  const from = RISE.from + i * RISE.step;
  const full = RISE.from + (LAYERS.length - 1) * RISE.step + RISE.secs;
  const y = 740 - (740 - LAYERS[i][0]) * ease((t - from) / RISE.secs);
  const swell = 15 * (1 - ease((t - full + 0.3) / 0.5));
  const p = new Path2D();
  for (let x = 120; x <= 720; x += 20) p.lineTo(x, y + aslant(x) + swell * Math.sin(x / 48 + (i % 2 ? -7 : 7) * t + i));
  p.lineTo(720, 900);
  p.lineTo(120, 900);
  p.closePath();
  return p;
}

/** The same outline with its corners rounded off: each point the middle of its neighbours, three times over. */
function soften(q) {
  const R = 5;
  let p = q;
  for (let n = 0; n < 3; n++) {
    p = p.map((_, i) => {
      let x = 0;
      let y = 0;
      for (let j = -R; j <= R; j++) { const v = p[(i + j + N) % N]; x += v[0]; y += v[1]; }
      return [x / (2 * R + 1), y / (2 * R + 1)];
    });
  }
  return p;
}

/** Half of the colours on its way out: it jumps, turns round in the air and lands. */
function leaping(name, t, at) {
  const { a, b, mid } = art.out[name];
  const { up, out } = LEAP[name];
  const to = (m, [x, y]) => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
  const u = t - OUT[name];
  const p = clamp(u / AIR);
  const q = clamp((u - AIR) / BOUNCE);
  const from = to(at.stone, mid);
  const goal = to(at[name], name === 'coral' ? CORAL : BLUE);
  const arc = 4 * p * (1 - p);
  const x = from[0] + (goal[0] - from[0]) * p + out * arc;
  const y = from[1] + (goal[1] - from[1]) * p - up * arc - 0.15 * up * 4 * q * (1 - q);
  // Longer the way it flies.
  const dir = Math.atan2(goal[1] - from[1] - 4 * up * (1 - 2 * p), goal[0] - from[0] + 4 * out * (1 - 2 * p));
  const long = 0.15 * ease(p / 0.25) * ease((1 - p) / 0.25);
  const [cos, sin] = [Math.cos(dir), Math.sin(dir)];
  const g = ease(u / 0.34);
  const line = a.map((v, i) => {
    const s = to(at.stone, v);
    const e = to(at[name], b[i]);
    const dx = (s[0] - from[0]) * (1 - g) + (e[0] - goal[0]) * g;
    const dy = (s[1] - from[1]) * (1 - g) + (e[1] - goal[1]) * g;
    const along = (dx * cos + dy * sin) * (1 + long);
    const across = (dy * cos - dx * sin) * (1 - long);
    return [x + along * cos - across * sin, y + along * sin + across * cos];
  });
  // Its corners go soft before they come out of the prism.
  const soft = soften(line);
  const f = ease((u + 0.02) / 0.07) * (1 - ease((u - 0.2) / 0.26));
  const path = new Path2D();
  line.forEach(([px, py], i) => path.lineTo(px + (soft[i][0] - px) * f, py + (soft[i][1] - py) * f));
  path.closePath();
  return { path, by: [x - from[0], y - from[1]] };
}

/* ── Paint ───────────────────────────────────────────────── */

// What the canvas shows, in the logo's units: room around the mark for the numbers.
const VIEW = { x: -20, y: 30, w: 1060, h: 940 };
const SCALE = 72 / 614; // the mark is 72 px wide (styles/home-mark.css)
let ink = ''; // the text colour, for the prism
let inkAge = 0;

function paint(m, at, t) {
  art ??= outlines();
  const c = m.firstElementChild;
  const f = SCALE * devicePixelRatio;
  const [w, h] = [Math.round(VIEW.w * f), Math.round(VIEW.h * f)];
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  if (!ink || ++inkAge > 12) { ink = getComputedStyle(m).color; inkAge = 0; }
  const g = c.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, w, h);
  g.setTransform(f, 0, 0, f, -VIEW.x * f, -VIEW.y * f);

  const moved = (p, mx) => { const q = new Path2D(); q.addPath(p, mx); return q; };
  const fill = (p, colour) => { g.fillStyle = colour; g.fill(p); };
  const stone = moved(art.stone, at.stone);
  const inside = {}; // not yet out: only seen through the prism
  const by = {}; // how far a half has jumped
  const sheet = {};
  for (const name of ['coral', 'blue']) {
    if (t >= ARRIVE) sheet[name] = moved(art[name], at[name]);
    else if (t >= OUT[name]) ({ path: sheet[name], by: by[name] } = leaping(name, t, at));
    else inside[name] = true;
  }
  const { coral, blue } = sheet;
  fill(stone, ink);
  if (coral) fill(coral, PAPER.coral);
  if (blue) fill(blue, PAPER.blue);
  g.save(); g.clip(stone);
  // The layers, as far as they are still in there …
  if (inside.coral || inside.blue) {
    g.save();
    if (!inside.coral) g.clip(moved(art.lower, at.stone));
    LAYERS.forEach(([, colour], i) => { if (t > RISE.from + i * RISE.step) fill(moved(rising(t, i), at.stone), PAPER[colour]); });
    g.restore();
  }
  // … and the sheets. For a moment one still shows the layers it is made of.
  for (const [name, colour, own] of [['coral', 'coralOnStone', [0, 1]], ['blue', 'blueOnStone', [2, 3, 4, 5]]]) {
    if (!sheet[name]) continue;
    fill(sheet[name], PAPER[colour]);
    const left = t < ARRIVE ? 1 - ease((t - OUT[name]) / 0.26) : 0;
    if (!left) continue;
    g.save(); g.clip(sheet[name]); g.globalAlpha = left;
    const m = new DOMMatrix().translateSelf(...by[name]).multiplySelf(at.stone);
    for (const i of own) fill(moved(rising(t, i), m), PAPER[LAYERS[i][1]]);
    g.restore();
  }
  g.restore();
  if (coral) {
    g.save(); g.clip(coral);
    if (blue) { fill(blue, PAPER.both); g.clip(blue); } else g.clip(moved(art.lower, at.stone));
    fill(stone, PAPER.all); g.restore();
  }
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
on('theme', () => setTimeout(() => { ink = ''; if (shown && !frame) pose(shown); }, 400));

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
  if (m && !m.contains(e.relatedTarget)) play('open');
});
document.addEventListener('click', (e) => { if (e.target.closest?.('.pr-home-mark')) play('turn'); });
