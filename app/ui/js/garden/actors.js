// The two voxel pets living on the island (GPL-3.0-only).
// Each pet is a small task-queue agent. An autonomous "brain" fills the queue
// with little plans that use the home: walk in through the front door and show
// up at the window, sit on the porch steps, sun-bathe on the porch, nap in the
// pet house, ride the swing, cross the bridge, lap water off the dock, sniff
// the veggie bed, watch butterflies or fireflies, fetch the mail, peek out
// from behind the shed — plus two-pet routines (follow-the-leader, nuzzles,
// sitting on the bench together, hide-and-seek). Plans depend on the time of
// day, the weather (rain → shelter) and the pet's needs. Care actions from the
// HUD interrupt politely: a pet that is inside or on the swing first comes
// back out, then reacts.
//
// Movement: A* on the nav grid (nav.js), string-pulled; pets steer with eased
// turning and acceleration, follow the ground height (porch, steps, dock,
// bridge) and only ever fade where it makes sense (stepping through the door).

import * as THREE from '../../vendor/three/three.module.min.js';
import { petGeometry, PET_VOXEL } from './petvox.js';
import { LAYOUT } from './world.js';
import { contactShadowTexture } from './fx.js';
import { miniModel } from './voxel.js';

const TAU = Math.PI * 2;
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const chance = (p) => Math.random() < p;
const angDiff = (a, b) => { let d = (b - a) % TAU; if (d > Math.PI) d -= TAU; if (d < -Math.PI) d += TAU; return d; };
const EAST = Math.PI / 2, WEST = -Math.PI / 2, SOUTH = 0, NORTH = Math.PI;

const PERSONA = {
  clawd: { walk: 1.75, run: 3.5, hop: 0.13, hopRate: 3.2, playful: 0.75, calm: 0.25 },
  cat: { walk: 1.3, run: 3.0, hop: 0.05, hopRate: 2.4, playful: 0.35, calm: 0.75 },
};
const FX = { z: 0.42, heart: 0.58, sparkle: 0.42, note: 0.5, crumb: 0.14, bang: 0.55, drop: 0.3 };

// ── props: ball & bowl ───────────────────────────────────────────────────────
function ballGeometry() {
  return miniModel({
    cell: 0.0625, size: [0.5, 0.5, 0.5], ao: 0.3,
    build: (g) => g.blob(0, 0.22, 0, 0.21, 0.21, 0.21, (i, j, k, x, y) => (Math.abs(y - 0.22) < 0.04 ? 0xfff6e6 : Math.abs(x) < 0.04 ? 0x6f9be0 : 0xf27a8e)),
  });
}
function bowlGeometry() {
  return miniModel({
    cell: 0.0625, size: [0.75, 0.3, 0.75], ao: 0.6,
    build: (g) => g.box(-0.375, 0, -0.375, 0.375, 0.25, 0.375, (i, j, k, x, y, z) => {
      const d = Math.hypot(x, z);
      if (d > 0.33) return undefined;
      if (d < 0.24 && y > 0.06) return undefined;
      return y > 0.18 ? 0xfff6e6 : 0x6f9be0;
    }),
  });
}
function foodGeometry() {
  return miniModel({
    cell: 0.0625, size: [0.5, 0.3, 0.5], ao: 0.5,
    build: (g) => g.blob(0, 0.1, 0, 0.22, 0.14, 0.22, (i, j, k) => ((i + j * 3 + k * 7) % 5 === 0 ? 0xf2b84b : (i + k) % 2 ? 0xc8814a : 0xb06d3c)),
  });
}

export function createPets(scene, { care, fx, getCamera, reduced, nav, props }) {
  const L = LAYOUT;
  const shadowTex = contactShadowTexture();
  const selfLit = { value: 0 };
  const baseMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0 });
  baseMat.onBeforeCompile = (sh) => {
    sh.uniforms.uSelfLit = selfLit;
    sh.fragmentShader = 'uniform float uSelfLit;\n' + sh.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance += vColor.rgb * uSelfLit;');
  };
  baseMat.customProgramCacheKey = () => 'pet-selflit';
  const propMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0 });
  const env = { night: 0, time: 0, hour: 12, weather: 'clear', sun: 0 };

  // ── shared props ──────────────────────────────────────────────────────────
  const ball = new THREE.Mesh(ballGeometry(), propMat);
  ball.castShadow = true;
  ball.visible = false;
  ball.geometry.translate(0, -0.22, 0);
  const ballState = { active: false, from: new THREE.Vector3(), to: new THREE.Vector3(), t: 1, dur: 1, h: 0.6, fade: 1, fading: false };
  scene.add(ball);

  function freeNear(x, z, r = 0.6) {
    const p = nav.nearest(x, z, r + 3);
    return p && nav.heightAt(p[0], p[1]) === 0 ? p : null;
  }
  function kickBall(fromX, fromZ, dirAngle, dist) {
    let tx = fromX + Math.sin(dirAngle) * dist, tz = fromZ + Math.cos(dirAngle) * dist;
    for (let n = 0; n < 14 && !(nav.free(tx, tz) && nav.heightAt(tx, tz) === 0); n++) {
      dirAngle += rand(-1.6, 1.6);
      tx = fromX + Math.sin(dirAngle) * dist; tz = fromZ + Math.cos(dirAngle) * dist;
    }
    if (!nav.free(tx, tz)) [tx, tz] = nav.randomFree(Math.random, [fromX, fromZ], 3);
    ballState.from.copy(ball.position);
    ballState.to.set(tx, 0.22, tz);
    ballState.t = 0;
    ballState.dur = Math.max(0.6, Math.hypot(tx - ball.position.x, tz - ball.position.z) / 4.5);
    ballState.h = 0.5 + Math.random() * 0.4;
  }
  function updateBall(dt) {
    if (!ballState.active) { ball.visible = false; return; }
    ball.visible = true;
    if (ballState.t < 1) {
      ballState.t = Math.min(1, ballState.t + dt / ballState.dur);
      const t = ballState.t;
      ball.position.lerpVectors(ballState.from, ballState.to, 1 - (1 - t) * (1 - t));
      const y = t < 0.62 ? Math.sin((t / 0.62) * Math.PI) * ballState.h : Math.sin(((t - 0.62) / 0.38) * Math.PI) * ballState.h * 0.32;
      ball.position.y = 0.22 + y;
      const dx = ballState.to.x - ballState.from.x, dz = ballState.to.z - ballState.from.z;
      ball.rotation.x += dz * dt * 3;
      ball.rotation.z -= dx * dt * 3;
    }
    if (ballState.fading) {
      ballState.fade -= dt * 1.5;
      ball.scale.setScalar(Math.max(0.01, ballState.fade));
      if (ballState.fade <= 0) { ballState.active = false; ballState.fading = false; ball.scale.setScalar(1); }
    }
  }

  const bowlGeo = bowlGeometry(), foodGeo = foodGeometry();
  const bowls = [];
  function spawnBowl(x, z) {
    const g = new THREE.Group();
    const b = new THREE.Mesh(bowlGeo, propMat);
    const f = new THREE.Mesh(foodGeo, propMat);
    f.position.y = 0.07;
    b.castShadow = true;
    g.add(b, f);
    g.position.set(x, 1.6, z);
    g.userData = { t: 0, food: f, eaten: 0, life: 0, fading: false };
    scene.add(g);
    bowls.push(g);
    return g;
  }
  function updateBowls(dt) {
    for (let i = bowls.length - 1; i >= 0; i--) {
      const g = bowls[i], u = g.userData;
      u.t += dt;
      const t = Math.min(1, u.t / 0.55);
      g.position.y = t < 1 ? (1 - t) * (1 - t) * 1.6 : 0;
      if (t >= 1 && u.t < 0.75) { const s = 1 + Math.sin(((u.t - 0.55) / 0.2) * Math.PI) * 0.12; g.scale.set(s, 2 - s, s); } else if (!u.fading) g.scale.set(1, 1, 1);
      u.food.scale.setScalar(Math.max(0.01, 1 - u.eaten));
      u.food.visible = u.eaten < 0.98;
      if (u.fading) {
        u.life += dt;
        g.scale.setScalar(Math.max(0.01, 1 - u.life / 0.5));
        if (u.life > 0.5) { scene.remove(g); bowls.splice(i, 1); }
      }
    }
  }

  const letterGeo = props.letterGeo;

  // ── actor ─────────────────────────────────────────────────────────────────
  class Pet {
    constructor(id, kind, x, z) {
      this.id = id;
      this.kind = kind;
      this.p = PERSONA[kind] || PERSONA.clawd;
      this.root = new THREE.Group();
      this.body = new THREE.Group();
      this.mat = baseMat.clone();
      this.mat.onBeforeCompile = baseMat.onBeforeCompile;
      this.mat.customProgramCacheKey = baseMat.customProgramCacheKey;
      this.outlineMat = new THREE.MeshBasicMaterial({ color: 0x2a2233, side: THREE.BackSide, transparent: true, opacity: 0.55 });
      this.mesh = new THREE.Mesh(petGeometry(kind, 'idle', 0) || new THREE.BoxGeometry(1.4, 1.2, 1.0), this.mat);
      this.mesh.castShadow = true;
      this.mesh.receiveShadow = true;
      this.mesh.userData.petId = id;
      this.body.add(this.mesh);
      this.outline = new THREE.Mesh(this.mesh.geometry, this.outlineMat);
      this.outline.scale.set(1.045, 1.03, 1.045);
      this.outline.position.y = -0.02;
      this.body.add(this.outline);
      this.root.add(this.body);
      const sh = new THREE.Mesh(new THREE.PlaneGeometry(PET_VOXEL * 16, PET_VOXEL * 12.5), new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false, opacity: 0.75 }));
      sh.rotation.x = -Math.PI / 2;
      sh.position.y = 0.025;
      sh.renderOrder = 1;
      this.shadow = sh;
      this.root.add(sh);
      this.root.position.set(x, nav.heightAt(x, z), z);
      this.yaw = rand(-0.6, 0.6);
      this.root.rotation.y = this.yaw;
      scene.add(this.root);

      this.pose = 'idle';
      this.poseTick = 0;
      this.tickClock = 0;
      this.blinkStage = null;
      this.blinkAt = rand(1.5, 4);
      this.blinkSeq = null;
      this.geoKey = '';
      this.queue = [];
      this.task = null;
      this.speed = 0;
      this.hop = 0;
      this.moving = false;
      this.running = false;
      this.wiggle = 0;
      this.doing = null; // HUD label key (sleep / eat / play / pet / swing / inside / window …)
      this.seed = Math.random() * 10;
      this.restUntil = 0;
      this.lastPlan = '';
      this.loc = null; // null (lawn) | 'inside' | 'window' | 'swing' | 'bench' | 'hidden'
      this.alpha = 1;
      this.attach = null; // fn(root) → drives the position while riding
      this.airborne = false;
      this.noSep = false;
      this.trail = [];
      this.trailT = 0;
      this.carry = null;
      this.planAt = 0;
    }

    get x() { return this.root.position.x; }
    get z() { return this.root.position.z; }
    get visible() { return this.alpha > 0.05; }

    setPose(pose) { if (this.pose !== pose) { this.pose = pose; this.poseTick = 0; this.tickClock = 0; } }

    faceAngle(face) {
      if (face == null) return null;
      if (typeof face === 'function') face = face();
      if (face == null) return null;
      if (face === 'camera') { const c = getCamera(); return Math.atan2(c.position.x - this.x, c.position.z - this.z); }
      if (Array.isArray(face)) return Math.atan2(face[0] - this.x, face[1] - this.z);
      if (typeof face === 'object' && face.position) return Math.atan2(face.position.x - this.x, face.position.z - this.z);
      if (typeof face === 'object' && 'x' in face) return Math.atan2(face.x - this.x, face.z - this.z);
      return face;
    }
    /** Eased turning: fast when far off, gentle as the heading settles. */
    turnTo(angle, dt, rate = 6) {
      if (angle == null) return 0;
      const d = angDiff(this.yaw, angle);
      const r = rate * (0.3 + 0.7 * Math.min(1, Math.abs(d) / 0.7));
      const step = Math.sign(d) * Math.min(Math.abs(d), r * dt);
      this.yaw += step;
      return Math.abs(d - step);
    }
    /** Steer towards a point that is in line of sight; returns the distance left. */
    steer(dt, tx, tz, { run = false, final = true, stop = 0.05 } = {}) {
      const dx = tx - this.x, dz = tz - this.z, dist = Math.hypot(dx, dz);
      if (dist < 1e-4) return 0;
      const off = this.turnTo(Math.atan2(dx, dz), dt, run ? 9 : 6);
      const vmax = (run ? this.p.run : this.p.walk) * (reduced() ? 0.6 : 1);
      let vt = vmax * Math.max(0, Math.cos(Math.min(Math.PI / 2, off * 1.15))) ** 1.5;
      if (final) vt = Math.min(vt, Math.sqrt(2 * 3.2 * Math.max(0, dist - stop)) + 0.12);
      const acc = vt > this.speed ? 5.5 : 9;
      this.speed += Math.max(-acc * dt, Math.min(acc * dt, vt - this.speed));
      const s = Math.min(dist, this.speed * dt);
      this.root.position.x += (dx / dist) * s;
      this.root.position.z += (dz / dist) * s;
      this.moving = this.speed > 0.08;
      this.running = run && this.speed > vmax * 0.6;
      return dist - s;
    }

    clear() {
      this.queue.length = 0;
      if (this.task) { this.task.end?.(true); this.task = null; }
      this.doing = null;
      this.moving = false;
      this.speed = 0;
      this.noSep = false;
    }
    push(...tasks) { this.queue.push(...tasks.filter(Boolean)); }
    /** Replace the plan. Atomic steps (going through the door, mid-hop) finish first; then recover to the lawn. */
    interrupt(...tasks) {
      const keep = this.task && this.task.atomic ? this.task : null;
      if (!keep && this.task) { this.task.end?.(true); this.task = null; }
      this.queue.length = 0;
      if (!keep) { this.doing = null; this.moving = false; this.noSep = false; }
      this.queue.push(this.recover(), ...tasks.filter(Boolean));
    }
    recover() {
      const self = this;
      return { name: 'recover', start() { self.queue.unshift(...recoverTasks(self)); }, update() { return true; } };
    }

    // ── task factories ────────────────────────────────────────────────────
    goTo(x, z, o = {}) {
      const self = this;
      let path = null;
      return {
        name: 'goto',
        start() { path = nav.path(self.x, self.z, x, z); },
        update(dt) {
          if (!path || !path.length) { self.moving = false; return true; }
          const [tx, tz] = path[0];
          const last = path.length === 1;
          const left = self.steer(dt, tx, tz, { run: o.run, final: last, stop: o.stop ?? 0.04 });
          self.setPose(self.moving || self.speed > 0.02 ? 'walk' : 'idle');
          if (left <= (last ? (o.stop ?? 0.04) : 0.35)) { path.shift(); if (!path.length) { self.moving = false; self.speed = 0; return true; } }
          return false;
        },
        end() { self.moving = false; self.running = false; },
      };
    }
    /** Walk straight (no nav), optionally fading — used for the doorway. */
    walkStraight(x, z, o = {}) {
      const self = this;
      let d0 = 1;
      return {
        name: 'straight',
        atomic: !!o.atomic,
        start() { d0 = Math.max(0.01, Math.hypot(x - self.x, z - self.z)); if (o.doing !== undefined) self.doing = o.doing; },
        update(dt) {
          const left = self.steer(dt, x, z, { final: true, stop: 0.02 });
          self.setPose('walk');
          if (o.fadeTo != null) {
            const k = 1 - left / d0;
            const from = o.fadeFrom ?? 1;
            self.alpha = from + (o.fadeTo - from) * Math.min(1, Math.max(0, (k - (o.fadeStart ?? 0.35)) / (1 - (o.fadeStart ?? 0.35))));
          }
          if (left < 0.03) { self.speed = 0; self.moving = false; if (o.fadeTo != null) self.alpha = o.fadeTo; return true; }
          return false;
        },
        end() { self.moving = false; },
      };
    }
    follow(getTarget, o = {}) {
      const self = this;
      let t = 0, repath = 0, path = null;
      return {
        name: 'follow',
        update(dt) {
          t += dt;
          const tg = getTarget();
          if (!tg) return true;
          const dist = Math.hypot(tg.x - self.x, tg.z - self.z);
          if (o.until && o.until(dist, t)) { self.moving = false; return true; }
          if (dist < (o.stop ?? 0.9)) {
            self.steer(dt, self.x, self.z);
            self.speed = Math.max(0, self.speed - dt * 8);
            self.moving = false;
            self.setPose(o.atPose || 'idle');
            self.turnTo(Math.atan2(tg.x - self.x, tg.z - self.z), dt);
            return !!o.endOnReach || t > (o.max ?? 12);
          }
          repath -= dt;
          if (!path || repath <= 0) { path = nav.los(self.x, self.z, tg.x, tg.z) ? [[tg.x, tg.z]] : nav.path(self.x, self.z, tg.x, tg.z); repath = 0.45; }
          if (path.length) {
            const [tx, tz] = path[0];
            const left = self.steer(dt, tx, tz, { run: o.run, final: false });
            if (left < 0.3 && path.length > 1) path.shift();
          }
          self.setPose('walk');
          return t > (o.max ?? 12);
        },
        end() { self.moving = false; self.running = false; },
      };
    }
    /** Follow-the-leader: walk the leader's own footsteps, a body length behind. */
    trailBehind(leader, o = {}) {
      const self = this;
      let t = 0;
      return {
        name: 'trail',
        start() { self.noSep = true; },
        update(dt) {
          t += dt;
          const tr = leader.trail;
          let tgt = null;
          // the newest crumb that is at least `gap` behind the leader
          for (let i = tr.length - 1; i >= 0; i--) {
            if (Math.hypot(tr[i][0] - leader.x, tr[i][1] - leader.z) >= (o.gap ?? 1.7)) { tgt = tr[i]; break; }
          }
          const dl = Math.hypot(leader.x - self.x, leader.z - self.z);
          if (!tgt || dl < (o.gap ?? 1.7) - 0.1 || !nav.los(self.x, self.z, tgt[0], tgt[1])) {
            self.speed = Math.max(0, self.speed - dt * 6);
            self.moving = self.speed > 0.08;
            if (self.moving) self.steer(dt, leader.x, leader.z, { final: true, stop: o.gap ?? 1.7 });
            self.setPose(self.moving ? 'walk' : 'idle');
            self.turnTo(Math.atan2(leader.x - self.x, leader.z - self.z), dt, 4);
          } else {
            self.steer(dt, tgt[0], tgt[1], { final: false });
            self.setPose('walk');
          }
          return (o.until && o.until(t)) || t > (o.max ?? 20);
        },
        end() { self.noSep = false; self.moving = false; },
      };
    }
    act(pose, dur, o = {}) {
      const self = this;
      let t = 0, fxT = 0;
      return {
        name: 'act:' + pose,
        start() { if (o.doing !== undefined) self.doing = o.doing; self.speed = 0; self.moving = false; o.onStart?.(); },
        update(dt) {
          t += dt;
          self.turnTo(self.faceAngle(o.face), dt, 5);
          self.setPose(typeof o.pose === 'function' ? o.pose(t) : pose);
          if (o.wiggle) self.wiggle = Math.sin(t * 14) * 0.13 * Math.min(1, (dur - t) * 3);
          if (o.fx) { fxT -= dt; if (fxT <= 0) { fxT = o.fxEvery ?? 0.4; o.fx(self, t); } }
          o.onUpdate?.(t, dt);
          if (o.until) return o.until(t);
          return t >= dur;
        },
        end() { self.wiggle = 0; if (o.doing !== undefined && !o.keepDoing) self.doing = null; o.onEnd?.(); },
      };
    }
    /** Parabolic hop to (x,y,z) — on/off the bench and the swing. */
    hopTo(getXYZ, o = {}) {
      const self = this;
      let t = -0.16, from = null, to = null;
      const dur = o.dur ?? 0.5;
      return {
        name: 'hop',
        atomic: true,
        start() { self.speed = 0; self.moving = false; self.airborne = true; self.attach = null; },
        update(dt) {
          t += dt;
          if (t < 0) { self.setPose('squash'); self.turnTo(self.faceAngle(o.face), dt, 8); return false; }
          if (!from) { from = self.root.position.clone(); }
          to = getXYZ();
          const k = Math.min(1, t / dur);
          const e = k * k * (3 - 2 * k);
          self.root.position.lerpVectors(from, to, e);
          self.root.position.y += Math.sin(k * Math.PI) * (o.h ?? 0.55 + Math.abs(to.y - from.y) * 0.4);
          self.turnTo(self.faceAngle(o.landFace ?? o.face), dt, 8);
          self.setPose(k < 0.85 ? 'wow' : 'squash');
          if (k >= 1) { self.airborne = false; o.onLand?.(); return t > dur + 0.12; }
          return false;
        },
        end() { self.airborne = false; },
      };
    }
    fade(to, dur = 0.5) {
      const self = this;
      let t = 0, from = 1;
      return {
        name: 'fade', atomic: true,
        start() { from = self.alpha; },
        update(dt) { t += dt; self.alpha = from + (to - from) * Math.min(1, t / dur); return t >= dur; },
      };
    }
    place(x, y, z, yaw) {
      const self = this;
      return { name: 'place', update() { self.root.position.set(x, y, z); if (yaw != null) self.yaw = yaw; self.speed = 0; return true; } };
    }
    call(fn) { return { name: 'call', update() { fn(); return true; } }; }
    wait(cond, max = 8, pose = 'idle', face = null) {
      const self = this;
      let t = 0;
      return { name: 'wait', update(dt) { t += dt; self.setPose(pose); self.turnTo(self.faceAngle(face), dt, 4); return cond() || t > max; } };
    }

    // ── per-frame ─────────────────────────────────────────────────────────
    update(dt, t) {
      if (!this.task && this.queue.length) { this.task = this.queue.shift(); this.task.start?.(); }
      if (!this.task) { brain(this); if (this.queue.length) { this.task = this.queue.shift(); this.task.start?.(); } }
      if (this.task) {
        let done = false;
        try { done = this.task.update(dt); } catch (e) { done = true; }
        if (done) { this.task.end?.(false); this.task = null; }
      }
      // ground height (porch, steps, dock, bridge), unless riding / hopping
      if (this.attach) this.attach(this);
      else if (!this.airborne && !this.loc) {
        const h = nav.heightAt(this.x, this.z);
        this.root.position.y += (h - this.root.position.y) * Math.min(1, dt * 14);
      }
      // footsteps for follow-the-leader
      this.trailT -= dt;
      if (this.trailT <= 0 && this.moving) {
        this.trailT = 0.12;
        this.trail.push([this.x, this.z]);
        if (this.trail.length > 60) this.trail.shift();
      }
      this.animate(dt, t);
    }

    animate(dt, t) {
      const R = reduced();
      this.tickClock += dt;
      const pose = this.pose;
      const walkRate = 5 + this.speed * 3.2;
      const rate = pose === 'walk' ? walkRate : pose === 'happy' || pose === 'pet' ? 5 : pose === 'groom' ? 3 : pose === 'sleep' ? 0.5 : 2.2;
      if (this.tickClock > 1 / rate) { this.tickClock = 0; this.poseTick++; }
      const tickMod = pose === 'walk' ? 8 : pose === 'yawn' ? 12 : pose === 'idle' || pose === 'loaf' ? 8 : 2;
      const tick = R && pose !== 'walk' ? 0 : this.poseTick % tickMod;
      this.blinkAt -= dt;
      if (this.blinkSeq) {
        this.blinkSeq.t += dt;
        this.blinkStage = this.blinkSeq.s[Math.floor(this.blinkSeq.t / 0.07)] || null;
        if (!this.blinkStage) this.blinkSeq = null;
      } else if (this.blinkAt <= 0) {
        this.blinkSeq = { t: 0, s: Math.random() < 0.2 ? ['half', 'closed', 'half', 'closed', 'half'] : ['half', 'closed', 'half'] };
        this.blinkAt = rand(2.2, 5.5);
      }
      const blink = pose === 'idle' || pose === 'walk' || pose === 'gaze' || pose === 'lookNod' ? this.blinkStage : null;
      const key = `${pose}|${tick}|${blink || ''}`;
      if (key !== this.geoKey) {
        const geo = petGeometry(this.kind, pose, tick, blink);
        if (geo) { this.mesh.geometry = geo; this.outline.geometry = geo; this.geoKey = key; }
      }
      // hop gait / breathing
      let y = 0, sy = 1;
      if (this.moving && !R && !this.airborne) {
        this.hop += dt * this.p.hopRate * (0.6 + this.speed / this.p.walk * 0.4);
        const s = Math.abs(Math.sin(this.hop * Math.PI));
        y = s * this.p.hop * (this.running ? 1.6 : 1);
        sy = 0.93 + 0.12 * s;
      } else {
        this.hop = 0;
        const sleeping = pose === 'sleep' || pose === 'loaf';
        const amp = R ? 0 : sleeping ? 0.04 : 0.02;
        sy = 1 + Math.sin(t * (sleeping ? 1.4 : 2.3) + this.seed) * amp;
        if ((pose === 'happy' || pose === 'pet') && !R && !this.attach) y = Math.abs(Math.sin(t * 7)) * 0.11;
      }
      this.body.position.y += (y - this.body.position.y) * Math.min(1, dt * 30);
      const sxz = 1 / Math.sqrt(sy);
      this.body.scale.set(sxz, sy, sxz);
      this.body.rotation.z = this.wiggle;
      this.root.rotation.y = this.yaw;
      // visibility (door fades)
      const a = Math.max(0, Math.min(1, this.alpha));
      this.root.visible = a > 0.01;
      const fading = a < 0.999;
      if (this.mat.transparent !== fading) { this.mat.transparent = fading; this.mat.needsUpdate = true; }
      this.mat.opacity = a;
      this.mat.depthWrite = !fading || a > 0.6;
      this.outlineMat.opacity = 0.55 * a * a;
      // contact shadow: shrinks while airborne, off while riding / indoors
      const air = this.airborne ? this.root.position.y - nav.heightAt(this.x, this.z) : 0;
      const k = 1 - Math.min(0.5, (this.body.position.y + air) * 1.0);
      this.shadow.scale.set(k, k, 1);
      this.shadow.position.y = 0.025 - (this.airborne ? air : 0);
      this.shadow.visible = !this.attach && this.loc !== 'window';
      this.shadow.material.opacity = 0.7 * k * a;
    }

    head() {
      const low = this.pose === 'sleep' || this.pose === 'loaf';
      return new THREE.Vector3(this.x, this.root.position.y + this.body.position.y + PET_VOXEL * (low ? 9 : 12.5), this.z);
    }
  }

  const pets = [new Pet('clawd', 'clawd', -1.0, 1.8), new Pet('cat', 'cat', 2.6, 2.8)];
  const byId = (id) => pets.find((p) => p.id === id);
  const other = (pet) => pets.find((p) => p !== pet);
  const stats = (pet) => care.state.pets.find((p) => p.id === pet.id) || { hunger: 70, energy: 70, happiness: 70 };

  const at = (pet, dx = 0, dy = 0, dz = 0) => pet.head().add(new THREE.Vector3(dx, dy, dz));
  const sleepFx = (self) => fx.spawn('z', at(self, 0.28), { size: FX.z, vy: 0.45, vx: 0.18, life: 2.6, sway: 0.15 });
  const heartFx = (self) => fx.spawn('heart', at(self, rand(-0.45, 0.45), 0, rand(-0.15, 0.15)), { size: FX.heart, vy: 1.0, life: 1.4 });
  const sparkleFx = (self) => fx.spawn('sparkle', at(self, rand(-0.7, 0.7), rand(-0.4, 0.15)), { size: FX.sparkle, vy: 0.5, life: 0.9 });
  const noteFx = (self) => fx.spawn('note', at(self, rand(-0.4, 0.4)), { size: FX.note, vy: 0.8, life: 1.3 });
  const dropFx = (self) => fx.spawn('drop', at(self, rand(-0.5, 0.5), 0.1), { size: FX.drop, vy: -0.6, g: 3, life: 0.8, sway: 0 });

  // ── places ────────────────────────────────────────────────────────────────
  const D = L.door, H = L.house, Po = L.porch, St = L.steps, Dg = L.dog, Dk = L.dock, Br = L.bridge, Bn = L.bench, Sw = L.swing;
  const SPOT = {
    doorOut: [D.x, -5.0],
    doorIn: [D.x, H.z1 - 0.75],
    stepsSit: [[D.x - 0.62, -3.5], [D.x + 0.62, -3.5]],
    porchSun: [[-11.45, -4.95], [L.cushions[0].x, L.cushions[0].z]],
    canopy: [[D.x - 0.55, -4.85], [D.x + 0.55, -4.85]],
    petHouseOut: [Dg.doorX, Dg.z1 + 0.95],
    petHouseBed: [L.cushions[1].x, L.cushions[1].z],
    dockIn: [Dk.x0 - 0.55, Dk.z],
    dockEnd: [Dk.x1 - 0.75, Dk.z],
    bridgeN: [Br.x, Br.z0 - 0.55],
    bridgeMid: [Br.x, (Br.z0 + Br.z1) / 2],
    bridgeS: [Br.x, Br.z1 + 0.55],
    benchFront: [[Bn.x - 0.85, Bn.z + 1.6], [Bn.x + 0.85, Bn.z + 1.6]],
    benchSeat: [[Bn.x - 0.85, Bn.z + 0.08], [Bn.x + 0.85, Bn.z + 0.08]],
    swingFront: [Sw.x, Sw.z + 1.3],
    shedHide: [4.95, -11.05],
    shedPeek: [4.05, -10.55],
    shedOverhang: [8.1, -7.7],
    bowl: [L.bowl.x, L.bowl.z + 1.15],
    mail: [L.mailbox.x + 1.25, L.mailbox.z],
    veg: [[L.veg.x1 + 0.85, 2.5], [L.veg.x1 + 0.85, 4.2]],
    laundry: [(L.laundry.x0 + L.laundry.x1) / 2, L.laundry.z],
    pond: [[L.pond.x - 1.5, L.pond.z - L.pond.rz - 1.0], [L.pond.x + 1.6, L.pond.z - L.pond.rz - 1.05], [L.pond.x - 2.2, L.pond.z + L.pond.rz + 0.95]],
    flowers: [
      { at: [L.bed.x + 2.75, L.bed.z - 0.3], face: [L.bed.x, L.bed.z] },
      { at: [L.bed.x - 0.2, L.bed.z - 2.75], face: [L.bed.x, L.bed.z] },
      { at: [-12.3, -2.2], face: [-12.3, -3.3] },
      { at: [-6.2, -2.2], face: [-6.2, -3.3] },
      { at: [1.5, L.fenceZ - 1.0], face: [1.5, L.fenceZ] },
      { at: [-4.0, L.fenceZ - 1.0], face: [-4.0, L.fenceZ] },
    ],
  };
  const claims = new Map(); // spot key → pet id
  const release = (pet) => { for (const [k, v] of claims) if (v === pet.id) claims.delete(k); };
  const claim = (pet, key) => { const c = claims.get(key); if (c && c !== pet.id) return false; for (const [k, v] of claims) if (v === pet.id) claims.delete(k); claims.set(key, pet.id); return true; };
  const pickFree = (pet, list, prefix) => {
    const order = list.map((p, i) => i).sort(() => Math.random() - 0.5);
    for (const i of order) if (claim(pet, prefix + i)) return list[i];
    return null;
  };

  // ── composite routines ────────────────────────────────────────────────────
  /** If the other pet sits in a doorway / on the steps, it politely shuffles aside first. */
  function makeWay(pet, ax, az, bx, bz) {
    return pet.call(() => {
      const o = other(pet);
      if (!o || o.loc || o.airborne || o.task?.atomic) return;
      const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz;
      const t = Math.max(0, Math.min(1, ((o.x - ax) * dx + (o.z - az) * dz) / L2));
      if (Math.hypot(o.x - ax - dx * t, o.z - az - dz * t) > 1.45) return;
      const nx = -dz / Math.sqrt(L2), nz = dx / Math.sqrt(L2);
      const side = (o.x - ax) * nx + (o.z - az) * nz >= 0 ? 1 : -1;
      let spot = null;
      for (const d of [2.2, 2.8, 3.4]) {
        const c = nav.nearest(o.x + nx * side * d, o.z + nz * side * d + 1.2, 1);
        if (c && nav.heightAt(c[0], c[1]) === 0) { spot = c; break; }
      }
      spot = spot || nav.randomFree(Math.random, [o.x, o.z + 2], 3);
      o.lastPlan = 'wander';
      o.interrupt(o.act('wow', 0.3, { face: pet.root }), o.goTo(...spot), o.act('idle', rand(1.5, 2.5), { face: pet.root }));
    });
  }
  /** Through the front door: walk up the steps, door swings open, step into the dark and fade. */
  function enterHouse(pet) {
    return [
      pet.goTo(D.x, St.z1 + 1.1),
      makeWay(pet, D.x, St.z1 + 0.8, D.x, SPOT.doorOut[1]),
      pet.goTo(...SPOT.doorOut),
      pet.act('idle', 0.35, { face: NORTH, onStart: () => props.door.open(pet.id) }),
      pet.walkStraight(SPOT.doorIn[0], SPOT.doorIn[1], { fadeTo: 0, fadeStart: 0.25, atomic: true }),
      pet.call(() => { pet.loc = 'inside'; pet.doing = 'inside'; props.door.close(pet.id, 0.6); }),
    ];
  }
  function exitHouse(pet) {
    return [
      makeWay(pet, D.x, St.z1 + 0.8, D.x, SPOT.doorOut[1]),
      pet.place(SPOT.doorIn[0], H.floor, SPOT.doorIn[1], SOUTH),
      pet.call(() => props.door.open(pet.id)),
      pet.wait(() => props.door.openness() > 0.7, 1.5, 'idle'),
      pet.walkStraight(SPOT.doorOut[0], SPOT.doorOut[1], { fadeFrom: 0, fadeTo: 1, fadeStart: 0, atomic: true }),
      pet.call(() => { pet.loc = null; pet.doing = null; props.door.close(pet.id, 0.4); }),
    ];
  }
  function windowVisit(pet, dur, sleepy = false) {
    const S = L.windowSeat;
    const t = [
      pet.place(S.x, S.y, S.z, SOUTH),
      pet.call(() => { pet.loc = 'window'; pet.doing = sleepy ? 'sleep' : 'window'; }),
      pet.fade(1, 0.6),
    ];
    if (sleepy) {
      t.push(pet.act(pet.kind === 'cat' ? 'loaf' : 'squash', 0.8, {}), pet.act('sleep', dur, { doing: 'sleep', keepDoing: true, fx: sleepFx, fxEvery: 2.0, until: (tt) => tt > dur || !shouldSleep(pet) }), pet.act('yawn', 1.4, {}));
    } else {
      t.push(
        pet.act('gaze', rand(1.5, 2.5), { face: 'camera' }),
        pet.act(pet.kind === 'cat' ? 'loaf' : 'idle', dur * 0.6, { face: 'camera' }),
        pet.act('lookNod', 1.0, { face: 'camera' }),
        pet.act('idle', dur * 0.4, { face: 'camera', fx: chance(0.4) ? heartFx : null, fxEvery: 2.5 }),
      );
    }
    t.push(pet.fade(0, 0.6), pet.call(() => { pet.loc = 'inside'; pet.doing = 'inside'; }));
    return t;
  }
  function houseVisit(pet, { window = true, stay = rand(4, 8), sleepy = false } = {}) {
    const seq = [...enterHouse(pet), pet.wait(() => false, stay * 0.5, 'idle')];
    if (window && claim(pet, 'windowSeat')) seq.push(...windowVisit(pet, sleepy ? 9999 : rand(8, 14), sleepy));
    seq.push(pet.wait(() => false, stay * 0.5, 'idle'), ...exitHouse(pet));
    return seq;
  }
  function hopOnto(pet, x, y, z, face, onLand) {
    return pet.hopTo(() => new THREE.Vector3(x, y, z), { face, landFace: face, dur: 0.45, onLand });
  }
  function benchSit(pet, i, dur, partner) {
    const [fx0, fz0] = SPOT.benchFront[i], [sx, sz] = SPOT.benchSeat[i];
    return [
      pet.goTo(fx0, fz0),
      partner ? pet.wait(() => Math.hypot(partner.x - SPOT.benchFront[1 - i][0], partner.z - SPOT.benchFront[1 - i][1]) < 0.4 || partner.loc === 'bench', 9, 'idle', NORTH) : null,
      pet.act('idle', 0.2, { face: NORTH }),
      hopOnto(pet, sx, 0.75, sz, SOUTH, () => { pet.loc = 'bench'; pet.doing = 'bench'; pet.noSep = true; }),
      pet.act(pet.kind === 'cat' ? 'loaf' : 'idle', dur * 0.45, { face: SOUTH, doing: 'bench', keepDoing: true }),
      partner ? pet.act('lookNod', 1.0, { face: () => [partner.x, partner.z], doing: 'bench', keepDoing: true, onStart: () => { if (chance(0.6)) heartFx(pet); } }) : pet.act('gaze', 1.5, { face: 'camera' }),
      pet.act(chance(0.5) ? 'idle' : 'loaf', dur * 0.45, { face: SOUTH, doing: 'bench', keepDoing: true }),
      ...benchOff(pet, i),
    ].filter(Boolean);
  }
  function benchOff(pet, i) {
    const [fx0, fz0] = SPOT.benchFront[i ?? (pet.x < Bn.x ? 0 : 1)];
    return [hopOnto(pet, fx0, 0, fz0, SOUTH, () => { pet.loc = null; pet.doing = null; pet.noSep = false; })];
  }
  const seatV = new THREE.Vector3();
  function swingRide(pet, dur) {
    return [
      pet.goTo(...SPOT.swingFront),
      pet.call(() => props.swing.hold(true)),
      pet.wait(() => props.swing.still(), 3, 'idle', NORTH),
      pet.hopTo(() => props.swing.seat(seatV).clone(), {
        face: NORTH, landFace: SOUTH, dur: 0.5, h: 0.6,
        onLand: () => {
          pet.loc = 'swing';
          pet.doing = 'swing';
          pet.attach = (self) => { props.swing.seat(seatV); self.root.position.copy(seatV); self.body.rotation.x = props.swing.angle(); self.yaw = SOUTH; };
          props.swing.ride(true);
        },
      }),
      pet.act('happy', dur * 0.3, { doing: 'swing', keepDoing: true, fx: noteFx, fxEvery: 1.1 }),
      pet.act('idle', dur * 0.4, { doing: 'swing', keepDoing: true }),
      pet.act('happy', dur * 0.3, { doing: 'swing', keepDoing: true, fx: sparkleFx, fxEvery: 0.8 }),
      ...swingOff(pet),
    ];
  }
  function swingOff(pet) {
    return [
      pet.call(() => { props.swing.ride(false); props.swing.hold(true); }),
      pet.wait(() => props.swing.still(), 3.5, 'idle'),
      pet.call(() => { pet.attach = null; pet.body.rotation.x = 0; }),
      pet.hopTo(() => new THREE.Vector3(Sw.x, 0, Sw.z + 1.4), { face: SOUTH, dur: 0.45, onLand: () => { pet.loc = null; pet.doing = null; props.swing.hold(false); } }),
    ];
  }
  /** Back to the lawn from wherever the pet is (inside, at the window, on the swing / bench). */
  function recoverTasks(pet) {
    if (pet.loc === 'window') return [pet.fade(0, 0.4), pet.call(() => { pet.loc = 'inside'; }), ...exitHouse(pet)];
    if (pet.loc === 'inside') return exitHouse(pet);
    if (pet.loc === 'swing') return swingOff(pet);
    if (pet.loc === 'bench') return benchOff(pet);
    if (pet.loc === 'hidden') { pet.loc = null; }
    if (pet.alpha < 1) return [pet.fade(1, 0.3)];
    return [];
  }

  // ── when to sleep ─────────────────────────────────────────────────────────
  const sleepTime = () => env.hour >= 22 || env.hour < 6.5;
  const shouldSleep = (pet) => sleepTime() || pet.restUntil > env.time;
  const raining = () => env.weather === 'rain';

  function sleepPlan(pet) {
    const until = (t) => !shouldSleep(pet);
    const wake = [pet.act('yawn', 1.6, {}), pet.act('stretch', 0.9, {})];
    if (pet.kind === 'cat' && (raining() || env.weather === 'snow')) {
      pet.push(...houseVisit(pet, { window: true, stay: 1, sleepy: true }));
      return;
    }
    const bed = pet.kind === 'cat' ? SPOT.porchSun[1] : SPOT.petHouseBed;
    if (pet.kind === 'clawd') {
      pet.push(
        makeWay(pet, Dg.doorX, Dg.z1 + 2.2, Dg.doorX, Dg.z1 - 1),
        pet.goTo(...SPOT.petHouseOut),
        pet.goTo(...bed),
        pet.act('idle', 0.5, { face: SOUTH }),
        pet.act('squash', 0.7, { face: SOUTH }),
        pet.act('sleep', 9999, { face: SOUTH, doing: 'sleep', fx: sleepFx, fxEvery: 1.8, until }),
        ...wake,
        pet.goTo(...SPOT.petHouseOut),
      );
      return;
    }
    pet.push(
      pet.goTo(...bed),
      pet.act('loaf', 0.8, { face: 'camera' }),
      pet.act('sleep', 9999, { face: 'camera', doing: 'sleep', fx: sleepFx, fxEvery: 1.8, until }),
      ...wake,
    );
  }

  function rainPlan(pet) {
    const r = Math.random();
    if (pet.kind === 'clawd' && r < 0.3 && claim(pet, 'petHouse')) {
      pet.push(pet.goTo(...SPOT.petHouseOut), pet.goTo(...SPOT.petHouseBed), pet.act('loaf', rand(14, 24), { face: SOUTH, doing: 'shelter' }), pet.act('gaze', 1.5, { face: 'camera', doing: 'shelter' }), pet.goTo(...SPOT.petHouseOut));
      return;
    }
    if (r < 0.55) {
      const spot = pickFree(pet, SPOT.canopy, 'canopy');
      if (spot) {
        pet.push(pet.goTo(...spot), pet.act('idle', 0.8, { face: 'camera', doing: 'shelter' }), pet.act(pet.kind === 'cat' ? 'loaf' : 'gaze', rand(12, 22), { face: 'camera', doing: 'shelter' }), pet.act('lookNod', 1.0, { face: 'camera', doing: 'shelter' }));
        return;
      }
    }
    if (r < 0.8) { pet.push(...houseVisit(pet, { window: true, stay: rand(6, 12) })); return; }
    pet.push(pet.goTo(...SPOT.shedOverhang), pet.act('worry', 1.0, { face: 'camera', fx: dropFx, fxEvery: 0.3, doing: 'shelter' }), pet.act('loaf', rand(10, 16), { face: 'camera', doing: 'shelter' }));
  }

  // ── brain: pick the next little plan ──────────────────────────────────────
  // plans a partner may be pulled out of for a two-pet routine
  const CASUAL = new Set(['', 'wander', 'look', 'groom', 'flowers', 'pond', 'veg', 'laundry', 'bowl', 'steps', 'zoomies']);

  function brain(pet) {
    release(pet);
    if (pet.loc) { pet.push(...recoverTasks(pet)); return; }
    if (shouldSleep(pet)) { sleepPlan(pet); return; }
    if (reduced()) {
      pet.push(pet.act(Math.random() < 0.5 ? 'idle' : 'lookNod', rand(5, 9), { face: 'camera' }));
      return;
    }
    if (raining()) { rainPlan(pet); return; }
    const st = stats(pet);
    if (st.hunger < 25 && chance(0.5)) {
      pet.push(pet.goTo(...SPOT.bowl), pet.act('squash', 1.2, { face: NORTH }), pet.act('worry', 2.0, { face: 'camera' }), pet.act('idle', 1.2, { face: 'camera' }));
      return;
    }
    const o = other(pet);
    const P = pet.p;
    const evening = env.night > 0.5;
    const sunny = env.weather === 'clear' && env.sun > 0.12;
    const oFree = o && !o.doing && !o.loc && CASUAL.has(o.lastPlan) && !shouldSleep(o) && !o.task?.atomic;
    const sleepy = st.energy < 30;
    const W = [
      ['wander', 2.2],
      ['pond', 0.9 + P.calm * 1.5],
      ['dock', 1.1],
      ['bridge', 0.8],
      ['flowers', evening ? 0.3 : 1.2],
      ['butterflies', !evening && props.butterflies().length ? 1.5 : 0],
      ['fireflies', evening ? 2.2 : 0],
      ['veg', pet.kind === 'clawd' ? 1.0 : 0.4],
      ['steps', 0.9 + (evening ? 0.8 : 0)],
      ['sunbathe', sunny ? (pet.kind === 'cat' ? 1.8 : 0.5) : 0],
      ['house', 0.8 + (evening ? 1.0 : 0)],
      ['nap', (sleepy ? 2.5 : 0.35) + P.calm * 0.4],
      ['swing', o?.loc === 'swing' ? 0 : pet.kind === 'clawd' ? 1.3 : 0.6],
      ['mail', props.mail.up() ? (pet.kind === 'clawd' ? 3 : 1) : 0],
      ['peek', 0.5],
      ['bowl', 0.5 + (st.hunger < 50 ? 0.6 : 0)],
      ['laundry', 0.35],
      ['groom', pet.kind === 'cat' ? 1.3 : 0.2],
      ['look', 0.7],
      ['zoomies', !evening && pet.kind === 'clawd' ? 0.7 : 0],
      ['chase', oFree && !evening ? P.playful * 1.2 : 0],
      ['parade', oFree ? 0.8 : 0],
      ['nuzzle', oFree ? 0.7 : 0],
      ['benchDuo', oFree ? 0.8 : 0],
      ['hideSeek', oFree && !evening ? 0.5 : 0],
    ].filter(([k, w]) => w > 0 && k !== pet.lastPlan);
    let r = Math.random() * W.reduce((s, [, w]) => s + w, 0);
    let plan = 'wander';
    for (const [k, w] of W) { r -= w; if (r <= 0) { plan = k; break; } }
    pet.lastPlan = plan;
    if (o && ['chase', 'parade', 'nuzzle', 'benchDuo', 'hideSeek'].includes(plan)) o.lastPlan = plan;
    (PLANS[plan] || PLANS.wander)(pet, o);
  }

  const PLANS = {
    wander(pet) {
      const [x, z] = nav.randomFree(Math.random, [pet.x, pet.z], 6);
      pet.push(pet.goTo(x, z), pet.act('idle', rand(1.2, 3), { face: chance(0.5) ? 'camera' : null }));
    },
    pond(pet) {
      const s = pickFree(pet, SPOT.pond, 'pond') || SPOT.pond[0];
      const face = [L.pond.x, L.pond.z];
      pet.push(pet.goTo(...s), pet.act(pet.kind === 'cat' ? 'loaf' : 'idle', rand(5, 9), { face, onUpdate: () => { if (Math.random() < 0.004) props.ripple(L.pond.x + rand(-2, 2), L.pond.z + rand(-1, 1), 0.5); } }), pet.act('lookNod', 1.0, { face }));
    },
    dock(pet) {
      if (!claim(pet, 'dock')) return PLANS.pond(pet);
      const nose = () => props.ripple(pet.x + Math.sin(pet.yaw) * 0.85, pet.z + Math.cos(pet.yaw) * 0.85, 0.35);
      pet.push(
        pet.goTo(...SPOT.dockIn),
        pet.goTo(...SPOT.dockEnd),
        pet.act('idle', 0.6, { face: EAST, doing: 'dock' }),
        pet.act('squash', 2.4, { face: EAST, doing: 'dock', pose: (t) => (Math.floor(t * 4) % 2 ? 'squash' : 'idle'), fx: nose, fxEvery: 0.5 }),
        pet.act(pet.kind === 'cat' ? 'loaf' : 'gaze', rand(5, 9), { face: EAST, doing: 'dock', onUpdate: () => { if (Math.random() < 0.006) nose(); } }),
        pet.act('lookNod', 1.0, { face: 'camera', doing: 'dock' }),
        pet.goTo(...SPOT.dockIn),
      );
    },
    bridge(pet) {
      const north = pet.z < (Br.z0 + Br.z1) / 2;
      const [a, b] = north ? [SPOT.bridgeN, SPOT.bridgeS] : [SPOT.bridgeS, SPOT.bridgeN];
      pet.push(
        pet.goTo(...a),
        pet.goTo(...SPOT.bridgeMid),
        pet.act('tilt', 1.2, { face: EAST }),
        pet.act(chance(0.5) ? 'wow' : 'gaze', 0.9, { face: EAST, onStart: () => props.ripple(Br.x + 1.6, L.stream.z, 0.3) }),
        pet.goTo(...b),
        pet.act('idle', rand(0.8, 2), { face: 'camera' }),
      );
    },
    flowers(pet) {
      const s = pick(SPOT.flowers);
      pet.push(pet.goTo(...s.at), pet.act('tilt', 1.3, { face: s.face }), pet.act('squash', 0.8, { face: s.face }), pet.act('happy', 1.0, { face: s.face, fx: sparkleFx, fxEvery: 0.35 }), pet.act('idle', 1.2, { face: 'camera' }));
    },
    butterflies(pet) {
      const list = props.butterflies();
      if (!list.length) return PLANS.flowers(pet);
      const b = list.reduce((m, v) => (Math.hypot(v.x - pet.x, v.z - pet.z) < Math.hypot(m.x - pet.x, m.z - pet.z) ? v : m), list[0]);
      pet.push(
        pet.act('tilt', 0.8, { face: b, doing: 'butterfly' }),
        pet.follow(() => b, { stop: 1.3, max: rand(5, 8), doing: 'butterfly' }),
        pet.act('gaze', 1.5, { face: b, doing: 'butterfly' }),
        pet.act('wow', 0.5, { face: b, doing: 'butterfly' }),
        pet.act('happy', 1.2, { face: b, doing: 'butterfly', fx: sparkleFx, fxEvery: 0.5 }),
      );
    },
    fireflies(pet) {
      const where = chance(0.5) && claim(pet, 'dock') ? 'dock' : 'pond';
      const pre = where === 'dock' ? [pet.goTo(...SPOT.dockIn), pet.goTo(...SPOT.dockEnd)] : [pet.goTo(...(pickFree(pet, SPOT.pond, 'pond') || SPOT.pond[0]))];
      pet.push(...pre, pet.act('gaze', rand(3, 5), { face: [L.pond.x, L.pond.z], doing: 'fireflies' }), pet.act('tilt', 1.2, { face: 'camera', doing: 'fireflies' }), pet.act(pet.kind === 'cat' ? 'loaf' : 'idle', rand(4, 8), { face: [L.pond.x, L.pond.z], doing: 'fireflies' }));
      if (where === 'dock') pet.push(pet.goTo(...SPOT.dockIn));
    },
    veg(pet) {
      const s = pick(SPOT.veg);
      pet.push(pet.goTo(...s), pet.act('tilt', 1.2, { face: WEST }), pet.act('squash', 1.0, { face: WEST, pose: (t) => (Math.floor(t * 5) % 2 ? 'squash' : 'idle') }), pet.act('wow', 0.7, { face: WEST }), pet.act('idle', 1.2, { face: 'camera' }));
    },
    steps(pet) {
      const s = pickFree(pet, SPOT.stepsSit, 'steps');
      if (!s) return PLANS.wander(pet);
      pet.push(pet.goTo(...s), pet.act(pet.kind === 'cat' ? 'loaf' : 'idle', rand(7, 13), { face: SOUTH, doing: 'porch' }), pet.act('lookNod', 1.0, { face: 'camera', doing: 'porch' }));
    },
    sunbathe(pet) {
      const s = pickFree(pet, SPOT.porchSun, 'sun');
      if (!s) return PLANS.steps(pet);
      pet.push(pet.goTo(...s), pet.act('stretch', 0.9, { face: 'camera' }), pet.act('sleep', rand(10, 18), { face: 'camera', doing: 'sunbathe', fx: chance(0.5) ? sparkleFx : null, fxEvery: 3 }), pet.act('yawn', 1.4, {}), pet.act('groom', 1.6, {}));
    },
    house(pet) { pet.push(...houseVisit(pet, { window: chance(0.75) })); },
    nap(pet) {
      if (!claim(pet, 'petHouse')) return PLANS.sunbathe(pet);
      pet.push(
        pet.goTo(...SPOT.petHouseOut),
        pet.goTo(...SPOT.petHouseBed),
        pet.act('squash', 0.6, { face: SOUTH }),
        pet.act('sleep', rand(14, 26), { face: SOUTH, doing: 'sleep', fx: sleepFx, fxEvery: 1.9 }),
        pet.act('yawn', 1.5, {}),
        pet.goTo(...SPOT.petHouseOut),
        pet.act('stretch', 0.9, { face: 'camera' }),
      );
    },
    swing(pet) {
      if (!claim(pet, 'swing')) return PLANS.wander(pet);
      pet.push(...swingRide(pet, rand(8, 13)));
    },
    mail(pet) {
      let letter = null;
      pet.push(
        pet.goTo(...SPOT.mail),
        pet.act('tilt', 0.6, { face: WEST, doing: 'mail' }),
        pet.act('wow', 0.5, { face: WEST, doing: 'mail', onStart: () => props.mail.take() }),
        pet.call(() => {
          letter = new THREE.Mesh(letterGeo, propMat);
          letter.position.set(0, PET_VOXEL * 5.5, PET_VOXEL * 4.6);
          letter.rotation.x = -0.25;
          pet.body.add(letter);
          pet.carry = letter;
          pet.doing = 'mail';
        }),
        pet.act('happy', 0.9, { face: 'camera', doing: 'mail', keepDoing: true, fx: sparkleFx, fxEvery: 0.4 }),
        pet.goTo(...SPOT.doorOut),
        ...enterHouse(pet),
        pet.call(() => { if (letter) { pet.body.remove(letter); pet.carry = null; } }),
        pet.wait(() => false, 2.5, 'idle'),
        ...exitHouse(pet),
        pet.act('happy', 1.0, { face: 'camera', fx: heartFx, fxEvery: 0.5 }),
      );
    },
    peek(pet) {
      if (!claim(pet, 'shed')) return PLANS.wander(pet);
      pet.push(...peekSeq(pet, 2));
    },
    bowl(pet) {
      pet.push(pet.goTo(...SPOT.bowl), pet.act('squash', 2.4, { face: NORTH, pose: (t) => (Math.floor(t * 4) % 2 ? 'squash' : 'idle') }), pet.act('lookNod', 0.9, { face: 'camera' }));
    },
    laundry(pet) {
      pet.push(pet.goTo(...SPOT.laundry), pet.act('gaze', 1.6, { face: 'camera' }), pet.act('tilt', 1.0, { face: NORTH }), pet.act('wow', 0.5, { face: NORTH }), pet.act('idle', 1.0, { face: 'camera' }));
    },
    groom(pet) { pet.push(pet.act('groom', rand(2.5, 4), {}), pet.act('idle', 1.5, {})); },
    look(pet) { pet.push(pet.act('gaze', rand(1.2, 2.2), { face: 'camera' }), pet.act('lookNod', 1.0, { face: 'camera' }), pet.act('idle', rand(1, 3), { face: 'camera' })); },
    zoomies(pet) {
      const pts = [0, 1, 2].map(() => nav.randomFree(Math.random, null));
      pet.push(...pts.map(([x, z]) => pet.goTo(x, z, { run: true })), pet.act('happy', 1.0, { face: 'camera', fx: sparkleFx, fxEvery: 0.3 }));
    },
    chase(pet, o) {
      const dur = rand(4.5, 6.5);
      o.interrupt(
        o.act('wow', 0.35, { face: pet.root }),
        ...[0, 1, 2].map(() => { const [x, z] = nav.randomFree(Math.random, [o.x, o.z], 7); return o.goTo(x, z, { run: true }); }),
        o.act('happy', 1.2, { face: pet.root, fx: noteFx, fxEvery: 0.5 }),
      );
      pet.push(pet.act('happy', 0.4, { face: o.root }), pet.follow(() => o.root.position, { run: true, stop: 1.4, max: dur, until: (d, t) => t > dur }), pet.act('happy', 1.4, { face: o.root, fx: noteFx, fxEvery: 0.5 }));
    },
    /** Follow-the-leader: one strolls a little loop, the other walks in its footsteps. */
    parade(pet, o) {
      const pts = [];
      let from = [pet.x, pet.z];
      for (let n = 0; n < 3; n++) { from = nav.randomFree(Math.random, from, 5); pts.push(from); }
      let done = false;
      pet.trail.length = 0;
      pet.push(pet.act('lookNod', 0.8, { face: o.root }), ...pts.map(([x, z]) => pet.goTo(x, z)), pet.call(() => { done = true; }), pet.act('happy', 1.0, { face: o.root, fx: noteFx, fxEvery: 0.5 }));
      o.interrupt(o.act('tilt', 0.6, { face: pet.root }), o.trailBehind(pet, { gap: 1.75, until: () => done, max: 40 }), o.act('happy', 1.0, { face: pet.root, fx: heartFx, fxEvery: 0.6 }));
    },
    /** Meet halfway, face each other, nuzzle with a heart. */
    nuzzle(pet, o) {
      let mx = (pet.x + o.x) / 2, mz = (pet.z + o.z) / 2;
      const m = nav.nearest(mx, mz) || [pet.x, pet.z];
      const ang = Math.atan2(o.x - pet.x, o.z - pet.z);
      const pA = nav.nearest(m[0] - Math.sin(ang) * 0.68, m[1] - Math.cos(ang) * 0.68) || m;
      const pB = nav.nearest(m[0] + Math.sin(ang) * 0.68, m[1] + Math.cos(ang) * 0.68) || m;
      let readyA = false, readyB = false;
      const love = (self, partner) => [
        self.act('pet', 2.4, { face: () => [partner.x, partner.z], doing: 'nuzzle', wiggle: true, fx: heartFx, fxEvery: 0.6, onStart: () => { self.noSep = true; } }),
        self.act('happy', 0.9, { face: 'camera', onEnd: () => { self.noSep = false; } }),
      ];
      pet.push(pet.goTo(...pA), pet.call(() => { readyA = true; pet.noSep = true; }), pet.wait(() => readyB, 8, 'idle', () => [o.x, o.z]), ...love(pet, o));
      o.interrupt(o.act('tilt', 0.5, { face: pet.root }), o.goTo(...pB), o.call(() => { readyB = true; o.noSep = true; }), o.wait(() => readyA, 8, 'idle', () => [pet.x, pet.z]), ...love(o, pet));
    },
    benchDuo(pet, o) {
      if (!claim(pet, 'bench')) return PLANS.wander(pet);
      const dur = rand(10, 16);
      const i = pet.x < o.x ? 0 : 1;
      pet.push(...benchSit(pet, i, dur, o));
      o.interrupt(o.act('tilt', 0.5, { face: pet.root }), ...benchSit(o, 1 - i, dur, pet));
    },
    hideSeek(pet, o) {
      if (!claim(pet, 'shed')) return PLANS.parade(pet, o);
      let hidden = false, found = false;
      pet.push(pet.act('happy', 0.6, { face: o.root }), pet.goTo(...SPOT.shedHide, { run: true }), pet.call(() => { hidden = true; }), pet.wait(() => found, 22, 'loaf', 'camera'),
        pet.goTo(...SPOT.shedPeek), pet.act('wow', 0.5, { face: o.root }), pet.act('happy', 1.4, { face: o.root, fx: noteFx, fxEvery: 0.4 }));
      const searchPts = [nav.randomFree(Math.random, [L.pond.x - 4, L.pond.z - 2], 3), nav.randomFree(Math.random, [-2, -2], 3)];
      o.interrupt(
        o.act('sleep', 3.0, { face: 'camera' }), // eyes closed, counting
        o.wait(() => hidden, 6, 'idle'),
        o.act('lookNod', 0.8, { face: 'camera' }),
        ...searchPts.flatMap(([x, z]) => [o.goTo(x, z), o.act('tilt', 1.1, { face: chance(0.5) ? 'camera' : null })]),
        o.goTo(SPOT.shedPeek[0] - 0.4, SPOT.shedPeek[1] + 1.2),
        o.act('wow', 0.6, { face: () => [pet.x, pet.z], onStart: () => { fx.spawn('bang', at(o, 0, 0.25), { size: FX.bang, vy: 0.4, life: 0.8, sway: 0 }); } }),
        o.call(() => { found = true; }),
        o.act('happy', 1.6, { face: () => [pet.x, pet.z], fx: heartFx, fxEvery: 0.5 }),
      );
    },
  };
  /** Hide behind the shed and peek out a few times. */
  function peekSeq(pet, n) {
    const seq = [pet.goTo(...SPOT.shedHide), pet.act('idle', rand(1.5, 2.5), { face: WEST, doing: 'peek' })];
    for (let i = 0; i < n; i++) {
      seq.push(pet.goTo(...SPOT.shedPeek), pet.act('tilt', 1.0, { face: 'camera', doing: 'peek' }), pet.act('happy', 0.5, { face: 'camera', doing: 'peek' }), pet.goTo(...SPOT.shedHide), pet.act('idle', rand(1.5, 3), { face: WEST, doing: 'peek' }));
    }
    seq.push(pet.goTo(SPOT.shedPeek[0] - 0.3, SPOT.shedPeek[1] + 1.4), pet.act('happy', 1.0, { face: 'camera', fx: sparkleFx, fxEvery: 0.4 }));
    return seq;
  }

  // ── care reactions (from the HUD) ─────────────────────────────────────────
  function react(id, action) {
    const pet = byId(id);
    if (!pet) return;
    const wasSleeping = pet.doing === 'sleep';
    const away = pet.loc === 'inside' || pet.loc === 'window';
    switch (action) {
      case 'feed': {
        let bowl = null, bx = 0, bz = 0, a = 0;
        const placeBowl = () => {
          const cam = getCamera();
          a = Math.atan2(cam.position.x - pet.x, cam.position.z - pet.z);
          for (let n = 0; n < 10; n++) {
            bx = pet.x + Math.sin(a) * 1.15; bz = pet.z + Math.cos(a) * 1.15;
            if (nav.free(bx, bz) && nav.heightAt(bx, bz) === 0 && nav.heightAt(pet.x, pet.z) === 0) break;
            a += 0.7;
          }
          if (!(nav.free(bx, bz) && nav.heightAt(bx, bz) === 0)) { const p = nav.randomFree(Math.random, [pet.x, pet.z], 2.5); bx = p[0]; bz = p[1]; }
          bowl = spawnBowl(bx, bz);
        };
        pet.interrupt(
          pet.act(wasSleeping ? 'yawn' : 'wow', wasSleeping ? 1.2 : 0.45, { face: 'camera', onStart: placeBowl }),
          { name: 'approach', start() { this.g = pet.goTo(bx - Math.sin(a) * 0.78, bz - Math.cos(a) * 0.78, { stop: 0.06 }); this.g.start(); }, update(dt) { return this.g.update(dt); }, end() { this.g.end(); } },
          pet.act('squash', 3.0, {
            face: () => [bx, bz], doing: 'eat',
            pose: (t) => (Math.floor(t * 5) % 2 ? 'squash' : 'idle'),
            fx: () => fx.spawn('crumb', new THREE.Vector3(bx + rand(-0.2, 0.2), 0.32, bz + rand(-0.2, 0.2)), { size: FX.crumb, vy: 1.1, g: 5, life: 0.6, pop: false, sway: 0 }),
            fxEvery: 0.18,
            onUpdate: (t) => { if (bowl) bowl.userData.eaten = Math.min(1, t / 2.8); },
          }),
          pet.act('happy', 1.4, { face: 'camera', fx: heartFx, fxEvery: 0.45, onStart: () => { if (bowl) bowl.userData.fading = true; } }),
        );
        break;
      }
      case 'play': {
        const start = () => {
          ballState.active = true;
          ballState.fading = false;
          ballState.fade = 1;
          ball.scale.setScalar(1);
          const cam = getCamera();
          const a0 = Math.atan2(cam.position.x - pet.x, cam.position.z - pet.z) + rand(-0.8, 0.8);
          ball.position.set(pet.x + Math.sin(a0) * 0.8, 2.0, pet.z + Math.cos(a0) * 0.8);
          kickBall(ball.position.x, ball.position.z, a0, 1.8);
          const o = other(pet);
          if (o && o.doing !== 'sleep' && o.doing !== 'eat' && !o.loc && !reduced()) {
            o.interrupt(o.act('wow', 0.5, { face: ball }), o.follow(() => ball.position, { run: true, stop: 1.4, max: 9, until: () => !ballState.active || ballState.fading }), o.act('happy', 1.0, { face: pet.root }));
          }
        };
        const kicks = [];
        for (let k = 0; k < 4; k++) {
          kicks.push(
            pet.follow(() => ball.position, { run: true, stop: 0.7, endOnReach: true, max: 6 }),
            pet.call(() => { kickBall(ball.position.x, ball.position.z, pet.yaw + rand(-0.9, 0.9), rand(2.5, 4.5)); noteFx(pet); }),
          );
        }
        pet.interrupt(
          pet.act('wow', 0.4, { face: ball, doing: 'play', onStart: start }),
          ...kicks,
          pet.follow(() => ball.position, { run: true, stop: 0.8, endOnReach: true, max: 5 }),
          pet.act('happy', 1.6, { face: 'camera', doing: 'play', fx: heartFx, fxEvery: 0.5, onStart: () => { ballState.fading = true; } }),
        );
        break;
      }
      case 'pet':
        if (away || pet.loc === 'swing') {
          // a pet at the window or on the swing just enjoys it where it is
          if (pet.loc === 'window' || pet.loc === 'swing') { for (let i = 0; i < 4; i++) setTimeout(() => heartFx(pet), i * 280); break; }
        }
        pet.interrupt(
          pet.act(wasSleeping ? 'squash' : 'pet', 2.6, { face: 'camera', doing: 'pet', wiggle: true, fx: heartFx, fxEvery: 0.32 }),
          pet.act('happy', 0.8, { face: 'camera' }),
        );
        break;
      case 'rest':
        pet.restUntil = env.time + 28;
        pet.interrupt();
        break;
      case 'click':
        if (wasSleeping) { fx.spawn('z', pet.head(), { size: FX.z * 1.3, vy: 0.6, life: 1.4 }); break; }
        if (pet.loc === 'window' || pet.loc === 'swing' || pet.loc === 'bench') { fx.spawn('heart', at(pet, 0, 0.1), { size: FX.heart, vy: 0.9, life: 1.2 }); break; }
        if (pet.loc === 'inside') break;
        pet.interrupt(
          pet.act('wow', 0.35, { face: 'camera', onStart: () => fx.spawn('bang', at(pet, 0, 0.25), { size: FX.bang, vy: 0.4, life: 0.8, sway: 0 }) }),
          pet.act('happy', 1.3, { face: 'camera', fx: sparkleFx, fxEvery: 0.4 }),
          pet.act('idle', 2.5, { face: 'camera' }),
        );
        break;
      default:
    }
  }

  // keep the pets from walking through each other
  function separate() {
    const [a, b] = pets;
    if (a.noSep || b.noSep || a.loc || b.loc || a.airborne || b.airborne || !a.visible || !b.visible) return;
    if (a.doing === 'sleep' || b.doing === 'sleep') return;
    const dx = b.x - a.x, dz = b.z - a.z, d = Math.hypot(dx, dz);
    const min = PET_VOXEL * 11.5;
    if (d > 0.001 && d < min) {
      // a resting pet is an anchor: only the one on the move steps around it
      const wa = a.moving || (!b.moving && true) ? 1 : 0, wb = b.moving || (!a.moving && true) ? 1 : 0;
      const sum = wa + wb || 1;
      const ux = dx / d, uz = dz / d, push = min - d;
      const ax = a.x - ux * push * (wa / sum), az = a.z - uz * push * (wa / sum);
      const bx = b.x + ux * push * (wb / sum), bz = b.z + uz * push * (wb / sum);
      if (wa && nav.free(ax, az)) { a.root.position.x = ax; a.root.position.z = az; }
      if (wb && nav.free(bx, bz)) { b.root.position.x = bx; b.root.position.z = bz; }
    }
  }

  return {
    pets,
    byId,
    react,
    /** Start a named plan now (used by the ?gdebug hook for visual checks). */
    plan(id, name) { const p = byId(id); if (p && PLANS[name]) { p.interrupt(); p.queue.length = 0; p.push(p.recover()); release(p); p.lastPlan = name; PLANS[name](p, other(p)); } },
    meshes: () => pets.filter((p) => p.visible).map((p) => p.mesh),
    update(dt, t, e) {
      env.night = e.night;
      env.time = t;
      env.hour = e.hour;
      env.weather = e.weather;
      env.sun = e.sun;
      selfLit.value = 0.09 + e.night * 0.12;
      for (const p of pets) p.update(dt, t);
      separate();
      updateBall(dt);
      updateBowls(dt);
    },
  };
}
