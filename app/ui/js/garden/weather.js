// Weather for the 家園 diorama (GPL-3.0-only): drifting voxel clouds that
// cast soft moving shadows, rain streaks with pond ripples, and snowfall.

import * as THREE from '../../vendor/three/three.module.min.js';
import { miniModel, mulberry32, hash3, noise2 } from './voxel.js';
import { softDotTexture } from './fx.js';

const AREA = { x: 26, z: 20 };

/**
 * The garden's weather is not a setting: it follows the clock with a calm,
 * deterministic "forecast" per 3-hour block (Taipei time), smoothed with value
 * noise so neighbouring blocks tend to agree. Mostly fair, some cloud, the
 * odd shower; a rare dusting of snow only on deep-winter nights.
 */
export function autoWeather(ms) {
  const tpe = ms + 8 * 3600_000; // Asia/Taipei has no DST
  const block = Math.floor(tpe / (3 * 3600_000));
  const v = noise2(block * 0.19, 3.1, 2026) * 0.92 + hash3(block, 11, 7) * 0.08;
  const d = new Date(tpe);
  const month = d.getUTCMonth(), hour = d.getUTCHours();
  const wet = month >= 4 && month <= 8 ? 0.1 : 0.04; // plum rains / summer showers
  if ((month === 0 || month === 1) && (hour >= 21 || hour < 6) && hash3(block, 5, 3) < 0.03) return 'snow';
  if (v > 0.86 - wet) return 'rain';
  if (v > 0.62 - wet) return 'cloudy';
  return 'clear';
}

function cloudGeometry(seed) {
  const r = mulberry32(seed);
  return miniModel({
    cell: 0.3, size: [13, 5.5, 7], ao: 0.35,
    build: (g) => {
      // cumulus: a tall soft centre puff flanked by smaller ones, flat-ish base
      const n = 4 + Math.floor(r() * 3);
      for (let i = 0; i < n; i++) {
        const t = n === 1 ? 0 : i / (n - 1) - 0.5;
        const cx = t * 7.5 + (r() - 0.5) * 0.6;
        const rr = (1 - Math.abs(t) * 1.1) * 1.9 + 0.9 + r() * 0.4;
        g.blob(cx, 0.6 + rr * 0.55, (r() - 0.5) * 1.0, rr, rr * 0.85, rr * 0.8, (i2, j, k, x, y) => (y < 0.45 ? undefined : y < 1.0 ? 0xeef2f8 : 0xffffff));
      }
    },
  });
}

export function createWeather(scene, { pond }) {
  const group = new THREE.Group();
  scene.add(group);

  // ── clouds ────────────────────────────────────────────────────────────────
  const cloudMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0, transparent: true, opacity: 0.94, emissive: new THREE.Color(0x9aa6c0), emissiveIntensity: 0.45 });
  const geos = [cloudGeometry(3), cloudGeometry(11), cloudGeometry(29)];
  // Backdrop clouds sit behind / beside / below the island so they frame it
  // without blocking the view; two invisible "shadow clouds" high above the
  // island only cast drifting shadows (shown when it's cloudy or raining).
  const clouds = [];
  const LANES = [
    { x: -27, y: 1.5, z: -16, s: 0.85 }, { x: 26, y: 3.0, z: -18, s: 0.8 }, { x: -13, y: -3.5, z: -30, s: 1.0 },
    { x: 3, y: -15, z: -6, s: 1.05 }, { x: -9, y: -13.5, z: -2, s: 0.8 }, { x: 15, y: -2.0, z: -30, s: 0.95 },
    { x: 13, y: -13, z: -12, s: 0.85 }, { x: -24, y: -8, z: -10, s: 0.75 },
  ];
  for (let i = 0; i < LANES.length; i++) {
    const m = new THREE.Mesh(geos[i % 3], cloudMat);
    const ln = LANES[i];
    m.userData = { ...ln, p: hash3(i, 1, 2) * 6.28, v: 0.03 + hash3(i, 5, 6) * 0.03 };
    m.scale.setScalar(ln.s);
    group.add(m);
    clouds.push(m);
  }
  const shadowMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
  const shadowClouds = [0, 1].map((i) => {
    const m = new THREE.Mesh(geos[i], shadowMat);
    m.castShadow = true;
    m.scale.setScalar(1.6);
    m.userData = { x: -12 + i * 18, z: -4 + i * 7 };
    m.position.set(m.userData.x, 22, m.userData.z);
    group.add(m);
    return m;
  });

  // ── rain ──────────────────────────────────────────────────────────────────
  const RN = 650;
  const rp = new Float32Array(RN * 6);
  const rs = [];
  for (let i = 0; i < RN; i++) rs.push({ x: (Math.random() * 2 - 1) * AREA.x, y: Math.random() * 20 - 4, z: (Math.random() * 2 - 1) * AREA.z, v: 16 + Math.random() * 6 });
  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.BufferAttribute(rp, 3));
  const rain = new THREE.LineSegments(rg, new THREE.LineBasicMaterial({ color: 0xc8dcf5, transparent: true, opacity: 0.45, depthWrite: false, fog: false }));
  rain.frustumCulled = false;
  rain.visible = false;
  group.add(rain);

  // ── snow ──────────────────────────────────────────────────────────────────
  const SN = 700;
  const sp = new Float32Array(SN * 3);
  const ss = [];
  for (let i = 0; i < SN; i++) ss.push({ x: (Math.random() * 2 - 1) * AREA.x, y: Math.random() * 20 - 4, z: (Math.random() * 2 - 1) * AREA.z, v: 0.8 + Math.random() * 0.9, p: Math.random() * 6.28 });
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
  const snowMat = new THREE.PointsMaterial({ map: softDotTexture(), size: 0.34, sizeAttenuation: true, transparent: true, opacity: 0.95, depthWrite: false, color: 0xffffff, fog: false });
  const snow = new THREE.Points(sg, snowMat);
  snow.frustumCulled = false;
  snow.visible = false;
  group.add(snow);

  // ── pond ripples ──────────────────────────────────────────────────────────
  const ringGeo = new THREE.RingGeometry(0.82, 1, 28);
  ringGeo.rotateX(-Math.PI / 2);
  const ripples = [];
  for (let i = 0; i < 14; i++) {
    const m = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xe8f6ff, transparent: true, opacity: 0, depthWrite: false }));
    m.visible = false;
    m.userData = { t: 1 };
    group.add(m);
    ripples.push(m);
  }
  let rippleTimer = 0;
  function ripple(x, z, size = 1) {
    const m = ripples.find((r) => r.userData.t >= 1) || ripples[0];
    m.position.set(x, pond.y + 0.03, z);
    m.userData = { t: 0, size };
    m.visible = true;
  }

  let weather = 'clear';
  let cover = 0; // smoothed cloud cover 0..1

  function groundAt(x, z, radial) {
    return radial && radial(x, z) < 0.98 ? 0 : -12;
  }

  return {
    group,
    ripple,
    set(w) { weather = w; },
    get cover() { return cover; },
    update(dt, t, L, radial) {
      const want = weather === 'clear' ? 0.15 : weather === 'cloudy' ? 0.8 : 1;
      cover += (want - cover) * Math.min(1, dt * 1.5);
      // clouds: count + tint follow cover and light
      const shown = Math.round(3 + cover * 5);
      const night = L.night;
      const gray = weather === 'rain' ? 0.62 : weather === 'snow' ? 0.86 : weather === 'cloudy' ? 0.9 : 1;
      cloudMat.color.setRGB(gray, gray, gray * 1.02);
      cloudMat.emissive.setRGB((L.hor[0] / 255) * 0.5, (L.hor[1] / 255) * 0.5, (L.hor[2] / 255) * 0.55);
      cloudMat.emissiveIntensity = 0.55 - night * 0.15;
      for (let i = 0; i < clouds.length; i++) {
        const m = clouds[i], u = m.userData;
        u.p += u.v * dt * (weather === 'rain' ? 2 : 1);
        m.position.set(u.x + Math.sin(u.p) * 4, u.y + Math.sin(u.p * 1.7) * 0.3, u.z);
        m.visible = i < shown;
      }
      for (const m of shadowClouds) {
        m.userData.x += 0.5 * dt;
        if (m.userData.x > 26) m.userData.x = -26;
        m.position.x = m.userData.x;
        m.visible = cover > 0.5;
      }
      // rain
      rain.visible = weather === 'rain';
      if (rain.visible) {
        for (let i = 0; i < RN; i++) {
          const r = rs[i];
          r.y -= r.v * dt;
          r.x += 1.2 * dt;
          if (r.y < groundAt(r.x, r.z, radial)) {
            const hitPond = ((r.x - pond.x) / pond.rx) ** 2 + ((r.z - pond.z) / pond.rz) ** 2 < 0.9;
            if (hitPond && Math.random() < 0.25) ripple(r.x, r.z, 0.28 + Math.random() * 0.2);
            r.y = 14 + Math.random() * 6;
            r.x = (Math.random() * 2 - 1) * AREA.x;
            r.z = (Math.random() * 2 - 1) * AREA.z;
          }
          const o = i * 6;
          rp[o] = r.x; rp[o + 1] = r.y; rp[o + 2] = r.z;
          rp[o + 3] = r.x - 0.06; rp[o + 4] = r.y + 0.55; rp[o + 5] = r.z;
        }
        rg.attributes.position.needsUpdate = true;
        rain.material.opacity = 0.32 + 0.2 * (1 - night);
        rippleTimer += dt;
        if (rippleTimer > 0.09) { rippleTimer = 0; const a = Math.random() * 6.28, d = Math.sqrt(Math.random()) * 0.85; ripple(pond.x + Math.cos(a) * pond.rx * d, pond.z + Math.sin(a) * pond.rz * d, 0.25 + Math.random() * 0.25); }
      }
      // snow
      snow.visible = weather === 'snow';
      if (snow.visible) {
        for (let i = 0; i < SN; i++) {
          const s = ss[i];
          s.y -= s.v * dt;
          s.x += Math.sin(t * 0.8 + s.p) * 0.35 * dt + 0.15 * dt;
          if (s.y < groundAt(s.x, s.z, radial)) {
            s.y = 14 + Math.random() * 4;
            s.x = (Math.random() * 2 - 1) * AREA.x;
            s.z = (Math.random() * 2 - 1) * AREA.z;
          }
          sp[i * 3] = s.x; sp[i * 3 + 1] = s.y; sp[i * 3 + 2] = s.z;
        }
        sg.attributes.position.needsUpdate = true;
      }
      // ripples
      for (const m of ripples) {
        const u = m.userData;
        if (u.t >= 1) { m.visible = false; continue; }
        u.t = Math.min(1, u.t + dt / 1.1);
        const s = (u.size || 1) * (0.2 + u.t * 1.2);
        m.scale.set(s, 1, s);
        m.material.opacity = (1 - u.t) * 0.6;
      }
    },
  };
}
