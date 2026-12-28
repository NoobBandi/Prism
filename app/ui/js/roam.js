// Roaming pixel pets (GPL-3.0-only).
// In the "到處走" presence the two pets live along the bottom edge of the main
// area in every view (chat / home / images / projects / settings): they stroll,
// stop to look at things, sit, nap, peek out from behind the sidebar edge, and
// play with each other (chase, follow, greet, nuzzle). While the agent works
// they settle near the composer and keep it company; they cheer when it ends.
//
// Rules of the house:
//   • never block a control — every frame the floor band is scanned for
//     interactive elements (policy chip, buttons, inputs, menus);
//     pets only ever *stop* in clear stretches. Walking past a control:
//       – a *surface* (a filled button, a text field, a menu or dialog) hides
//         them: they go *behind* it, by its own shape
//       – a *flat* control (a text chip or link with no fill of its own, like
//         the folder / model / policy chips under the composer) can't hide
//         anything, so they walk in front of it
//     The composer card itself is no control: they walk in front of it, for
//     behind it only their legs would show.
//     either way the pet ignores the pointer while it overlaps, so the
//     control under it still takes every click and hover
//   • the stage is pointer-events: none; only a pet's own body takes clicks
//   • the engine survives view switches, so pets carry on where they were
//   • prefers-reduced-motion: no walking, no hopping — the pets just sit
//
// The sprites are the app's own pixel mascots (vendor/prism/dual-mascot-rig.js,
// window.__agPrismMascotArt.drawMainActor), drawn at the rig's 3px grid.

const PX = 3;
const GW = 28, GH = 21; // sprite grid (x ∈ [-6,22), y ∈ [-10,11))
const OX = 6, OY = 10;
const CW = GW * PX, CH = GH * PX; // 84 × 63 canvas
const BODY = 46; // clickable / collision width of a pet (px)
const TICK = 0.1;
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const chance = (p) => Math.random() < p;

const PERSONA = {
  clawd: { walk: 34, run: 96, calm: 0.3 },
  cat: { walk: 26, run: 84, calm: 0.7 },
};

const INTERACTIVE = [
  '.ag-prism-rim', '.pr-policy-chip', 'button', 'a[href]', 'input', 'textarea', 'select',
  '[role="button"]', '[role="menuitem"]', '[role="tab"]', '[contenteditable="true"]',
  '.ag-v2-popover', '[role="menu"]', '[role="dialog"]',
].join(',');
// controls that are always surfaces, whatever their fill
const SURFACE = [
  '.ag-prism-rim', 'input', 'textarea', 'select', '[contenteditable="true"]',
  '.ag-v2-popover', '[role="menu"]', '[role="menuitem"]', '[role="dialog"]',
].join(',');
/** Alpha of a computed colour ("rgba(…)", "rgb(…)", "color(srgb … / a)", …). */
function alphaOf(c) {
  if (!c || c === 'transparent') return 0;
  const m = c.match(/^rgba?\(([^)]*)\)$/);
  if (m) { const v = m[1].split(/[\s,/]+/).filter(Boolean); return v.length > 3 ? parseFloat(v[3]) : 1; }
  const a = c.match(/\/\s*([\d.]+)(%?)\s*\)$/);
  return a ? parseFloat(a[1]) / (a[2] ? 100 : 1) : 1;
}

// tiny pixel fx (2px grid)
const FX_ART = {
  heart: ['.rr.rr.', 'rrrrrrr', 'rrrrrrr', '.rrrrr.', '..rrr..', '...r...'],
  z: ['bbbb', '..b.', '.b..', 'bbbb'],
  note: ['..yy', '..yy', '..y.', '..y.', 'yyy.', 'yyy.'],
  spark: ['..w..', '..w..', 'wwwww', '..w..', '..w..'],
  sweat: ['.c', 'cc', 'cc'],
};
const FX_COL = { r: '#ef7b93', b: '#8ea6f0', y: '#f2b84b', w: '#fff3c4', c: '#8cc8f0' };
const fxCache = new Map();
function fxImage(name) {
  if (fxCache.has(name)) return fxCache.get(name);
  const rows = FX_ART[name];
  const c = document.createElement('canvas');
  c.width = rows[0].length * 2; c.height = rows.length * 2;
  const x = c.getContext('2d');
  rows.forEach((r, j) => [...r].forEach((ch, i) => { if (ch !== '.') { x.fillStyle = FX_COL[ch]; x.fillRect(i * 2, j * 2, 2, 2); } }));
  const url = c.toDataURL();
  fxCache.set(name, url);
  return url;
}

export function createRoam(stage, { reduced, isRunning }) {
  const art = () => globalThis.__agPrismMascotArt || null;
  stage.classList.add('pr-roam2');
  stage.replaceChildren();
  const fxLayer = document.createElement('div');
  fxLayer.className = 'pr-roam-fx';
  stage.appendChild(fxLayer);

  let W = 600; // stage width (px)
  let cornerL = 0, cornerR = 0; // how far the rounded corners of what the floor is in reach under a pet's feet (px)
  let blocks = []; // [x0, x1, top] in stage px, sorted: every control (pets never rest here)
  let solid = []; // the surfaces among them (pets pass behind these)
  let surfaces = []; // the same as they are seen: { x0, x1, top, low (over the floor), r (corners) }
  let flat = []; // the flat ones (pets pass in front, pointer-through)
  // a flat chip gets a wash on hover / while its menu is open: judge each
  // control by its resting look so a pet doesn't dive behind it mid-stride
  const flatSeen = new WeakMap();
  function isFlat(el, cs) {
    if (el.matches(SURFACE)) return false;
    if (flatSeen.has(el) && el.matches(':hover, :active, [aria-expanded="true"]')) return flatSeen.get(el);
    const f = cs.backgroundImage === 'none' && alphaOf(cs.backgroundColor) < 0.3;
    flatSeen.set(el, f);
    return f;
  }
  let visible = false;
  let raf = 0, timer = 0, last = 0, scanT = 0;
  let blurred = typeof document.hasFocus === 'function' ? !document.hasFocus() : false;
  let running = !!isRunning?.();
  let lastActivity = performance.now();
  let lastTyping = 0;
  // Power: after SETTLE_MS without any input (pointer, key, wheel, typing)
  // the pets settle where they are — a nap, a static sprite — and the loop
  // stops: no timers, no frames. The next input wakes them.
  const SETTLE_MS = 30000;
  let lastInput = performance.now();
  let settling = false; // the pets are on their way to rest
  let settled = false; // they rest: nothing is scheduled
  let mood = null; // 'cheer' | 'worry' (short-lived)

  // ── pets ────────────────────────────────────────────────────────────────
  class Pet {
    constructor(kind, x) {
      this.kind = kind;
      this.p = PERSONA[kind];
      this.el = document.createElement('div');
      this.el.className = 'pr-roam-pet';
      this.el.dataset.pet = kind;
      this.el.setAttribute('aria-hidden', 'true');
      this.cv = document.createElement('canvas');
      this.cv.width = CW; this.cv.height = CH;
      this.cv.className = 'pr-roam-sprite';
      this.el.appendChild(this.cv);
      stage.appendChild(this.el);
      this.ctx = this.cv.getContext('2d');
      this.x = x;
      this.y = 0; // hop height (px)
      this.dir = 1; // 1 → right, -1 → left
      this.v = 0;
      this.pose = 'idle';
      this.tick = 0; this.tt = 0;
      this.blink = null; this.blinkAt = rand(2, 5); this.blinkT = 0;
      this.queue = [];
      this.task = null;
      this.key = '';
      this.eye = 0;
      this.clip = '';
      this.el.addEventListener('pointerdown', (e) => { e.stopPropagation(); poke(this); });
    }
    setPose(p) { if (p !== this.pose) { this.pose = p; this.tick = 0; this.tt = 0; } }
    push(...t) { this.queue.push(...t.filter(Boolean)); }
    interrupt(...t) { this.task?.end?.(); this.task = null; this.queue.length = 0; this.push(...t); }

    walkTo(tx, o = {}) {
      const self = this;
      return {
        update(dt) {
          tx = clampX(typeof tx === 'function' ? tx() : tx);
          const d = tx - self.x;
          if (Math.abs(d) < 1.5) { self.v = 0; return true; }
          self.dir = Math.sign(d);
          const vmax = o.run ? self.p.run : self.p.walk;
          const want = Math.min(vmax, Math.sqrt(2 * 160 * Math.abs(d)) + 6);
          self.v += Math.max(-240 * dt, Math.min(240 * dt, want - self.v));
          self.x += self.dir * Math.min(Math.abs(d), self.v * dt);
          self.setPose('walk');
          return false;
        },
        end() { self.v = 0; },
      };
    }
    act(pose, dur, o = {}) {
      const self = this;
      let t = 0, fxT = o.fxDelay ?? 0.2;
      return {
        start() { self.v = 0; if (o.face != null) self.faceTo(o.face); o.onStart?.(); },
        update(dt) {
          t += dt;
          self.setPose(pose);
          if (o.face != null && o.track) self.faceTo(o.face);
          if (o.fx) { fxT -= dt; if (fxT <= 0) { fxT = o.fxEvery ?? 0.6; spawn(o.fx, self); } }
          if (o.until?.(t)) return true;
          return t >= dur;
        },
      };
    }
    hop(h = 14) {
      const self = this;
      let t = 0;
      h = Math.max(3, Math.min(h, headroom(self.x) - 44));
      return { update(dt) { t += dt; self.y = Math.sin(Math.min(1, t / 0.36) * Math.PI) * h; self.setPose(t < 0.3 ? 'wow' : 'happy'); if (t >= 0.36) { self.y = 0; return true; } return false; } };
    }
    call(fn) { return { update() { fn(); return true; } }; }
    /** Stand facing `who` until `cond()` (or give up after `max` s). */
    waitFor(who, cond, max = 7) {
      const self = this;
      let t = 0;
      return { update(dt) { t += dt; self.faceTo(who); self.setPose('idle'); return cond() || t > max; } };
    }
    faceTo(f) {
      const x = typeof f === 'function' ? f() : typeof f === 'object' ? f.x : f;
      if (x == null) return;
      if (Math.abs(x - this.x) > 4) this.dir = Math.sign(x - this.x);
      this.eye = Math.abs(x - this.x) > 4 ? this.dir : 0;
    }

    update(dt) {
      if (!this.task && this.queue.length) { this.task = this.queue.shift(); this.task.start?.(); }
      if (!this.task) { brain(this); if (this.queue.length) { this.task = this.queue.shift(); this.task.start?.(); } }
      if (this.task) {
        let done = false;
        try { done = this.task.update(dt); } catch { done = true; }
        if (done) { this.task.end?.(); this.task = null; }
      }
      // never *rest* inside a blocked stretch (behind a control): walk out to
      // the nearest clear spot. The left edge (peeking past the sidebar) is fine.
      if (this.task && this.pose !== 'walk' && !this.task.edge && (cornerL || this.x > BODY / 2) && blockedAt(this.x)) {
        this.interrupt(this.walkTo(nearestFree(this.x)));
      }
      this.animate(dt);
    }

    /** Seconds per sprite frame for the current pose. */
    frameRate() { return this.pose === 'walk' ? TICK * (this.v > 60 ? 0.6 : 1) : this.pose === 'sleep' ? 0.6 : TICK * 2.2; }
    animate(dt) {
      const R = reduced();
      this.tt += dt;
      if (this.tt >= this.frameRate()) { this.tt = 0; this.tick++; }
      this.blinkAt -= dt;
      if (this.blink) { this.blinkT += dt; const seq = ['half', 'closed', 'half']; this.blink = seq[Math.floor(this.blinkT / 0.07)] || null; }
      else if (this.blinkAt <= 0) { this.blink = 'half'; this.blinkT = 0; this.blinkAt = rand(2.2, 5.5); }
      const tick = R && this.pose !== 'walk' ? 0 : this.tick % (this.pose === 'yawn' ? 12 : 8);
      const key = `${this.pose}|${tick}|${this.blink || ''}|${this.eye}`;
      if (key !== this.key && art()) {
        this.key = key;
        const c = this.ctx;
        c.clearRect(0, 0, CW, CH);
        const opts = {};
        if (this.blink && ['idle', 'walk', 'lookNod', 'gaze', 'readAlong'].includes(this.pose)) opts.blinkStage = this.blink;
        if (this.pose === 'walk') opts.dir = this.dir < 0 ? 'left' : 'right';
        try { art().drawMainActor(c, this.kind, this.pose, tick, OX, OY, PX, opts); } catch {}
      }
      // position + facing (sprites face front; walking flips to the heading)
      const flip = this.pose === 'walk' && this.dir < 0 ? -1 : 1;
      // write styles only when they change (each write costs a style recalc)
      const tf = `translate3d(${Math.round(this.x - BODY / 2)}px, ${-Math.round(this.y)}px, 0)`;
      if (tf !== this.tf) { this.tf = tf; this.el.style.transform = tf; }
      if (flip !== this.flip) { this.flip = flip; this.cv.style.transform = flip < 0 ? 'scaleX(-1)' : ''; }
      // behind a surface? clip the overlapping part. In front of a flat chip?
      // stay whole. Either way, let the pointer through while overlapping.
      let l = 0, r = 0, hidden = false;
      const x0 = this.x - CW / 2, x1 = this.x + CW / 2;
      for (const [b0, b1] of solid) {
        if (b1 <= x0 || b0 >= x1) continue;
        if (b0 <= x0 && b1 >= x1) { hidden = true; break; }
        if (b0 <= x0) l = Math.max(l, b1 - x0);
        else if (b1 >= x1) r = Math.max(r, x1 - b0);
        else { // obstacle in the middle: keep the larger side
          if (b0 - x0 > x1 - b1) r = Math.max(r, x1 - b0); else l = Math.max(l, b1 - x0);
        }
      }
      const clip = behind(x0, this.y, flip);
      if (clip !== this.clip) { this.clip = clip; this.cv.style.clipPath = clip; }
      const bx0 = this.x - BODY / 2, bx1 = this.x + BODY / 2;
      const front = flat.some(([b0, b1]) => b1 > bx0 && b0 < bx1);
      const overlapping = front || hidden || l > (CW - BODY) / 2 || r > (CW - BODY) / 2;
      if (overlapping !== this.overlapping) { this.overlapping = overlapping; this.el.style.pointerEvents = overlapping ? 'none' : ''; }
    }
  }

  /** What the surfaces in front hide of a sprite whose left edge is at `x0`, `y` above the floor: their own shape,
   *  round corners and all, and nothing beside or under it. */
  function behind(x0, y, flip) {
    const over = surfaces.filter((s) => s.x1 > x0 && s.x0 < x0 + CW && s.top > y && s.low < CH + y);
    if (!over.length) return '';
    const n = (v) => Math.round(v * 2) / 2;
    const holes = over.map((s) => {
      const w = s.x1 - s.x0, h = s.top - s.low, r = Math.min(s.r, w / 2, h / 2);
      const x = flip < 0 ? CW - (s.x1 - x0) : s.x0 - x0, t = CH + y - s.top;
      return `M${n(x + r)} ${n(t)}h${n(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${n(h - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${r}h${n(2 * r - w)}a${r} ${r} 0 0 1 ${-r} ${-r}v${n(2 * r - h)}a${r} ${r} 0 0 1 ${r} ${-r}z`;
    });
    return `path(evenodd, "M0 0h${CW}v${CH}h${-CW}z${holes.join('')}")`;
  }

  // The box one sees may be inside the element that is looked for (a frame around it, a theme's own part).
  const faces = new WeakMap();
  function faceOf(el) {
    const known = faces.get(el);
    if (known?.isConnected) return known;
    const { width } = el.getBoundingClientRect();
    let level = [el], best = el;
    for (let depth = 0; depth < 8 && level.length; depth++) {
      const seen = level.find((e) => {
        const c = getComputedStyle(e);
        return e.getBoundingClientRect().width > width * 0.9 && (alphaOf(c.backgroundColor) > 0.3 || c.backgroundImage !== 'none') && parseFloat(c.borderBottomLeftRadius) > 0;
      });
      if (seen) { best = seen; break; }
      level = level.flatMap((e) => [...(e.shadowRoot?.children || []), ...e.children]).slice(0, 40);
    }
    faces.set(el, best);
    return best;
  }

  const pets = [new Pet('clawd', 0), new Pet('cat', 0)];
  const [A, B] = pets;
  const other = (p) => (p === A ? B : A);

  // ── space: free stretches of the floor ───────────────────────────────────
  const clampX = (x) => Math.max(cornerL ? cornerL + BODY / 2 : -BODY * 0.55, Math.min(W - cornerR - BODY / 2, x));
  function blockedAt(x, pad = BODY / 2 + 6) {
    for (const [b0, b1] of blocks) if (x > b0 - pad && x < b1 + pad) return true;
    return x > W - cornerR - BODY / 2 - 2 || (cornerL > 0 && x < cornerL + BODY / 2 - 2);
  }
  function freeSegments() {
    const segs = [];
    let x = cornerL + BODY / 2 + (cornerL ? 0 : 4);
    for (const [b0, b1] of blocks) {
      const end = b0 - BODY / 2 - 6;
      if (end - x > 8) segs.push([x, end]);
      x = Math.max(x, b1 + BODY / 2 + 6);
    }
    const end = W - cornerR - BODY / 2 - (cornerR ? 0 : 4);
    if (end - x > 8) segs.push([x, end]);
    return segs;
  }
  function nearestFree(x) {
    let best = x, bd = Infinity;
    for (const [a, b] of freeSegments()) {
      const c = Math.max(a, Math.min(b, x));
      if (Math.abs(c - x) < bd) { bd = Math.abs(c - x); best = c; }
    }
    return best;
  }
  /** Near `x`, but not on `o`: where its stretch has no room for two, in another one. */
  function beside(o, x) {
    const to = nearestFree(x);
    if (Math.abs(to - o.x) >= BODY - 10) return to;
    const far = freeSegments().map(([a, b]) => (a + b) / 2).filter((c) => Math.abs(c - o.x) >= BODY - 10);
    return far.length ? far.reduce((m, c) => (Math.abs(c - x) < Math.abs(m - x) ? c : m)) : to;
  }
  function anyFree(near, span) {
    const segs = freeSegments();
    if (!segs.length) return near ?? W / 2;
    const cands = segs.map(([a, b]) => (near == null ? [a, b] : [Math.max(a, near - span), Math.min(b, near + span)])).filter(([a, b]) => b > a);
    const pool = cands.length ? cands : segs;
    const tot = pool.reduce((s, [a, b]) => s + (b - a) + 20, 0);
    let r = Math.random() * tot;
    for (const [a, b] of pool) { r -= b - a + 20; if (r <= 0) return rand(a, b); }
    return rand(pool[0][0], pool[0][1]);
  }
  /** A free place, and not where `o` is (tried a few times: there may be no other). */
  function randomFree(near, span = 260, o = null) {
    let x = anyFree(near, span);
    for (let i = 0; o && Math.abs(x - o.x) < BODY + 8 && i < 8; i++) x = anyFree(near, span + i * 60);
    return x;
  }
  const segOf = (x) => freeSegments().find(([a, b]) => x >= a - 1 && x <= b + 1) || null;

  /** The controls inside the shadow roots under `root` that reach down to the floor's band. */
  function within(root, band) {
    const out = [];
    for (const el of root.querySelectorAll('*')) {
      if (!el.shadowRoot) continue;
      const r = el.getBoundingClientRect();
      if (r.height && r.bottom > band.top && r.top < band.bottom) out.push(...el.shadowRoot.querySelectorAll(INTERACTIVE), ...within(el.shadowRoot, band));
    }
    return out;
  }

  function scan() {
    const sr = stage.getBoundingClientRect();
    W = Math.max(200, sr.width);
    // the pets' own height (plus a little headroom): controls above this line
    // are out of reach, so the floor under the composer card stays walkable
    const band = { top: sr.bottom - 50, bottom: sr.bottom };
    const out = [];
    const covers = [];
    const host = stage.parentElement || document.body;
    const frame = getComputedStyle(host);
    // (A quarter circle has hardly any reach a few pixels up: half its radius clears the feet.)
    cornerL = (parseFloat(frame.borderBottomLeftRadius) || 0) / 2;
    cornerR = (parseFloat(frame.borderBottomRightRadius) || 0) / 2;
    // (A theme's own parts have their controls in a shadow root.)
    const list = [...host.querySelectorAll(INTERACTIVE), ...within(host, band), ...document.querySelectorAll('body > .ag-v2-popover, body > [role="menu"], body > [role="dialog"]')];
    for (const el of list) {
      // The message box is no wall: they walk in front of it, and only its controls count.
      if (el === stage || stage.contains(el) || el.matches('.ag-prism-rim')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (r.bottom <= band.top || r.top >= band.bottom || r.right <= sr.left || r.left >= sr.right) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
      const flatOne = isFlat(el, cs);
      out.push([r.left - sr.left - 10, r.right - sr.left + 10, r.top - sr.top, flatOne]);
      if (!flatOne) {
        const face = faceOf(el), q = face === el ? r : face.getBoundingClientRect();
        covers.push({ x0: q.left - sr.left, x1: q.right - sr.left, top: sr.bottom - q.top, low: sr.bottom - q.bottom, r: parseFloat(getComputedStyle(face).borderBottomLeftRadius) || 0 });
      }
    }
    out.sort((a, b) => a[0] - b[0]);
    const merge = (list) => {
      const merged = [];
      for (const b of list) {
        const m = merged[merged.length - 1];
        if (m && b[0] <= m[1] + BODY + 12) { m[1] = Math.max(m[1], b[1]); m[2] = Math.min(m[2], b[2]); } else merged.push(b.slice(0, 3));
      }
      return merged;
    };
    // (One inside another hides nothing more.)
    surfaces = covers.filter((s) => !covers.some((o) => o !== s && o.x0 <= s.x0 && o.x1 >= s.x1 && o.top >= s.top && o.low <= s.low));
    blocks = merge(out);
    solid = merge(out.filter((b) => !b[3]));
    flat = out.filter((b) => b[3]).map((b) => b.slice(0, 3));
    composerRect = (() => {
      const c = host.querySelector('.ag-prism-rim');
      if (!c) return null;
      const r = c.getBoundingClientRect();
      if (r.width < 2 || r.bottom < sr.top - 40) return null;
      return { x0: r.left - sr.left, x1: r.right - sr.left, room: sr.bottom - r.bottom };
    })();
  }
  let composerRect = null;
  /** Free height above the floor at x (px): limited under the composer card. */
  const headroom = (x) => (composerRect && x > composerRect.x0 - BODY / 2 && x < composerRect.x1 + BODY / 2 ? composerRect.room : 999);

  // ── fx ──────────────────────────────────────────────────────────────────
  function spawn(name, pet, o = {}) {
    if (reduced() && name !== 'z') return;
    const img = document.createElement('img');
    img.src = fxImage(name);
    img.className = 'pr-roam-fx-i';
    img.alt = '';
    // under the composer card the fx stay low and beside the pet, never over it
    const low = headroom(pet.x) < 90;
    const x = pet.x + (o.dx ?? (low ? pick([-1, 1]) * rand(22, 28) : rand(-10, 10)));
    img.style.left = `${Math.round(x)}px`;
    img.style.bottom = `${Math.round((low ? 24 : 48) + pet.y + (o.dy ?? 0))}px`;
    img.style.setProperty('--dx', `${Math.round(rand(-8, 8))}px`);
    img.style.setProperty('--rise', low ? `${-Math.max(4, Math.min(26, headroom(pet.x) - 44))}px` : '-26px');
    img.dataset.kind = name;
    fxLayer.appendChild(img);
    setTimeout(() => img.remove(), 1600);
  }

  // ── brain ───────────────────────────────────────────────────────────────
  function brain(pet) {
    if (settling) { pet.push(...settleChain(pet)); return; }
    const o = other(pet);
    const now = performance.now();
    const idleFor = (now - lastActivity) / 1000;
    if (reduced()) { pet.push(pet.act(chance(0.3) ? 'lookNod' : pet.kind === 'cat' ? 'loaf' : 'idle', rand(6, 12))); return; }
    if (mood === 'cheer') { pet.push(pet.hop(16), pet.act('happy', 1.2, { fx: 'note', fxEvery: 0.5 }), pet.act('idle', 1)); return; }
    if (mood === 'worry') { pet.push(pet.act('worry', 2.2, { fx: 'sweat', fxEvery: 1.2 }), pet.act('idle', 1)); return; }
    if (running) { busyPlan(pet); return; }
    if (idleFor > 45) {
      // the app has been quiet for a while: find a spot and nap
      const x = segOf(pet.x) ? pet.x : nearestFree(pet.x);
      pet.push(pet.walkTo(x), pet.act(pet.kind === 'cat' ? 'loaf' : 'squash', 1), pet.act('sleep', rand(25, 50), { fx: 'z', fxEvery: 3.4, until: () => (performance.now() - lastActivity) / 1000 < 5 || running }), pet.act('yawn', 1.4), pet.act('stretch', 0.8));
      return;
    }
    // Power: walking and play only follow recent activity; once you have
    // been still for a few seconds the pets stay put (sit, look, groom, doze),
    // which needs a frame only every sprite tick instead of ~30 fps.
    const lively = idleFor < 15;
    const near = lively && Math.abs(o.x - pet.x) < 260 && segOf(o.x) && segOf(pet.x) === segOf(o.x);
    const oFree = lively && (!o.task || o.task.casual);
    const W8 = [
      ['wander', lively ? 3 : 0],
      ['sit', 1.4 + pet.p.calm * 2],
      ['look', 1.4],
      ['groom', pet.kind === 'cat' ? 1.2 : 0.3],
      ['stretch', 0.5],
      ['peek', cornerL || !lively || blockedAt(BODY) || o.x < BODY * 2 || o.last === 'peek' ? 0 : pet.x < W * 0.4 ? 1 : 0.4],
      ['nap', lively ? 0.2 : 1.6],
      ['chase', near && oFree ? (pet.kind === 'clawd' ? 1.0 : 0.5) : 0],
      ['follow', oFree ? 0.8 : 0],
      ['greet', oFree ? 0.8 : 0],
      ['nuzzle', near && oFree ? 0.8 : 0],
    ].filter(([k, w]) => w > 0 && k !== pet.last);
    let r = Math.random() * W8.reduce((s, [, w]) => s + w, 0), plan = lively ? 'wander' : 'sit';
    for (const [k, w] of W8) { r -= w; if (r <= 0) { plan = k; break; } }
    pet.last = plan;
    PLANS[plan](pet, o);
  }
  /** Where `pet` lies down: a clear spot, not on top of the other pet. */
  function restSpot(pet) {
    let x = blockedAt(pet.x) ? nearestFree(pet.x) : pet.x;
    const o = other(pet);
    if (o.task?.settle && Math.abs(x - o.x) < BODY - 10) x = nearestFree(x + Math.sign(x - o.x || 1) * (BODY + 18));
    return x;
  }
  /** Walk (only if it must) to a resting spot, curl up, and sleep until woken. */
  function settleChain(pet) {
    const mark = (t) => { t.settle = true; return t; };
    const x = restSpot(pet);
    const rest = mark({ rest: true, start() { pet.v = 0; }, update() { pet.setPose('sleep'); return false; } });
    if (pet.pose === 'sleep' && Math.abs(x - pet.x) < 2) return [rest];
    return [...(Math.abs(x - pet.x) >= 2 ? [mark(pet.walkTo(x))] : []), mark(pet.act(pet.kind === 'cat' ? 'loaf' : 'squash', 0.8)), rest];
  }
  const resting = (p) => p.task?.rest && p.pose === 'sleep' && p.v === 0 && p.y === 0 && !p.blink && !p.queue.length;
  function wake() {
    if (!settling && !settled) return;
    settling = false;
    settled = false;
    delete stage.dataset.settled;
    for (const p of pets) if (p.task?.settle) p.interrupt(p.act('yawn', 1.2), p.act('stretch', 0.8), p.act('idle', 1));
    last = performance.now();
    kick();
  }
  const casual = (t) => { t.casual = true; return t; };
  let duoUntil = 0; // while a two-pet routine plays, closeness is intended
  const duo = (sec) => { duoUntil = performance.now() + sec * 1000; };
  const PLANS = {
    wander(pet) { pet.push(casual(pet.walkTo(randomFree(pet.x, 260, other(pet)))), casual(pet.act('idle', rand(1.5, 4)))); },
    sit(pet) { pet.push(casual(pet.act(pet.kind === 'cat' ? 'loaf' : 'squash', rand(5, 10))), casual(pet.act('idle', 1))); },
    look(pet) {
      // look at something: the composer if there is one, else the other pet, else just up
      const tgt = composerRect ? (pet.x < composerRect.x0 ? composerRect.x0 + 40 : composerRect.x1 - 40) : other(pet).x;
      pet.push(casual(pet.act('tilt', 1.2, { face: tgt })), casual(pet.act('gaze', rand(1.5, 3), { face: tgt })), casual(pet.act('lookNod', 1)));
    },
    groom(pet) { pet.push(casual(pet.act('groom', rand(2.5, 4))), casual(pet.act('idle', 1))); },
    stretch(pet) { pet.push(casual(pet.act('stretch', 1)), casual(pet.act('yawn', 1.4)), casual(pet.act('idle', 1))); },
    nap(pet) { pet.push(pet.act(pet.kind === 'cat' ? 'loaf' : 'squash', 0.8), pet.act('sleep', rand(14, 26), { fx: 'z', fxEvery: 3.4, until: () => running }), pet.act('yawn', 1.4)); },
    /** Sidebar edge: tiptoe to the left edge, half hide behind it, peek out. */
    peek(pet) {
      const edge = (t) => { t.edge = true; return t; };
      pet.push(pet.walkTo(BODY / 2 + 8), edge(pet.act('idle', 0.5, { face: -100 })), edge(pet.walkTo(-BODY * 0.12)), edge(pet.act('idle', rand(1.2, 2.4))),
        edge(pet.act('peek', 1.8, { face: W })), edge(pet.walkTo(BODY * 0.3)), edge(pet.act('tilt', 1.2, { face: W })), pet.walkTo(BODY / 2 + 12), pet.act('happy', 0.8, { fx: 'spark', fxEvery: 0.4 }));
    },
    chase(pet, o) {
      duo(14);
      const legs = [0, 1, 2].map(() => randomFree(o.x, 320));
      o.interrupt(o.act('wow', 0.35, { face: pet }), ...legs.map((x) => o.walkTo(x, { run: true })), o.act('happy', 1, { face: pet, fx: 'note' }));
      pet.push(pet.act('happy', 0.4, { face: o }), ...legs.map((x, i) => pet.walkTo(() => o.x - Math.sign(o.x - pet.x || 1) * (BODY + 6) * (i === 2 ? 1.1 : 1.4), { run: true })), pet.act('happy', 1, { face: o, fx: 'note' }));
    },
    follow(pet, o) {
      duo(14);
      // follow-the-leader: pet leads a little stroll, o trails a body length behind
      const pts = [randomFree(pet.x, 300), randomFree(pet.x, 300)];
      let done = false;
      pet.push(pet.act('lookNod', 0.6, { face: o }), ...pts.map((x) => pet.walkTo(x)), pet.call(() => { done = true; }), pet.act('happy', 0.8, { face: o }));
      o.interrupt(o.act('tilt', 0.5, { face: pet }), {
        update(dt) {
          const target = clampX(pet.x - pet.dir * (BODY + 10));
          const d = target - o.x;
          if (Math.abs(d) > 3) { o.dir = Math.sign(d); o.x += Math.sign(d) * Math.min(Math.abs(d), o.p.walk * 1.15 * dt); o.setPose('walk'); }
          else { o.setPose('idle'); o.faceTo(pet); }
          return done;
        },
      }, o.act('happy', 0.8, { face: pet, fx: 'heart' }));
    },
    greet(pet, o) {
      duo(14);
      const mid = nearestFree((pet.x + o.x) / 2);
      const side = pet.x < o.x ? -1 : 1;
      let ra = false, rb = false;
      pet.push(pet.walkTo(clampX(mid + side * (BODY / 2 + 8))), pet.call(() => { ra = true; }), pet.waitFor(o, () => rb), pet.act('wave', 1.4, { face: o, fx: 'heart', fxEvery: 0.9 }), pet.act('idle', 1, { face: o }));
      o.interrupt(o.walkTo(clampX(mid - side * (BODY / 2 + 8))), o.call(() => { rb = true; }), o.waitFor(pet, () => ra), o.act('chatGreet', 1.4, { face: pet }), o.act('idle', 1, { face: pet }));
    },
    nuzzle(pet, o) {
      duo(14);
      const mid = nearestFree((pet.x + o.x) / 2);
      const side = pet.x < o.x ? -1 : 1;
      let ra = false, rb = false;
      pet.push(pet.walkTo(clampX(mid + side * 21)), pet.call(() => { ra = true; }), pet.waitFor(o, () => rb), pet.act('pet', 2.2, { face: o, fx: 'heart', fxEvery: 0.6 }));
      o.interrupt(o.walkTo(clampX(mid - side * 21)), o.call(() => { rb = true; }), o.waitFor(pet, () => ra), o.act('pet', 2.2, { face: pet }));
    },
  };
  /** Agent at work: settle beside the composer and keep it company, calmly. */
  function busyPlan(pet) {
    let spot;
    if (composerRect) {
      const w = composerRect.x1 - composerRect.x0;
      const base = composerRect.x0 + w * 0.32 + (pet === A ? 0 : BODY + 14);
      spot = nearestFree(base);
    } else spot = nearestFree(pet.x);
    const face = composerRect ? (composerRect.x0 + composerRect.x1) / 2 : W / 2;
    pet.push(pet.walkTo(spot), pet.kind === 'clawd'
      ? pet.act(chance(0.5) ? 'readAlong' : 'write', rand(5, 9), { face, until: () => !running })
      : pet.act(chance(0.6) ? 'loaf' : 'gaze', rand(5, 9), { face, until: () => !running }), pet.act('lookNod', 0.9, { face }));
  }

  function poke(pet) {
    lastActivity = performance.now();
    queueMicrotask(kick);
    if (pet.pose === 'sleep') { spawn('z', pet); pet.interrupt(pet.act('yawn', 1.2), pet.act('idle', 1.5)); return; }
    pet.interrupt(pet.hop(12), pet.act('happy', 1.0, { fx: 'heart', fxEvery: 0.4 }), pet.act('idle', 1.4));
  }

  // ── loop ────────────────────────────────────────────────────────────────
  // Power: the loop only runs as fast as the pets need. A walking / hopping
  // pet gets ~30 fps (positions snap to whole pixels on a 3 px sprite grid, so
  // 60 fps looks the same); a pet standing still only wakes for its next
  // sprite frame or blink (≈4 fps, ≈1.7 fps asleep). Nothing runs while the
  // stage is hidden, the page is hidden or the window is not focused.
  let frameAt = 0;
  function frame(now) {
    raf = 0;
    if (!visible || document.hidden || blurred) return;
    frameAt = performance.now();
    const dt = Math.min(0.7, (now - last) / 1000 || 0.016);
    last = now;
    scanT -= dt;
    if (scanT <= 0) { scan(); scanT = moving() ? 0.35 : 2; }
    if (!settling && now - lastInput > SETTLE_MS) {
      settling = true;
      for (const p of pets) if (!p.task?.settle) p.interrupt(...settleChain(p));
    }
    for (const p of pets) p.update(dt);
    if (settling && pets.every(resting)) {
      // asleep and drawn: nothing more to schedule until an input wakes them
      settled = true;
      stage.dataset.settled = 'true';
      return;
    }
    // two pets never settle inside each other: if both are just idling in the
    // same spot, the more restless one ambles a little way off
    if (Math.abs(B.x - A.x) < BODY - 10 && A.v === 0 && B.v === 0 && now > duoUntil && !reduced()
      && (A.task?.casual || B.task?.casual)) {
      const m = A.task?.casual && (!B.task?.casual || A.p.calm < B.p.calm) ? A : B;
      const away = Math.sign(m.x - other(m).x || 1);
      m.interrupt(casual(m.walkTo(beside(other(m), m.x + away * (BODY + 18)))), casual(m.act('idle', rand(1, 2.5), { face: other(m) })));
    }
    schedule(nextDelay());
  }
  const moving = () => pets.some((p) => p.pose === 'walk' || p.v !== 0 || p.y !== 0);
  /** Milliseconds until a pet next needs a frame. */
  function nextDelay() {
    // ~30 fps: wait out most of a 33 ms period, then take the next vsync
    // While the agent streams, walking drops to ~15 fps so the chat gets the main thread.
    if (moving()) return Math.max(1, (running ? 62 : 29) - (performance.now() - frameAt));
    const R = reduced();
    let s = R ? 1 : 0.6;
    for (const p of pets) {
      if (p.blink) { s = Math.min(s, 0.07); continue; }
      s = Math.min(s, Math.max(0, p.blinkAt));
      if (!R) s = Math.min(s, Math.max(0, p.frameRate() - p.tt));
    }
    return Math.max(40, s * 1000);
  }
  function cancel() {
    if (raf > 0) cancelAnimationFrame(raf);
    if (timer) clearTimeout(timer);
    raf = 0; timer = 0;
  }
  function schedule(delay = 0) {
    if (raf || timer || settled || !visible || document.hidden || blurred) return;
    if (delay > 0) timer = setTimeout(() => { timer = 0; schedule(); }, delay);
    else raf = requestAnimationFrame(frame);
  }
  /** Something changed (view, running, poke): run a frame now, not at the next slow tick. */
  function kick() {
    if (!visible) return;
    // Resting: one frame to look around (a control may have moved under a
    // pet); if all is well they are still asleep and it stops again.
    settled = false;
    if (timer) { clearTimeout(timer); timer = 0; }
    schedule();
  }
  const resume = () => { cancel(); last = performance.now(); scanT = 0; schedule(); };
  const onVis = () => { if (document.hidden) cancel(); else if (visible && !blurred) resume(); };
  const onBlur = () => { blurred = true; cancel(); };
  const onFocus = () => { if (!blurred) return; blurred = false; if (visible && !document.hidden) resume(); };
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  // controls that appear / move under the pets: rescan soon (not every frame)
  const onLayout = () => { if (scanT > 0.25) scanT = 0.25; };
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { scanT = 0; kick(); }) : null;
  ro?.observe(stage);
  const mo = typeof MutationObserver === 'function' ? new MutationObserver(onLayout) : null;
  if (mo && stage.parentElement) mo.observe(stage.parentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  mo?.observe(document.body, { childList: true }); // body-level popovers / menus / dialogs
  const onAct = () => { lastActivity = performance.now(); };
  window.addEventListener('pointerdown', onAct, { passive: true });
  window.addEventListener('keydown', onAct, { passive: true });
  const onInput = () => { lastInput = performance.now(); if (settling) wake(); };
  for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel']) window.addEventListener(ev, onInput, { capture: true, passive: true });

  /** First appearance: side by side in the roomiest clear stretch. */
  function place() {
    const segs = freeSegments();
    const s = segs.length ? segs.reduce((m, g) => (g[1] - g[0] > m[1] - m[0] ? g : m)) : [W * 0.4, W * 0.6];
    const c = (s[0] + s[1]) / 2;
    A.x = Math.max(s[0], c - 36);
    B.x = beside(A, Math.min(s[1], c + 36));
  }
  let placed = false;

  const api = {
    show() {
      if (visible) return;
      visible = true;
      stage.hidden = false;
      cancel();
      last = performance.now();
      scan();
      if (!placed) { placed = true; place(); }
      // whatever moved under the pets while they were away, walk out of it calmly
      for (const p of pets) if (blockedAt(p.x)) p.interrupt(p.walkTo(nearestFree(p.x)));
      schedule();
    },
    hide() { visible = false; cancel(); },
    rescan() { scanT = 0; kick(); },
    setRunning(on) {
      const was = running;
      running = !!on;
      if (running !== was) kick();
      if (running && !was) for (const p of pets) if (p.pose === 'sleep' || p.task?.casual) p.interrupt(p.act('wow', 0.35), p.act('idle', 0.4));
    },
    notify(event, payload = {}) {
      lastActivity = performance.now();
      queueMicrotask(kick);
      if (event === 'streamDone' && !settling) {
        mood = payload.error ? 'worry' : 'cheer';
        setTimeout(() => { mood = null; }, 2500);
        for (const p of pets) p.interrupt();
      }
    },
    onUserType() {
      lastActivity = performance.now();
      onInput();
      const t = performance.now();
      if (t - lastTyping < 4000 || !composerRect) return;
      lastTyping = t;
      const p = Math.abs(A.x - composerRect.x0) < Math.abs(B.x - composerRect.x0) ? A : B;
      if (p.pose === 'sleep' || !p.task?.casual) return;
      const face = (composerRect.x0 + composerRect.x1) / 2;
      p.interrupt(p.act('tilt', 1.1, { face }), p.act('gaze', 1.6, { face }));
      kick();
    },
    debug: () => ({ settling, settled, W, blocks: blocks.map((b) => b.map(Math.round)), solid: solid.map((b) => b.map(Math.round)), flat: flat.map((b) => b.map(Math.round)), segs: freeSegments().map((b) => b.map(Math.round)), pets: pets.map((p) => ({ kind: p.kind, x: Math.round(p.x), pose: p.pose, last: p.last, casual: !!p.task?.casual, q: p.queue.length, clip: p.clip, pe: p.el.style.pointerEvents })) }),
    dispose() {
      visible = false;
      cancel();
      ro?.disconnect();
      mo?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pointerdown', onAct);
      window.removeEventListener('keydown', onAct);
      for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel']) window.removeEventListener(ev, onInput, { capture: true });
      stage.classList.remove('pr-roam2');
      stage.replaceChildren();
    },
  };
  if (/[?&]gdebug\b/.test(location.search)) globalThis.__roamDebug = Object.assign(api, { pets, plan: (i, name) => { const p = pets[i]; p.interrupt(); p.last = name; PLANS[name](p, other(p)); } });
  return api;
}
