// Back-garden parallax scene (GPL-3.0-only).
// Visual backdrop only: sky driven by real local sun altitude (SunCalc),
// celestial arc, stars, weather, 2.5D garden layers. Pets are NOT drawn here;
// groundY() reports the near-ground line where a separate pet rig can stand.
//
// Conventions follow js/ripple.js: DPR-capped canvas, single rAF, absolute
// clock (never integrate elapsed frames), ResizeObserver, reduced-motion calm.

const RAD2DEG = 180 / Math.PI;
const DEFAULT_LAT = 25.03;
const DEFAULT_LNG = 121.56;
const DPR_CAP = 2;
const LAYER_MARGIN = 48; // logical px of extra width per side for parallax shifts
const MAX_SHIFT = 16; // logical px pointer parallax at depth 1.0

// ── small math / color helpers ──────────────────────────────────────────────

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
// smoothstep also works with e1 < e0 (descending edge), used for night gates.
function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const mixRgb = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const scaleRgb = (c, k) => [c[0] * k, c[1] * k, c[2] * k];
const rgb = (c) => `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;
const rgba = (c, a) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a})`;
const luminance = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;

// ── sky keyframes by sun altitude (degrees) ─────────────────────────────────
// Continuous lerp between adjacent bands: day > 0°, golden 0…−4°, civil −6°,
// nautical −12°, astronomical −18°, night < −18°. `amb` is the ambient light
// color exposed as --gd-ambient so pets can be lit consistently.

const SKY_KEYS_DARK = [
  { alt: 90, top: [36, 96, 192], mid: [96, 158, 230], hor: [178, 216, 244], amb: [255, 246, 222] },
  { alt: 10, top: [50, 108, 198], mid: [124, 162, 226], hor: [242, 210, 156], amb: [255, 238, 200] },
  { alt: 0, top: [66, 84, 158], mid: [188, 122, 122], hor: [248, 172, 92], amb: [255, 182, 104] },
  { alt: -4, top: [46, 54, 110], mid: [148, 92, 122], hor: [232, 122, 82], amb: [244, 150, 96] },
  { alt: -6, top: [30, 36, 84], mid: [96, 70, 120], hor: [178, 92, 100], amb: [196, 132, 128] },
  { alt: -12, top: [14, 18, 48], mid: [36, 36, 80], hor: [68, 56, 100], amb: [104, 112, 176] },
  { alt: -18, top: [6, 8, 24], mid: [12, 16, 40], hor: [24, 26, 56], amb: [72, 86, 148] },
  { alt: -90, top: [3, 4, 14], mid: [7, 9, 26], hor: [12, 14, 34], amb: [64, 78, 140] },
];
// Light theme: same curve softened toward daylight white (less at night).
const SKY_KEYS_LIGHT = SKY_KEYS_DARK.map((k) => {
  const soft = k.alt >= 0 ? 0.42 : k.alt >= -6 ? 0.3 : 0.14;
  const white = [236, 243, 250];
  return { alt: k.alt, top: mixRgb(k.top, white, soft), mid: mixRgb(k.mid, white, soft), hor: mixRgb(k.hor, white, soft), amb: mixRgb(k.amb, [255, 252, 246], soft * 0.5) };
});

function evalSkyKeys(keys, altDeg) {
  const a = clamp(altDeg, -90, 90);
  for (let i = 0; i < keys.length - 1; i++) {
    const hi = keys[i], lo = keys[i + 1];
    if (a <= hi.alt && a >= lo.alt) {
      const t = (hi.alt - a) / (hi.alt - lo.alt);
      return { top: mixRgb(hi.top, lo.top, t), mid: mixRgb(hi.mid, lo.mid, t), hor: mixRgb(hi.hor, lo.hor, t), amb: mixRgb(hi.amb, lo.amb, t) };
    }
  }
  const last = keys[keys.length - 1];
  return { top: last.top, mid: last.mid, hor: last.hor, amb: last.amb };
}

// Weather desaturates + dims the sky toward overcast gray.
const WEATHER_GRAY = { clear: 0, cloudy: 0.3, rain: 0.55, snow: 0.4 };
function applyWeather(pal, weather) {
  const g = WEATHER_GRAY[weather] || 0;
  if (!g) return pal;
  const tone = (c) => {
    const gray = luminance(c) * 255 * (weather === 'rain' ? 0.72 : 0.9);
    return mixRgb(c, [gray, gray, gray * 1.04], g);
  };
  return { top: tone(pal.top), mid: tone(pal.mid), hor: tone(pal.hor), amb: tone(pal.amb) };
}

// Ambient tint for scenery: darken by sun altitude, wash toward ambient color.
function tint(base, pal, altDeg, strength = 1) {
  const bright = lerp(0.3, 1, smoothstep(-14, 4, altDeg));
  const lit = scaleRgb(base, bright);
  return mixRgb(lit, scaleRgb(pal.amb, bright * 0.9), 0.28 * strength);
}

function phaseOf(altDeg, azDeg) {
  if (altDeg > 6) return 'day';
  if (altDeg > -6) return azDeg < 0 ? 'dawn' : 'dusk';
  return 'night';
}

// ── mount ───────────────────────────────────────────────────────────────────

export function mountGardenScene(container, opts = {}) {
  const getNow = typeof opts.getNow === 'function' ? opts.getNow : Date.now;
  const lat = Number.isFinite(opts.lat) ? opts.lat : DEFAULT_LAT;
  const lng = Number.isFinite(opts.lng) ? opts.lng : DEFAULT_LNG;
  const onSceneryClick = typeof opts.onSceneryClick === 'function' ? opts.onSceneryClick : null;

  let theme = opts.theme === 'light' ? 'light' : 'dark';
  let weather = 'clear';
  let timeOverride = null;
  let destroyed = false;
  let reducedOpt = !!opts.reducedMotion;
  const motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const reduced = () => reducedOpt || !!(motionQuery && motionQuery.matches);

  container.classList.add('gd-host');

  const canvas = document.createElement('canvas');
  canvas.className = 'gd-canvas';
  container.appendChild(canvas);
  const ctx = canvas.getContext('2d');

  // geometry / caches
  let W = 0, H = 0, dpr = 1;
  let layout = null;
  let layers = null; // { hills, mid, ground, fg } pre-rendered bands
  let stars = null; // { canvas, twinkle: [...] }
  let cloudSprites = [];
  let glowSprites = null; // { warm, white, moon, firefly }
  let flowers = [];
  let particles = null; // seed tables for clouds / fireflies / pollen / rain / snow
  let builtKey = ''; // size|theme|weather|paletteStep that layers were built for
  const skyGradients = new Map(); // paletteStep -> CanvasGradient (never per-frame)
  const pondGradients = new Map();
  let lastAmbientKey = '';

  // pointer parallax (smoothed)
  let pointerTarget = 0, pointerSmooth = 0;

  let raf = 0;
  let calmTimer = 0;

  const sceneNow = () => (timeOverride != null ? timeOverride : getNow());

  // ── solar state ───────────────────────────────────────────────────────────

  function solar(ms) {
    const date = new Date(ms);
    const sc = window.SunCalc;
    if (sc) {
      const sun = sc.getPosition(date, lat, lng);
      const moon = sc.getMoonPosition(date, lat, lng);
      const illum = sc.getMoonIllumination(date);
      return {
        altDeg: sun.altitude * RAD2DEG, azDeg: sun.azimuth * RAD2DEG,
        moonAltDeg: moon.altitude * RAD2DEG, moonAzDeg: moon.azimuth * RAD2DEG,
        moonFraction: illum.fraction, moonPhase: illum.phase, moonAngle: illum.angle,
      };
    }
    // Fallback if the vendored SunCalc script was not loaded: crude solar arc.
    const hours = date.getHours() + date.getMinutes() / 60;
    return {
      altDeg: Math.sin(((hours - 6) / 12) * Math.PI) * 62, azDeg: ((hours - 12) / 12) * 180,
      moonAltDeg: Math.sin(((hours + 6) / 12) * Math.PI) * 55, moonAzDeg: ((hours - 0) / 12) * 180 - 180,
      moonFraction: 0.62, moonPhase: 0.4, moonAngle: 0,
    };
  }

  // SunCalc azimuth: 0 = south, east negative, west positive → x across width.
  function celestialXY(azDeg, altDeg) {
    const x = W * (0.5 + clamp(azDeg, -180, 180) / 360);
    const arcHeight = layout.horizon - H * 0.08;
    const y = layout.horizon - Math.sin(altDeg / RAD2DEG) * arcHeight;
    return { x, y };
  }

  // ── static geometry ───────────────────────────────────────────────────────

  function computeLayout() {
    const groundY = Math.round(H * 0.8);
    layout = {
      horizon: H * 0.6,
      grassTop: H * 0.72,
      groundY,
      tree: { x: W * 0.14, base: H * 0.715, trunkTop: H * 0.42, r: Math.min(W * 0.085, H * 0.13) },
      fence: { from: W * 0.32, to: W * 0.995, gateFrom: W * 0.52, gateTo: W * 0.575, base: H * 0.728, h: Math.max(26, H * 0.055) },
      pond: { x: W * 0.3, y: H * 0.885, rx: Math.min(W * 0.115, 180), ry: Math.max(12, H * 0.036) },
      house: { x: W * 0.865, base: groundY + 4, w: clamp(W * 0.11, 72, 132), h: clamp(H * 0.14, 60, 104) },
    };
  }

  function seedContent() {
    const rng = mulberry32(0x9e3779b9);
    // Flower beds: tulips + daisies just behind the pet ground line.
    flowers = [];
    const beds = [
      { from: 0.045, to: 0.125, n: 6 },
      { from: 0.4, to: 0.5, n: 6 },
      { from: 0.62, to: 0.7, n: 5 },
    ];
    const tulipColors = [[217, 101, 112], [242, 184, 75], [155, 114, 203], [224, 122, 95]];
    for (const bed of beds) {
      for (let i = 0; i < bed.n; i++) {
        const fx = lerp(bed.from, bed.to, bed.n === 1 ? 0.5 : i / (bed.n - 1)) + (rng() - 0.5) * 0.012;
        flowers.push({
          x: fx * W,
          y: layout.groundY - 5 - rng() * 14,
          h: 16 + rng() * 14,
          type: rng() < 0.55 ? 'tulip' : 'daisy',
          color: tulipColors[Math.floor(rng() * tulipColors.length)],
          phase: rng() * Math.PI * 2,
          size: 3.4 + rng() * 2.2,
        });
      }
    }
    // Particle seed tables (positions are pure functions of absolute time).
    const p = { clouds: [], fireflies: [], pollen: [], rain: [], snow: [] };
    for (let i = 0; i < 6; i++) p.clouds.push({ x: rng(), y: 0.06 + rng() * 0.3, s: 0.7 + rng() * 0.9, speed: 4 + rng() * 7, sprite: i % 3, alpha: 0.5 + rng() * 0.4 });
    for (let i = 0; i < 22; i++) p.fireflies.push({ x: 0.05 + rng() * 0.9, y: 0.66 + rng() * 0.26, ax: 14 + rng() * 26, ay: 8 + rng() * 16, fx: 0.11 + rng() * 0.23, fy: 0.13 + rng() * 0.21, tw: 0.6 + rng() * 1.6, ph: rng() * Math.PI * 2 });
    for (let i = 0; i < 18; i++) p.pollen.push({ x: rng(), y: rng(), speed: 6 + rng() * 10, sway: 8 + rng() * 14, ph: rng() * Math.PI * 2, petal: rng() < 0.4, r: 1 + rng() * 1.4 });
    for (let i = 0; i < 70; i++) p.rain.push({ x: rng(), y: rng(), speed: 520 + rng() * 260, len: 9 + rng() * 9 });
    for (let i = 0; i < 56; i++) p.snow.push({ x: rng(), y: rng(), speed: 34 + rng() * 34, sway: 10 + rng() * 18, ph: rng() * Math.PI * 2, r: 0.9 + rng() * 1.5 });
    particles = p;
  }

  // ── offscreen builders ────────────────────────────────────────────────────

  function makeBand(topFrac, hFrac, draw) {
    const top = H * topFrac;
    const bh = Math.max(2, H * hFrac);
    const bw = W + LAYER_MARGIN * 2;
    const c = document.createElement('canvas');
    c.width = Math.max(2, Math.round(bw * dpr));
    c.height = Math.max(2, Math.round(bh * dpr));
    const g = c.getContext('2d');
    g.scale(dpr, dpr);
    g.translate(LAYER_MARGIN, -top); // draw in scene coordinates
    draw(g);
    return { canvas: c, top, w: bw, h: bh };
  }

  function makeGlowSprite(color, size = 128) {
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0, rgba(color, 0.85));
    grad.addColorStop(0.35, rgba(color, 0.28));
    grad.addColorStop(1, rgba(color, 0));
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return c;
  }

  function buildGlowSprites() {
    glowSprites = {
      warm: makeGlowSprite([255, 186, 100]),
      white: makeGlowSprite([255, 242, 214]),
      moon: makeGlowSprite([196, 212, 255]),
      firefly: makeGlowSprite([214, 255, 140], 48),
    };
  }

  function buildStars() {
    const rng = mulberry32(0x51a7f00d);
    const sh = Math.max(2, Math.round(H * 0.66));
    const c = document.createElement('canvas'); // dpr 1: pin-point stars stay crisp
    c.width = Math.max(2, Math.round(W));
    c.height = sh;
    const g = c.getContext('2d');
    const n = Math.round((W * sh) / 4200);
    for (let i = 0; i < n; i++) {
      const x = rng() * W, y = rng() * sh;
      const r = rng() < 0.85 ? 0.7 : 1.3;
      g.fillStyle = `rgba(255,255,255,${0.35 + rng() * 0.6})`;
      g.fillRect(x, y, r, r);
    }
    const twinkle = [];
    for (let i = 0; i < 24; i++) twinkle.push({ x: rng() * W, y: rng() * sh * 0.9, r: 0.9 + rng() * 0.9, f: 0.5 + rng() * 1.4, ph: rng() * Math.PI * 2 });
    stars = { canvas: c, h: sh, twinkle };
  }

  function buildCloudSprites(pal, altDeg) {
    cloudSprites = [];
    const body = tint([255, 255, 255], pal, altDeg, 0.6);
    for (let s = 0; s < 3; s++) {
      const rng = mulberry32(0xc10d5 + s * 97);
      const cw = 220, ch = 90;
      const c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      const g = c.getContext('2d');
      for (let i = 0; i < 7; i++) {
        const bx = 30 + rng() * (cw - 60);
        const by = ch * 0.62 - rng() * ch * 0.3;
        const br = 18 + rng() * 26;
        const grad = g.createRadialGradient(bx, by, 0, bx, by, br);
        grad.addColorStop(0, rgba(body, 0.75));
        grad.addColorStop(0.7, rgba(body, 0.32));
        grad.addColorStop(1, rgba(body, 0));
        g.fillStyle = grad;
        g.beginPath();
        g.arc(bx, by, br, 0, Math.PI * 2);
        g.fill();
      }
      cloudSprites.push(c);
    }
  }

  function buildLayers(pal, altDeg) {
    const soft = theme === 'light' ? 0.22 : 0;
    const base = (c) => mixRgb(c, [244, 248, 250], soft);

    // Far hills (depth 0.1) — heavy aerial perspective toward horizon color.
    const hills = makeBand(0.4, 0.28, (g) => {
      const far = mixRgb(tint(base([70, 104, 128]), pal, altDeg, 0.5), pal.hor, 0.55);
      const near = mixRgb(tint(base([56, 92, 110]), pal, altDeg, 0.6), pal.hor, 0.38);
      const roll = (color, yBase, amp, freq, ph) => {
        g.fillStyle = rgb(color);
        g.beginPath();
        g.moveTo(-LAYER_MARGIN, H * 0.68);
        for (let x = -LAYER_MARGIN; x <= W + LAYER_MARGIN; x += 12) {
          const y = yBase - (Math.sin(x * freq + ph) * 0.6 + Math.sin(x * freq * 2.7 + ph * 2) * 0.4) * amp;
          g.lineTo(x, y);
        }
        g.lineTo(W + LAYER_MARGIN, H * 0.68);
        g.closePath();
        g.fill();
      };
      roll(far, H * 0.585, H * 0.05, 0.004, 1.2);
      roll(near, H * 0.615, H * 0.038, 0.006, 4.1);
    });

    // Mid trees + fence (depth 0.3).
    const mid = makeBand(0.24, 0.5, (g) => {
      const t = layout.tree;
      const trunk = rgb(tint(base([96, 70, 50]), pal, altDeg));
      const leafA = tint(base([56, 116, 78]), pal, altDeg);
      const leafB = tint(base([42, 96, 64]), pal, altDeg);
      g.strokeStyle = trunk;
      g.lineCap = 'round';
      g.lineWidth = Math.max(6, t.r * 0.22);
      g.beginPath();
      g.moveTo(t.x, t.base);
      g.quadraticCurveTo(t.x - t.r * 0.15, (t.base + t.trunkTop) / 2, t.x + t.r * 0.05, t.trunkTop);
      g.stroke();
      g.lineWidth = Math.max(3, t.r * 0.1);
      g.beginPath();
      g.moveTo(t.x - t.r * 0.04, t.trunkTop + t.r * 0.7);
      g.quadraticCurveTo(t.x - t.r * 0.6, t.trunkTop + t.r * 0.35, t.x - t.r * 0.85, t.trunkTop + t.r * 0.1);
      g.moveTo(t.x + t.r * 0.03, t.trunkTop + t.r * 0.5);
      g.quadraticCurveTo(t.x + t.r * 0.55, t.trunkTop + t.r * 0.2, t.x + t.r * 0.8, t.trunkTop - t.r * 0.05);
      g.stroke();
      const blobs = [
        [0, -0.55, 1], [-0.75, -0.15, 0.8], [0.78, -0.18, 0.82],
        [-0.4, -0.85, 0.72], [0.42, -0.88, 0.7], [0, -0.1, 0.9],
      ];
      for (const [dx, dy, k] of blobs) {
        g.fillStyle = rgb(dy < -0.5 ? leafA : leafB);
        g.beginPath();
        g.arc(t.x + dx * t.r, t.trunkTop + dy * t.r * 0.8, t.r * k * 0.72, 0, Math.PI * 2);
        g.fill();
      }
      // rim light on the canopy from the ambient sky
      g.fillStyle = rgba(pal.amb, 0.14);
      g.beginPath();
      g.arc(t.x - t.r * 0.3, t.trunkTop - t.r * 0.75, t.r * 0.5, 0, Math.PI * 2);
      g.fill();

      // wooden picket fence with a gate gap for the stone path
      const f = layout.fence;
      const wood = tint(base([128, 98, 68]), pal, altDeg);
      const woodDark = tint(base([104, 78, 54]), pal, altDeg);
      g.fillStyle = rgb(woodDark);
      const rail = (y) => {
        g.fillRect(f.from, y, f.gateFrom - f.from, 3.5);
        g.fillRect(f.gateTo, y, f.to - f.gateTo, 3.5);
      };
      rail(f.base - f.h * 0.72);
      rail(f.base - f.h * 0.3);
      for (let x = f.from; x <= f.to; x += 22) {
        if (x > f.gateFrom - 8 && x < f.gateTo) continue;
        g.fillStyle = rgb(((x / 22) | 0) % 2 ? wood : woodDark);
        const ph2 = f.h * (0.92 + (((x / 22) | 0) % 3) * 0.04);
        g.fillRect(x, f.base - ph2, 7, ph2);
        g.beginPath(); // pointed picket top
        g.moveTo(x, f.base - ph2);
        g.lineTo(x + 3.5, f.base - ph2 - 5);
        g.lineTo(x + 7, f.base - ph2);
        g.closePath();
        g.fill();
      }
      // gate posts slightly taller
      g.fillStyle = rgb(woodDark);
      g.fillRect(f.gateFrom - 7, f.base - f.h * 1.08, 8, f.h * 1.08);
      g.fillRect(f.gateTo - 1, f.base - f.h * 1.08, 8, f.h * 1.08);
    });

    // Ground (depth 0.6): grass field, stone path, pond basin, doghouse.
    const ground = makeBand(0.7, 0.3, (g) => {
      const grassA = tint(base([66, 128, 76]), pal, altDeg);
      const grassB = tint(base([40, 88, 56]), pal, altDeg);
      const grad = g.createLinearGradient(0, layout.grassTop, 0, H);
      grad.addColorStop(0, rgb(grassA));
      grad.addColorStop(1, rgb(grassB));
      g.fillStyle = grad;
      g.beginPath();
      g.moveTo(-LAYER_MARGIN, H + 2);
      g.lineTo(-LAYER_MARGIN, layout.grassTop + 6);
      for (let x = -LAYER_MARGIN; x <= W + LAYER_MARGIN; x += 14) {
        g.lineTo(x, layout.grassTop + Math.sin(x * 0.02) * 3);
      }
      g.lineTo(W + LAYER_MARGIN, H + 2);
      g.closePath();
      g.fill();

      // grass blade texture (static, seeded)
      const rng = mulberry32(0x6a09e667);
      g.strokeStyle = rgba(mixRgb(grassA, [255, 255, 255], 0.18), 0.5);
      g.lineWidth = 1;
      for (let i = 0; i < 160; i++) {
        const x = rng() * (W + LAYER_MARGIN * 2) - LAYER_MARGIN;
        const y = layout.grassTop + 8 + rng() * (H - layout.grassTop - 12);
        const bh2 = 3 + rng() * 5;
        g.beginPath();
        g.moveTo(x, y);
        g.lineTo(x + (rng() - 0.5) * 3, y - bh2);
        g.stroke();
      }

      // the pet ground line: a subtle mown highlight so feet placement reads
      g.strokeStyle = rgba(mixRgb(grassA, pal.amb, 0.4), 0.35);
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(-LAYER_MARGIN, layout.groundY + 1);
      g.lineTo(W + LAYER_MARGIN, layout.groundY + 1);
      g.stroke();

      // stone path from the gate down toward the viewer
      const stone = tint(base([146, 140, 128]), pal, altDeg);
      const stoneEdge = tint(base([110, 104, 96]), pal, altDeg);
      const pathRng = mulberry32(0xbb67ae85);
      for (let i = 0; i < 8; i++) {
        const t2 = i / 7;
        const px = lerp((layout.fence.gateFrom + layout.fence.gateTo) / 2, W * 0.56, t2) + (pathRng() - 0.5) * 10;
        const py = lerp(layout.fence.base + 6, H * 0.985, t2 * t2 * 0.9 + t2 * 0.1);
        const pr = lerp(6, 15, t2);
        g.fillStyle = rgb(stoneEdge);
        g.beginPath();
        g.ellipse(px, py + 1.5, pr * 1.15, pr * 0.5, 0, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = rgb(stone);
        g.beginPath();
        g.ellipse(px, py, pr * 1.1, pr * 0.46, 0, 0, Math.PI * 2);
        g.fill();
      }

      // pond basin (water surface itself is drawn per-frame for shimmer)
      const p = layout.pond;
      const rim = tint(base([120, 116, 106]), pal, altDeg);
      g.fillStyle = rgb(rim);
      g.beginPath();
      g.ellipse(p.x, p.y + 2, p.rx + 6, p.ry + 4, 0, 0, Math.PI * 2);
      g.fill();
      const rimRng = mulberry32(0x3c6ef372);
      for (let i = 0; i < 14; i++) {
        const a = (i / 14) * Math.PI * 2;
        const sx = p.x + Math.cos(a) * (p.rx + 3);
        const sy = p.y + Math.sin(a) * (p.ry + 2.5);
        g.fillStyle = rgb(mixRgb(rim, [255, 255, 255], rimRng() * 0.2));
        g.beginPath();
        g.ellipse(sx, sy, 5 + rimRng() * 4, 3 + rimRng() * 2, 0, 0, Math.PI * 2);
        g.fill();
      }
      // reeds at the pond's left edge
      g.strokeStyle = rgb(tint(base([70, 120, 70]), pal, altDeg));
      g.lineWidth = 2;
      for (let i = 0; i < 5; i++) {
        const rx = p.x - p.rx * 0.9 + i * 5;
        g.beginPath();
        g.moveTo(rx, p.y + 2);
        g.quadraticCurveTo(rx - 3, p.y - 14, rx + (i % 2 ? 3 : -4), p.y - 24 - i * 3);
        g.stroke();
      }

      // cozy doghouse
      const h = layout.house;
      const wall = tint(base([146, 102, 68]), pal, altDeg);
      const roof = tint(base([98, 62, 46]), pal, altDeg);
      const dark = tint(base([40, 28, 22]), pal, altDeg);
      const x0 = h.x - h.w / 2, y0 = h.base - h.h * 0.62;
      g.fillStyle = rgb(wall);
      g.fillRect(x0, y0, h.w, h.h * 0.62);
      g.strokeStyle = rgba(dark, 0.35);
      g.lineWidth = 1;
      for (let i = 1; i < 4; i++) {
        g.beginPath();
        g.moveTo(x0, y0 + (h.h * 0.62 * i) / 4);
        g.lineTo(x0 + h.w, y0 + (h.h * 0.62 * i) / 4);
        g.stroke();
      }
      g.fillStyle = rgb(roof);
      g.beginPath();
      g.moveTo(x0 - h.w * 0.09, y0 + 2);
      g.lineTo(h.x, h.base - h.h);
      g.lineTo(x0 + h.w * 1.09, y0 + 2);
      g.lineTo(x0 + h.w * 1.02, y0 + 7);
      g.lineTo(h.x, h.base - h.h + 8);
      g.lineTo(x0 - h.w * 0.02, y0 + 7);
      g.closePath();
      g.fill();
      g.fillStyle = rgb(dark); // doorway arch
      const dw = h.w * 0.34, dh = h.h * 0.44;
      g.beginPath();
      g.moveTo(h.x - dw / 2, h.base);
      g.lineTo(h.x - dw / 2, h.base - dh + dw / 2);
      g.arc(h.x, h.base - dh + dw / 2, dw / 2, Math.PI, 0);
      g.lineTo(h.x + dw / 2, h.base);
      g.closePath();
      g.fill();
      g.fillStyle = rgb(mixRgb(wall, [255, 255, 255], 0.25)); // name plate
      g.fillRect(h.x - h.w * 0.16, y0 + h.h * 0.06, h.w * 0.32, h.h * 0.1);
    });

    // Foreground tufts (depth 1.0) — only at the very bottom edge so the
    // near-ground line stays clear for pets.
    const fg = makeBand(0.94, 0.06, (g) => {
      const blade = tint(base([28, 56, 38]), pal, altDeg, 0.7);
      const rng = mulberry32(0xa54ff53a);
      g.strokeStyle = rgb(blade);
      g.lineCap = 'round';
      for (let i = 0; i < 90; i++) {
        const x = rng() * (W + LAYER_MARGIN * 2) - LAYER_MARGIN;
        const edge = Math.abs(x / W - 0.5) * 2; // denser toward the corners
        if (rng() > 0.25 + edge * 0.75) continue;
        const y = H + 2;
        const bh2 = H * 0.02 + rng() * H * 0.035;
        g.lineWidth = 1.5 + rng() * 1.5;
        g.beginPath();
        g.moveTo(x, y);
        g.quadraticCurveTo(x + (rng() - 0.5) * 8, y - bh2 * 0.6, x + (rng() - 0.5) * 14, y - bh2);
        g.stroke();
      }
    });

    layers = { hills, mid, ground, fg };
    buildCloudSprites(pal, altDeg);
  }

  function skyGradient(pal, step) {
    let grad = skyGradients.get(step);
    if (!grad) {
      grad = ctx.createLinearGradient(0, 0, 0, layout.horizon * 1.12);
      grad.addColorStop(0, rgb(pal.top));
      grad.addColorStop(0.62, rgb(pal.mid));
      grad.addColorStop(1, rgb(pal.hor));
      skyGradients.set(step, grad);
    }
    return grad;
  }

  function pondGradient(pal, step) {
    let grad = pondGradients.get(step);
    if (!grad) {
      const p = layout.pond;
      grad = ctx.createLinearGradient(0, p.y - p.ry, 0, p.y + p.ry);
      grad.addColorStop(0, rgb(mixRgb(pal.hor, [20, 40, 60], 0.35)));
      grad.addColorStop(1, rgb(mixRgb(pal.mid, [10, 24, 44], 0.55)));
      pondGradients.set(step, grad);
    }
    return grad;
  }

  // ── per-frame drawing ─────────────────────────────────────────────────────

  function drawBand(band, offset) {
    ctx.drawImage(band.canvas, -LAYER_MARGIN + offset, band.top, band.w, band.h);
  }

  function layerOffset(depth, tAnim) {
    const idle = Math.sin(tAnim * 0.05 + depth * 2.1) * 3 * depth;
    return pointerSmooth * depth * MAX_SHIFT + idle;
  }

  function drawSun(s, pal) {
    if (s.altDeg < -8) return;
    const { x, y } = celestialXY(s.azDeg, s.altDeg);
    const r = clamp(H * 0.035, 14, 30);
    const warmT = smoothstep(14, 0, s.altDeg); // amber near the horizon
    const disc = mixRgb([255, 244, 214], [255, 168, 92], warmT);
    const glowSize = r * (7 + warmT * 3);
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.85 * (1 - (WEATHER_GRAY[weather] || 0) * 0.8);
    ctx.drawImage(warmT > 0.4 ? glowSprites.warm : glowSprites.white, x - glowSize / 2, y - glowSize / 2, glowSize, glowSize);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = rgb(disc);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawMoon(s) {
    if (s.moonAltDeg < -4) return;
    const { x, y } = celestialXY(s.moonAzDeg, s.moonAltDeg);
    const r = clamp(H * 0.026, 10, 22);
    const nightA = smoothstep(-4, -12, s.altDeg);
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.25 + nightA * 0.5;
    const gs = r * 7;
    ctx.drawImage(glowSprites.moon, x - gs / 2, y - gs / 2, gs, gs);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(s.moonAngle);
    // faint dark disc so a new moon still reads
    ctx.fillStyle = 'rgba(190,200,225,0.16)';
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();
    // lit region: outer semicircle + terminator half-ellipse (two-arc method)
    const waxing = s.moonPhase < 0.5;
    const k = 2 * s.moonFraction - 1; // −1 crescent … +1 gibbous
    if (!waxing) ctx.scale(-1, 1);
    ctx.fillStyle = 'rgba(238,240,248,0.95)';
    ctx.beginPath();
    ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
    ctx.ellipse(0, 0, Math.abs(k) * r, r, 0, Math.PI / 2, -Math.PI / 2, k < 0);
    ctx.fill();
    // a couple of maria for texture
    ctx.fillStyle = 'rgba(160,170,200,0.35)';
    ctx.beginPath();
    ctx.arc(r * 0.3, -r * 0.25, r * 0.18, 0, Math.PI * 2);
    ctx.arc(r * 0.05, r * 0.3, r * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawStars(s, tAnim, animate) {
    const a = smoothstep(-12, -18, s.altDeg) * (1 - (WEATHER_GRAY[weather] || 0) * 0.9);
    if (a <= 0.01) return 0;
    ctx.globalAlpha = a;
    ctx.drawImage(stars.canvas, 0, 0, W, stars.h);
    ctx.globalAlpha = 1;
    if (animate) {
      ctx.globalCompositeOperation = 'lighter';
      for (const st of stars.twinkle) {
        const tw = 0.5 + 0.5 * Math.sin(tAnim * st.f + st.ph);
        ctx.globalAlpha = a * (0.2 + tw * 0.7);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(st.x - st.r / 2, st.y - st.r / 2, st.r, st.r);
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      // occasional shooting star: deterministic 17s buckets, ~1 in 3 fires
      const bucket = Math.floor(tAnim / 17);
      const hsh = mulberry32(bucket * 2654435761)();
      const prog = (tAnim - bucket * 17) / 0.9;
      if (hsh < 0.34 && prog < 1 && s.altDeg < -12) {
        const rng = mulberry32(bucket * 40503 + 7);
        const sx = W * (0.15 + rng() * 0.7), sy = H * (0.05 + rng() * 0.25);
        const dx = 130 + rng() * 120, dy = 60 + rng() * 50;
        const hx = sx + dx * prog, hy = sy + dy * prog;
        const fade = Math.sin(prog * Math.PI);
        const grad = ctx.createLinearGradient(hx - dx * 0.22, hy - dy * 0.22, hx, hy);
        grad.addColorStop(0, 'rgba(255,255,255,0)');
        grad.addColorStop(1, `rgba(255,255,255,${0.8 * fade * a})`);
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(hx - dx * 0.22, hy - dy * 0.22);
        ctx.lineTo(hx, hy);
        ctx.stroke();
      }
    }
    return a;
  }

  function drawClouds(tAnim, altDeg) {
    const nightDim = lerp(0.16, 1, smoothstep(-16, 2, altDeg));
    const weatherMul = weather === 'clear' ? 0.55 : weather === 'cloudy' ? 1.25 : 1.05;
    const span = W + 400; // wider than the largest sprite so wrap never pops
    for (const cl of particles.clouds) {
      const sprite = cloudSprites[cl.sprite];
      const cw = 220 * cl.s, ch = 90 * cl.s;
      const x = ((cl.x * span + tAnim * cl.speed) % span) - 400;
      const y = cl.y * H;
      ctx.globalAlpha = clamp(cl.alpha * nightDim * weatherMul, 0, 0.95);
      ctx.drawImage(sprite, x, y, cw, ch);
      if (weather !== 'clear') { // second pass thickens overcast cover
        ctx.globalAlpha *= 0.6;
        ctx.drawImage(sprite, ((x + 400 + span * 0.45) % span) - 400, y * 0.8 + H * 0.04, cw * 1.25, ch * 1.25);
      }
    }
    ctx.globalAlpha = 1;
  }

  function drawPond(s, tAnim, animate, step, pal) {
    const p = layout.pond;
    ctx.fillStyle = pondGradient(pal, step);
    ctx.beginPath();
    ctx.ellipse(p.x, p.y, p.rx, p.ry, 0, 0, Math.PI * 2);
    ctx.fill();
    // reflection streak of whichever body is up and roughly over the pond
    const body = s.altDeg > 0 ? { az: s.azDeg, alt: s.altDeg, warm: true } : s.moonAltDeg > 0 ? { az: s.moonAzDeg, alt: s.moonAltDeg, warm: false } : null;
    if (body) {
      const bx = celestialXY(body.az, body.alt).x;
      if (Math.abs(bx - p.x) < W * 0.35) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.22;
        const col = body.warm ? glowSprites.warm : glowSprites.moon;
        ctx.drawImage(col, p.x - p.rx * 0.35, p.y - p.ry * 1.6, p.rx * 0.7, p.ry * 3.2);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      }
    }
    // shimmer glints
    ctx.globalCompositeOperation = 'lighter';
    const glintCol = rgba(mixRgb(pal.hor, [255, 255, 255], 0.5), 1);
    for (let i = 0; i < 5; i++) {
      const ph = i * 1.7;
      const gx = p.x + Math.sin((animate ? tAnim * 0.4 : 0) + ph) * p.rx * 0.6;
      const gy = p.y + Math.cos(ph * 2.3) * p.ry * 0.45;
      const gw = p.rx * (0.14 + 0.1 * Math.sin(ph * 3.1));
      ctx.globalAlpha = animate ? 0.1 + 0.12 * (0.5 + 0.5 * Math.sin(tAnim * 1.1 + ph)) : 0.14;
      ctx.strokeStyle = glintCol;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(gx - gw, gy);
      ctx.lineTo(gx + gw, gy);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawFlowers(pal, altDeg, tAnim, animate) {
    const stem = rgb(tint([62, 118, 68], pal, altDeg));
    const gust = animate ? Math.sin(tAnim * 0.35) * 0.03 : 0;
    for (const f of flowers) {
      const sway = (animate ? Math.sin(tAnim * 1.2 + f.phase) * 0.07 : 0) + gust;
      const hx = f.x + Math.sin(sway) * f.h;
      const hy = f.y - Math.cos(sway) * f.h;
      ctx.strokeStyle = stem;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(f.x, f.y);
      ctx.quadraticCurveTo(f.x + sway * f.h * 0.4, f.y - f.h * 0.55, hx, hy);
      ctx.stroke();
      // one leaf
      ctx.fillStyle = stem;
      ctx.beginPath();
      ctx.ellipse(f.x + sway * f.h * 0.2 + 2.5, f.y - f.h * 0.35, 3.4, 1.4, 0.5 + sway, 0, Math.PI * 2);
      ctx.fill();
      const petal = rgb(tint(f.color, pal, altDeg, 0.5));
      if (f.type === 'tulip') {
        ctx.fillStyle = petal;
        ctx.beginPath();
        ctx.moveTo(hx - f.size, hy);
        ctx.quadraticCurveTo(hx - f.size, hy - f.size * 1.7, hx - f.size * 0.45, hy - f.size * 1.2);
        ctx.quadraticCurveTo(hx, hy - f.size * 2, hx + f.size * 0.45, hy - f.size * 1.2);
        ctx.quadraticCurveTo(hx + f.size, hy - f.size * 1.7, hx + f.size, hy);
        ctx.quadraticCurveTo(hx, hy + f.size * 0.9, hx - f.size, hy);
        ctx.fill();
      } else {
        ctx.fillStyle = rgb(tint([248, 248, 244], pal, altDeg, 0.4));
        for (let i = 0; i < 6; i++) {
          const a = (i / 6) * Math.PI * 2 + sway;
          ctx.beginPath();
          ctx.ellipse(hx + Math.cos(a) * f.size * 0.8, hy + Math.sin(a) * f.size * 0.8, f.size * 0.55, f.size * 0.32, a, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = rgb(tint([242, 184, 75], pal, altDeg, 0.4));
        ctx.beginPath();
        ctx.arc(hx, hy, f.size * 0.42, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  function drawHouseGlow(s) {
    const a = smoothstep(-2, -10, s.altDeg);
    if (a <= 0.02) return;
    const h = layout.house;
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = a * 0.5;
    const gs = h.w * 0.9;
    ctx.drawImage(glowSprites.warm, h.x - gs / 2, h.base - h.h * 0.35 - gs / 2, gs, gs);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawFireflies(tAnim, nightA) {
    if (nightA <= 0.05 || weather === 'rain') return;
    ctx.globalCompositeOperation = 'lighter';
    for (const f of particles.fireflies) {
      const x = f.x * W + Math.sin(tAnim * f.fx + f.ph) * f.ax;
      const y = f.y * H + Math.sin(tAnim * f.fy + f.ph * 1.7) * f.ay;
      const pulse = 0.5 + 0.5 * Math.sin(tAnim * f.tw + f.ph);
      const a = nightA * (0.15 + pulse * 0.85);
      const gs = 14 + pulse * 8;
      ctx.globalAlpha = a * 0.7;
      ctx.drawImage(glowSprites.firefly, x - gs / 2, y - gs / 2, gs, gs);
      ctx.globalAlpha = a;
      ctx.fillStyle = '#eaffb0';
      ctx.fillRect(x - 1, y - 1, 2, 2);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawPollen(tAnim, altDeg) {
    const dayA = smoothstep(-4, 6, altDeg) * (weather === 'clear' ? 1 : 0.4);
    if (dayA <= 0.03) return;
    ctx.globalCompositeOperation = 'lighter';
    for (const p of particles.pollen) {
      const x = ((p.x * W + tAnim * p.speed) % (W + 20)) - 10;
      const y = p.y * H * 0.85 + Math.sin(tAnim * 0.5 + p.ph) * p.sway;
      ctx.globalAlpha = dayA * (p.petal ? 0.5 : 0.3);
      if (p.petal) {
        ctx.fillStyle = '#f6c6cf';
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(tAnim * 0.8 + p.ph);
        ctx.fillRect(-p.r * 1.6, -p.r * 0.8, p.r * 3.2, p.r * 1.6);
        ctx.restore();
      } else {
        ctx.fillStyle = '#fff3c8';
        ctx.beginPath();
        ctx.arc(x, y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawPrecip(tAnim) {
    if (weather === 'rain') {
      ctx.strokeStyle = 'rgba(180,200,230,0.34)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const d of particles.rain) {
        const y = (d.y * H + tAnim * d.speed) % (H + 20);
        const x = (d.x * W + tAnim * 60) % (W + 20);
        ctx.moveTo(x, y - d.len);
        ctx.lineTo(x - d.len * 0.18, y);
      }
      ctx.stroke();
    } else if (weather === 'snow') {
      ctx.fillStyle = 'rgba(245,248,255,0.8)';
      for (const f of particles.snow) {
        const y = (f.y * H + tAnim * f.speed) % (H + 10);
        const x = (f.x * W + Math.sin(tAnim * 0.7 + f.ph) * f.sway + W) % W;
        ctx.beginPath();
        ctx.arc(x, y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // ── frame ─────────────────────────────────────────────────────────────────

  function render(animate) {
    if (destroyed || !W || !H) return;
    const ms = sceneNow();
    const s = solar(ms);
    const tAnim = animate ? performance.now() / 1000 : 0;
    const step = Math.round(s.altDeg * 2) / 2; // 0.5° palette steps
    const pal = applyWeather(evalSkyKeys(theme === 'light' ? SKY_KEYS_LIGHT : SKY_KEYS_DARK, s.altDeg), weather);

    const key = `${W}x${H}x${dpr}|${theme}|${weather}|${step}`;
    if (key !== builtKey) {
      buildLayers(pal, s.altDeg);
      builtKey = key;
    }
    const ambKey = `${step}|${theme}|${weather}`;
    if (ambKey !== lastAmbientKey) {
      container.style.setProperty('--gd-ambient', rgb(pal.amb));
      container.dataset.phase = phaseOf(s.altDeg, s.azDeg);
      lastAmbientKey = ambKey;
    }

    ctx.clearRect(0, 0, W, H);
    // sky (depth 0)
    ctx.fillStyle = skyGradient(pal, step);
    ctx.fillRect(0, 0, W, H);
    const nightA = drawStars(s, tAnim, animate);
    drawSun(s, pal);
    drawMoon(s);
    drawClouds(tAnim, s.altDeg);

    // parallax bands
    drawBand(layers.hills, layerOffset(0.1, tAnim));
    drawBand(layers.mid, layerOffset(0.3, tAnim));
    const groundOff = layerOffset(0.6, tAnim);
    ctx.save();
    ctx.translate(groundOff, 0);
    drawBand(layers.ground, 0);
    drawPond(s, tAnim, animate, step, pal);
    drawFlowers(pal, s.altDeg, tAnim, animate);
    drawHouseGlow(s);
    ctx.restore();

    if (animate) {
      drawFireflies(tAnim, nightA);
      drawPollen(tAnim, s.altDeg);
      drawPrecip(tAnim);
    }
    drawBand(layers.fg, layerOffset(1.0, tAnim));
  }

  function frame() {
    raf = 0;
    if (destroyed || document.hidden || reduced()) return;
    pointerSmooth += (pointerTarget - pointerSmooth) * 0.06;
    render(true);
    raf = requestAnimationFrame(frame);
  }

  function wake() {
    if (destroyed) return;
    if (reduced()) {
      render(false);
      if (!calmTimer) calmTimer = setInterval(() => render(false), 60000);
      return;
    }
    if (calmTimer) { clearInterval(calmTimer); calmTimer = 0; }
    if (!raf && !document.hidden) raf = requestAnimationFrame(frame);
  }

  function sleep() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
  }

  // ── sizing / events ───────────────────────────────────────────────────────

  function resize() {
    if (destroyed) return;
    const rect = container.getBoundingClientRect();
    const w = Math.round(rect.width), h = Math.round(rect.height);
    const nextDpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);
    if (!w || !h) return;
    if (w === W && h === H && nextDpr === dpr) return;
    W = w; H = h; dpr = nextDpr;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    skyGradients.clear();
    pondGradients.clear();
    builtKey = '';
    computeLayout();
    seedContent();
    buildStars();
    if (!glowSprites) buildGlowSprites();
    if (reduced()) render(false);
    else wake();
  }

  const onPointerMove = (e) => {
    if (reduced()) return;
    const rect = container.getBoundingClientRect();
    pointerTarget = clamp(((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1, -1, 1);
  };
  const onPointerLeave = () => { pointerTarget = 0; };
  const onPointerDown = (e) => {
    if (!onSceneryClick || !layout) return;
    const rect = container.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return;
    onSceneryClick(hitKind(x, y), x / Math.max(1, rect.width), y / Math.max(1, rect.height));
  };
  function hitKind(x, y) {
    const t = layout.tree, p = layout.pond, h = layout.house;
    if (Math.hypot(x - t.x, y - (t.trunkTop - t.r * 0.4)) < t.r * 1.3) return 'tree';
    if (Math.abs(x - h.x) < h.w * 0.6 && y > h.base - h.h && y < h.base + 6) return 'doghouse';
    const ex = (x - p.x) / (p.rx + 6), ey = (y - p.y) / (p.ry + 4);
    if (ex * ex + ey * ey <= 1) return 'pond';
    for (const f of flowers) {
      if (Math.abs(x - f.x) < 10 && y > f.y - f.h - 8 && y < f.y + 4) return 'flowers';
    }
    return y >= layout.grassTop ? 'ground' : 'sky';
  }

  const onVisibility = () => {
    if (document.hidden) sleep();
    else wake(); // frame recomputes from the clock; nothing is integrated
  };
  const onMotionChange = () => {
    sleep();
    if (calmTimer) { clearInterval(calmTimer); calmTimer = 0; }
    wake();
  };

  container.addEventListener('pointermove', onPointerMove, { passive: true });
  container.addEventListener('pointerleave', onPointerLeave, { passive: true });
  container.addEventListener('pointerdown', onPointerDown, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  if (motionQuery) {
    if (motionQuery.addEventListener) motionQuery.addEventListener('change', onMotionChange);
    else if (motionQuery.addListener) motionQuery.addListener(onMotionChange);
  }

  let observer = null;
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(() => resize());
    observer.observe(container);
  } else {
    window.addEventListener('resize', resize);
  }

  resize();
  wake();

  // ── public handle ─────────────────────────────────────────────────────────

  return {
    resize,
    setTheme(next) {
      theme = next === 'light' ? 'light' : 'dark';
      builtKey = '';
      lastAmbientKey = '';
      skyGradients.clear();
      pondGradients.clear();
      if (reduced()) render(false);
    },
    setReducedMotion(flag) {
      reducedOpt = !!flag;
      onMotionChange();
    },
    setTimeOverride(msOrNull) {
      timeOverride = Number.isFinite(msOrNull) ? msOrNull : null;
      if (reduced()) render(false);
    },
    setWeather(next) {
      weather = next === 'cloudy' || next === 'rain' || next === 'snow' ? next : 'clear';
      builtKey = '';
      lastAmbientKey = '';
      skyGradients.clear();
      pondGradients.clear();
      if (reduced()) render(false);
    },
    groundY() {
      return layout ? layout.groundY : Math.round(container.getBoundingClientRect().height * 0.8);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      sleep();
      if (calmTimer) { clearInterval(calmTimer); calmTimer = 0; }
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', resize);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerleave', onPointerLeave);
      container.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('visibilitychange', onVisibility);
      if (motionQuery) {
        if (motionQuery.removeEventListener) motionQuery.removeEventListener('change', onMotionChange);
        else if (motionQuery.removeListener) motionQuery.removeListener(onMotionChange);
      }
      canvas.remove();
      container.classList.remove('gd-host');
      container.style.removeProperty('--gd-ambient');
      delete container.dataset.phase;
      skyGradients.clear();
      pondGradients.clear();
      layers = null; stars = null; cloudSprites = []; glowSprites = null;
    },
  };
}