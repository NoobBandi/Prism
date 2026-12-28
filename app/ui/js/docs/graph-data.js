// The notes and links of the graph, ready to be drawn: which colour each note
// has, which notes stand around one, and where. Drawing is in graph.js.

import { dirOf } from './tree.js';

/** Folders with a colour of their own; the smallest of more share a quiet one. */
const FOLDERS = 8;
/** Notes the small graph shows at most. */
const AROUND = 120;

const top = (path) => dirOf(path).split('/')[0];

/**
 * `raw`: what docs_graph gives; `order`: the top folders as the list has them.
 * Folders take the spectrum in this order; a note without links has no colour.
 */
export function shape(raw, order) {
  const count = new Map();
  for (const n of raw.nodes) if (!n.missing) count.set(top(n.path), (count.get(top(n.path)) || 0) + 1);
  const rank = new Map([...order, ''].map((f, i) => [f, i]));
  const names = [...count.keys()].sort((a, b) => (rank.get(a) ?? 1e6) - (rank.get(b) ?? 1e6));
  const small = names.length > FOLDERS ? new Set([...names].sort((a, b) => count.get(b) - count.get(a)).slice(FOLDERS - 1)) : new Set();
  const own = names.filter((f) => !small.has(f));
  const groups = own.map((f, i) => ({ id: `f${i}`, folder: f, hue: own.length > 4 ? i / (own.length - 1) : i / 3 }));
  if (small.size) groups.push({ id: 'rest', hue: null });
  const place = new Map(names.map((f) => [f, small.has(f) ? groups.length - 1 : own.indexOf(f)]));
  const nodes = raw.nodes.map((n) => {
    const group = n.missing ? 'missing' : n.degree ? groups[place.get(top(n.path))].id : 'lone';
    return { path: n.path, title: n.title, degree: n.degree, missing: !!n.missing, group, hue: n.missing || !n.degree ? undefined : groups[place.get(top(n.path))].hue, x: n.at?.[0], y: n.at?.[1] };
  });
  // Two notes that link to each other are one line with two wide ends.
  const seen = new Map();
  const links = [];
  for (const [a, b] of raw.links) {
    // One that is not written yet belongs beside the note that wants it.
    if (nodes[b].missing) nodes[b].from ??= nodes[a].path;
    const back = seen.get(`${b} ${a}`);
    if (back) back.both = true;
    else {
      const link = { a, b, both: false };
      seen.set(`${a} ${b}`, link);
      links.push(link);
    }
  }
  const of = (id) => nodes.filter((n) => n.group === id).length;
  for (const g of groups) g.n = of(g.id);
  for (const id of ['lone', 'missing']) groups.push({ id, n: of(id), hue: undefined });
  return { nodes, links, groups: groups.filter((g) => g.n), notes: raw.nodes.filter((n) => !n.missing).length };
}

/** The notes at most `far` links away from `path`, with places in a box of `w` by `h`. */
export function around({ nodes, links }, path, far, w, h) {
  const me = nodes.findIndex((n) => n.path === path);
  if (me < 0) return { nodes: [], links: [], sel: -1, more: 0 };
  const near = nodes.map(() => []);
  for (const { a, b } of links) {
    near[a].push(b);
    near[b].push(a);
  }
  const found = [me];
  const has = new Set(found);
  let more = 0;
  for (let step = 0, from = 0; step < far; step++) {
    const to = found.length;
    const next = new Set();
    for (; from < to; from++) for (const j of near[found[from]]) if (!has.has(j)) next.add(j);
    const list = [...next].sort((a, b) => nodes[b].degree - nodes[a].degree || (nodes[a].path < nodes[b].path ? -1 : 1));
    const room = Math.max(0, AROUND - found.length);
    more += Math.max(0, list.length - room);
    for (const j of list.slice(0, room)) {
      has.add(j);
      found.push(j);
    }
  }
  const at = new Map(found.map((j, i) => [j, i]));
  const some = found.map((j) => ({ ...nodes[j] }));
  // In an order of their own: a note that is saved must not move the picture.
  const between = links.filter((l) => has.has(l.a) && has.has(l.b)).map((l) => ({ ...l, a: at.get(l.a), b: at.get(l.b) })).sort((l, m) => l.a - m.a || l.b - m.b);
  settle(some, between, w, h);
  return { nodes: some, links: between, sel: 0, more };
}

/** Works out places for a few notes around the first one, the same each time, and fills the box with them. */
function settle(nodes, links, w, h) {
  const n = nodes.length;
  let seed = 7;
  const chance = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
  const long = Math.min(w, h) * (n > 24 ? 0.16 : 0.3);
  const push = long * long * 0.02;
  nodes.forEach((p, i) => {
    // Folders start in different directions.
    const turn = ((p.hue ?? 0.5) + chance() * 0.5) * Math.PI * 2 + i * 0.6;
    p.x = i ? Math.cos(turn) * long : 0;
    p.y = i ? Math.sin(turn) * long : 0;
  });
  const steps = n > 60 ? 260 : 500;
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);
  for (let k = 0; k < steps; k++) {
    const heat = 2 * (1 - k / steps);
    for (let i = 0; i < n; i++) {
      fx[i] = -nodes[i].x * 0.012;
      fy[i] = -nodes[i].y * 0.012;
    }
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < i; j++) {
        const dx = nodes[i].x - nodes[j].x || 0.01;
        const dy = nodes[i].y - nodes[j].y || 0.01;
        const f = push / Math.max(40, dx * dx + dy * dy);
        fx[i] += dx * f; fy[i] += dy * f;
        fx[j] -= dx * f; fy[j] -= dy * f;
      }
    }
    for (const { a, b } of links) {
      const dx = nodes[b].x - nodes[a].x;
      const dy = nodes[b].y - nodes[a].y;
      const d = Math.hypot(dx, dy) || 1;
      const f = ((d - long) / d) * (a && b ? 0.02 : 0.05);
      fx[a] += dx * f; fy[a] += dy * f;
      fx[b] -= dx * f; fy[b] -= dy * f;
    }
    for (let i = 1; i < n; i++) {
      nodes[i].x += Math.max(-30, Math.min(30, fx[i] * heat));
      nodes[i].y += Math.max(-30, Math.min(30, fy[i] * heat));
    }
  }
  const [mx, my] = [Math.min(54, w * 0.18), 40]; // room for the names
  const fit = (key, size, edge) => {
    const all = nodes.map((p) => p[key]);
    const lo = Math.min(...all);
    const span = Math.max(...all) - lo;
    const scale = Math.min((size - 2 * edge) / (span || 1), 2.2);
    const from = (size - span * scale) / 2;
    for (const p of nodes) p[key] = from + (p[key] - lo) * scale;
  };
  fit('x', w, mx);
  fit('y', h, my);
}
