// Navigation for the garden pets (GPL-3.0-only).
// A 0.25-unit occupancy grid baked from the island layout (props padded by the
// pets' footprint), with "walkways" that stay open even where a pad would
// close them (the dock over the water, the arched bridge, the pet-house door).
// Paths: 8-connected A* → string-pulled with line-of-sight, so pets walk in
// natural straight runs and curves instead of zig-zagging cell to cell.

import { LAYOUT, radial, heightAt } from './world.js';

const RES = 0.25;
const PAD = 0.7; // pet footprint radius (≈ half a 0.13-voxel pet body) + a hair

function blockedAt(x, z) {
  const L = LAYOUT;
  // walkways first: always open
  const Dk = L.dock, Br = L.bridge, Dg = L.dog;
  if (x > Dk.x0 - 0.4 && x < Dk.x1 - 0.55 && Math.abs(z - Dk.z) < 0.13) return false;
  if (Math.abs(x - Br.x) < 0.13 && z > Br.z0 - 0.5 && z < Br.z1 + 0.5) return false;
  if (Math.abs(x - Dg.doorX) < 0.13 && z > Dg.z0 + 1.2 && z < Dg.z1 + 0.8) return false;

  if (radial(x, z) > 0.86) return true;
  if (z > L.fenceZ - 0.85) return true;
  const rect = (x0, z0, x1, z1, p = PAD) => x > x0 - p && x < x1 + p && z > z0 - p && z < z1 + p;
  const circ = (cx, cz, r, p = PAD) => (x - cx) ** 2 + (z - cz) ** 2 < (r + p) ** 2;

  // cottage + porch
  const H = L.house, Po = L.porch, St = L.steps, Ca = L.canopy, D = L.door;
  if (rect(H.x0, H.z0, H.x1, H.z1, 0.8)) return true;
  if (rect(Po.x0, Po.z1 - 0.25, St.x0, Po.z1, 0.6)) return true; // front rails
  if (rect(St.x1, Po.z1 - 0.25, Po.x1, Po.z1, 0.6)) return true;
  if (rect(Po.x0, Po.z0, Po.x0 + 0.25, Po.z1, 0.6) || rect(Po.x1 - 0.25, Po.z0, Po.x1, Po.z1, 0.6)) return true;
  if (rect(Po.x0, Po.z1, St.x0 - 0.25, Po.z1 + 0.75) || rect(St.x1 + 0.25, Po.z1, Po.x1, Po.z1 + 0.75)) return true; // planters
  if (circ(Ca.x0 + 0.375, Po.z1 - 0.125, 0.15, 0.5) || circ(Ca.x1 - 0.375, Po.z1 - 0.125, 0.15, 0.5)) return true;
  if (circ(D.x - 1.4, H.z1 + 0.45, 0.3, 0.5) || circ(D.x + 1.4, H.z1 + 0.45, 0.3, 0.5) || circ(Po.x0 + 0.55, Po.z1 - 0.6, 0.3, 0.5)) return true;
  if (circ(St.x0 - 0.45, St.z1 + 0.35, 0.3)) return true;
  const W = L.woodpile;
  if (rect(W.x0, W.z0 - 0.25, W.x1 + 0.25, W.z1 + 0.25)) return true;
  if (circ(-2.6, -8.6, 0.35) || circ(L.barrel.x, L.barrel.z, 0.47)) return true;
  const Ld = L.laundry;
  if (circ(Ld.x0, Ld.z, 0.12) || circ(Ld.x1, Ld.z, 0.12)) return true;

  // pet house walls (the inside is open)
  const hw = Dg.doorW / 2;
  if (rect(Dg.x0, Dg.z0, Dg.x1, Dg.z0 + 0.25) || rect(Dg.x0, Dg.z0, Dg.x0 + 0.25, Dg.z1) || rect(Dg.x1 - 0.25, Dg.z0, Dg.x1, Dg.z1)) return true;
  if (rect(Dg.x0, Dg.z1 - 0.25, Dg.doorX - hw, Dg.z1) || rect(Dg.doorX + hw, Dg.z1 - 0.25, Dg.x1, Dg.z1)) return true;
  if (circ(L.bowl.x, L.bowl.z, 0.36)) return true;

  // shed, tree, swing, lanterns, mailbox
  const Sh = L.shed;
  if (rect(Sh.x0, Sh.z0, Sh.x1, Sh.z1)) return true;
  if (circ(Sh.x1 + 0.2, -9.4, 0.2) || circ(Sh.x0 + 0.6, Sh.z1 + 0.5, 0.3)) return true;
  if (circ(L.tree.x, L.tree.z, 1.05)) return true;
  const Sw = L.swing;
  if (rect(Sw.x - Sw.w / 2 - 0.1, Sw.z - 0.75, Sw.x + Sw.w / 2 + 0.1, Sw.z + 0.75, 0.45)) return true;
  if (circ(L.gardenLantern.x, L.gardenLantern.z, 0.15) || circ(L.lamp.x, L.lamp.z, 0.3) || circ(L.mailbox.x, L.mailbox.z, 0.45)) return true;

  // water
  const P = L.pond, S = L.stream;
  if (((x - P.x) / (P.rx + PAD + 0.3)) ** 2 + ((z - P.z) / (P.rz + PAD + 0.3)) ** 2 < 1) return true;
  if (x > S.x0 - 0.4 && Math.abs(z - S.z) < S.w * 0.7 + PAD) return true;
  if (Math.abs(x - Br.x) < Br.w / 2 + PAD && z > Br.z0 - 0.2 && z < Br.z1 + 0.2) return true; // bridge rails (walkway reopened above)
  if (circ(L.dockLantern.x, L.dockLantern.z, 0.1)) return true;

  // beds, bench, rocks, bushes
  const V = L.veg;
  if (rect(V.x0, V.z0, V.x1, V.z1, 0.6) || circ(V.x1 + 0.6, V.z1 + 0.35, 0.35)) return true;
  if (circ(L.bed.x, L.bed.z, L.bed.r + 0.3)) return true;
  const Bn = L.bench;
  if (rect(Bn.x - Bn.w / 2, Bn.z - 0.75, Bn.x + Bn.w / 2, Bn.z + 0.75)) return true;
  for (const [rx, rz, r] of L.rocks) if (circ(rx, rz, r)) return true;
  for (const [bx, bz, r] of [[-14.3, -5.6, 1.0], [-2.6, -11.4, 0.85], [3.3, -12.3, 0.8], [-14.6, -10.4, 0.75], [-1.9, -12.0, 0.3]]) if (circ(bx, bz, r)) return true;
  return false;
}

export function createNav() {
  const RX = LAYOUT.RX, RZ = LAYOUT.RZ;
  const x0 = -RX, z0 = -RZ;
  const nx = Math.ceil((2 * RX) / RES), nz = Math.ceil((2 * RZ) / RES);
  const grid = new Uint8Array(nx * nz);
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) grid[k * nx + i] = blockedAt(x0 + (i + 0.5) * RES, z0 + (k + 0.5) * RES) ? 1 : 0;

  const ci = (x) => Math.floor((x - x0) / RES), ck = (z) => Math.floor((z - z0) / RES);
  const cx = (i) => x0 + (i + 0.5) * RES, cz = (k) => z0 + (k + 0.5) * RES;
  const freeCell = (i, k) => i >= 0 && k >= 0 && i < nx && k < nz && grid[k * nx + i] === 0;
  const free = (x, z) => freeCell(ci(x), ck(z));

  function los(ax, az, bx, bz) {
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 0.1));
    for (let s = 0; s <= n; s++) {
      const t = s / n;
      if (!free(ax + (bx - ax) * t, az + (bz - az) * t)) return false;
    }
    return true;
  }

  function nearest(x, z, maxR = 4) {
    if (free(x, z)) return [x, z];
    const i0 = ci(x), k0 = ck(z);
    for (let r = 1; r <= maxR / RES; r++) {
      let best = null, bd = Infinity;
      for (let dk = -r; dk <= r; dk++) for (let di = -r; di <= r; di++) {
        if (Math.max(Math.abs(di), Math.abs(dk)) !== r) continue;
        if (!freeCell(i0 + di, k0 + dk)) continue;
        const d = di * di + dk * dk;
        if (d < bd) { bd = d; best = [cx(i0 + di), cz(k0 + dk)]; }
      }
      if (best) return best;
    }
    return null;
  }

  // binary-heap A*
  const g = new Float32Array(nx * nz), came = new Int32Array(nx * nz), seen = new Uint32Array(nx * nz);
  let stamp = 0;
  function astar(si, sk, ti, tk) {
    stamp++;
    const heap = [], f = [];
    const push = (n, fv) => {
      heap.push(n); f.push(fv);
      let c = heap.length - 1;
      while (c > 0) { const p = (c - 1) >> 1; if (f[p] <= f[c]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; [f[p], f[c]] = [f[c], f[p]]; c = p; }
    };
    const pop = () => {
      const top = heap[0];
      const ln = heap.pop(), lf = f.pop();
      if (heap.length) {
        heap[0] = ln; f[0] = lf;
        let c = 0;
        for (;;) {
          const l = c * 2 + 1, r = l + 1;
          let m = c;
          if (l < heap.length && f[l] < f[m]) m = l;
          if (r < heap.length && f[r] < f[m]) m = r;
          if (m === c) break;
          [heap[m], heap[c]] = [heap[c], heap[m]]; [f[m], f[c]] = [f[c], f[m]]; c = m;
        }
      }
      return top;
    };
    const h = (i, k) => { const dx = Math.abs(i - ti), dk = Math.abs(k - tk); return Math.max(dx, dk) + 0.414 * Math.min(dx, dk); };
    const s = sk * nx + si, t = tk * nx + ti;
    g[s] = 0; came[s] = -1; seen[s] = stamp;
    push(s, h(si, sk));
    let iter = 0;
    while (heap.length && iter++ < 40000) {
      const n = pop();
      if (n === t) break;
      const i = n % nx, k = (n / nx) | 0;
      for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) {
        if (!di && !dk) continue;
        const ii = i + di, kk = k + dk;
        if (!freeCell(ii, kk)) continue;
        if (di && dk && (!freeCell(i + di, k) || !freeCell(i, k + dk))) continue; // no corner cutting
        const m = kk * nx + ii;
        const ng = g[n] + (di && dk ? 1.414 : 1);
        if (seen[m] === stamp && ng >= g[m]) continue;
        seen[m] = stamp; g[m] = ng; came[m] = n;
        push(m, ng + h(ii, kk));
      }
    }
    if (seen[t] !== stamp) return null;
    const out = [];
    for (let n = t; n !== -1; n = came[n]) out.push([cx(n % nx), cz((n / nx) | 0)]);
    return out.reverse();
  }

  /** Path from (ax,az) to (bx,bz) as a list of waypoints (excluding the start). */
  function path(ax, az, bx, bz) {
    const end = nearest(bx, bz) || [bx, bz];
    if (los(ax, az, end[0], end[1])) return [end];
    const start = free(ax, az) ? [ax, az] : nearest(ax, az) || [ax, az];
    const raw = astar(ci(start[0]), ck(start[1]), ci(end[0]), ck(end[1]));
    if (!raw) return [end];
    raw[raw.length - 1] = end;
    // string pulling
    const out = [];
    let cur = [ax, az], idx = 0;
    while (idx < raw.length - 1) {
      let far = idx + 1;
      for (let j = raw.length - 1; j > idx; j--) if (los(cur[0], cur[1], raw[j][0], raw[j][1])) { far = j; break; }
      out.push(raw[far]);
      cur = raw[far];
      idx = far;
    }
    if (!out.length) out.push(end);
    return out;
  }

  function randomFree(rnd, near, r = 6, tries = 50) {
    for (let n = 0; n < tries; n++) {
      const x = near ? near[0] + (rnd() * 2 - 1) * r : (rnd() * 2 - 1) * RX * 0.8;
      const z = near ? near[1] + (rnd() * 2 - 1) * r : (rnd() * 2 - 1) * RZ * 0.8;
      if (free(x, z) && heightAt(x, z) === 0) return [x, z];
    }
    return nearest(0, 2) || [0, 2];
  }

  return { free, los, nearest, path, randomFree, heightAt, grid, nx, nz, RES, x0, z0 };
}
