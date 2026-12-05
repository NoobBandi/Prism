// Pixel pet → voxel pet (GPL-3.0-only).
// Renders a pose frame of the app's own pixel mascots (vendor/prism/
// dual-mascot-rig.js → window.__agPrismMascotArt.drawMainActor) at 1px per
// cell, then extrudes the silhouette into a chunky 3D voxel body:
//   • body core   → full depth, bevelled vertical edges, sprite painted on the front
//   • arms        → short stubs on the sides
//   • ears        → thin plates on top, slightly forward
//   • legs        → front / back pairs (diagonal trot when walking)
//   • cat tail    → swung round to stick out behind the body
// Geometries are cached per (kind, pose, tick, blink).

import { VoxelGrid, meshGrid } from './voxel.js';

export const PET_VOXEL = 0.13; // world size of one pet pixel (small animals in a big home)
const DEPTH = 8; // body depth in voxels
const BASELINE = 10; // sprite row of the drop shadow = ground line
const DARK = 0x141413;

const cache = new Map();
const refCenter = new Map(); // kind → idle core centre x (keeps poses aligned)

function art() {
  return globalThis.__agPrismMascotArt || null;
}

function parseColor(s) {
  if (typeof s !== 'string') return null;
  if (s[0] === '#') {
    const h = s.length === 4 ? s.slice(1).split('').map((c) => c + c).join('') : s.slice(1, 7);
    return parseInt(h, 16);
  }
  const m = s.match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(',').map((v) => parseFloat(v));
  if (p.length === 4 && p[3] < 0.5) return null; // drop shadows / translucent fx
  return (p[0] << 16) | (p[1] << 8) | p[2];
}

/** Capture a pose frame as Map("x,y" → 0xRRGGBB). */
function capture(kind, pose, tick, opts) {
  const A = art();
  const px = new Map();
  if (!A) return px;
  let fill = '';
  const ctx = {
    set fillStyle(v) { fill = v; },
    get fillStyle() { return fill; },
    fillRect(x, y, w) {
      const c = parseColor(fill);
      for (let i = 0; i < w; i++) {
        if (c == null) continue;
        px.set(`${x + i},${y}`, c);
      }
    },
  };
  try { A.drawMainActor(ctx, kind, pose, tick, 0, 0, 1, opts); } catch {}
  return px;
}

function analyse(px) {
  const rows = new Map();
  for (const key of px.keys()) {
    const [x, y] = key.split(',').map(Number);
    if (y >= BASELINE) continue;
    if (!rows.has(y)) rows.set(y, []);
    rows.get(y).push(x);
  }
  const runsByRow = new Map();
  const freq = new Map();
  for (const [y, xs] of rows) {
    xs.sort((a, b) => a - b);
    const runs = [];
    let s = xs[0], p = xs[0];
    for (let i = 1; i <= xs.length; i++) {
      if (i < xs.length && xs[i] === p + 1) { p = xs[i]; continue; }
      runs.push([s, p]);
      if (i < xs.length) { s = p = xs[i]; }
    }
    runsByRow.set(y, runs);
    for (const r of runs) if (r[1] - r[0] + 1 >= 8) {
      const k = `${r[0]},${r[1]}`;
      freq.set(k, (freq.get(k) || 0) + 1);
    }
  }
  let core = null, best = -1;
  for (const [k, n] of freq) {
    const [a, b] = k.split(',').map(Number);
    const score = n * 100 - (b - a); // most common, then narrowest
    if (score > best) { best = score; core = [a, b]; }
  }
  if (!core) core = [2, 13];
  let top = Infinity, bot = -Infinity;
  for (const [y, runs] of runsByRow) {
    for (const [a, b] of runs) {
      const ov = Math.min(b, core[1]) - Math.max(a, core[0]) + 1;
      if (ov >= 6) { top = Math.min(top, y); bot = Math.max(bot, y); }
    }
  }
  // body colour = most common non-dark colour inside the core
  const cc = new Map();
  for (const [key, c] of px) {
    const [x, y] = key.split(',').map(Number);
    if (y < top || y > bot || x < core[0] || x > core[1] || c === DARK) continue;
    cc.set(c, (cc.get(c) || 0) + 1);
  }
  let body = 0xd97757, bn = -1;
  for (const [c, n] of cc) if (n > bn) { bn = n; body = c; }
  return { core, top, bot, body };
}

/**
 * Build (or fetch) the voxel geometry of one frame. Local frame: +x right,
 * +y up (y=0 = feet), +z = front (the face with the eyes).
 */
export function petGeometry(kind, pose, tick = 0, blink = null) {
  const key = `${kind}|${pose}|${tick}|${blink || ''}`;
  const hit = cache.get(key);
  if (hit) return hit;
  if (!art()) return null;

  const opts = blink ? { blinkStage: blink } : {};
  const px = capture(kind, pose, tick, opts);
  if (!px.size) return null;
  const { core, top, bot, body } = analyse(px);
  // The walk frames carry a 2D side-shade column (turnR body); in 3D the light
  // does that job, so fold the shade back into the body colour.
  const shadeHex = parseColor(art()?.PALETTES?.[kind]?.s);
  if (pose === 'walk' && shadeHex != null) {
    for (const [k2, c2] of px) {
      const [x2, y2] = k2.split(',').map(Number);
      if (c2 === shadeHex && x2 >= core[0] && x2 <= core[1] && y2 >= top && y2 <= bot) px.set(k2, body);
    }
  }
  if (!refCenter.has(kind)) {
    const idle = pose === 'idle' && tick === 0 && !blink ? { core } : analyse(capture(kind, 'idle', 0, {}));
    refCenter.set(kind, (idle.core[0] + idle.core[1] + 1) / 2);
  }
  const cx = refCenter.get(kind);
  const isCat = kind === 'cat';
  const W = 28, H = 20, D = DEPTH + 6;
  const vs = PET_VOXEL;
  // grid cell (i, j, k): i = x + 6, j = BASELINE - 1 - y (+3 headroom below),  k = z + 4
  const grid = new VoxelGrid({ cell: vs, min: [0, 0, 0], max: [W * vs, H * vs, D * vs] });
  const IX = (x) => x + 6;
  const JY = (y) => BASELINE - 1 - y + 0; // feet row y=9 → j=0
  const KZ = (z) => z + 3; // body z in [0, DEPTH) → k in [3, 3+DEPTH)
  const put = (x, y, z, c) => grid.setCell(IX(x), JY(y), KZ(z), c);
  const front = DEPTH - 1;
  const midZ = DEPTH / 2;

  // leg classification by distance to the nearer core edge
  for (const [key, c] of px) {
    const [x, y] = key.split(',').map(Number);
    if (y >= BASELINE) continue;
    const inCoreX = x >= core[0] && x <= core[1];
    const inCoreY = y >= top && y <= bot;
    if (inCoreX && inCoreY) {
      for (let z = 0; z < DEPTH; z++) {
        const edgeX = x === core[0] || x === core[1];
        const edgeZ = z === 0 || z === front;
        if (edgeX && edgeZ) continue; // bevel the vertical edges
        if (y === top && (edgeZ || edgeX) && c !== DARK) continue; // soften the crown
        const col = z === front ? c : c === DARK ? body : c === body ? body : z >= front - 1 ? c : body;
        put(x, y, z, col);
      }
      // let dark features (eyes) sit a hair proud of the bevel on the front plane
      continue;
    }
    if (inCoreY) {
      // beside the body: arms (clawd) or tail (cat)
      if (isCat && x > core[1]) {
        const back = x - core[1];
        const tx = core[1] - 3;
        put(tx, y, -back, c);
        put(tx + 1, y, -back, c);
        continue;
      }
      for (let z = Math.floor(midZ) - 1; z <= Math.floor(midZ); z++) put(x, y, z, c);
      continue;
    }
    if (y < top) {
      // above the head: ears / raised arms / symbols
      if (isCat && x > core[1] + 1) {
        const back = x - core[1];
        put(core[1] - 3, y, -back, c);
        put(core[1] - 2, y, -back, c);
        continue;
      }
      const outside = x < core[0] || x > core[1];
      if (outside) { for (let z = Math.floor(midZ) - 1; z <= Math.floor(midZ); z++) put(x, y, z, c); }
      else { for (let z = front - 3; z <= front - 1; z++) put(x, y, z, c); }
      continue;
    }
    // below the body: legs
    const dEdge = Math.min(Math.abs(x - core[0]), Math.abs(x - core[1]));
    if (x < core[0] - 1 || x > core[1] + 1) {
      if (isCat && x > core[1]) { put(core[1] - 3, y, -(x - core[1]), c); continue; }
      for (let z = Math.floor(midZ) - 1; z <= Math.floor(midZ); z++) put(x, y, z, c);
      continue;
    }
    const isFront = dEdge <= 1.5;
    const zs = isFront ? [front - 2, front - 1] : [1, 2];
    for (const z of zs) put(x, y, z, c);
  }

  // centre: x on the idle core centre, z on the body centre
  const ox = -(IX(0) + cx) * vs;
  const oz = -(KZ(0) + DEPTH / 2) * vs;
  const geo = meshGrid(grid, { ao: 0.55, offset: [ox, 0, oz] });
  cache.set(key, geo);
  return geo;
}

export function petArtReady() {
  return !!art();
}

/** Body colour of a kind (for UI dots / selection rings). */
export function petColor(kind) {
  const p = art()?.PALETTES?.[kind];
  return p ? parseColor(p['#'] || p.O || '#d97757') : kind === 'cat' ? 0x947fd6 : 0xd97757;
}
