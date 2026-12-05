// Voxel toolkit for the 家園 diorama (GPL-3.0-only).
// A dense voxel grid addressed in world units, plus a face-culling mesher that
// bakes per-vertex ambient occlusion (the classic "0fps" corner rule) and a
// tiny deterministic colour jitter into vertex colours. Everything static in
// the garden is built through this, so the whole island renders in a handful
// of draw calls.

import * as THREE from '../../vendor/three/three.module.min.js';

// ── deterministic noise / colour helpers ─────────────────────────────────────

export function hash3(x, y, z) {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Smooth 2D value noise in [0,1]. */
export function noise2(x, z, seed = 0) {
  const xi = Math.floor(x), zi = Math.floor(z);
  const xf = x - xi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = zf * zf * (3 - 2 * zf);
  const a = hash3(xi, seed, zi), b = hash3(xi + 1, seed, zi);
  const c = hash3(xi, seed, zi + 1), d = hash3(xi + 1, seed, zi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

export function fbm2(x, z, seed = 0) {
  return noise2(x, z, seed) * 0.6 + noise2(x * 2.1, z * 2.1, seed + 7) * 0.3 + noise2(x * 4.3, z * 4.3, seed + 13) * 0.1;
}

/** Multiply an 0xRRGGBB colour's brightness by k (clamped). */
export function shade(hex, k) {
  const r = Math.min(255, Math.round(((hex >> 16) & 255) * k));
  const g = Math.min(255, Math.round(((hex >> 8) & 255) * k));
  const b = Math.min(255, Math.round((hex & 255) * k));
  return (r << 16) | (g << 8) | b;
}

export function mix(a, b, t) {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  return (Math.round(ar + (br - ar) * t) << 16) | (Math.round(ag + (bg - ag) * t) << 8) | Math.round(ab + (bb - ab) * t);
}

/** Deterministic per-voxel brightness wobble so flat areas read as hand-placed. */
export function jitter(hex, amt, x, y, z) {
  return shade(hex, 1 + (hash3(x, y, z) - 0.5) * 2 * amt);
}

// ── grid ─────────────────────────────────────────────────────────────────────

const SOLID = 0x1000000;

export class VoxelGrid {
  /**
   * @param {object} o  cell: world size of one voxel; min/max: world-space bounds
   */
  constructor({ cell, min, max }) {
    this.cell = cell;
    this.min = min.slice();
    this.nx = Math.ceil((max[0] - min[0]) / cell);
    this.ny = Math.ceil((max[1] - min[1]) / cell);
    this.nz = Math.ceil((max[2] - min[2]) / cell);
    this.data = new Uint32Array(this.nx * this.ny * this.nz);
  }
  // world → cell index (floor), so a box [x0,x1) covers cells whose centre lies inside
  ci(x) { return Math.floor((x - this.min[0]) / this.cell + 1e-6); }
  cj(y) { return Math.floor((y - this.min[1]) / this.cell + 1e-6); }
  ck(z) { return Math.floor((z - this.min[2]) / this.cell + 1e-6); }
  // cell → world centre
  wx(i) { return this.min[0] + (i + 0.5) * this.cell; }
  wy(j) { return this.min[1] + (j + 0.5) * this.cell; }
  wz(k) { return this.min[2] + (k + 0.5) * this.cell; }

  inside(i, j, k) { return i >= 0 && j >= 0 && k >= 0 && i < this.nx && j < this.ny && k < this.nz; }
  idx(i, j, k) { return (j * this.nz + k) * this.nx + i; }
  setCell(i, j, k, hex) {
    if (!this.inside(i, j, k)) return;
    this.data[this.idx(i, j, k)] = hex == null ? 0 : (hex & 0xffffff) | SOLID;
  }
  getCell(i, j, k) {
    if (!this.inside(i, j, k)) return 0;
    return this.data[this.idx(i, j, k)];
  }
  solid(i, j, k) { return this.getCell(i, j, k) !== 0; }
  colorAt(i, j, k) { return this.getCell(i, j, k) & 0xffffff; }

  /** Fill world box [x0,x1)×[y0,y1)×[z0,z1). colour: hex | (i,j,k,wx,wy,wz)=>hex|null */
  box(x0, y0, z0, x1, y1, z1, color) {
    const i0 = this.ci(Math.min(x0, x1)), i1 = this.ci(Math.max(x0, x1));
    const j0 = this.cj(Math.min(y0, y1)), j1 = this.cj(Math.max(y0, y1));
    const k0 = this.ck(Math.min(z0, z1)), k1 = this.ck(Math.max(z0, z1));
    const fn = typeof color === 'function';
    for (let j = j0; j < j1; j++)
      for (let k = k0; k < k1; k++)
        for (let i = i0; i < i1; i++) {
          const c = fn ? color(i, j, k, this.wx(i), this.wy(j), this.wz(k)) : color;
          if (c === undefined) continue;
          this.setCell(i, j, k, c);
        }
  }
  clear(x0, y0, z0, x1, y1, z1) { this.box(x0, y0, z0, x1, y1, z1, null); }

  /** Voxelised ellipsoid centred at (cx,cy,cz) with radii (rx,ry,rz). */
  blob(cx, cy, cz, rx, ry, rz, color) {
    const fn = typeof color === 'function';
    this.box(cx - rx, cy - ry, cz - rz, cx + rx, cy + ry, cz + rz, (i, j, k, x, y, z) => {
      const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 + ((z - cz) / rz) ** 2;
      if (d > 1) return undefined;
      return fn ? color(i, j, k, x, y, z, d) : color;
    });
  }

  /** Set a single voxel at a world point. */
  point(x, y, z, color) { this.setCell(this.ci(x), this.cj(y), this.ck(z), color); }

  /** Topmost solid cell's top face height at a world (x,z), or -Infinity. */
  topAt(x, z) {
    const i = this.ci(x), k = this.ck(z);
    for (let j = this.ny - 1; j >= 0; j--) if (this.solid(i, j, k)) return this.min[1] + (j + 1) * this.cell;
    return -Infinity;
  }
}

// ── mesher ───────────────────────────────────────────────────────────────────

// Six faces: axis, sign, and the 4 corner (u,v) pairs in CCW order seen from outside.
const FACES = [];
for (let axis = 0; axis < 3; axis++) {
  for (const sign of [1, -1]) {
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    let corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
    // Orientation check: (c1-c0) × (c2-c0) must point along the face normal.
    const p = (c) => { const r = [0, 0, 0]; r[u] = c[0]; r[v] = c[1]; return r; };
    const a = p(corners[0]), b = p(corners[1]), c = p(corners[2]);
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    if (Math.sign(cr[axis]) !== sign) corners = corners.slice().reverse();
    const n = [0, 0, 0]; n[axis] = sign;
    FACES.push({ axis, sign, u, v, corners, n });
  }
}

// Brightness per AO level (0 = fully occluded corner … 3 = open). Top faces get
// a touch of extra light, bottoms a touch less — a cheap "sky occlusion" read.
const AO_CURVE = [0.5, 0.68, 0.84, 1.0];

const _c = new THREE.Color();

/**
 * Build a BufferGeometry (position/normal/color + index) for every exposed face.
 * opts.ao: AO strength 0..1. opts.filter(i,j,k,hex) → false to skip a voxel.
 * opts.offset: world offset added to positions (to centre a model).
 */
export function meshGrid(grid, opts = {}) {
  const ao = opts.ao ?? 1;
  const filter = opts.filter || null;
  const off = opts.offset || [0, 0, 0];
  const { nx, ny, nz, cell, data } = grid;
  const pos = [], nor = [], col = [], idx = [];
  let vcount = 0;
  const solid = (i, j, k) => (i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz ? data[(j * nz + k) * nx + i] !== 0 : false);
  const q = [0, 0, 0];
  const aoLv = [0, 0, 0, 0];

  for (let j = 0; j < ny; j++) {
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < nx; i++) {
        const val = data[(j * nz + k) * nx + i];
        if (!val) continue;
        const hex = val & 0xffffff;
        if (filter && filter(i, j, k, hex) === false) continue;
        const base = [i, j, k];
        for (let f = 0; f < 6; f++) {
          const F = FACES[f];
          const ni = i + F.n[0], nj = j + F.n[1], nk = k + F.n[2];
          if (solid(ni, nj, nk)) continue;
          _c.setHex(hex); // sRGB → linear working space
          const tilt = F.axis === 1 ? (F.sign > 0 ? 1.04 : 0.8) : 1;
          for (let c = 0; c < 4; c++) {
            const [cu, cv] = F.corners[c];
            // AO: sample the 3 voxels around this corner in the neighbour layer
            const du = cu ? 1 : -1, dv = cv ? 1 : -1;
            q[0] = ni; q[1] = nj; q[2] = nk; q[F.u] += du;
            const s1 = solid(q[0], q[1], q[2]);
            q[0] = ni; q[1] = nj; q[2] = nk; q[F.v] += dv;
            const s2 = solid(q[0], q[1], q[2]);
            q[0] = ni; q[1] = nj; q[2] = nk; q[F.u] += du; q[F.v] += dv;
            const s3 = solid(q[0], q[1], q[2]);
            const lv = s1 && s2 ? 0 : 3 - (s1 + s2 + s3);
            aoLv[c] = lv;
            const b = (1 - ao + ao * AO_CURVE[lv]) * tilt;
            // corner position
            const p = [base[0], base[1], base[2]];
            p[F.axis] += F.sign > 0 ? 1 : 0;
            p[F.u] += cu; p[F.v] += cv;
            pos.push(grid.min[0] + p[0] * cell + off[0], grid.min[1] + p[1] * cell + off[1], grid.min[2] + p[2] * cell + off[2]);
            nor.push(F.n[0], F.n[1], F.n[2]);
            col.push(_c.r * b, _c.g * b, _c.b * b);
          }
          // flip the quad diagonal along the brighter pair to avoid AO streaks
          if (aoLv[0] + aoLv[2] >= aoLv[1] + aoLv[3]) idx.push(vcount, vcount + 1, vcount + 2, vcount, vcount + 2, vcount + 3);
          else idx.push(vcount + 1, vcount + 2, vcount + 3, vcount + 1, vcount + 3, vcount);
          vcount += 4;
        }
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(vcount > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
  g.computeBoundingSphere();
  return g;
}

/** Convenience: a small model grid built by a callback, meshed and centred on its base. */
export function miniModel({ cell, size, build, ao = 1, center = true }) {
  const [sx, sy, sz] = size;
  const grid = new VoxelGrid({ cell, min: [-sx / 2, 0, -sz / 2], max: [sx / 2, sy, sz / 2] });
  build(grid);
  return meshGrid(grid, { ao, offset: center ? [0, 0, 0] : [sx / 2, 0, sz / 2] });
}

/** A transformed copy of a model geometry (rotate about y, then translate). */
export function placed(geo, x, y, z, ry = 0, s = 1) {
  const g = geo.clone();
  if (s !== 1) g.scale(s, s, s);
  if (ry) g.rotateY(ry);
  g.translate(x, y, z);
  return g;
}

/**
 * Concatenate indexed position/normal/color geometries into one, so a whole
 * family of small static props costs a single draw call.
 */
export function mergeGeos(list) {
  let nv = 0, ni = 0;
  for (const g of list) { nv += g.attributes.position.count; ni += g.index ? g.index.count : g.attributes.position.count; }
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), col = new Float32Array(nv * 3);
  const idx = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  let vo = 0, io = 0;
  for (const g of list) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array, vo * 3);
    nor.set(g.attributes.normal.array, vo * 3);
    col.set(g.attributes.color.array, vo * 3);
    if (g.index) { const a = g.index.array; for (let q = 0; q < a.length; q++) idx[io + q] = a[q] + vo; io += a.length; }
    else { for (let q = 0; q < n; q++) idx[io + q] = vo + q; io += n; }
    vo += n;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.computeBoundingSphere();
  return out;
}
