// Draws notes and their links on a canvas (GPL-3.0-only).
//
// A link is wide at the note it is written in and thin at the one it leads to.
// The links of the note in front are strands of light in the colour of the
// other note: spread where the link is written, one point where it arrives.
// Nothing moves by itself: it is drawn when it is looked at in another way or
// when the notes change, never in between.

import { on } from '../state.js';

const STRANDS = [-2, -1, 0, 1, 2];
const MANY = 160; // links of one note drawn as strands; more get a line each
const NAMES = 140;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const cut = (s) => ([...s].length > 20 ? `${[...s].slice(0, 19).join('')}…` : s);

/** The brand's four colours in a row; `hue` from 0 to 1 is a place between them, null the quiet one. */
function palette(el) {
  const css = getComputedStyle(el);
  const stops = [1, 2, 3, 4].map((i) => css.getPropertyValue(`--dg${i}`).trim().match(/[\da-f]{2}/gi).map((x) => parseInt(x, 16)));
  const probe = document.createElement('i');
  el.append(probe);
  const read = (name) => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color;
  };
  const p = { text: read('--foreground'), soft: read('--secondary-foreground'), quiet: read('--dg5'), rest: read('--dg6'), back: read('--background'), font: css.getPropertyValue('--ag-v2-font-sans') || 'sans-serif' };
  probe.remove();
  p.of = (hue) => {
    if (hue === undefined) return p.quiet;
    if (hue === null) return p.rest;
    const at = hue * 3;
    const i = Math.min(2, Math.floor(at));
    return `rgb(${stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * (at - i))).join(' ')})`;
  };
  return p;
}

/** The colour of a group as CSS has it, for the words beside the graph. */
export const groupColour = (el, hue) => palette(el).of(hue);

/**
 * `onOpen(node, event)`: a note was clicked. `onMenu(node, x, y)`: the other
 * button. `whole`: the picture has places of its own (else they fill the box).
 */
export function createGraph({ whole = false, onOpen, onMenu, onSize }) {
  const canvas = document.createElement('canvas');
  canvas.className = 'dg-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  const cx = canvas.getContext('2d');
  let nodes = [];
  let links = [];
  let near = [];
  let sel = -1;
  let over = -1;
  let found = null; // Set of the notes a search has
  let group = null; // the group its name is pointed at
  let hidden = new Set();
  let view = { k: 1, x: 0, y: 0 };
  let moved = false;
  let size = [0, 0];
  let ink = null;
  let centre = new Map(); // group → the middle of its notes
  let kept = { key: '', paths: null };
  let version = 0;
  let names = []; // where names were drawn: { i, box }
  let asked = 0;

  const shows = (n) => !hidden.has(n.group);
  const zoom = () => clamp(Math.sqrt(view.k), 0.3, 1.9);
  const radius = (i) => {
    const n = nodes[i];
    if (i === sel) return whole ? 9 : 8.5;
    return whole ? Math.min(9, 3 + n.degree * 0.6) : 4.6 + Math.min(3, n.degree * 0.4);
  };
  const toScreen = (n) => [n.x * view.k + view.x, n.y * view.k + view.y];

  // ── Lines ──
  /** The two points that bend the line from `p` to `q`. */
  function bend(p, q, lit) {
    const dx = q.x - p.x;
    const dy = q.y - p.y;
    if (p.group === q.group || !centre.has(p.group) || !centre.has(q.group) || lit) {
      const k = lit ? 0.09 : 0.13;
      return [p.x + dx * 0.33 - dy * k, p.y + dy * 0.33 + dx * k, p.x + dx * 0.67 - dy * k, p.y + dy * 0.67 + dx * k];
    }
    // Between folders: links that go the same way keep together.
    const from = centre.get(p.group);
    const to = centre.get(q.group);
    const t = whole ? 0.5 : 0.25;
    return [from.x * t + (p.x + dx * 0.3) * (1 - t), from.y * t + (p.y + dy * 0.3) * (1 - t), to.x * t + (p.x + dx * 0.7) * (1 - t), to.y * t + (p.y + dy * 0.7) * (1 - t)];
  }

  /** Adds a line to `path`, `wide` where it starts and `thin` where it ends. */
  function ribbon(path, p, q, [ax, ay, bx, by], wide, thin) {
    const side = (x, y, w) => {
      const l = Math.hypot(x, y) || 1;
      return [(-y / l) * w / 2, (x / l) * w / 2];
    };
    const [x1, y1] = side(ax - p.x, ay - p.y, wide);
    const [x2, y2] = side(q.x - bx, q.y - by, thin);
    path.moveTo(p.x + x1, p.y + y1);
    path.bezierCurveTo(ax + x1, ay + y1, bx + x2, by + y2, q.x + x2, q.y + y2);
    path.lineTo(q.x - x2, q.y - y2);
    path.bezierCurveTo(bx - x2, by - y2, ax - x1, ay - y1, p.x - x1, p.y - y1);
    path.closePath();
  }

  /** All lines, by colour. They are made again only when they would look different. */
  function lines(lit) {
    // What is drawn as light needs no line; among thousands that is not seen, and costs too much.
    const skip = links.length < 2000 ? lit : -1;
    const key = [version, skip, Math.round(Math.log2(view.k) * 4), [...hidden]].join();
    if (kept.key === key) return kept.paths;
    const px = zoom() / view.k;
    const paths = new Map();
    for (const { a, b, both } of links) {
      if (a === skip || b === skip) continue;
      const p = nodes[a];
      const q = nodes[b];
      if (!shows(p) || !shows(q)) continue;
      const same = p.group === q.group && p.hue !== undefined;
      const colour = same ? p.hue : 'far';
      if (!paths.has(colour)) paths.set(colour, new Path2D());
      ribbon(paths.get(colour), p, q, bend(p, q), (same ? 1.9 : 1.4) * px, (both ? (same ? 1.9 : 1.4) : 0.4) * px);
    }
    kept = { key, paths };
    return paths;
  }

  /** The links of one note, as light. */
  function beams(i) {
    const list = links.filter((l) => (l.a === i || l.b === i) && shows(nodes[l.a]) && shows(nodes[l.b]));
    const px = zoom() / view.k;
    const by = new Map();
    for (const l of list) {
      const { hue } = nodes[l.a === i ? l.b : l.a];
      if (!by.has(hue)) by.set(hue, new Path2D());
      const path = by.get(hue);
      const p = nodes[l.a];
      const q = nodes[l.b];
      const c = bend(p, q, true);
      if (list.length > MANY) {
        ribbon(path, p, q, c, 1.8 * px, 0.6 * px);
        continue;
      }
      for (const s of STRANDS) {
        for (let step = 0; step <= 30; step++) {
          const t = step / 30;
          const u = 1 - t;
          const [w0, w1, w2, w3] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
          const x = w0 * p.x + w1 * c[0] + w2 * c[2] + w3 * q.x;
          const y = w0 * p.y + w1 * c[1] + w2 * c[3] + w3 * q.y;
          const dx = 3 * (u * u * (c[0] - p.x) + 2 * u * t * (c[2] - c[0]) + t * t * (q.x - c[2]));
          const dy = 3 * (u * u * (c[1] - p.y) + 2 * u * t * (c[3] - c[1]) + t * t * (q.y - c[3]));
          const d = Math.hypot(dx, dy) || 1;
          const open = l.both ? (1 - 0.7 * Math.exp(-7 * t)) * (1 - 0.7 * Math.exp(-7 * u)) * 0.85 : Math.cos((Math.PI / 2) * t ** 0.9) * (1 - 0.7 * Math.exp(-7 * t));
          const off = s * (whole ? 2.8 : 2.5) * Math.max(0.6, zoom()) / view.k * open;
          path[step ? 'lineTo' : 'moveTo'](x - (dy / d) * off, y + (dx / d) * off);
        }
      }
    }
    return { by, strands: list.length <= MANY };
  }

  // ── Drawing ──
  function draw() {
    asked = 0;
    const [w, h] = size;
    if (!w || !h || !canvas.isConnected) return;
    ink ??= palette(canvas.parentElement);
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const world = () => cx.setTransform(dpr * view.k, 0, 0, dpr * view.k, dpr * view.x, dpr * view.y);
    cx.setTransform(1, 0, 0, 1, 0, 0);
    cx.globalAlpha = 1;
    cx.clearRect(0, 0, canvas.width, canvas.height);

    const lit = over >= 0 ? over : sel >= 0 && shows(nodes[sel]) ? sel : -1;
    const friends = new Set(lit >= 0 ? near[lit] : []);
    const quiet = over >= 0 || found || group; // the others step back
    const bright = (i) => !quiet || (over >= 0 ? i === over || friends.has(i) : found ? found.has(i) : nodes[i].group === group);

    const light = lit >= 0 && (!found || over >= 0) && !(group && over < 0);
    world();
    for (const [hue, path] of lines(light ? lit : -1)) {
      cx.globalAlpha = (hue === 'far' ? 0.15 : 0.44) * (quiet ? 0.35 : 1);
      cx.fillStyle = hue === 'far' ? ink.text : ink.of(hue);
      cx.fill(path);
    }

    // Notes: a rim of the background first, so that lines end before them.
    // Those that step back lie under the light, the others on it.
    const z = zoom();
    const seen = [];
    const rims = [new Path2D(), new Path2D()];
    const dots = new Map();
    const rings = [new Path2D(), new Path2D()];
    nodes.forEach((n, i) => {
      if (!shows(n)) return;
      const [x, y] = toScreen(n);
      const r = radius(i) * z;
      if (x < -r - 90 || y < -r - 30 || x > w + r + 90 || y > h + r + 30) return;
      seen.push(i);
      const on = bright(i);
      const rim = r + 1.6 * Math.min(1, z * 1.4);
      const under = rims[+(on || i === sel)];
      under.moveTo(x + rim, y);
      under.arc(x, y, rim, 0, 7);
      if (i === sel) return;
      let path = rings[+on];
      if (!n.missing) {
        const key = `${n.hue} ${on}`;
        if (!dots.has(key)) dots.set(key, { hue: n.hue, on, path: new Path2D() });
        ({ path } = dots.get(key));
      }
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, 7);
    });
    for (const on of [false, true]) {
      if (on && light) {
        world();
        const { by, strands } = beams(lit);
        cx.globalAlpha = strands ? 0.9 : 0.8;
        cx.lineWidth = (0.8 * Math.max(0.8, z)) / view.k;
        for (const [hue, path] of by) {
          cx[strands ? 'strokeStyle' : 'fillStyle'] = ink.of(hue);
          cx[strands ? 'stroke' : 'fill'](path);
        }
      }
      cx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cx.globalAlpha = 1;
      cx.fillStyle = ink.back;
      cx.fill(rims[+on]);
      cx.globalAlpha = on ? 1 : 0.24;
      for (const dot of dots.values()) {
        if (dot.on !== on) continue;
        cx.fillStyle = ink.of(dot.hue);
        cx.fill(dot.path);
      }
      cx.lineWidth = 1.3;
      cx.strokeStyle = ink.quiet;
      cx.stroke(rings[+on]);
    }
    if (sel >= 0 && seen.includes(sel)) {
      const [x, y] = toScreen(nodes[sel]);
      cx.globalAlpha = bright(sel) ? 1 : 0.4;
      cx.fillStyle = ink.text;
      cx.beginPath();
      cx.arc(x, y, radius(sel) * z, 0, 7);
      cx.fill();
    }
    label(seen, lit, friends, quiet, bright);
  }

  /** Names, the ones that matter first, none over another. */
  function label(seen, lit, friends, quiet, bright) {
    names = [];
    const roomy = !whole || view.k * 74 > 92;
    const weight = (i) => (i === over ? 1e9 : i === sel ? 1e8 : friends.has(i) ? 1e6 : 0) + (nodes[i].missing ? 0 : 0.5) + nodes[i].degree;
    const list = seen.filter((i) => (quiet ? bright(i) || i === sel : true)).sort((a, b) => weight(b) - weight(a));
    let free = roomy ? NAMES : Math.max(8, Math.min(16, size[0] / 70));
    cx.lineJoin = 'round';
    cx.lineWidth = 4;
    cx.strokeStyle = ink.back;
    cx.textBaseline = 'middle';
    cx.textAlign = 'center';
    const taken = seen.length < 400 ? seen.map((i) => { const [x, y] = toScreen(nodes[i]); const r = radius(i) * zoom(); return { i, box: [x - r, y - r, x + r, y + r] }; }) : [];
    const hits = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
    for (const i of list) {
      if (names.length >= NAMES) break;
      const must = i === over || i === sel || (friends.has(i) && lit >= 0) || (found?.has(i) && found.size <= 40);
      if (!must && free-- <= 0) break;
      const n = nodes[i];
      const [x, y] = toScreen(n);
      const r = radius(i) * zoom();
      const big = i === sel || i === over;
      cx.font = `${big ? 600 : 400} ${big ? 13 : 11.5}px ${ink.font}`;
      const text = cut(n.title);
      const half = cx.measureText(text).width / 2 + 3;
      // Below it, or above when that is where the line does not come from.
      const up = lit >= 0 && friends.has(i) && y < toScreen(nodes[lit])[1] - 20;
      const spot = [up ? y - r - 11 : y + r + 12, up ? y + r + 12 : y - r - 11]
        .map((ty) => ({ ty, box: [x - half, ty - 8, x + half, ty + 8] }))
        .find(({ box }) => !names.some((o) => hits(o.box, box)) && !taken.some((o) => o.i !== i && hits(o.box, box))) || (big && { ty: y + r + 12, box: [x - half, y + r + 4, x + half, y + r + 20] });
      if (!spot) continue;
      names.push({ i, box: spot.box });
      cx.globalAlpha = 1;
      cx.strokeText(text, x, spot.ty);
      cx.globalAlpha = big || friends.has(i) || found?.has(i) ? 1 : 0.78;
      cx.fillStyle = big ? ink.text : ink.soft;
      cx.fillText(text, x, spot.ty);
    }
  }

  const redraw = () => (asked ||= requestAnimationFrame(draw));

  // ── Looking around ──
  function fit() {
    const all = nodes.filter(shows);
    const [w, h] = size;
    moved = false;
    if (!whole || !all.length) view = { k: 1, x: 0, y: 0 };
    else {
      const xs = all.map((n) => n.x);
      const ys = all.map((n) => n.y);
      const lo = [xs.reduce((a, b) => Math.min(a, b)), ys.reduce((a, b) => Math.min(a, b))];
      const hi = [xs.reduce((a, b) => Math.max(a, b)), ys.reduce((a, b) => Math.max(a, b))];
      const k = clamp(Math.min((w - 130) / (hi[0] - lo[0] || 1), (h - 90) / (hi[1] - lo[1] || 1)), 0.02, 1.7);
      view = { k, x: w / 2 - ((lo[0] + hi[0]) / 2) * k, y: h / 2 - ((lo[1] + hi[1]) / 2) * k };
    }
    redraw();
  }
  function zoomBy(by, x = size[0] / 2, y = size[1] / 2) {
    const k = clamp(view.k * by, whole ? 0.02 : 0.4, 6);
    view = { k, x: x - ((x - view.x) / view.k) * k, y: y - ((y - view.y) / view.k) * k };
    moved = true;
    redraw();
  }
  const pan = (dx, dy) => {
    view = { ...view, x: view.x + dx, y: view.y + dy };
    moved = true;
    redraw();
  };
  const spot = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  function hit(px, py) {
    let best = -1;
    let least = Infinity;
    nodes.forEach((n, i) => {
      if (!shows(n)) return;
      const [x, y] = toScreen(n);
      const d = Math.hypot(x - px, y - py) - radius(i) * zoom();
      if (d < 6 && d < least) [best, least] = [i, d];
    });
    return best >= 0 ? best : names.find(({ box }) => px >= box[0] && px <= box[2] && py >= box[1] && py <= box[3])?.i ?? -1;
  }
  function point(i) {
    if (i === over) return;
    over = i;
    canvas.style.cursor = i >= 0 ? 'pointer' : '';
    redraw();
  }

  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, on: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return point(hit(...spot(e)));
    if (!drag.on && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return undefined;
    if (!drag.on) {
      drag.on = true;
      point(-1);
      canvas.style.cursor = 'grabbing';
    }
    pan(e.clientX - drag.x, e.clientY - drag.y);
    drag.x = e.clientX;
    drag.y = e.clientY;
    return undefined;
  });
  canvas.addEventListener('pointerup', (e) => {
    const was = drag;
    drag = null;
    if (!was) return;
    canvas.style.cursor = '';
    const i = hit(...spot(e));
    if (!was.on && i >= 0) onOpen(nodes[i], e);
    else point(i);
  });
  canvas.addEventListener('pointercancel', () => {
    drag = null;
    canvas.style.cursor = '';
  });
  canvas.addEventListener('pointerleave', () => drag || point(-1));
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const i = hit(...spot(e));
    if (i >= 0) onMenu(nodes[i], e.clientX, e.clientY);
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const by = e.deltaY * (e.deltaMode === 1 ? 18 : 1);
    zoomBy(Math.exp(-clamp(by, -160, 160) * (e.ctrlKey ? 0.01 : 0.0022)), ...spot(e));
  }, { passive: false });
  // Two fingers in WebKit.
  let pinch = 1;
  canvas.addEventListener('gesturestart', (e) => {
    e.preventDefault();
    pinch = e.scale;
  });
  canvas.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    zoomBy(e.scale / pinch, ...spot(e));
    pinch = e.scale;
  });
  canvas.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const go = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key];
    if (go) pan(...go);
    else if (e.key === '+' || e.key === '=') zoomBy(1.3);
    else if (e.key === '-') zoomBy(1 / 1.3);
    else if (e.key === '0') fit();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  on('theme', () => {
    ink = null;
    redraw();
  });
  const watch = new ResizeObserver(() => {
    const box = canvas.parentElement;
    if (!box?.isConnected || !box.clientWidth) return;
    const was = size;
    size = [box.clientWidth, box.clientHeight];
    if (was[0] === size[0] && was[1] === size[1]) return;
    onSize?.(...size);
    if (!moved) fit();
    else redraw();
  });

  return {
    canvas,
    /** Puts it into `box`. */
    mount(box) {
      if (canvas.parentElement === box) return;
      watch.disconnect();
      box.append(canvas);
      size = [box.clientWidth, box.clientHeight];
      ink = null;
      over = -1;
      drag = null;
      watch.observe(box);
      redraw();
    },
    size: () => size,
    /** What to draw. `stay`: the place looked at stays when it was chosen by hand. */
    set(next, { stay = false } = {}) {
      ({ nodes, links, sel = -1 } = next);
      version++;
      over = -1;
      near = nodes.map(() => []);
      const sums = new Map();
      for (const n of nodes) {
        const s = sums.get(n.group) || { x: 0, y: 0, n: 0 };
        sums.set(n.group, { x: s.x + n.x, y: s.y + n.y, n: s.n + 1 });
      }
      centre = new Map([...sums].filter(([g]) => g !== 'lone' && g !== 'missing').map(([g, s]) => [g, { x: s.x / s.n, y: s.y / s.n }]));
      for (const { a, b } of links) {
        near[a].push(b);
        near[b].push(a);
      }
      if (stay && moved) redraw();
      else fit();
    },
    select(i) {
      sel = i;
      redraw();
    },
    find(set) {
      found = set;
      redraw();
    },
    point(id) {
      group = id;
      redraw();
    },
    hide(set) {
      hidden = new Set(set);
      over = -1;
      redraw();
    },
    /** Brings a note to the middle, near enough to read. */
    show(i) {
      const k = Math.max(view.k, whole ? 1.1 : 1);
      view = { k, x: size[0] / 2 - nodes[i].x * k, y: size[1] / 2 - nodes[i].y * k };
      moved = true;
      redraw();
    },
    fit,
    zoomBy,
    /** Where a note stands on the screen (tests, too). */
    at(path) {
      const n = nodes.find((x) => x.path === path);
      const r = canvas.getBoundingClientRect();
      return n && [r.left + n.x * view.k + view.x, r.top + n.y * view.k + view.y];
    },
    redraw,
  };
}
