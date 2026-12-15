// The garden island, built in a worker (world-worker.js) so opening the
// Garden never freezes the window; falls back to building here when workers
// can't load modules.
import * as THREE from '../../vendor/three/three.module.min.js';
import { buildWorld, radial } from './world.js';

let pending = null;

function worldFromData(d) {
  const W = { glassPanes: d.glassPanes, pond: d.pond, stream: d.stream, RX: d.RX, RZ: d.RZ, radial };
  for (const [k, g] of Object.entries(d.geos)) {
    const geo = new THREE.BufferGeometry();
    for (const [name, a] of Object.entries(g.attrs)) geo.setAttribute(name, new THREE.BufferAttribute(a.array, a.itemSize, a.normalized));
    if (g.index) geo.setIndex(new THREE.BufferAttribute(g.index, 1));
    for (const gr of g.groups || []) geo.addGroup(gr.start, gr.count, gr.materialIndex);
    geo.computeBoundingSphere();
    W[k] = geo;
  }
  W.foliagePivot = new THREE.Vector3().fromArray(d.foliagePivot);
  return W;
}

/** The island's geometry and layout, as buildWorld() returns it. */
export function loadWorld() {
  if (pending) return pending;
  pending = new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(new URL('./world-worker.js', import.meta.url), { type: 'module' });
    } catch {
      resolve(buildWorld());
      return;
    }
    const fallback = () => { worker.terminate(); resolve(buildWorld()); };
    worker.onmessage = (e) => { worker.terminate(); try { resolve(worldFromData(e.data)); } catch { resolve(buildWorld()); } };
    worker.onerror = fallback;
    worker.onmessageerror = fallback;
  }).finally(() => { pending = null; });
  return pending;
}
