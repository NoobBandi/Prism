// The floating home island (GPL-3.0-only).
// A cosy voxel diorama: a layered floating island with a cottage (porch,
// canopy, shutters, curtains, a real interior seen through the glass), a pet
// house with a cushion inside, a garden shed, woodpile, laundry line, veggie
// bed, a tree with a swing, a pond with a wooden dock, a stream with a little
// arched bridge and a waterfall, a bench, flower beds, flagstone paths with
// pebble borders, a picket fence with a rose arch, a mailbox and lanterns.
//
// Two levels of detail keep it fine without blowing the frame budget:
//   • the island + buildings: one 0.25-cell voxel grid → one mesh
//   • small props (shutters, logs, planks, pots, pebbles…): 0.125 / 0.0625-cell
//     mini models, transformed and merged into a single "detail" mesh
// World axes: +x = east (right), +z = south (towards the camera), +y = up,
// lawn surface at y = 0.

import * as THREE from '../../vendor/three/three.module.min.js';
import { VoxelGrid, meshGrid, miniModel, placed, mergeGeos, hash3, fbm2, jitter, shade, mix, mulberry32 } from './voxel.js';

export const CELL = 0.25;

// Island footprint (superellipse) and depth.
const RX = 19, RZ = 15.5, EXP = 2.7;
const DEPTH = 15;

// Palette — warm, soft, saturated pastels.
const C = {
  grass: 0x8fcf5f, grass2: 0x7fc055, grass3: 0xa3d96d, grassSide: 0x6eae48,
  dirt: 0xb47a4c, dirt2: 0x9e6a42, dirt3: 0xc58e5c, rock: 0xb9a48e, rock2: 0xa8927f, rock3: 0x978273, pebble: 0xc9bfb2,
  path: 0xe4d9c6, path2: 0xd6c8b0, path3: 0xcdbfa6, moss: 0x9cc46a,
  wall: 0xf7ead0, wall2: 0xf0dfc0, inner: 0xe2c9a4, inner2: 0xd6bb94, timber: 0x9b6a47, timber2: 0x84593b, found: 0xb9b0a6, found2: 0xa69d93,
  roof: 0xd9705f, roof2: 0xc9614f, roofTrim: 0xa84c42, brick: 0xc06a52, brick2: 0xaa5a46, cap: 0x8a8590,
  plank: 0xc99a6b, plank2: 0xb8875a, plank3: 0xd8ab7c, floor: 0xb98a5e, floor2: 0xa87b52,
  door: 0x9a6440, door2: 0x86553a, knob: 0xf2c84b, frame: 0xfffaf0,
  shutter: 0x7fa889, shutter2: 0x6c977a, shutter3: 0x8fb898,
  dogWall: 0xe8b67e, dogWall2: 0xdba86f, dogRoof: 0x6f9be0, dogRoof2: 0x5f89cc, dogIn: 0x5a4030, dogFloor: 0x7a5a40,
  shed: 0xa9c7d6, shed2: 0x97b7c8, shedRoof: 0x7d8796, shedRoof2: 0x6e7887,
  trunk: 0x8f6040, trunk2: 0x7a5236, leaf: 0x6fbf55, leaf2: 0x5fae48, leaf3: 0x8fd36a, leaf4: 0x4f9a40,
  fence: 0xf6f0e4, fence2: 0xe6ddd0, rose: 0xf08aa8, rose2: 0xe86f8f,
  pondBed: 0x4f8a8a, sand: 0xe3d2a6,
  soil: 0x6e4a32, soil2: 0x5d3e2a, cabbage: 0x9fd56c, cabbage2: 0x7fbf55, carrot: 0xf08a3c, tomato: 0xe2574c,
  mail: 0xd96570, mail2: 0xc2525e, flag: 0xf2b84b, post: 0x7a5a44,
  lamp: 0x3f3d4c, metal: 0x9aa3ad, metal2: 0x838c97,
  cushionA: 0xb59ae0, cushionA2: 0xd4c3f2, cushionB: 0xef9a86, cushionB2: 0xf7c0b0,
  hydrangea: 0x8fa8ec, hydrangea2: 0xb49ae6, hydrangea3: 0xa7c4f4,
  terracotta: 0xd0805a, terracotta2: 0xb96d4b,
  curtain: 0xfff4e4, curtain2: 0xf3e2cc, curtainTie: 0xf08aa8,
  white: 0xffffff,
};

const isl = (x, z) => (Math.abs(x) / RX) ** EXP + (Math.abs(z) / RZ) ** EXP;
export const radial = (x, z) => isl(x, z) ** (1 / EXP);

// ── layout (world units) ─────────────────────────────────────────────────────
export const LAYOUT = {
  RX, RZ,
  house: { x0: -13.5, x1: -4.0, z0: -11.0, z1: -6.0, floor: 0.5, wallTop: 4.0 },
  door: { x: -8.75, z: -6.0, w: 1.75, h: 2.25 },
  windows: [{ x: -12.0 }, { x: -5.75 }],
  sideWindow: { z: -8.5 },
  windowSeat: { x: -12.0, y: 1.0, z: -7.05 }, // inside, under the west front window
  porch: { x0: -13.0, x1: -4.5, z0: -6.0, z1: -3.75, y: 0.5 },
  steps: { x0: -10.0, x1: -7.5, z0: -3.75, z1: -3.25, y: 0.25 },
  canopy: { x0: -10.75, x1: -6.75 },
  dog: { x0: -1.75, x1: 2.75, z0: -11.0, z1: -7.5, h: 2.25, doorX: 0.5, doorW: 2.25, doorH: 1.75 },
  shed: { x0: 5.75, x1: 9.25, z0: -11.25, z1: -8.5 },
  woodpile: { x0: -4.0, x1: -3.0, z0: -10.75, z1: -9.25 },
  barrel: { x: -3.45, z: -5.1 },
  laundry: { x0: -15.25, x1: -11.25, z: -2.25, y: 2.85 },
  cushions: [{ x: -6.0, z: -4.85, color: 'A' }, { x: 0.5, z: -8.85, color: 'B' }],
  tree: { x: 13.75, z: -6.5 },
  swing: { x: 10.75, z: -6.25, top: 4.75, seat: 0.8, w: 1.9 },
  pond: { x: 9.0, z: 3.25, rx: 3.6, rz: 2.4 },
  stream: { z: 3.25, x0: 12.2, w: 0.8 },
  dock: { x0: 4.5, x1: 7.5, z: 3.25, w: 1.5, y: 0.25 },
  bridge: { x: 14.25, z0: 1.5, z1: 5.0, w: 2.25, rise: 0.4 },
  veg: { x0: -15.5, x1: -11.5, z0: 1.5, z1: 5.0 },
  bed: { x: -3.5, z: 7.25, r: 1.6 },
  fenceZ: 12.0,
  gate: { x0: -9.875, x1: -7.625 },
  mailbox: { x: -11.5, z: 9.75 },
  lamp: { x: -6.5, z: 10.75 },
  bench: { x: 10.25, z: 8.0, w: 3.5 },
  bowl: { x: 2.35, z: -6.75 },
  chimney: { x: -6.0, z: -9.25, top: 8.5 },
  lantern: { x: -7.25, y: 2.4, z: -5.8 },
  gardenLantern: { x: 3.75, z: -6.25 },
  dockLantern: { x: 7.35, z: 2.55 },
  rocks: [[16.4, -1.8, 0.7], [-1.1, -12.7, 0.55], [5.6, 9.9, 0.5], [-15.6, 7.4, 0.6], [11.8, -11.4, 0.55], [-16.4, -1.2, 0.5], [16.6, 6.4, 0.45]],
  paths: [
    [[-8.75, -3.25], [-8.75, 0.0], [-8.45, 4.0], [-8.75, 8.0], [-8.75, 12.6]],
    [[-8.6, -1.4], [-4.2, -2.6], [-1.2, -4.0], [0.5, -6.9]],
    [[-1.2, -4.0], [3.0, -2.0], [8.0, -0.5], [12.0, -0.4], [14.25, 1.2]],
    [[-8.5, 5.4], [-5.6, 4.6], [-1.6, 4.0], [2.0, 3.4], [4.6, 3.25]],
    [[14.25, 5.3], [13.0, 6.2], [11.5, 6.5]],
  ],
};

/** Ground height of walkable surfaces (porch deck, steps, dock, bridge). */
export function heightAt(x, z) {
  const L = LAYOUT;
  const P = L.porch, S = L.steps, D = L.dock, B = L.bridge, H = L.house;
  if (x > H.x0 && x < H.x1 && z > H.z0 && z <= H.z1) return H.floor;
  if (x > P.x0 && x < P.x1 && z > P.z0 && z < P.z1) return P.y;
  if (x > S.x0 && x < S.x1 && z >= S.z0 && z < S.z1) return S.y;
  if (x > D.x0 && x < D.x1 + 0.1 && Math.abs(z - D.z) < D.w / 2) return D.y;
  if (Math.abs(x - B.x) < B.w / 2 && z > B.z0 && z < B.z1) return bridgeDeck(z);
  return 0;
}
export function bridgeDeck(z) {
  const B = LAYOUT.bridge;
  const t = Math.min(1, Math.max(0, (z - B.z0) / (B.z1 - B.z0)));
  return 0.25 + Math.sin(t * Math.PI) * B.rise;
}

// ── build ────────────────────────────────────────────────────────────────────

const fine = (sx, sy, sz, build, cell = 0.125, ao = 0.6) => miniModel({ cell, size: [sx, sy, sz], build, ao });

export function buildWorld() {
  const L = LAYOUT;
  const g = new VoxelGrid({ cell: CELL, min: [-20, -DEPTH - 1, -16.5], max: [20, 9.5, 16.5] });
  const rng = mulberry32(20261205);
  const detail = []; // fine props, merged into one mesh at the end
  const put = (geo, x, y, z, ry = 0, s = 1) => detail.push(placed(geo, x, y, z, ry, s));

  // ── island body (column by column: noise is evaluated once per column) ────
  const strata = [C.rock, C.rock2, 0xc8b49c, C.rock2, C.rock3, 0xaa9584, C.rock3, 0x9c8878];
  const jTop = g.cj(-CELL);
  for (let k = 0; k < g.nz; k++) {
    for (let i = 0; i < g.nx; i++) {
      const x = g.wx(i), z = g.wz(k);
      const r = radial(x, z);
      if (r > 1.12) continue;
      const n = (fbm2(x * 0.32, z * 0.32, 3) - 0.5) * 0.09;
      if (r > 1 + n) continue;
      const jag = (fbm2(x * 0.35, z * 0.35, 11) - 0.5) * 0.24;
      const bandN = (fbm2(x * 0.5, z * 0.5, 17) - 0.5) * 0.9;
      const p = fbm2(x * 0.4, z * 0.4, 5);
      const lip = 0.5 + hash3(i, 3, k) * 0.55;
      for (let j = jTop; j >= 0; j--) {
        const d = -g.wy(j);
        if (d >= 1.4) {
          const t = (d - 1.4) / (DEPTH - 1.4);
          const lim = Math.pow(Math.max(0, 1 - t), 0.62) * (1 + n) * (1 - 0.08 * Math.min(1, t * 5)) + jag * t;
          if (r > lim) continue;
        }
        let c;
        if (d < CELL) {
          c = p > 0.62 ? C.grass3 : p < 0.38 ? C.grass2 : C.grass;
          const h = hash3(i, 7, k);
          if (h > 0.994) c = [0xfff6d8, 0xffe07a, 0xf7b8cf][Math.floor(hash3(i, 9, k) * 3)];
          else if (h > 0.95) c = shade(c, 1.06);
          c = jitter(c, 0.035, i, j, k);
        } else if (d < lip) c = jitter(C.grassSide, 0.05, i, j, k);
        else {
          const band = d + bandN;
          if (band < 2.9) {
            c = hash3(i, j, k) > 0.985 ? jitter(C.pebble, 0.04, i, j, k) : jitter(band < 1.3 ? C.dirt3 : band < 2.1 ? C.dirt : C.dirt2, 0.04, i, j, k);
          } else c = jitter(strata[Math.min(strata.length - 1, Math.floor((band - 2.9) / 1.5))], 0.035, i, j, k);
        }
        g.setCell(i, j, k, c);
      }
    }
  }

  // hanging roots / vines on the island's sides
  for (let n = 0; n < 34; n++) {
    const a = rng() * Math.PI * 2;
    let x = Math.cos(a) * RX * 0.98, z = Math.sin(a) * RZ * 0.98;
    for (let s = 0; s < 40 && radial(x, z) > 0.97; s++) { x *= 0.98; z *= 0.98; }
    if (x > 12 && Math.abs(z - L.stream.z) < 2.4) continue; // keep the waterfall clear
    const len = 0.75 + rng() * 2.2;
    const green = rng() < 0.55;
    for (let y = -0.5; y > -0.5 - len; y -= CELL) {
      let px = x, pz = z;
      for (let s = 0; s < 12 && g.solid(g.ci(px), g.cj(y), g.ck(pz)); s++) { px *= 1.02; pz *= 1.02; }
      g.point(px, y, pz, green ? jitter(rng() < 0.3 ? 0x9fd36a : 0x6aa84a, 0.08, n, y * 8, 0) : jitter(0x7a5236, 0.08, n, y * 8, 1));
    }
  }

  // ── flagstone paths (recolour the lawn's top layer) + pebble borders ──────
  const segDist = (x, z, a, b) => {
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz)));
    return Math.hypot(x - a[0] - dx * t, z - a[1] - dz * t);
  };
  const pathDist = (x, z) => {
    let best = Infinity;
    for (const pl of L.paths) for (let s = 0; s < pl.length - 1; s++) best = Math.min(best, segDist(x, z, pl[s], pl[s + 1]));
    return best;
  };
  const jLawn = g.cj(-CELL / 2);
  for (let k = g.ck(-14); k < g.ck(14); k++) for (let i = g.ci(-17); i < g.ci(17); i++) {
    const x = g.wx(i), z = g.wz(k);
    if (!g.solid(i, jLawn, k) || radial(x, z) > 0.95) continue;
    const d = pathDist(x, z);
    const half = 0.62 + (fbm2(x * 0.9, z * 0.9, 23) - 0.5) * 0.3;
    if (d > half) continue;
    // irregular flagstones: 0.75-ish cells offset per row, mossy joints between
    // irregular flagstones (~1 unit, staggered rows) with mossy joints
    const row = Math.floor(z);
    const u = x + (row % 2) * 0.5;
    const cellId = Math.floor(u) * 97 + row;
    const joint = (((u % 1) + 1) % 1) < 0.24 || (((z % 1) + 1) % 1) < 0.24;
    const c = joint ? (hash3(i, 5, k) > 0.45 ? C.moss : C.path3) : [C.path, C.path2, 0xeadfcd][Math.floor(hash3(cellId, 1, 3) * 3)];
    g.setCell(i, jLawn, k, jitter(c, 0.03, i, jLawn, k));
  }

  // ── pond basin, stream channel ────────────────────────────────────────────
  const P = L.pond;
  const inPond = (x, z, grow = 0) => ((x - P.x) / (P.rx + grow)) ** 2 + ((z - P.z) / (P.rz + grow)) ** 2;
  g.box(P.x - P.rx - 1, -1.0, P.z - P.rz - 1, P.x + P.rx + 1, 0, P.z + P.rz + 1, (i, j, k, x, y, z) => {
    const e = inPond(x, z);
    if (e > 1) return undefined;
    if (-y < 0.3 + (1 - e) * 0.55) return null;
    return jitter(e > 0.7 ? C.sand : C.pondBed, 0.06, i, j, k);
  });
  const S = L.stream;
  g.box(S.x0 - 0.6, -0.75, S.z - S.w, 20, 0, S.z + S.w, (i, j, k, x, y, z) => {
    if (radial(x, z) > 1.05) return undefined;
    const wob = Math.sin(x * 1.3) * 0.12;
    if (Math.abs(z - S.z - wob) > S.w * 0.62) return undefined;
    if (y > -0.5) return null;
    return jitter(C.sand, 0.06, i, j, k);
  });
  // rim stones (skip the dock and where the stream leaves)
  for (let a = 0; a < Math.PI * 2; a += 0.24 + rng() * 0.1) {
    const sx = P.x + Math.cos(a) * (P.rx + 0.15), sz = P.z + Math.sin(a) * (P.rz + 0.15);
    if (sx > P.x + P.rx * 0.8 && Math.abs(sz - S.z) < 1.0) continue;
    if (sx < P.x - P.rx * 0.7 && Math.abs(sz - L.dock.z) < 1.1) continue;
    const r = 0.3 + rng() * 0.2;
    g.blob(sx, 0.02, sz, r, 0.24 + rng() * 0.12, r * 0.9, (i, j, k, x, y) => jitter(y > 0.12 && hash3(i, j, k) > 0.55 ? C.moss : rng() < 0.5 ? 0xb8b2ae : 0xa59e9b, 0.06, i, j, k));
  }

  // ── cottage ────────────────────────────────────────────────────────────────
  const H = L.house;
  const glassPanes = []; // {x,y,z,w,h,axis}
  // foundation (stone) under the floor
  g.box(H.x0 - 0.25, 0, H.z0 - 0.25, H.x1 + 0.25, H.floor, H.z1, (i, j, k) => jitter((i + k) % 3 ? C.found : C.found2, 0.05, i, j, k));
  // hollow walls: siding outside, warm plaster inside, a ceiling, plank floor
  const innerX0 = H.x0 + 0.5, innerX1 = H.x1 - 0.5, innerZ0 = H.z0 + 0.5, innerZ1 = H.z1 - 0.5;
  g.box(H.x0, H.floor, H.z0, H.x1, H.wallTop, H.z1, (i, j, k, x, y, z) => {
    const inside = x > H.x0 + 0.25 && x < H.x1 - 0.25 && z > H.z0 + 0.25 && z < H.z1 - 0.25;
    if (inside) return jitter(y > 2.9 ? C.inner2 : C.inner, 0.02, i, j, k);
    return jitter(Math.floor(y / 0.5) % 2 ? C.wall : C.wall2, 0.018, i, j, k);
  });
  g.clear(innerX0, H.floor, innerZ0, innerX1, H.wallTop - 0.25, innerZ1);
  g.box(innerX0, H.floor - 0.25, innerZ0, innerX1, H.floor, innerZ1, (i, j, k) => jitter(k % 2 ? C.floor : C.floor2, 0.04, i, j, k));
  // corner posts, top plate
  for (const cx of [H.x0, H.x1 - 0.5]) for (const cz of [H.z0, H.z1 - 0.5]) g.box(cx - 0.05, H.floor, cz - 0.05, cx + 0.55, H.wallTop, cz + 0.55, (i, j, k) => jitter(C.timber, 0.05, i, j, k));
  g.box(H.x0 - 0.05, H.wallTop - 0.25, H.z1 - 0.01, H.x1 + 0.05, H.wallTop, H.z1 + 0.24, (i, j, k) => jitter(C.timber2, 0.05, i, j, k));
  g.box(H.x1 - 0.01, H.wallTop - 0.25, H.z0, H.x1 + 0.24, H.wallTop, H.z1, (i, j, k) => jitter(C.timber2, 0.05, i, j, k));

  // interior furniture (seen through the glass and the open door)
  {
    const ws = L.windowSeat;
    g.box(ws.x - 0.75, H.floor, H.z1 - 1.75, ws.x + 0.75, ws.y - 0.25, H.z1 - 0.5, (i, j, k) => jitter(C.timber, 0.04, i, j, k));
    g.box(ws.x - 0.75, ws.y - 0.25, H.z1 - 1.75, ws.x + 0.75, ws.y, H.z1 - 0.5, (i, j, k) => jitter(0xc9b6e8, 0.03, i, j, k));
    // shelf + books on the back wall, a little table, a rug
    g.box(-11.5, 2.0, innerZ0, -8.5, 2.25, innerZ0 + 0.5, C.timber);
    for (let x = -11.25; x < -8.75; x += 0.25) if (hash3(Math.round(x * 4), 2, 9) > 0.3) g.box(x, 2.25, innerZ0, x + 0.25, 2.5 + hash3(Math.round(x * 4), 4, 1) * 0.25, innerZ0 + 0.5, [0xd96570, 0x6f9be0, 0xf2b84b, 0x7fa889][Math.floor(hash3(Math.round(x * 4), 6, 2) * 4)]);
    g.box(-6.75, H.floor, -8.75, -5.25, 1.25, -7.75, (i, j, k, x, y) => (y > 1.0 ? jitter(C.plank3, 0.03, i, j, k) : (Math.abs(x + 6.0) < 0.2 && Math.abs(-8.25 - g.wz(k)) < 0.2) ? C.timber : undefined));
    g.box(-10.5, H.floor - 0.25, -9.5, -7.0, H.floor, -7.0, (i, j, k, x, y, z) => jitter((Math.floor(x * 2) + Math.floor(z * 2)) % 2 ? 0xe89c8a : 0xf2c3b0, 0.03, i, j, k));
  }

  // door: through-wall opening (the door leaf is a separate hinged mesh)
  const D = L.door;
  const dx0 = D.x - D.w / 2, dx1 = D.x + D.w / 2;
  g.clear(dx0, H.floor, H.z1 - 0.5, dx1, H.floor + D.h, H.z1);
  g.box(dx0 - 0.25, H.floor, H.z1, dx0, H.floor + D.h + 0.25, H.z1 + 0.25, C.frame);
  g.box(dx1, H.floor, H.z1, dx1 + 0.25, H.floor + D.h + 0.25, H.z1 + 0.25, C.frame);
  g.box(dx0 - 0.25, H.floor + D.h, H.z1, dx1 + 0.25, H.floor + D.h + 0.25, H.z1 + 0.25, C.frame);

  // windows: through-wall openings, white frames, flower boxes; glass is a
  // separate transparent pane so you can see the room (and a pet) inside
  const winY0 = 1.5, winY1 = 3.0;
  for (const w of L.windows) {
    const x0 = w.x - 0.75, x1 = w.x + 0.75;
    g.clear(x0, winY0, H.z1 - 0.5, x1, winY1, H.z1);
    g.box(x0 - 0.25, winY0 - 0.25, H.z1, x1 + 0.25, winY0, H.z1 + 0.25, C.frame);
    g.box(x0 - 0.25, winY1, H.z1, x1 + 0.25, winY1 + 0.25, H.z1 + 0.25, C.frame);
    g.box(x0 - 0.25, winY0, H.z1, x0, winY1, H.z1 + 0.25, C.frame);
    g.box(x1, winY0, H.z1, x1 + 0.25, winY1, H.z1 + 0.25, C.frame);
    glassPanes.push({ x: w.x, y: (winY0 + winY1) / 2, z: H.z1 - 0.2, w: 1.5, h: 1.5, axis: 'z' });
    // flower box
    g.box(x0 - 0.25, winY0 - 0.75, H.z1, x1 + 0.25, winY0 - 0.25, H.z1 + 0.5, (i, j, k) => jitter(C.timber, 0.06, i, j, k));
    for (let fx = x0 - 0.125; fx < x1 + 0.2; fx += 0.25) {
      const h = hash3(Math.round(fx * 8), 3, 5);
      g.point(fx, winY0 - 0.125, H.z1 + 0.375, h > 0.4 ? [C.rose, 0xf2c84b, 0xfff3e8, 0xb49ae6][Math.floor(h * 7) % 4] : 0x6fbf55);
      if (h > 0.65) g.point(fx, winY0 + 0.125, H.z1 + 0.375, h > 0.85 ? C.rose2 : 0x6fbf55);
    }
  }
  {
    const z0 = L.sideWindow.z - 0.75, z1 = L.sideWindow.z + 0.75, x = H.x1;
    g.clear(x - 0.5, winY0, z0, x, winY1, z1);
    g.box(x, winY0 - 0.25, z0 - 0.25, x + 0.25, winY0, z1 + 0.25, C.frame);
    g.box(x, winY1, z0 - 0.25, x + 0.25, winY1 + 0.25, z1 + 0.25, C.frame);
    g.box(x, winY0, z0 - 0.25, x + 0.25, winY1, z0, C.frame);
    g.box(x, winY0, z1, x + 0.25, winY1, z1 + 0.25, C.frame);
    glassPanes.push({ x: x - 0.2, y: (winY0 + winY1) / 2, z: L.sideWindow.z, w: 1.5, h: 1.5, axis: 'x' });
  }

  // roof: stepped gable, ridge along x; solid attic between the slopes
  const zF = H.z1 + 0.75, zB = H.z0 - 0.75, rx0 = H.x0 - 0.5, rx1 = H.x1 + 0.5;
  const levels = Math.ceil((zF - zB) / 2 / CELL);
  let ridgeY = H.wallTop;
  for (let s = 0; s < levels; s++) {
    const y = H.wallTop + s * CELL;
    const f = zF - s * CELL, b = zB + s * CELL;
    if (f - b < CELL) break;
    ridgeY = y + CELL;
    const col = (i, j, k, x) => jitter((s + (Math.floor(x / 0.5) % 2)) % 2 ? C.roof2 : C.roof, 0.035, i, j, k);
    const ridge = f - b <= CELL * 4;
    const trim = (i, j, k) => jitter(C.roofTrim, 0.04, i, j, k);
    g.box(rx0, y, Math.max(b, f - 0.5), rx1, y + CELL, f, ridge ? trim : col);
    g.box(rx0, y, b, rx1, y + CELL, Math.min(f, b + 0.5), ridge ? trim : col);
    if (f - b > 1.0) g.box(H.x0, y, b + 0.5, H.x1, y + CELL, f - 0.5, (i, j, k, x) => jitter(x > H.x1 - 0.3 || x < H.x0 + 0.3 ? C.wall : C.wall2, 0.02, i, j, k));
    if (s === 0) {
      g.box(rx0, y - CELL, f - 0.25, rx1, y, f, trim);
      g.box(rx0, y - CELL, b, rx1, y, b + 0.25, trim);
    }
  }
  // ridge cap: a slightly proud darker row with end finials
  g.box(rx0 - 0.25, ridgeY, (zF + zB) / 2 - 0.25, rx1 + 0.25, ridgeY + CELL, (zF + zB) / 2 + 0.25, (i, j, k) => jitter(0x8f3f37, 0.04, i, j, k));
  // round-ish attic window on the east gable
  {
    const cz = (H.z0 + H.z1) / 2, cy = 5.4, x = H.x1;
    g.box(x - 0.01, cy - 0.75, cz - 0.75, x + 0.24, cy + 0.75, cz + 0.75, (i, j, k, wx, wy, wz) => (Math.abs(wy - cy) + Math.abs(wz - cz) < 1.1 ? C.frame : undefined));
    g.box(x - 0.25, cy - 0.5, cz - 0.5, x + 0.25, cy + 0.5, cz + 0.5, (i, j, k, wx, wy, wz) => (Math.abs(wy - cy) + Math.abs(wz - cz) < 0.75 ? null : undefined));
    glassPanes.push({ x: x - 0.24, y: cy, z: cz, w: 1.0, h: 1.0, axis: 'x', diamond: true, attic: true });
  }
  // chimney
  {
    const c = L.chimney;
    g.box(c.x - 0.5, 4.5, c.z - 0.5, c.x + 0.5, c.top - 0.25, c.z + 0.5, (i, j, k, x, y) => jitter((Math.floor(y / 0.25) + (i % 2)) % 3 ? C.brick : C.brick2, 0.05, i, j, k));
    g.box(c.x - 0.75, c.top - 0.25, c.z - 0.75, c.x + 0.75, c.top, c.z + 0.75, (i, j, k) => jitter(C.cap, 0.05, i, j, k));
    g.clear(c.x - 0.25, c.top - 0.5, c.z - 0.25, c.x + 0.25, c.top, c.z + 0.25);
  }
  // wall lantern bracket
  g.box(L.lantern.x - 0.125, L.lantern.y + 0.5, H.z1, L.lantern.x + 0.125, L.lantern.y + 0.75, L.lantern.z + 0.25, C.lamp);

  // porch: plank deck, front steps, railings with balusters, door canopy
  const Po = L.porch, St = L.steps, Ca = L.canopy;
  g.box(Po.x0, 0, Po.z0, Po.x1, Po.y, Po.z1, (i, j, k, x, y, z) => {
    if (y < Po.y - CELL) return jitter(C.found2, 0.04, i, j, k);
    const edge = z > Po.z1 - 0.25 || x < Po.x0 + 0.25 || x > Po.x1 - 0.25;
    return jitter(edge ? C.plank2 : k % 2 ? C.plank : C.plank3, 0.035, i, j, k);
  });
  g.box(St.x0, 0, St.z0, St.x1, St.y, St.z1, (i, j, k) => jitter(C.plank2, 0.04, i, j, k));
  const rail = (x0, z0, x1, z1) => {
    const alongX = Math.abs(x1 - x0) > Math.abs(z1 - z0);
    g.box(x0, Po.y, z0, x1, Po.y + 0.75, z1, (i, j, k, x, y, z) => {
      if (y > Po.y + 0.5) return jitter(C.frame, 0.02, i, j, k); // hand rail
      const u = alongX ? x : z;
      return Math.round(u / 0.25) % 2 === 0 ? jitter(C.fence, 0.02, i, j, k) : undefined; // balusters
    });
  };
  rail(Po.x0, Po.z1 - 0.25, St.x0, Po.z1);
  rail(St.x1, Po.z1 - 0.25, Po.x1, Po.z1);
  rail(Po.x0, Po.z0, Po.x0 + 0.25, Po.z1);
  rail(Po.x1 - 0.25, Po.z0, Po.x1, Po.z1);
  // canopy posts + a small lean-to roof over the door and steps
  for (const px of [Ca.x0 + 0.25, Ca.x1 - 0.5]) g.box(px, Po.y, Po.z1 - 0.25, px + 0.25, 3.25, Po.z1, (i, j, k) => jitter(C.timber, 0.04, i, j, k));
  for (let s = 0; s < 4; s++) {
    const z0 = H.z1 + s * 0.625, y = 3.75 - s * 0.25;
    g.box(Ca.x0, y - 0.25, z0, Ca.x1, y, z0 + 0.75, (i, j, k, x) => jitter((s + Math.floor((x - Ca.x0) / 0.5)) % 2 ? C.roof2 : C.roof, 0.04, i, j, k));
  }
  g.box(Ca.x0, 2.75, Po.z1 - 0.5, Ca.x1, 3.0, Po.z1 - 0.25, (i, j, k) => jitter(C.timber2, 0.04, i, j, k));
  // porch planters in front of the railings
  for (const [x0, x1] of [[Po.x0, St.x0 - 0.25], [St.x1 + 0.25, Po.x1]]) {
    g.box(x0, 0, Po.z1, x1, 0.5, Po.z1 + 0.75, (i, j, k, x, y, z) => (x < x0 + 0.25 || x > x1 - 0.25 || z > Po.z1 + 0.5 ? jitter(C.timber, 0.05, i, j, k) : jitter(C.soil, 0.05, i, j, k)));
  }

  // hydrangea bushes
  const bush = (bx, bz, r, cols) => g.blob(bx, r * 0.55, bz, r, r * 0.8, r * 0.9, (i, j, k, x, y) => {
    const h = hash3(i, j, k);
    if (y > r * 0.35 && h > 0.45) return jitter(cols[Math.floor(hash3(i + 1, j, k) * cols.length)], 0.06, i, j, k);
    return jitter(h > 0.5 ? C.leaf : C.leaf2, 0.07, i, j, k);
  });
  bush(-14.3, -5.6, 1.0, [C.hydrangea, C.hydrangea2, C.hydrangea3]);
  bush(-2.6, -11.4, 0.85, [C.hydrangea2, C.hydrangea, 0xe7d9fb]);
  bush(3.3, -12.3, 0.8, [C.leaf3]);
  bush(-14.6, -10.4, 0.75, [0xf2c3d4, 0xf7d9e3]);

  // woodpile against the east wall (end grain faces the camera)
  {
    const W = L.woodpile;
    g.box(W.x0, 0, W.z0 - 0.25, W.x1 + 0.25, 0.25, W.z1 + 0.25, C.timber2); // base rails
    for (let z = W.z0; z < W.z1 - 0.1; z += 0.25) g.box(W.x0, 1.5, z, W.x1 + 0.25, 1.75, z + 0.25, (i, j, k) => jitter(0x7d8796, 0.04, i, j, k)); // tin cap
  }

  // ── pet house: hollow, arched door, cushion inside ────────────────────────
  const Dg = L.dog;
  const dcx = Dg.doorX;
  g.box(Dg.x0, 0, Dg.z0, Dg.x1, Dg.h, Dg.z1, (i, j, k, x, y, z) => {
    const inside = x > Dg.x0 + 0.25 && x < Dg.x1 - 0.25 && z > Dg.z0 + 0.25 && z < Dg.z1 - 0.25;
    return inside ? jitter(C.dogIn, 0.04, i, j, k) : jitter(Math.floor(y / 0.5) % 2 ? C.dogWall : C.dogWall2, 0.03, i, j, k);
  });
  g.clear(Dg.x0 + 0.25, 0, Dg.z0 + 0.25, Dg.x1 - 0.25, Dg.h - 0.25, Dg.z1 - 0.25);
  g.box(Dg.x0 + 0.25, -CELL, Dg.z0 + 0.25, Dg.x1 - 0.25, 0, Dg.z1, (i, j, k) => jitter(k % 2 ? C.dogFloor : 0x6c4f38, 0.04, i, j, k));
  const halfW = Dg.doorW / 2;
  g.box(dcx - halfW, 0, Dg.z1 - 0.25, dcx + halfW, Dg.doorH, Dg.z1, (i, j, k, x, y) => (y < Dg.doorH - 0.5 || Math.abs(x - dcx) < halfW - (y - (Dg.doorH - 0.5)) * 1.3 ? null : undefined));
  // trim around the arch
  g.box(dcx - halfW - 0.25, 0, Dg.z1, dcx - halfW, Dg.doorH - 0.25, Dg.z1 + 0.125, 0xfff6e6);
  g.box(dcx + halfW, 0, Dg.z1, dcx + halfW + 0.25, Dg.doorH - 0.25, Dg.z1 + 0.125, 0xfff6e6);
  for (let s = 0; s < 9; s++) {
    const f = Dg.z1 + 0.5 - s * CELL, b = Dg.z0 - 0.5 + s * CELL;
    if (f - b < CELL) break;
    const y = Dg.h + s * CELL;
    const col = (i, j, k, x) => jitter((s + Math.floor(x / 0.5)) % 2 ? C.dogRoof2 : C.dogRoof, 0.04, i, j, k);
    g.box(Dg.x0 - 0.25, y, Math.max(b, f - 0.5), Dg.x1 + 0.25, y + CELL, f, col);
    g.box(Dg.x0 - 0.25, y, b, Dg.x1 + 0.25, y + CELL, Math.min(f, b + 0.5), col);
    if (f - b > 1) g.box(Dg.x0, y, b + 0.5, Dg.x1, y + CELL, f - 0.5, C.dogWall);
  }

  // ── garden shed: board walls, lean-to roof, door, window ──────────────────
  const Sh = L.shed;
  {
    const front = 3.0, back = 2.5;
    g.box(Sh.x0, 0, Sh.z0, Sh.x1, front, Sh.z1, (i, j, k, x, y, z) => {
      const h = back + ((z - Sh.z0) / (Sh.z1 - Sh.z0)) * (front - back);
      if (y > h) return undefined;
      return jitter(i % 2 ? C.shed : C.shed2, 0.03, i, j, k);
    });
    for (let s = 0; s < 3; s++) {
      const z0 = Sh.z0 - 0.5 + s * 1.375, y = back + s * 0.25;
      g.box(Sh.x0 - 0.5, y, z0, Sh.x1 + 0.5, y + 0.25, z0 + 1.5, (i, j, k, x) => jitter(Math.floor(x / 0.5) % 2 ? C.shedRoof : C.shedRoof2, 0.03, i, j, k));
    }
    // corner trim
    for (const x of [Sh.x0, Sh.x1 - 0.25]) g.box(x, 0, Sh.z1 - 0.01, x + 0.25, front, Sh.z1 + 0.12, C.frame);
    // window (east of the door)
    g.box(8.25, 1.25, Sh.z1, 9.0, 2.0, Sh.z1 + 0.125, C.frame);
    g.box(8.375, 1.375, Sh.z1, 8.875, 1.875, Sh.z1 + 0.125, 0x5a6a78);
    // flower box under it
    g.box(8.0, 0.75, Sh.z1, 9.0, 1.0, Sh.z1 + 0.5, C.timber);
    for (let x = 8.125; x < 9.0; x += 0.25) g.point(x, 1.125, Sh.z1 + 0.25, hash3(Math.round(x * 8), 1, 1) > 0.5 ? 0xf2c84b : 0xf08aa8);
  }

  // ── tree trunk & swing branch (foliage is a separate swaying mesh) ─────────
  const T = L.tree, Sw = L.swing;
  g.box(T.x - 0.5, 0, T.z - 0.5, T.x + 0.5, 5.25, T.z + 0.5, (i, j, k) => jitter(i % 2 ? C.trunk : C.trunk2, 0.05, i, j, k));
  for (const [dx, dz] of [[-0.75, 0], [0.75, 0], [0, -0.75], [0, 0.75], [-0.6, 0.6], [0.6, -0.6]]) g.box(T.x + dx - 0.25, 0, T.z + dz - 0.25, T.x + dx + 0.25, 0.5, T.z + dz + 0.25, C.trunk2);
  for (let x = T.x - 0.5, y = Sw.top - 0.6; x > Sw.x - Sw.w / 2 - 0.6; x -= CELL, y += 0.035) g.box(x - CELL, y, Sw.z - 0.25, x, y + 0.5, Sw.z + 0.25, (i, j, k) => jitter(C.trunk, 0.05, i, j, k));
  g.box(T.x + 0.5, 3.9, T.z - 0.25, T.x + 1.75, 4.4, T.z + 0.25, C.trunk);
  for (let n = 0; n < 18; n++) {
    const a = rng() * Math.PI * 2, r = 1.1 + rng() * 1.8;
    const x = T.x + Math.cos(a) * r, z = T.z + Math.sin(a) * r;
    if (radial(x, z) < 0.92) g.point(x, -CELL / 2, z, rng() < 0.5 ? 0xe8a14e : 0xd9824a);
  }
  const mush = (x, z) => {
    g.box(x - 0.125, 0, z - 0.125, x + 0.125, 0.5, z + 0.125, 0xfff3e0);
    g.blob(x, 0.55, z, 0.38, 0.2, 0.38, (i, j, k) => (hash3(i, j, k) > 0.78 ? 0xffffff : 0xe2574c));
  };
  mush(15.2, -5.0);
  mush(15.7, -5.6);
  mush(-1.9, -12.0);

  // ── veggie bed ─────────────────────────────────────────────────────────────
  const V = L.veg;
  g.box(V.x0, 0, V.z0, V.x1, 0.5, V.z1, (i, j, k, x, y, z) => {
    const edge = x < V.x0 + 0.25 || x > V.x1 - 0.25 || z < V.z0 + 0.25 || z > V.z1 - 0.25;
    if (edge) return jitter((i + j) % 4 ? C.timber : C.timber2, 0.05, i, j, k);
    return y < 0.25 ? C.soil : jitter(hash3(i, j, k) > 0.5 ? C.soil : C.soil2, 0.05, i, j, k);
  });
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      const x = V.x0 + 0.75 + c * 0.85, z = V.z0 + 0.75 + r * 1.05;
      if (r === 0) g.blob(x, 0.75, z, 0.4, 0.32, 0.4, (i, j, k, wx, wy, wz, d) => jitter(d < 0.35 ? 0xd9f2a8 : hash3(i, j, k) > 0.5 ? C.cabbage : C.cabbage2, 0.05, i, j, k));
      else if (r === 1) {
        g.box(x - 0.125, 0.5, z - 0.125, x + 0.125, 0.75, z + 0.125, C.carrot);
        g.box(x - 0.125, 0.75, z - 0.125, x + 0.125, 1.25, z + 0.125, 0x6fbf55);
      }
    }
  }

  // ── fence with a rose arch over the gate ──────────────────────────────────
  const FZ = L.fenceZ;
  const fenceSpan = (x0, x1) => {
    for (let x = x0; x < x1 - 0.01; x += 0.5) {
      if (radial(x + 0.125, FZ) > 0.985) continue;
      const big = Math.abs((x - x0) % 2) < 0.01;
      g.box(x, 0, FZ, x + 0.25, big ? 1.25 : 1.0, FZ + 0.25, (i, j, k, wx, wy) => (wy > (big ? 1.0 : 0.75) ? C.white : jitter(C.fence, 0.025, i, j, k)));
    }
    for (const ry of [0.25, 0.75]) g.box(x0, ry, FZ - 0.25, x1, ry + 0.25, FZ, (i, j, k, x) => (radial(x, FZ) > 0.985 ? undefined : jitter(C.fence2, 0.03, i, j, k)));
  };
  fenceSpan(-18, L.gate.x0);
  fenceSpan(L.gate.x1, 18);
  for (const px of [L.gate.x0 - 0.5, L.gate.x1 + 0.25]) g.box(px, 0, FZ - 0.25, px + 0.25, 2.75, FZ + 0.25, (i, j, k) => jitter(C.fence, 0.03, i, j, k));
  for (let x = L.gate.x0 - 0.75; x < L.gate.x1 + 0.75; x += CELL) {
    const t = (x - (L.gate.x0 + L.gate.x1) / 2) / ((L.gate.x1 - L.gate.x0) / 2 + 0.75);
    const y = 2.75 + (1 - t * t) * 0.5;
    g.box(x, y - 0.25, FZ - 0.25, x + CELL, y, FZ + 0.25, (i, j, k) => jitter(C.fence, 0.03, i, j, k));
  }
  for (let n = 0; n < 70; n++) {
    const side = rng();
    let x, y;
    if (side < 0.33) { x = L.gate.x0 - 0.45 + (rng() - 0.5) * 0.5; y = rng() * 2.8; }
    else if (side < 0.66) { x = L.gate.x1 + 0.35 + (rng() - 0.5) * 0.5; y = rng() * 2.8; }
    else { x = L.gate.x0 - 0.7 + rng() * (L.gate.x1 - L.gate.x0 + 1.4); const t = (x - (L.gate.x0 + L.gate.x1) / 2) / ((L.gate.x1 - L.gate.x0) / 2 + 0.75); y = 2.6 + (1 - t * t) * 0.5 + rng() * 0.3; }
    const z = FZ + (rng() < 0.5 ? 0.3 : -0.3);
    g.point(x, y, z, rng() < 0.35 ? (rng() < 0.5 ? C.rose : C.rose2) : rng() < 0.5 ? C.leaf : C.leaf2);
  }

  // lamp post + garden lantern posts (heads are separate glowing meshes)
  {
    const Lp = L.lamp;
    g.box(Lp.x - 0.25, 0, Lp.z - 0.25, Lp.x + 0.25, 0.25, Lp.z + 0.25, C.lamp);
    g.box(Lp.x - 0.125, 0.25, Lp.z - 0.125, Lp.x + 0.125, 2.5, Lp.z + 0.125, C.lamp);
    const G = L.gardenLantern;
    g.box(G.x - 0.125, 0, G.z - 0.125, G.x + 0.125, 1.0, G.z + 0.125, C.lamp);
  }

  // round flower bed with a stone border (flowers are instanced)
  {
    const B = L.bed;
    g.box(B.x - B.r - 0.4, 0, B.z - B.r - 0.4, B.x + B.r + 0.4, 0.25, B.z + B.r + 0.4, (i, j, k, x, y, z) => {
      const d = Math.hypot(x - B.x, z - B.z);
      if (d > B.r + 0.3) return undefined;
      if (d > B.r - 0.15) return jitter(hash3(i, 2, k) > 0.6 ? C.moss : hash3(i, 3, k) > 0.5 ? 0xc2bbb4 : 0xaea69f, 0.05, i, j, k);
      return jitter(C.soil, 0.05, i, j, k);
    });
  }

  // mossy rocks
  for (const [x, z, r] of L.rocks) {
    if (radial(x, z) < 0.97) g.blob(x, 0.05, z, r, r * 0.75, r * 0.85, (i, j, k, wx, wy) => jitter(wy > r * 0.3 && hash3(i, j, k) > 0.45 ? (hash3(i, 1, k) > 0.5 ? C.moss : 0x8fbf6a) : hash3(i, j, 2) > 0.5 ? 0xaaa39f : 0xb8b1ac, 0.06, i, j, k));
  }

  // ── fine props (merged into the detail mesh) ──────────────────────────────
  // shutters + curtains + mullions on the front windows
  const shutterGeo = fine(0.375, 1.5, 0.125, (m) => m.box(-0.1875, 0, -0.0625, 0.1875, 1.5, 0.0625, (i, j, k, x, y) => {
    const edge = Math.abs(x) > 0.12 || y < 0.125 || y > 1.375;
    return edge ? C.shutter : j % 2 ? C.shutter2 : C.shutter3;
  }));
  const curtainGeo = fine(0.5, 1.5, 0.125, (m) => m.box(-0.25, 0, -0.0625, 0.25, 1.5, 0.0625, (i, j, k, x, y) => {
    if (Math.abs(y - 0.55) < 0.07) return C.curtainTie;
    const fold = i % 2 ? C.curtain : C.curtain2;
    if (y < 0.55 && Math.abs(x) > 0.15 - (0.55 - y) * 0.05) return undefined; // gathered at the tie
    return fold;
  }), 0.0625, 0.5);
  const valanceGeo = fine(1.5, 0.25, 0.125, (m) => m.box(-0.75, 0, -0.0625, 0.75, 0.25, 0.0625, (i, j, k, x, y) => (y < 0.0625 && i % 2 ? undefined : (i >> 1) % 2 ? C.curtain : 0xf9d7df)), 0.0625, 0.5);
  const mullionGeo = fine(1.5, 1.5, 0.0625, (m) => {
    m.box(-0.0625, 0, -0.03125, 0.0625, 1.5, 0.03125, C.frame);
    m.box(-0.75, 0.6875, -0.03125, 0.75, 0.8125, 0.03125, C.frame);
  }, 0.0625, 0.3);
  for (const w of L.windows) {
    put(shutterGeo, w.x - 0.75 - 0.25 - 0.1875, winY0, H.z1 + 0.1875);
    put(shutterGeo, w.x + 0.75 + 0.25 + 0.1875, winY0, H.z1 + 0.1875);
    put(curtainGeo, w.x - 0.55, winY0, H.z1 - 0.47);
    put(curtainGeo, w.x + 0.55, winY0, H.z1 - 0.47);
    put(valanceGeo, w.x, winY1 - 0.25, H.z1 - 0.4);
    put(mullionGeo, w.x, winY0, H.z1 - 0.15);
  }
  put(mullionGeo, H.x1 - 0.15, winY0, L.sideWindow.z, Math.PI / 2);
  put(curtainGeo, H.x1 - 0.47, winY0, L.sideWindow.z - 0.55, Math.PI / 2);
  put(curtainGeo, H.x1 - 0.47, winY0, L.sideWindow.z + 0.55, Math.PI / 2);
  // door knocker plate + house number, doormat
  put(fine(1.5, 0.0625, 0.75, (m) => m.box(-0.75, 0, -0.375, 0.75, 0.0625, 0.375, (i, j, k, x, z) => {
    const ex = Math.abs(x) > 0.62 || Math.abs(m.wz(k)) > 0.25;
    return ex ? 0xc9614f : (i + k) % 4 < 2 ? 0xe8b67e : 0xdba86f;
  }), 0.0625, 0.4), D.x, Po.y, H.z1 + 0.7);
  // potted plants on the porch beside the door, and a big one by the steps
  const pot = (h, leaf, bloom) => fine(0.625, h + 0.75, 0.625, (m) => {
    m.box(-0.25, 0, -0.25, 0.25, 0.5, 0.25, (i, j, k, x, y) => (y > 0.375 ? C.terracotta2 : C.terracotta));
    m.box(-0.3125, 0.375, -0.3125, 0.3125, 0.5, 0.3125, C.terracotta2);
    m.blob(0, 0.5 + h / 2, 0, 0.3, h / 2 + 0.06, 0.3, (i, j, k, x, y, z, d) => (bloom && d > 0.45 && hash3(i, j, k) > 0.55 ? bloom : hash3(i, j, k) > 0.5 ? leaf : shade(leaf, 0.86)));
  });
  put(pot(0.75, 0x6fbf55, 0xf08aa8), D.x - 1.4, Po.y, H.z1 + 0.45);
  put(pot(1.0, 0x5fae48, null), D.x + 1.4, Po.y, H.z1 + 0.45);
  put(pot(0.5, 0x7fc055, 0xf2c84b), Po.x0 + 0.55, Po.y, Po.z1 - 0.6);
  put(pot(0.625, 0x6aae46, 0xb49ae6), St.x0 - 0.45, 0, St.z1 + 0.35);
  // gutter along the front eave + downspout into the rain barrel
  {
    const len = rx1 - rx0;
    put(fine(len, 0.25, 0.25, (m) => m.box(-len / 2, 0, -0.125, len / 2, 0.25, 0.125, (i, j, k, x, y, z) => (y > 0.125 && Math.abs(z) < 0.07 ? undefined : C.metal)), 0.125, 0.5), (rx0 + rx1) / 2, H.wallTop - 0.4, zF + 0.1);
    const B = L.barrel;
    put(fine(0.125, H.wallTop - 1.2, 0.125, (m) => m.box(-0.0625, 0, -0.0625, 0.0625, H.wallTop - 1.2, 0.0625, C.metal2), 0.125, 0.3), B.x, 1.0, zF + 0.1);
    put(fine(0.125, 0.125, 0.75, (m) => m.box(-0.0625, 0, -0.375, 0.0625, 0.125, 0.375, C.metal2), 0.125, 0.3), B.x, H.wallTop - 0.4, zF - 0.15);
    put(fine(1.0, 1.125, 1.0, (m) => m.box(-0.5, 0, -0.5, 0.5, 1.125, 0.5, (i, j, k, x, y, z) => {
      const d = Math.hypot(x, z);
      if (d > 0.47) return undefined;
      if (y > 1.0) return d < 0.36 ? 0x4f7f94 : C.timber2;
      if (Math.abs(y - 0.25) < 0.07 || Math.abs(y - 0.8) < 0.07) return C.metal2;
      return (i + k) % 2 ? C.plank2 : C.plank;
    })), B.x, 0, B.z);
  }
  // woodpile logs (end grain facing east) + chopping stump with an axe
  {
    const W = L.woodpile;
    const log = fine(1.0, 0.375, 0.375, (m) => m.box(-0.5, 0, -0.1875, 0.5, 0.375, 0.1875, (i, j, k, x, y, z) => {
      const cy = y - 0.1875;
      if (Math.abs(cy) > 0.12 && Math.abs(z) > 0.12) return undefined;
      if (Math.abs(x) > 0.44) return Math.abs(cy) < 0.07 && Math.abs(z) < 0.07 ? 0xc79a6a : 0xe3c08f;
      return (i + j) % 3 ? 0x7a5236 : 0x8f6040;
    }));
    for (let row = 0; row < 3; row++) for (let z = W.z0 + 0.2 + (row % 2) * 0.19; z < W.z1 + 0.1; z += 0.375) {
      put(log, (W.x0 + W.x1) / 2 + 0.25 + (hash3(row, Math.round(z * 8), 4) - 0.5) * 0.12, 0.25 + row * 0.375, z);
    }
    put(fine(0.75, 0.75, 0.75, (m) => {
      m.box(-0.3125, 0, -0.3125, 0.3125, 0.5, 0.3125, (i, j, k, x, y, z) => (Math.hypot(x, z) > 0.33 ? undefined : y > 0.4 ? 0xe3c08f : 0x7a5236));
      m.box(-0.0625, 0.5, -0.0625, 0.0625, 0.75, 0.0625, C.timber2);
      m.box(-0.1875, 0.5, -0.0625, 0.0625, 0.625, 0.0625, C.metal);
    }), -2.6, 0, -8.6);
  }
  // pet-house name plaque with a paw, water bowl, cushion inside
  put(fine(1.0, 0.375, 0.0625, (m) => m.box(-0.5, 0, -0.03125, 0.5, 0.375, 0.03125, (i, j, k, x, y) => {
    const px = Math.round(x / 0.0625), py = Math.round((y - 0.1875) / 0.0625);
    if (Math.abs(px) <= 1 && py >= -2 && py <= 0) return C.mail;
    if ((px === -2 || px === 2) && py === 1) return C.mail;
    if (px === 0 && py === 2) return C.mail;
    return 0xfff6e6;
  }), 0.0625, 0.3), dcx, Dg.doorH + 0.1, Dg.z1 + 0.06);
  put(fine(0.75, 0.25, 0.75, (m) => m.box(-0.375, 0, -0.375, 0.375, 0.25, 0.375, (i, j, k, x, y, z) => {
    const d = Math.hypot(x, z);
    if (d > 0.36) return undefined;
    if (d < 0.26 && y > 0.06) return y < 0.19 ? 0x7fc4e8 : undefined;
    return 0x6f9be0;
  }), 0.0625, 0.5), L.bowl.x, 0, L.bowl.z);
  for (const cu of L.cushions) {
    const A = cu.color === 'A';
    put(fine(1.75, 0.375, 1.375, (m) => m.blob(0, 0.15, 0, 0.85, 0.2, 0.66, (i, j, k, x, y, z) => {
      const e = (x / 0.85) ** 2 + (z / 0.66) ** 2;
      if (e < 0.5 && y > 0.15) return undefined; // dip in the middle
      return e < 0.5 ? (A ? C.cushionA2 : C.cushionB2) : A ? C.cushionA : C.cushionB;
    }), 0.125, 0.5), cu.x, heightAt(cu.x, cu.z) + 0.02, cu.z);
  }
  // shed door with a Z-brace, a leaning rake and stacked pots
  {
    put(fine(1.25, 2.0, 0.125, (m) => m.box(-0.625, 0, -0.0625, 0.625, 2.0, 0.0625, (i, j, k, x, y) => {
      const diag = Math.abs((y - 0.25) / 1.5 * 1.0 - (x + 0.5)) < 0.12 && y > 0.25 && y < 1.75;
      if (Math.abs(y - 0.3) < 0.07 || Math.abs(y - 1.7) < 0.07 || diag) return 0x86553a;
      return i % 2 ? 0xb98a62 : 0xa97c56;
    })), 6.75, 0, Sh.z1 + 0.06);
    put(fine(0.125, 0.125, 0.125, (m) => m.box(-0.0625, 0, -0.0625, 0.0625, 0.125, 0.0625, C.knob)), 7.2, 1.0, Sh.z1 + 0.16);
    put(fine(0.5, 2.25, 0.25, (m) => {
      m.box(-0.0625, 0, -0.0625, 0.0625, 2.0, 0.0625, C.timber);
      m.box(-0.25, 2.0, -0.0625, 0.25, 2.125, 0.0625, C.metal2);
      for (const x of [-0.25, -0.125, 0, 0.125, 0.1875]) m.box(x, 1.875, -0.0625, x + 0.0625, 2.0, 0.0625, C.metal2);
    }, 0.0625, 0.3), Sh.x1 + 0.2, 0, -9.4, 0.1);
    const stack = fine(0.625, 0.75, 0.625, (m) => {
      m.box(-0.25, 0, -0.25, 0.25, 0.375, 0.25, C.terracotta);
      m.box(-0.1875, 0.375, -0.1875, 0.1875, 0.625, 0.1875, C.terracotta2);
    });
    put(stack, Sh.x0 + 0.6, 0, Sh.z1 + 0.5);
  }
  // mailbox (post + box; the flag is a separate mesh so it can flip down)
  {
    const M = L.mailbox;
    put(fine(1.0, 2.0, 0.75, (m) => {
      m.box(-0.0625, 0, -0.0625, 0.0625, 1.25, 0.0625, C.post);
      m.box(-0.4375, 1.25, -0.3125, 0.4375, 1.625, 0.3125, (i, j, k, x, y, z) => (x > 0.37 ? (Math.abs(z) < 0.2 && y < 1.55 ? C.mail2 : C.mail) : jitter(C.mail, 0.03, i, j, k)));
      m.box(-0.4375, 1.625, -0.1875, 0.4375, 1.75, 0.1875, C.mail);
      m.box(0.375, 1.375, -0.0625, 0.5, 1.5, 0.0625, C.knob);
    }), M.x, 0, M.z);
  }
  // dock: planks across, posts down into the water, a lantern post at the end
  {
    const Dk = L.dock, len = Dk.x1 - Dk.x0;
    put(fine(len, 1.25, Dk.w + 0.25, (m) => {
      m.box(-len / 2, 1.0, -Dk.w / 2, len / 2, 1.125, Dk.w / 2, (i, j, k, x) => (Math.round((x + len / 2) / 0.125) % 3 === 2 ? 0x8a6a4c : (Math.floor((x + len / 2) / 0.375) % 2 ? C.plank : C.plank3)));
      for (const px of [-len / 2 + 1.0, len / 2 - 0.125]) for (const pz of [-Dk.w / 2, Dk.w / 2 - 0.125]) m.box(px, 0, pz, px + 0.125, 1.25, pz + 0.125, C.timber2);
    }), (Dk.x0 + Dk.x1) / 2, Dk.y - 1.125, Dk.z);
    const DL = L.dockLantern;
    put(fine(0.25, 1.25, 0.25, (m) => m.box(-0.0625, 0, -0.0625, 0.0625, 1.25, 0.0625, C.lamp), 0.125, 0.3), DL.x, Dk.y, DL.z);
  }
  // arched bridge over the stream: planks, side beams, hand rails
  {
    const B = L.bridge, len = B.z1 - B.z0, w = B.w;
    put(fine(w, 1.75, len, (m) => {
      for (let z = -len / 2; z < len / 2 - 0.01; z += 0.125) {
        const deck = bridgeDeck(B.z0 + z + len / 2 + 0.0625);
        const yTop = Math.round(deck / 0.125) * 0.125;
        const plank = Math.floor((z + len / 2) / 0.25) % 2 ? C.plank : C.plank3;
        m.box(-w / 2 + 0.125, yTop - 0.125, z, w / 2 - 0.125, yTop, z + 0.125, plank);
        // side beams under the deck edge
        for (const x of [-w / 2, w / 2 - 0.125]) m.box(x, Math.max(0, yTop - 0.375), z, x + 0.125, yTop + 0.125, z + 0.125, C.timber2);
        // hand rail
        for (const x of [-w / 2, w / 2 - 0.125]) m.box(x, yTop + 0.625, z, x + 0.125, yTop + 0.75, z + 0.125, C.timber);
      }
      for (const zz of [-len / 2, -0.0625, len / 2 - 0.125]) for (const x of [-w / 2, w / 2 - 0.125]) {
        const top = Math.round(bridgeDeck(B.z0 + zz + len / 2) / 0.125) * 0.125 + 0.75;
        m.box(x, 0, zz, x + 0.125, top + 0.125, zz + 0.125, C.timber2);
      }
    }), B.x, 0, (B.z0 + B.z1) / 2);
  }
  // bench (faces the camera)
  {
    const Bn = L.bench, w = Bn.w;
    put(fine(w, 1.75, 1.5, (m) => {
      for (const x of [-w / 2 + 0.25, w / 2 - 0.375]) {
        m.box(x, 0, -0.375, x + 0.125, 0.625, -0.25, C.timber2);
        m.box(x, 0, 0.5, x + 0.125, 0.625, 0.625, C.timber2);
        m.box(x, 0.625, -0.75, x + 0.125, 1.625, -0.625, C.timber2);
        m.box(x, 0.875, -0.625, x + 0.125, 1.0, 0.625, C.timber); // armrest
      }
      for (let z = -0.5; z < 0.7; z += 0.25) m.box(-w / 2, 0.625, z, w / 2, 0.75, z + 0.1875, (i, j, k) => jitter(C.plank, 0.04, i, j, k));
      for (const y of [1.0, 1.25, 1.5]) m.box(-w / 2, y, -0.75, w / 2, y + 0.1875, -0.625, (i, j, k) => jitter(C.plank3, 0.04, i, j, k));
    }), Bn.x, 0, Bn.z);
  }
  // laundry line posts + sagging rope
  {
    const Ld = L.laundry;
    for (const x of [Ld.x0, Ld.x1]) {
      put(fine(0.25, Ld.y + 0.25, 0.25, (m) => m.box(-0.0625, 0, -0.0625, 0.0625, Ld.y + 0.25, 0.0625, C.timber), 0.125, 0.4), x, 0, Ld.z);
      put(fine(0.25, 0.125, 0.75, (m) => m.box(-0.0625, 0, -0.375, 0.0625, 0.125, 0.375, C.timber), 0.125, 0.4), x, Ld.y, Ld.z);
    }
    for (let x = Ld.x0 + 0.0625; x < Ld.x1; x += 0.125) {
      const t = (x - Ld.x0) / (Ld.x1 - Ld.x0);
      put(fine(0.125, 0.0625, 0.0625, (m) => m.box(-0.0625, 0, -0.03125, 0.0625, 0.0625, 0.03125, 0xf4efe6), 0.0625, 0), x, Ld.y - laundrySag(t), Ld.z);
    }
  }
  // veggie-bed tomatoes on stakes + a watering can
  {
    const V2 = L.veg;
    const tomato = fine(0.5, 1.5, 0.5, (m) => {
      m.box(-0.0625, 0, -0.0625, 0.0625, 1.5, 0.0625, 0xc9a77a);
      m.blob(0, 0.85, 0, 0.24, 0.55, 0.24, (i, j, k) => (hash3(i, j, k) > 0.78 ? C.tomato : hash3(i, j, k) > 0.4 ? 0x6fbf55 : 0x5fae48));
    });
    for (let c = 0; c < 4; c++) put(tomato, V2.x0 + 0.75 + c * 0.85, 0.5, V2.z0 + 2.85);
    put(fine(1.0, 0.875, 0.5, (m) => {
      m.box(-0.25, 0, -0.1875, 0.25, 0.5, 0.1875, 0x7fb3d9);
      m.box(0.25, 0.25, -0.0625, 0.5, 0.375, 0.0625, 0x6fa3c9);
      m.box(-0.125, 0.5, -0.0625, 0.125, 0.75, 0.0625, 0x6fa3c9);
    }), V2.x1 + 0.6, 0, V2.z1 + 0.35, -0.5);
  }
  // pebble borders along the paths
  {
    // low, rounded edging stones in the path's own tones
    const peb = [0, 1, 2].map((v) => fine(0.375, 0.125, 0.25, (m) => m.box(-0.1875, 0, -0.125, 0.1875 - (v === 2 ? 0.0625 : 0), v === 1 ? 0.125 : 0.0625, 0.125, (i, j, k, x, y, z) => {
      if (Math.abs(x) > 0.12 && Math.abs(z) > 0.06) return undefined;
      return y > 0.07 ? 0xe9e1d4 : [0xdcd2c2, 0xd2c7b6, 0xe2d9ca][v];
    }), 0.0625, 0.5));
    let n = 0;
    for (const pl of L.paths) for (let s = 0; s < pl.length - 1; s++) {
      const [ax, az] = pl[s], [bx, bz] = pl[s + 1];
      const len = Math.hypot(bx - ax, bz - az), nx = -(bz - az) / len, nz = (bx - ax) / len;
      for (let d = 0.3; d < len; d += 0.75) {
        for (const side of [-1, 1]) {
          const jit = (hash3(n, s, side + 3) - 0.5) * 0.18;
          const x = ax + (bx - ax) * (d / len) + nx * side * (0.86 + jit), z = az + (bz - az) * (d / len) + nz * side * (0.86 + jit);
          n++;
          if (radial(x, z) > 0.93 || pathDist(x, z) < 0.72 || hash3(n, 7, 7) < 0.3) continue;
          if (blockedForDecor(x, z)) continue;
          put(peb[n % 3], x, 0, z, hash3(n, 1, 1) * 3);
        }
      }
    }
  }

  // ── mesh it all ───────────────────────────────────────────────────────────
  const worldGeo = meshGrid(g, { ao: 1 });
  const detailGeo = mergeGeos(detail);

  // ── tree foliage (own grid → sways as one) ────────────────────────────────
  const fg = new VoxelGrid({ cell: CELL, min: [T.x - 5.5, 3, T.z - 4.5], max: [T.x + 4.5, 11, T.z + 4.5] });
  const clusters = [
    [T.x, 7.0, T.z, 2.7, 2.0, 2.5], [T.x - 2.4, 6.1, T.z + 0.3, 1.8, 1.35, 1.7], [T.x + 1.7, 5.9, T.z + 0.9, 1.6, 1.3, 1.5],
    [T.x - 0.4, 8.5, T.z - 0.4, 2.0, 1.45, 1.9], [T.x + 0.6, 6.0, T.z - 1.7, 1.8, 1.35, 1.6], [T.x - 3.3, 5.6, T.z - 0.2, 1.2, 0.95, 1.15],
  ];
  for (const [cx, cy, cz, rx, ry, rz] of clusters) {
    fg.blob(cx, cy, cz, rx, ry, rz, (i, j, k, x, y, z, d) => {
      if (d > 0.82 && hash3(i, j, k) > 0.55) return undefined;
      const up = (y - cy) / ry;
      let c = up > 0.35 ? C.leaf3 : up > -0.2 ? C.leaf : up > -0.6 ? C.leaf2 : C.leaf4;
      const h = hash3(i, j + 3, k);
      if (h > 0.965 && d > 0.6) c = h > 0.985 ? 0xffb7c9 : 0xfff0a8;
      return jitter(c, 0.06, i, j, k);
    });
  }
  const foliageGeo = meshGrid(fg, { ao: 1 });
  const foliageSnowGeo = buildSnow(fg, true);
  const snowGeo = buildSnow(g);

  return {
    grid: g,
    worldGeo,
    detailGeo,
    foliageGeo,
    foliagePivot: new THREE.Vector3(T.x, 4.5, T.z),
    snowGeo,
    foliageSnowGeo,
    glassPanes,
    pond: { ...P, y: -0.16 },
    stream: S,
    radial,
    RX, RZ,
  };
}

/** Rope sag of the laundry line at t ∈ [0,1]. */
export function laundrySag(t) { return 0.32 * (1 - (2 * t - 1) ** 2); }

// keep pebbles / tufts off props
function blockedForDecor(x, z) {
  const L = LAYOUT;
  const inR = (r, p = 0) => x > r.x0 - p && x < r.x1 + p && z > r.z0 - p && z < r.z1 + p;
  if (inR(L.house, 0.3) || inR(L.porch, 0.2) || inR(L.dog, 0.2) || inR(L.shed, 0.3) || inR(L.veg, 0.2)) return true;
  if (z > L.porch.z1 - 0.1 && z < L.porch.z1 + 0.85 && x > L.porch.x0 && x < L.porch.x1) return true;
  if (((x - L.pond.x) / (L.pond.rx + 0.5)) ** 2 + ((z - L.pond.z) / (L.pond.rz + 0.5)) ** 2 < 1) return true;
  if (Math.abs(x - L.bridge.x) < L.bridge.w / 2 + 0.3 && z > L.bridge.z0 - 0.3 && z < L.bridge.z1 + 0.3) return true;
  if (Math.hypot(x - L.bed.x, z - L.bed.z) < L.bed.r + 0.4) return true;
  if (Math.hypot(x - L.tree.x, z - L.tree.z) < 1.4) return true;
  if (x > L.stream.x0 - 0.3 && Math.abs(z - L.stream.z) < 1.0) return true;
  return false;
}

function buildSnow(g, all = false) {
  const pos = [], nor = [], col = [], idx = [];
  let v = 0;
  const h = 0.1;
  const { nx, ny, nz, cell } = g;
  const tops = new Int16Array(nx * nz).fill(-1);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    for (let j = ny - 1; j >= 0; j--) if (g.solid(i, j, k)) { tops[k * nx + i] = j; break; }
  }
  const quad = (a, b, c, d, n, s) => {
    pos.push(...a, ...b, ...c, ...d);
    for (let q = 0; q < 4; q++) { nor.push(...n); col.push(s, s, s * 1.02); }
    idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
    v += 4;
  };
  const has = (i, k) => (i >= 0 && k >= 0 && i < nx && k < nz ? tops[k * nx + i] : -1);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
    const j = tops[k * nx + i];
    if (j < 0) continue;
    const hex = g.colorAt(i, j, k);
    const wy = g.min[1] + (j + 1) * cell;
    const lawn = !all && Math.abs(wy) < 0.01;
    if (lawn && fbm2(i * 0.18, k * 0.18, 41) < 0.36) continue;
    if (!all && (hex === 0x4f8a8a || wy < -0.1)) continue;
    if (all && hash3(i, j, k) < 0.25) continue;
    const x0 = g.min[0] + i * cell, x1 = x0 + cell, z0 = g.min[2] + k * cell, z1 = z0 + cell;
    const y1 = wy + h;
    const s = 0.93 + hash3(i, j, k) * 0.07;
    quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], s);
    const sides = [[1, 0, [x1, wy, z1], [x1, wy, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]], [-1, 0, [x0, wy, z0], [x0, wy, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]],
      [0, 1, [x0, wy, z1], [x1, wy, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]], [0, -1, [x1, wy, z0], [x0, wy, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]]];
    for (const [di, dk, a, b, c, d, n] of sides) if (has(i + di, k + dk) < j) quad(a, b, c, d, n, s * 0.9);
  }
  const geo = new THREE.BufferGeometry();
  const c = new THREE.Color();
  for (let q = 0; q < col.length; q += 3) { c.setRGB(col[q] * 0.97, col[q + 1] * 0.98, Math.min(1, col[q + 2]), THREE.SRGBColorSpace); col[q] = c.r; col[q + 1] = c.g; col[q + 2] = c.b; }
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setIndex(v > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
  return geo;
}

// ── animated / instanced props ───────────────────────────────────────────────

/** Front door leaf, pivot on its hinge edge (x = 0), opening inwards. */
export function doorModel() {
  const D = LAYOUT.door;
  return miniModel({
    cell: 0.125, size: [D.w * 2, D.h, 0.25], ao: 0.5,
    build: (m) => m.box(0, 0, -0.0625, D.w, D.h, 0.0625, (i, j, k, x, y) => {
      if (Math.hypot(x - D.w + 0.3, y - 1.1) < 0.08) return C.knob;
      const win = Math.abs(x - D.w / 2) < 0.35 && y > 1.45 && y < 1.95;
      if (win) return 0xffe3a6;
      const panel = (Math.abs(x - D.w / 2) < 0.55 && ((y > 0.25 && y < 1.2) || (y > 1.35 && y < 2.05))) && !win;
      return panel ? C.door2 : i % 2 ? C.door : 0xa06a45;
    }),
  });
}

/** Mailbox flag (pivot at its axle). */
export function flagModel() {
  return miniModel({
    cell: 0.0625, size: [0.125, 0.75, 0.5], ao: 0.4,
    build: (m) => {
      m.box(-0.03125, 0, -0.03125, 0.03125, 0.5, 0.03125, C.flag);
      m.box(-0.03125, 0.3125, 0, 0.03125, 0.5, 0.25, C.flag);
    },
  });
}

/** Clothes on the laundry line, one geometry (sways as a group). */
export function laundryModel() {
  const Ld = LAYOUT.laundry;
  const items = [];
  const cloth = (w, h, build) => miniModel({ cell: 0.0625, size: [w, h, 0.0625], ao: 0.3, build: (m) => m.box(-w / 2, 0, -0.03125, w / 2, h, 0.03125, build) });
  const shirt = cloth(0.875, 0.75, (i, j, k, x, y) => {
    if (y > 0.5 && Math.abs(x) > 0.3) return y > 0.6 ? 0x7fb0f4 : undefined; // sleeves
    if (Math.abs(x) > 0.3) return undefined;
    return Math.abs(y - 0.68) < 0.04 && Math.abs(x) < 0.08 ? undefined : 0x7fb0f4;
  });
  const towel = cloth(0.625, 0.875, (i, j, k, x, y) => (y < 0.15 || y > 0.72 ? 0xf7c0b0 : Math.floor(y / 0.125) % 2 ? 0xfff6e8 : 0xef9a86));
  const dress = cloth(0.75, 0.875, (i, j, k, x, y) => (Math.abs(x) < 0.12 + (0.875 - y) * 0.3 ? ((i + j) % 4 === 0 ? 0xfff6d0 : 0xf2c84b) : undefined));
  const sock = cloth(0.25, 0.375, (i, j, k, x, y) => (y < 0.125 && x < 0 ? undefined : y > 0.3 ? 0xffffff : 0xd96570));
  const kerchief = cloth(0.5, 0.375, (i, j, k, x, y) => (Math.abs(x) < y * 1.3 ? ((i + j) % 3 ? 0xb49ae6 : 0xd4c3f2) : undefined));
  const spots = [[0.12, shirt], [0.34, towel], [0.52, sock], [0.6, sock], [0.76, dress], [0.92, kerchief]];
  const pin = miniModel({ cell: 0.0625, size: [0.0625, 0.125, 0.125], ao: 0, build: (m) => m.box(-0.03125, 0, -0.0625, 0.03125, 0.125, 0.0625, 0xc9a77a) });
  for (const [t, geo] of spots) {
    const x = Ld.x0 + (Ld.x1 - Ld.x0) * t, y = Ld.y - laundrySag(t);
    geo.computeBoundingBox();
    const hgt = geo.boundingBox.max.y;
    items.push(placed(geo, x, y - hgt - 0.02, 0));
    items.push(placed(pin, x, y - 0.08, 0.03));
  }
  return mergeGeos(items); // positions relative to (0,0,Ld.z): caller places the group
}

/** A tiny letter (for the mail run). */
export function letterModel() {
  return miniModel({
    cell: 0.0625, size: [0.5, 0.375, 0.0625], ao: 0.2,
    build: (m) => m.box(-0.25, 0, -0.03125, 0.25, 0.3125, 0.03125, (i, j, k, x, y) => (Math.abs(Math.abs(x) * 0.8 - (0.3125 - y)) < 0.04 ? 0xd9c4a0 : Math.hypot(x - 0.12, y - 0.2) < 0.05 ? C.mail : 0xfffaf0)),
  });
}

/** Butterfly wing (instanced in pairs). Hinge on x = 0, wing spreads to +x. */
export function wingModel() {
  return miniModel({
    cell: 0.0625, size: [0.75, 0.0625, 0.5], ao: 0, center: false,
    build: (m) => m.box(-0.375, 0, -0.25, 0.375, 0.0625, 0.25, (i, j, k, x, y, z) => {
      const u = x + 0.375; // 0..0.75 from the hinge
      if (u < 0.0625) return undefined;
      const fore = z < 0 && Math.hypot(u - 0.3, z + 0.08) < 0.28;
      const hind = z >= 0 && Math.hypot(u - 0.2, z - 0.02) < 0.2;
      if (!fore && !hind) return undefined;
      const rim = fore ? Math.hypot(u - 0.3, z + 0.08) > 0.2 : Math.hypot(u - 0.2, z - 0.02) > 0.13;
      return rim ? 0x4a3a52 : 0xffffff; // tinted per instance
    }),
  });
}

const FLOWER_COLS = [0xf28fb0, 0xf2c84b, 0xb49ae6, 0xfffaf0, 0x7fb0f4, 0xe86f6f];
export const FLOWER_KINDS = 9; // 6 classic + hollyhock, lavender, low clump

/** Flower species as mini voxel models (cell 0.125), indices 0..8. */
export function flowerModels() {
  const mk = (petal, center, kind) => miniModel({
    cell: 0.125, size: [0.625, 0.875, 0.625], ao: 0.6,
    build: (m) => {
      const s = 0.125;
      m.box(-s / 2, 0, -s / 2, s / 2, kind === 'tall' ? 0.625 : 0.5, s / 2, 0x5fae48);
      const y = kind === 'tall' ? 0.625 : 0.5;
      if (kind === 'tulip') {
        m.box(-s * 1.5, y - s, -s * 1.5, s * 1.5, y + s * 2, s * 1.5, petal);
        m.clear(-s / 2, y + s, -s / 2, s / 2, y + s * 2, s / 2);
      } else {
        m.box(-s * 1.5, y, -s / 2, s * 1.5, y + s, s / 2, petal);
        m.box(-s / 2, y, -s * 1.5, s / 2, y + s, s * 1.5, petal);
        m.box(-s / 2, y, -s / 2, s / 2, y + s, s / 2, center);
      }
      m.box(s / 2, 0.125, -s / 2, s * 1.5, 0.25, s / 2, 0x6fbf55);
    },
  });
  const list = FLOWER_COLS.map((c, n) => mk(c, n === 1 ? 0xf08a3c : 0xffe07a, n % 3 === 0 ? 'tulip' : n % 3 === 1 ? 'daisy' : 'tall'));
  // hollyhock: a tall spire of blossoms
  list.push(miniModel({
    cell: 0.125, size: [0.625, 1.75, 0.625], ao: 0.6,
    build: (m) => {
      m.box(-0.0625, 0, -0.0625, 0.0625, 1.625, 0.0625, 0x5fae48);
      for (let y = 0.5; y < 1.6; y += 0.25) {
        const w = y > 1.3 ? 0.0625 : 0.1875;
        m.box(-w, y, -w, w, y + 0.125, w, y > 1.3 ? 0x8fd36a : (Math.round(y * 4) % 2 ? 0xf7a8c4 : 0xf28fb0));
      }
      m.box(0.0625, 0.25, -0.0625, 0.25, 0.375, 0.0625, 0x6fbf55);
      m.box(-0.25, 0.375, -0.0625, -0.0625, 0.5, 0.0625, 0x6fbf55);
    },
  }));
  // lavender: a few purple spikes
  list.push(miniModel({
    cell: 0.0625, size: [0.5, 0.875, 0.5], ao: 0.5,
    build: (m) => {
      for (const [x, z, h] of [[0, 0, 0.8], [0.125, 0.0625, 0.65], [-0.125, -0.0625, 0.7], [0.0625, -0.125, 0.55], [-0.0625, 0.125, 0.6]]) {
        m.box(x, 0, z, x + 0.0625, h - 0.25, z + 0.0625, 0x7fae8a);
        m.box(x, h - 0.25, z, x + 0.0625, h, z + 0.0625, (i, j) => (j % 2 ? 0x9b7fd4 : 0xb49ae6));
      }
    },
  }));
  // low clump: a cushion of tiny white / blue flowers
  list.push(miniModel({
    cell: 0.0625, size: [0.625, 0.3125, 0.625], ao: 0.5,
    build: (m) => m.blob(0, 0.1, 0, 0.28, 0.17, 0.28, (i, j, k, x, y, z, d) => (y > 0.12 && hash3(i, j, k) > 0.55 ? (hash3(i, 2, k) > 0.5 ? 0xffffff : 0x9cc0f4) : hash3(i, j, k) > 0.5 ? 0x6fbf55 : 0x5fae48)),
  }));
  return list;
}

export function grassModel() {
  return miniModel({
    cell: 0.0625, size: [0.375, 0.5, 0.375], ao: 0.4,
    build: (m) => {
      const s = 0.0625;
      m.box(-s * 2, 0, 0, -s, s * 5, s, 0x74bb4e);
      m.box(0, 0, -s, s, s * 7, 0, 0x86c95a);
      m.box(s * 2, 0, s, s * 3, s * 4, s * 2, 0x6aae46);
    },
  });
}

/** Scatter positions for flowers / grass tufts that avoid props and paths. */
export function scatter(seed, isFree) {
  const rng = mulberry32(seed);
  const L = LAYOUT;
  const flowers = [];
  const add = (x, z, type, s) => { if (radial(x, z) < 0.93) flowers.push({ x, z, type: type ?? Math.floor(rng() * 6), phase: rng() * 6.28, s: s ?? 0.85 + rng() * 0.35 }); };
  // porch planters: mixed heights (hollyhocks at the back, clumps at the front)
  const Po = L.porch, St = L.steps;
  for (const [x0, x1] of [[Po.x0 + 0.3, St.x0 - 0.5], [St.x1 + 0.5, Po.x1 - 0.3]]) {
    for (let x = x0; x < x1; x += 0.42) {
      add(x + (rng() - 0.5) * 0.1, Po.z1 + 0.22, rng() < 0.5 ? 6 : 2, 0.8 + rng() * 0.2);
      if (rng() < 0.8) add(x + 0.2, Po.z1 + 0.42, rng() < 0.5 ? 0 : 1, 0.75);
    }
  }
  // the round bed: tall centre → mid ring → low edge
  const B = L.bed;
  for (let n = 0; n < 5; n++) { const a = rng() * 6.28, r = rng() * 0.45; add(B.x + Math.cos(a) * r, B.z + Math.sin(a) * r, 6, 0.9 + rng() * 0.25); }
  for (let a = 0; a < 6.28; a += 0.55) add(B.x + Math.cos(a) * 0.85, B.z + Math.sin(a) * 0.85, [7, 2, 5, 0][Math.floor(rng() * 4)]);
  for (let a = 0.2; a < 6.28; a += 0.4) add(B.x + Math.cos(a) * 1.3, B.z + Math.sin(a) * 1.3, rng() < 0.6 ? 8 : [1, 3, 4][Math.floor(rng() * 3)], 0.8);
  // inside the fence line
  for (let x = -17; x < 17; x += 0.45 + rng() * 0.35) {
    if (x > L.gate.x0 - 0.9 && x < L.gate.x1 + 0.9) continue;
    const z = L.fenceZ - 0.45 - rng() * 0.4;
    if (isFree && !isFree(x, z)) continue;
    add(x, z, rng() < 0.15 ? 6 : rng() < 0.3 ? 7 : undefined);
  }
  // around the tree, the pond, the veggie bed, the shed and the pet house
  for (let n = 0; n < 12; n++) { const a = rng() * 6.28; add(L.tree.x + Math.cos(a) * (1.4 + rng()), L.tree.z + Math.sin(a) * (1.4 + rng())); }
  for (let n = 0; n < 12; n++) {
    const a = -0.6 + rng() * 3.0;
    const x = L.pond.x + Math.cos(a) * (L.pond.rx + 0.85), z = L.pond.z - Math.sin(a) * (L.pond.rz + 0.8);
    if (isFree && !isFree(x, z)) continue;
    add(x, z, n % 3 === 0 ? 7 : 5 - (n % 2) * 3);
  }
  for (let n = 0; n < 7; n++) add(L.veg.x1 + 0.35 + rng() * 0.4, L.veg.z0 - 0.4 + rng() * 2.6, 2);
  for (let n = 0; n < 6; n++) add(L.shed.x0 + 0.3 + rng() * 2.8, L.shed.z1 + 0.35 + rng() * 0.25, rng() < 0.5 ? 7 : 8);
  for (let n = 0; n < 5; n++) add(L.dog.x1 + 0.3 + rng() * 0.3, L.dog.z0 + 0.6 + rng() * 2.4, rng() < 0.5 ? 0 : 8);
  // wildflower patches on the lawn edges
  for (let n = 0; n < 12; n++) add(-16 + rng() * 3, -1.6 + rng() * 2.6);
  for (let n = 0; n < 10; n++) add(14.5 + rng() * 2.2, -3.2 + rng() * 2.4);

  const tufts = [];
  for (let n = 0; n < 420; n++) {
    const x = (rng() * 2 - 1) * RX, z = (rng() * 2 - 1) * RZ;
    if (radial(x, z) > 0.95 || blockedForDecor(x, z)) continue;
    if (isFree && !isFree(x, z) && radial(x, z) < 0.8) continue;
    if (Math.abs(x - 2) < 6 && Math.abs(z - 2) < 4 && rng() < 0.6) continue;
    tufts.push({ x, z, r: rng() * 6.28, s: 0.7 + rng() * 0.7, phase: rng() * 6.28 });
  }
  return { flowers, tufts };
}

/** Lily pads + a cattail model for the pond. */
export function lilyModel(flower) {
  return miniModel({
    cell: 0.125, size: [1.0, 0.5, 1.0], ao: 0.5,
    build: (m) => {
      m.box(-0.5, 0, -0.5, 0.5, 0.0625 * 2, 0.5, (i, j, k, x, y, z) => {
        const d = Math.hypot(x, z);
        if (d > 0.46) return undefined;
        if (x > 0 && Math.abs(z) < 0.07) return undefined;
        return d > 0.32 ? 0x5fae48 : 0x74c057;
      });
      if (flower) {
        m.box(-0.19, 0.125, -0.19, 0.19, 0.25, 0.19, 0xf7a8c4);
        m.box(-0.06, 0.25, -0.06, 0.06, 0.375, 0.06, 0xffe07a);
      }
    },
  });
}

export function cattailModel() {
  return miniModel({
    cell: 0.125, size: [0.75, 2.0, 0.75], ao: 0.5,
    build: (m) => {
      const s = 0.125;
      for (const [x, z, h] of [[0, 0, 1.5], [0.25, 0.125, 1.25], [-0.25, -0.125, 1.0]]) {
        m.box(x, 0, z, x + s, h, z + s, 0x6aae46);
        m.box(x, h - 0.5, z, x + s, h - 0.125, z + s, 0x8a5a3b);
      }
      m.box(-0.375, 0, 0, -0.25, 0.75, s, 0x86c95a);
    },
  });
}

/** Lantern head: dark frame + warm glass (glass glows through a vertex-colour emissive). */
export function lanternModel() {
  return miniModel({
    cell: 0.0625, size: [0.75, 1.0, 0.75], ao: 0.35,
    build: (m) => {
      const s = 0.0625, w = 0.25;
      m.box(-w - s, 0, -w - s, w + s, s * 2, w + s, 0x3f3d4c);
      m.box(-w, s * 2, -w, w, 0.56, w, 0xffe3a6);
      for (const x of [-w - s, w]) for (const z of [-w - s, w]) m.box(x, s * 2, z, x + s, 0.56, z + s, 0x3f3d4c);
      m.box(-w - s * 2, 0.56, -w - s * 2, w + s * 2, 0.56 + s, w + s * 2, 0x3f3d4c);
      m.box(-w, 0.56 + s, -w, w, 0.56 + s * 2, w, 0x4a4757);
      m.box(-w + s * 1.5, 0.56 + s * 2, -w + s * 1.5, w - s * 1.5, 0.56 + s * 3, w - s * 1.5, 0x4a4757);
      m.box(-s, 0.56 + s * 3, -s, s, 0.56 + s * 5, s, 0x3f3d4c);
    },
  });
}

export { C as PALETTE, mix as mixHex };
