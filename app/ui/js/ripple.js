// Home-screen ASCII glyph ripple + brand horizon glow.
// Adapted from Obsidian Prism workbench/app.js `mountRipples` (GPL-3.0),
// trimmed to a single stage and self-driven animation loop.
// Modified for the Prism desktop app (changed from the Obsidian Prism original): 2026-11-28 to 2026-12-26.

import { state } from './state.js';
import { prefersReducedMotion } from './util.js';
import { rgb } from './theme-colors.js';

let ctrl = null;

function palette(stageEl, aura) {
  const core = globalThis.__agCsRippleCore;
  const cs = getComputedStyle(stageEl);
  const dark = stageEl.getAttribute('data-theme') !== 'light';
  const ink = core.parseCssColorToRgb(cs.getPropertyValue('--ag-v2-ripple-ink')) || (dark ? [146, 148, 156] : [120, 122, 132]);
  const wave = core.parseCssColorToRgb(cs.getPropertyValue('--ag-v2-ripple-wave')) || (dark ? [214, 218, 228] : [74, 80, 96]);
  const fontFamily = cs.getPropertyValue('--ag-v2-font-mono').trim() || 'monospace';
  return {
    dark,
    ink,
    wave,
    fontFamily,
    aura: aura.active ? { x: aura.x, y: aura.y, radius: 230, strength: 1, active: true } : { x: 0, y: 0, radius: 230, strength: 0, active: false },
  };
}

// The glow's two colours, when a theme or an accent gives them (--glow-1, --glow-2).
function glowTones(stageEl) {
  const cs = getComputedStyle(stageEl);
  const [a, b] = ['--glow-1', '--glow-2'].map((name) => cs.getPropertyValue(name).trim());
  return a || b ? [a || b, b || a].map((c) => [...rgb(c)].slice(0, 3)) : null;
}

/** The glow's canvas for ripple-core.js, whose spectrum becomes the two colours
 *  of `tones()` when there are any: the shader takes them as uniforms. */
function tinted(canvas, tones) {
  // The shader's colour pairs, and the switches from its spectrum to them.
  const first = new Set(['uBaseA', 'uPrismA', 'uLightA', 'uSurgeLead', 'uChimeLead', 'uHotAnchor']);
  const second = new Set(['uBaseB', 'uPrismB', 'uLightB']);
  const names = new Map();
  let shown;
  const own = {
    getUniformLocation(gl, program, name) {
      const at = gl.getUniformLocation(program, name);
      if (at) names.set(at, name);
      return at;
    },
    uniform3f(gl, at, ...rgb) {
      const c = tones();
      const name = names.get(at);
      const use = c && (first.has(name) ? c[0] : second.has(name) ? c[1] : null);
      gl.uniform3f(at, ...(use ? use.map((x) => x / 255) : rgb));
    },
    uniform4f(gl, at, ...v) {
      gl.uniform4f(at, ...(tones() && names.get(at) === 'uSpecModes' ? [1, 1, 1, 0] : v));
    },
  };
  return new Proxy(canvas, {
    get(el, key) {
      if (key === 'getContext') {
        return (kind, options) => {
          const gl = el.getContext(kind, options);
          if (!gl || kind !== 'webgl2') return gl;
          shown ||= new Proxy(gl, {
            get(_, k) {
              if (own[k]) return (...args) => own[k](gl, ...args);
              const v = gl[k];
              return typeof v === 'function' ? v.bind(gl) : v;
            },
          });
          return shown;
        };
      }
      const v = el[key];
      return typeof v === 'function' ? v.bind(el) : v;
    },
    set(el, key, value) {
      el[key] = value;
      return true;
    },
  });
}

export function initRipple(backdropEl, listenEl) {
  const core = globalThis.__agCsRippleCore;
  if (!core) return;
  const canvas = backdropEl.querySelector('.ag-cs-ripple-canvas');
  const glowCanvas = backdropEl.querySelector('.ag-cs-brand-glow');
  const stageEl = document.getElementById('stage');
  const { RIPPLE, createWaveField, createGlyphField } = core;
  let tones; // the theme's (null: none); read again after invalidate()
  const glow = glowCanvas && core.mountBrandHorizonGlow ? core.mountBrandHorizonGlow(tinted(glowCanvas, () => tones)) : null;
  let waves = null;
  let field = null;
  let columns = 0;
  let rows = 0;
  let raf = 0;
  let pace = 0;
  let lastStep = performance.now();
  let drawnStatic = false;
  let mountedAt = performance.now();
  const aura = { x: 0, y: 0, active: false };

  // (A theme may hide the field: nothing is drawn then either.)
  const dormant = () => backdropEl.dataset.dormant === 'true' || !state.prefs.ripple || !canvas.clientWidth;

  const calm = () => {
    if (!field || typeof field.setCalmZones !== 'function') return;
    const greet = document.querySelector('[data-testid="home-greeting"]');
    if (!greet) return field.setCalmZones([]);
    const c = canvas.getBoundingClientRect();
    const g = greet.getBoundingClientRect();
    const zones = [{ x: g.left - c.left - 28, y: g.top - c.top - 14, w: g.width + 56, h: g.height + 28 }];
    // The input box stands in the field on a new conversation: nothing behind the small print under it.
    const box = document.getElementById('composer-wrap')?.getBoundingClientRect();
    // (Its height from the dock, which stands still while the box glides up.)
    const dock = document.getElementById('composer-dock')?.getBoundingClientRect();
    if (box?.width) zones.push({ x: box.left - c.left, y: dock.top - c.top + 10, w: box.width, h: dock.height - 26, alpha: 0.06, feather: 44 });
    field.setCalmZones(zones);
  };

  const setup = () => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const c = Math.max(16, Math.floor(rect.width / RIPPLE.cellWidth));
    const r = Math.max(8, Math.floor(rect.height / RIPPLE.cellHeight));
    if (field && c === columns && r === rows) return;
    columns = c;
    rows = r;
    canvas.width = Math.round(columns * RIPPLE.cellWidth);
    canvas.height = Math.round(rows * RIPPLE.cellHeight);
    if (glow) glow.resize(rect.width, rect.height, Math.min(window.devicePixelRatio || 1, 1.5));
    if (field) field.dispose(true);
    waves = createWaveField(columns, rows);
    field = createGlyphField(canvas, columns, rows, waves);
    waves.disturb(Math.floor(columns * 0.24), Math.floor(rows * 0.34));
    waves.disturb(Math.floor(columns * 0.78), Math.floor(rows * 0.66));
    drawnStatic = false;
    mountedAt = performance.now();
    calm();
    wake();
  };

  // Power: the field draws only while waves / the pointer aura are live, and
  // goes still (keeping its last frame) whenever the page is hidden, the
  // window is not focused, or the pointer has rested for REST_MS: the aura
  // stays lit under it, but is not drawn over and over. Any input wakes it.
  const IDLE_MS = 20000;
  const REST_MS = 1500;
  let lastMove = performance.now();
  let lastInput = performance.now();
  let blurred = typeof document.hasFocus === 'function' ? !document.hasFocus() : false;
  const sleeping = (now) => {
    if (!waves || !field || dormant()) return true;
    if (prefersReducedMotion() || state.prefs.motion === 'off' || state.prefs.powerSaver || document.hidden || blurred) return drawnStatic;
    if (now - lastInput > IDLE_MS) return drawnStatic;
    if (!drawnStatic || now - mountedAt < 1600 || (aura.active && now - lastMove < REST_MS)) return false;
    return typeof field.busy === 'function' ? !field.busy() : !waves.active();
  };

  const step = (now) => {
    raf = 0;
    if (sleeping(now)) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - lastStep) / 1000));
    lastStep = now;
    const dark = stageEl.getAttribute('data-theme') !== 'light';
    if (tones === undefined) tones = glowTones(stageEl);
    if (glow) glow.draw(now, { dark, still: prefersReducedMotion(), prismStrength: 1 });
    if (waves.active()) waves.advance(dt);
    if (!drawnStatic || field.needsDraw(now, false)) {
      field.draw(now, palette(stageEl, aura), false);
      drawnStatic = true;
    }
    // 60 pictures a second for a wave, 30 for the soft light under the pointer; on a 120 Hz screen too.
    pace = setTimeout(() => { pace = 0; raf = requestAnimationFrame(step); }, waves.active() ? 10 : 26);
  };

  function wake() {
    if (!raf && !pace) {
      lastStep = performance.now();
      raf = requestAnimationFrame(step);
    }
  }

  listenEl.addEventListener('pointermove', (e) => {
    if (!field || dormant()) return;
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    aura.active = x >= 0 && y >= 0 && x <= r.width && y <= r.height;
    aura.x = x;
    lastMove = performance.now();
    aura.y = y;
    field.invalidate();
    wake();
  }, { passive: true });
  listenEl.addEventListener('pointerleave', () => {
    aura.active = false;
    field?.invalidate();
    wake();
  }, { passive: true });
  listenEl.addEventListener('pointerdown', (e) => {
    if (!waves || dormant()) return;
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (x < 0 || y < 0 || x > r.width || y > r.height) return;
    waves.disturb(Math.floor(x / RIPPLE.cellWidth), Math.floor(y / RIPPLE.cellHeight));
    field?.invalidate();
    wake();
  }, { passive: true });

  window.addEventListener('blur', () => { blurred = true; aura.active = false; });
  window.addEventListener('focus', () => { lastInput = performance.now(); if (!blurred) return; blurred = false; wake(); });
  const onInput = () => {
    const idle = performance.now() - lastInput > IDLE_MS;
    lastInput = performance.now();
    if (idle && !dormant()) wake();
  };
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel']) window.addEventListener(ev, onInput, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });

  // Rebuilding the field (new grid, new GL programs) costs a frame or more: while
  // a panel slides open or shut the canvas just stretches, and the field is
  // rebuilt once the size has settled.
  let resizeT = 0;
  new ResizeObserver(() => {
    if (!field) return setup();
    clearTimeout(resizeT);
    resizeT = setTimeout(setup, 200);
  }).observe(canvas);
  // More lines in the box: the quiet place grows with it.
  const dockEl = document.getElementById('composer-dock');
  if (dockEl) new ResizeObserver(() => { if (field && !dormant()) { calm(); wake(); } }).observe(dockEl);
  setup();

  ctrl = {
    invalidate() {
      drawnStatic = false;
      field?.invalidate();
      glow?.invalidate?.();
      tones = undefined;
      requestAnimationFrame(calm);
      wake();
    },
    burst() {
      if (field?.triggerLiftoffBurst) field.triggerLiftoffBurst(0.5, 0.62);
      else waves?.disturb(Math.round(columns * 0.5), Math.round(rows * 0.62));
      drawnStatic = false;
      wake();
    },
  };
}

export function rippleInvalidate() {
  ctrl?.invalidate();
}

export function rippleBurst() {
  ctrl?.burst();
}
