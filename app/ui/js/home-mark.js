// The Prism logo on a new conversation: a book of light to play with.
//   coming in  the closed book drops onto the table, light shows between its pages,
//              the cover swings over, the pages follow one behind the other, and
//              light pours out of the fold and falls apart into its colours;
//   pointer    the book turns towards it; a page lifts where it points; pages can be
//              taken by the hand and turned, thrown (several go), or turned with a
//              click on either side. Every spread holds another kind of light;
//   typing     each key sends a ring of light up the pages;
//   left alone it breathes for a few seconds more and then stands still: no clock runs
//              and nothing is drawn. A few times it turns a page by itself, then no more.
//
// js/home-book.js draws it. While another window is in front or the page is out of
// sight it holds still; in battery saver and with motion off it is simply the logo
// (js/power.js). A logo must not cost power: check with a page left alone that it asks
// for no frames.

import { currentTheme } from './theme.js';
import { raw, prefersReducedMotion, toNode } from './util.js';
import { state, on } from './state.js';
import { isFocused, powerSaver } from './power.js';
import { bookCanvas, drawBook, PX, VIEW } from './home-book.js';

// Coming in, in seconds; each step begins before the one before it has settled.
const LAND = 0.42;
const COVER = 0.62; // the cover goes over …
const FOLLOW = 0.055; // … and the pages, this far apart
const LIGHT = 0.86; // out of the fold
const FALL = 1.12; // apart into the colours
const READY = 1.7; // from here on it can be played with
const ARRIVE = 2.5; // everything has settled
const BREATH = 3; // it breathes on after the last thing that was done to it, then comes to rest
const PAUSE = 12000; // ms at rest before it turns a page by itself …
const TURNS = 3; // … this many times, until somebody comes near again
const REACH = 260; // px from the book within which the pointer is noticed

/* ── Curves ──────────────────────────────────────────────── */

const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const ease = (p) => { const x = clamp(p); return x * x * (3 - 2 * x); };
/** 0 → 1, slow, quick, slow, but later at its quickest: something with weight. */
const heavy = (p) => { const x = clamp(p); return x < 0.5 ? 4 * x ** 3 : 1 - (2 - 2 * x) ** 3 / 2; };
/** 0 → 1 as a spring: `w` how quick, `z` how damped (below 1 it swings past). */
function spring(t, w, z) {
  if (t <= 0) return 0;
  const d = w * Math.sqrt(1 - z * z);
  return 1 - Math.exp(-z * w * t) * (Math.cos(d * t) + ((z * w) / d) * Math.sin(d * t));
}
const knock = (t, w = 13) => (t <= 0 ? 0 : Math.exp(-5 * t) * Math.sin(w * t));

/* ── State ───────────────────────────────────────────────── */

let time = 0; // seconds since it began to come in; holds while paused
let stirred = 0; // when something was last done to it
let breath = 1; // how deep it breathes, 0 … 1
let flow = 0; // the clock of the light on the pages: it slows down with the breath
let turned = 0; // pages it has turned by itself
let spread = 0; // the one lying open; with leaves on their way, the one furthest left
let leaves = []; // pages on their way, lowest first: { spread, t, v, goal, curl, twist, held }
let queue = []; // pages thrown after the first: { at, way }
let pulses = []; // when a key was pressed
let shown = null; // the mark that is on screen
let last = 0;
let frame = 0; // the waiting requestAnimationFrame
let timer = 0; // or, between slower pictures and at rest, the waiting timeout
const tilt = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 }; // towards the pointer, −1 … 1
const hand = { x: 0, y: 0, on: 0, goal: 0 }; // the pointer over the pages, in pages
let grip = null; // the page in the hand: { leaf, id, from, moved, x, speed, when, side }

const resting = () => powerSaver() || state.prefs.motion === 'off' || prefersReducedMotion();
/** Something moves that the eye follows. */
const quick = () => time < ARRIVE || queue.length > 0 || leaves.some((l) => Math.abs(l.v) > 0.004 || Math.abs(l.goal - l.t) > 0.002)
  || Math.abs(hand.on - hand.goal) > 0.01
  || [tilt.x - tilt.tx, tilt.y - tilt.ty, tilt.vx, tilt.vy].some((v) => Math.abs(v) > 0.004);

export function homeMarkHtml() {
  // A theme's own picture.
  const own = currentTheme().user?.home;
  if (own) return raw(`<span class="pr-home-mark is-still" data-testid="home-mark"><img src="${own}" alt="" draggable="false"></span>`);
  // Drawn again in place (another language): it carries on, it does not come in again.
  if (!document.querySelector('.pr-home-mark')) { time = 0; breath = 1; still(); stir(ARRIVE); }
  queueMicrotask(watch);
  setTimeout(watch);
  return raw('<span class="pr-home-mark" data-testid="home-mark" data-morph="skip" role="img" aria-label="Prism"></span>');
}

// Another theme, or one read only now: its own picture comes, or goes.
let picture = '';
on('theme', (th) => {
  const now = th.user?.home || '';
  if (now === picture) return;
  picture = now;
  document.querySelector('.pr-home-mark')?.replaceWith(toNode(homeMarkHtml()));
});

/** The logo's own spread, nothing under way. */
function still() {
  leaves = []; queue = []; pulses = []; grip = null; spread = 0;
  Object.assign(tilt, { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 });
  Object.assign(hand, { on: 0, goal: 0 });
}

let watched = null;
const eye = new IntersectionObserver((list) => {
  const e = list.at(-1);
  shown = e.isIntersecting ? e.target : null;
  sync();
});
function watch() {
  const m = document.querySelector('.pr-home-mark');
  if (!m || (m === watched && m.firstElementChild)) return;
  const book = bookCanvas(() => shown && pose(shown));
  if (!book) { m.innerHTML = '<img src="assets/book.webp" alt="" draggable="false">'; watched = m; return; }
  Object.assign(book.style, { width: `${VIEW.w}px`, height: `${VIEW.h}px`, left: `calc(50% - ${VIEW.x}px)`, top: `calc(50% - ${VIEW.y}px)` });
  m.replaceChildren(book);
  eye.disconnect();
  watched = m;
  shown = null;
  eye.observe(m);
  hold(m);
  pose(m);
}

/* ── Clock ───────────────────────────────────────────────── */

/** Something is done to it: it wakes. */
function stir(at = Math.max(time, ARRIVE)) {
  stirred = at;
  turned = 0;
}
const running = () => frame || (timer && !asleep);
let asleep = false; // at rest: only the timer for the next page is left

function stop() {
  cancelAnimationFrame(frame); clearTimeout(timer);
  frame = timer = 0;
  asleep = false;
}

/** Start, carry on or stop, whichever fits now. */
function sync() {
  stop();
  if (!shown?.isConnected) return;
  if (resting()) { still(); time = Math.max(time, ARRIVE); stirred = time; pose(shown); return; }
  // Something begun is finished even when another window comes to the front.
  if (!isFocused() && !quick()) return;
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

function tick() {
  frame = timer = 0;
  if (!shown?.isConnected) return;
  const now = performance.now();
  const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
  last = now;
  time += dt;
  if (!isFocused() && !quick()) return;
  for (let left = dt; left > 0; left -= 1 / 240) move(Math.min(left, 1 / 240));
  const deep = time - stirred < BREATH;
  breath += ((deep ? 1 : 0) - breath) * (1 - Math.exp(-(deep ? 3 : 1.6) * dt));
  if (!deep && breath < 0.02) breath = 0;
  flow += dt * breath;
  pose(shown);
  if (quick()) later(10); // 60 pictures a second, on a 120 Hz screen too
  else if (pulses.length) later(16); // light on its way: 30 pictures a second …
  else if (breath) later(34); // … breathing: 20 …
  else if (turned < TURNS && !hand.goal) { // … at rest: none
    asleep = true;
    timer = setTimeout(() => { asleep = false; turned++; stirred = time + 1 - BREATH; turn(1, 7); sync(); }, PAUSE);
  }
}

function later(ms) {
  timer = setTimeout(() => { timer = 0; frame = requestAnimationFrame(tick); }, ms);
}

/* ── Pages ───────────────────────────────────────────────── */

/** Lets a page go: `way` 1 to the left (on), −1 to the right (back). One that is lifted or on its
    way to the other side is taken, so no two pages ever want to pass each other. */
function turn(way, w = 11) {
  const leaf = (way > 0 ? leaves.find((l) => l.goal < 0.5) : leaves.findLast((l) => l.goal > 0.5)) ?? lift(way);
  if (!leaf) return null;
  Object.assign(leaf, { goal: way > 0 ? 1 : 0, w, peek: false });
  return leaf;
}

/** A new leaf over the pages: on the right (to go on) or on the left (to go back). */
function lift(way) {
  if (leaves.length > 7) return null;
  const leaf = { t: way > 0 ? 0 : 1, v: 0, goal: way > 0 ? 0 : 1, w: 11, curl: 0, twist: 0 };
  if (way > 0) { leaf.spread = leaves.length ? leaves.at(-1).spread + 1 : spread; leaves.push(leaf); } else {
    leaf.spread = (leaves[0]?.spread ?? spread) - 1; leaves.unshift(leaf); spread = leaf.spread;
  }
  return leaf;
}

/** One small step in time. */
function move(h) {
  tilt.vx += (110 * (tilt.tx - tilt.x) - 13 * tilt.vx) * h; tilt.x += tilt.vx * h;
  tilt.vy += (110 * (tilt.ty - tilt.y) - 13 * tilt.vy) * h; tilt.y += tilt.vy * h;
  hand.on += (hand.goal - hand.on) * (1 - Math.exp(-9 * h));
  if (queue.length && time >= queue[0].at) turn(queue.shift().way, 13);
  leaves.forEach((l, i) => {
    const held = grip?.leaf === l;
    const w = held ? 26 : l.peek ? 14 : l.w;
    l.v += (w * w * (l.goal - l.t) - 2 * (held || l.peek ? 0.9 : 0.8) * w * l.v) * h;
    l.t += l.v * h;
    // Never through the pages that lie, nor through its neighbours.
    if (l.t < 0 || l.t > 1) {
      if (Math.abs(l.v) > 1.2) tilt.vx -= 0.25 * l.v; // it lands: the book feels it
      l.t = clamp(l.t); l.v = 0;
    }
    if (i && l.t > leaves[i - 1].t) { l.t = leaves[i - 1].t; l.v = Math.min(l.v, leaves[i - 1].v); }
    // Paper gives: the free edge goes ahead of a hand that pulls it and drags behind when it flies.
    const bend = held ? 0.42 * Math.sin(Math.PI * clamp(l.t, 0.08, 0.92)) * grip.side : l.peek ? 0.2 * (l.goal < 0.5 ? 1 : -1) : -0.085 * l.v;
    l.curl += (clamp(bend, -0.5, 0.5) - l.curl) * (1 - Math.exp(-16 * h));
    const twist = l.peek || held ? 0.16 * clamp(-hand.y / 0.6, -1, 1) * (l.goal < 0.5 ? -1 : 1) * (held ? 0.6 : 1) : 0;
    l.twist += (twist - l.twist) * (1 - Math.exp(-10 * h));
  });
  // Those that have arrived become part of the book.
  const lies = (l, side) => l.goal === side && !l.peek && l !== grip?.leaf && Math.abs(l.t - side) < 0.002 && Math.abs(l.v) < 0.05;
  while (leaves.length && lies(leaves[0], 1)) spread = leaves.shift().spread + 1;
  while (leaves.length && lies(leaves.at(-1), 0)) spread = Math.min(spread, leaves.pop().spread);
  if (leaves.length) spread = leaves[0].spread;
}

/* ── Pose ────────────────────────────────────────────────── */

function pose(m) {
  const k = {
    x: 0, y: 0, size: 1, yaw: 0, pitch: 0, roll: 0, open: 1, sheets: Array(7).fill(1), leaves, spread,
    power: 1, spreadOf: 1, reach: 3, aim: 0, seam: 0, shadow: 1, pulses: [-1, -1, -1, -1], hand: [hand.x, hand.y, hand.on], time: 1.5 + flow,
  };
  if (!resting()) {
    if (time < ARRIVE) arrive(time, k);
    const calm = breath * ease((time - FALL) / 1.4);
    const wave = (size, secs) => size * calm * Math.sin((2 * Math.PI * (time - FALL)) / secs);
    k.y += wave(0.022, 5.2); k.yaw += wave(2.6, 9.1) + 17 * tilt.x; k.pitch += wave(1.6, 6.7) + 13 * tilt.y; k.roll += wave(0.7, 11);
    k.aim += wave(0.05, 7.4) + 0.34 * tilt.x; k.spreadOf += wave(0.035, 6.1);
    pulses = pulses.filter((at) => time - at < 1.3).slice(-4);
    k.pulses = k.pulses.map((_, i) => (pulses[i] === undefined ? -1 : time - pulses[i]));
  }
  m.pose = { time, spread, open: k.open, power: k.power, spreadOf: k.spreadOf, aim: k.aim, yaw: k.yaw, pitch: k.pitch, y: k.y, leaves: leaves.map((l) => l.t), pulses: pulses.length, held: !!grip }; // for the checks
  drawBook(k);
}

function arrive(t, k) {
  const fall = clamp(t / LAND);
  const after = t - LAND;
  k.open = heavy((t - COVER) / 0.62);
  const shut = 1 - k.open;
  k.size = 0.55 + 0.45 * ease(t / 0.36);
  k.y = 1.15 * (1 - fall * fall) - 0.06 * knock(after, 15);
  // It turns as it falls, lands with a nod, and leans into the opening.
  k.yaw = -21 * shut - 46 * (1 - ease(t / 0.5)) + 5 * knock(after, 12);
  k.pitch = 7 * shut - 16 * (1 - ease(t / 0.45)) + 6 * knock(after, 14) - 5 * Math.sin(Math.PI * clamp((t - COVER + 0.12) / 0.5));
  k.roll = 7 * shut + 10 * (1 - ease(t / 0.5)) - 2.5 * knock(t - COVER - 0.6, 11);
  k.shadow = ease(fall) * (1 - 0.35 * shut);
  k.sheets = k.sheets.map((_, i) => heavy((t - COVER - 0.09 - FOLLOW * i) / 0.6));
  k.seam = (0.3 + 0.7 * ease((t - LAND + 0.04) / 0.22)) * (1 - ease((t - COVER - 0.42) / 0.4));
  k.power = ease((t - LIGHT) / 0.25);
  k.reach = 0.2 + 2.2 * ease((t - LIGHT) / 0.75);
  k.spreadOf = 0.05 + 0.95 * spring(t - FALL, 6.5, 0.6);
}

/* ── Events ──────────────────────────────────────────────── */

const wake = () => { stir(); if (shown && !running()) sync(); };
addEventListener('focus', wake);
addEventListener('blur', () => { tilt.tx = tilt.ty = 0; away(); sync(); });
document.addEventListener('visibilitychange', sync);
for (const ev of ['power', 'motion']) on(ev, () => { stir(); sync(); });

document.addEventListener('input', (e) => {
  if (!e.target.closest?.('#input-box') || !shown || time < READY || resting()) return;
  // Quick typing runs together rather than flicker.
  if (!pulses.length || time - pulses.at(-1) > 0.09) pulses.push(time);
  wake();
});

/** Where the pointer is on the book, in pages from its middle. */
function spot(e) {
  const r = shown.getBoundingClientRect();
  return [(e.clientX - r.x - r.width / 2) / PX, -(e.clientY - r.y - r.height / 2) / PX];
}

document.addEventListener('pointermove', (e) => {
  if (!shown || time < READY || resting()) return;
  const [x, y] = spot(e);
  const far = Math.hypot(x, y) * PX;
  // Full pull a good way out, fading to none at the edge of its reach.
  const f = far < REACH ? Math.min(1, far / 110) * ease((REACH - far) / 160) / (far || 1) : 0;
  if (!f && !tilt.tx && !tilt.ty) return; // far from it: none of its business
  tilt.tx = x * PX * f; tilt.ty = y * PX * f;
  wake();
}, { passive: true });
document.documentElement.addEventListener('pointerleave', () => { if (tilt.tx || tilt.ty) { tilt.tx = tilt.ty = 0; wake(); } });

/** The pointer has left the book: a lifted page lies down again. */
function away() {
  hand.goal = 0;
  for (const l of leaves) if (l.peek) settle(l);
}

function settle(leaf) {
  leaf.goal = Math.round(leaf.goal);
  leaf.peek = false;
}

/** Everything that is done to the book itself. */
function hold(m) {
  const ready = () => m === shown && time >= READY && !resting();
  m.addEventListener('pointermove', (e) => {
    if (!ready()) return;
    const [x, y] = spot(e);
    Object.assign(hand, { x: clamp(x, -1, 1), y: clamp(y / 0.83, -0.76, 0.76), goal: 1 });
    if (grip) { drag(e, x); return; }
    // Near an outer edge the page under the pointer lifts.
    const side = Math.abs(x) > 0.5 ? Math.sign(x) : 0;
    for (const l of leaves) if (l.peek && (l.goal < 0.5 ? 1 : -1) !== side) settle(l);
    if (side && !leaves.length && !queue.length) Object.assign(lift(side), { peek: true });
    for (const l of leaves) if (l.peek) l.goal = side > 0 ? 0.06 + 0.05 * Math.abs(x) : 0.94 - 0.05 * Math.abs(x);
  });
  m.addEventListener('pointerleave', () => { if (!grip) { away(); wake(); } });
  m.addEventListener('pointerdown', (e) => {
    if (!ready() || e.button) return;
    e.preventDefault(); // the input box keeps the cursor
    const [x] = spot(e);
    const side = x < 0 ? -1 : 1;
    queue = [];
    const leaf = leaves.find((l) => l.peek) ?? (leaves.length ? null : lift(side));
    if (leaf) leaf.peek = false;
    grip = { leaf, id: e.pointerId, from: x, moved: false, x, speed: 0, when: performance.now(), side };
    m.setPointerCapture(e.pointerId);
    m.dataset.held = 'true';
    wake();
  });
  const drop = (e) => {
    delete m.dataset.held;
    if (!grip || e.pointerId !== grip.id) return;
    const { leaf, moved, side } = grip;
    const speed = performance.now() - grip.when < 90 ? grip.speed : 0; // a hand that has stopped does not throw
    grip = null;
    if (!ready()) return;
    wake();
    if (!moved) { // a click: this side's page goes over
      if (leaf) Object.assign(leaf, { goal: side > 0 ? 1 : 0, w: 10 }); else turn(side, 12);
      return;
    }
    const way = Math.abs(speed) > 1.2 ? -Math.sign(speed) : leaf.t > 0.5 ? 1 : -1;
    Object.assign(leaf, { goal: way > 0 ? 1 : 0, w: 9 + Math.min(5, Math.abs(speed)) });
    // Thrown: more pages go after it.
    if (Math.abs(speed) > 5 && way === side) for (let i = 1; i <= Math.min(5, Math.round(Math.abs(speed) / 3)); i++) queue.push({ at: time + 0.085 * i, way });
  };
  m.addEventListener('pointerup', drop);
  m.addEventListener('pointercancel', drop);
}

/** The page in the hand follows it over the fold. */
function drag(e, x) {
  const now = performance.now();
  const dt = Math.max(1, now - grip.when) / 1000;
  grip.speed += ((x - grip.x) / dt - grip.speed) * Math.min(1, dt * 30);
  Object.assign(grip, { x, when: now });
  if (!grip.leaf) { if (leaves.length) return; grip.leaf = lift(grip.side); }
  if (!grip.moved && Math.abs(x - grip.from) < 0.06) return;
  grip.moved = true;
  grip.leaf.goal = Math.acos(clamp(x / 0.96, -1, 1)) / Math.PI;
}
