// Builds the garden island off the main thread (≈0.2 s of voxel meshing) and
// sends the geometry back as transferable arrays; worldFromData() in
// world-data.js turns them into the same object buildWorld() returns.
import { buildWorld } from './world.js';

const GEOS = ['worldGeo', 'detailGeo', 'foliageGeo', 'snowGeo', 'foliageSnowGeo'];

const W = buildWorld();
const geos = {};
const transfer = new Set();
for (const k of GEOS) {
  const g = W[k];
  if (!g) continue;
  const attrs = {};
  for (const [name, a] of Object.entries(g.attributes)) {
    attrs[name] = { array: a.array, itemSize: a.itemSize, normalized: a.normalized };
    transfer.add(a.array.buffer);
  }
  geos[k] = { attrs, index: g.index ? g.index.array : null, groups: g.groups };
  if (g.index) transfer.add(g.index.array.buffer);
}
postMessage(
  { geos, foliagePivot: W.foliagePivot.toArray(), glassPanes: W.glassPanes, pond: W.pond, stream: W.stream, RX: W.RX, RZ: W.RZ },
  [...transfer],
);
