// Real-time sky for the 家園 diorama (GPL-3.0-only).
// Sun / moon positions come from SunCalc (vendor/prism/suncalc.js, loaded as a
// classic script) for the user's local clock; the gradient dome, stars, sun
// glow and moon follow them, and `lighting()` derives the sun/moon light,
// hemisphere fill, fog and exposure the scene uses.

import * as THREE from '../../vendor/three/three.module.min.js';

const RAD = Math.PI / 180;
export const DEFAULT_LAT = 25.03; // Taipei
export const DEFAULT_LNG = 121.56;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
export function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function solar(ms, lat = DEFAULT_LAT, lng = DEFAULT_LNG) {
  const date = new Date(ms);
  const sc = globalThis.SunCalc;
  if (sc) {
    const sun = sc.getPosition(date, lat, lng);
    const moon = sc.getMoonPosition(date, lat, lng);
    const illum = sc.getMoonIllumination(date);
    return {
      alt: sun.altitude / RAD, az: sun.azimuth / RAD,
      moonAlt: moon.altitude / RAD, moonAz: moon.azimuth / RAD,
      moonFraction: illum.fraction, moonPhase: illum.phase,
    };
  }
  const h = date.getHours() + date.getMinutes() / 60;
  return { alt: Math.sin(((h - 6) / 12) * Math.PI) * 62, az: ((h - 12) / 12) * 180, moonAlt: Math.sin(((h + 6) / 12) * Math.PI) * 55, moonAz: (h / 12) * 180 - 180, moonFraction: 0.6, moonPhase: 0.4 };
}

export function phaseOf(alt, az) {
  if (alt > 6) return 'day';
  if (alt > -6) return az < 0 ? 'dawn' : 'dusk';
  return 'night';
}

/** SunCalc (azimuth from south, westward +) → world direction (+x east, +z south). */
export function dirFrom(azDeg, altDeg, out = new THREE.Vector3()) {
  const a = azDeg * RAD, h = altDeg * RAD;
  return out.set(-Math.sin(a) * Math.cos(h), Math.sin(h), Math.cos(a) * Math.cos(h)).normalize();
}

// ── palettes keyed by sun altitude ───────────────────────────────────────────
const hex = (h) => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
const KEYS = [
  { alt: 90, top: 0x5b9be8, mid: 0x9cccf2, hor: 0xe2f1f8, bot: 0xc4e0f0, sun: 0xfff3dc, sunI: 3.3, hemiS: 0xcfe6ff, hemiG: 0x8a9a62, hemiI: 1.05, exp: 1.0 },
  { alt: 18, top: 0x619ce4, mid: 0xa4cbef, hor: 0xeaf0ee, bot: 0xc9dbe6, sun: 0xffe7c2, sunI: 3.1, hemiS: 0xd6e6fb, hemiG: 0x8f9564, hemiI: 1.0, exp: 1.0 },
  { alt: 6, top: 0x6a8fd6, mid: 0xb4b6d9, hor: 0xf6cf9e, bot: 0xd7b3a8, sun: 0xffc98a, sunI: 2.4, hemiS: 0xf0d6c4, hemiG: 0x8c7a60, hemiI: 0.95, exp: 1.02 },
  { alt: 0, top: 0x5c6fbd, mid: 0xc490b4, hor: 0xffaa78, bot: 0xd59190, sun: 0xff9a5c, sunI: 1.7, hemiS: 0xe9b9b6, hemiG: 0x7c6268, hemiI: 0.8, exp: 1.06 },
  { alt: -4, top: 0x3e4a92, mid: 0x8d6ca4, hor: 0xe98d7a, bot: 0x9e6f8c, sun: 0xff8a66, sunI: 0.7, hemiS: 0xa894c4, hemiG: 0x5a4c66, hemiI: 0.72, exp: 1.1 },
  { alt: -8, top: 0x26306e, mid: 0x4c4a8a, hor: 0x8c6a92, bot: 0x51446e, sun: 0x9aaae6, sunI: 0.45, hemiS: 0x7c86c8, hemiG: 0x3c3a5a, hemiI: 0.85, exp: 1.2 },
  { alt: -14, top: 0x111a46, mid: 0x223070, hor: 0x434c8c, bot: 0x2c3266, sun: 0xa9bcf4, sunI: 0.6, hemiS: 0x7480c8, hemiG: 0x343660, hemiI: 0.95, exp: 1.3 },
  { alt: -90, top: 0x0b1238, mid: 0x1b2766, hor: 0x3a4486, bot: 0x252b5e, sun: 0xb0c2ff, sunI: 0.62, hemiS: 0x6c78c4, hemiG: 0x30325a, hemiI: 0.95, exp: 1.32 },
].map((k) => ({ ...k, top: hex(k.top), mid: hex(k.mid), hor: hex(k.hor), bot: hex(k.bot), sun: hex(k.sun), hemiS: hex(k.hemiS), hemiG: hex(k.hemiG) }));

const mixA = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const lum = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]);

function evalKeys(alt) {
  const a = clamp(alt, -90, 90);
  for (let i = 0; i < KEYS.length - 1; i++) {
    const hi = KEYS[i], lo = KEYS[i + 1];
    if (a <= hi.alt && a >= lo.alt) {
      const t = (hi.alt - a) / (hi.alt - lo.alt);
      const o = {};
      for (const k of Object.keys(hi)) {
        if (k === 'alt') continue;
        o[k] = Array.isArray(hi[k]) ? mixA(hi[k], lo[k], t) : lerp(hi[k], lo[k], t);
      }
      return o;
    }
  }
  return { ...KEYS[KEYS.length - 1] };
}

const WEATHER = {
  clear: { gray: 0, dim: 1 },
  cloudy: { gray: 0.32, dim: 0.78 },
  rain: { gray: 0.62, dim: 0.5 },
  snow: { gray: 0.45, dim: 0.72 },
};

/** Everything the scene needs to light itself for a moment in time. */
export function lighting(s, weather = 'clear', theme = 'dark') {
  const p = evalKeys(s.alt);
  const w = WEATHER[weather] || WEATHER.clear;
  if (w.gray) {
    const tone = (c, k = 0.86) => { const g = lum(c) * k; return mixA(c, [g, g, g * 1.04], w.gray); };
    p.top = tone(p.top); p.mid = tone(p.mid); p.hor = tone(p.hor, weather === 'snow' ? 1.0 : 0.88); p.bot = tone(p.bot);
    p.sun = tone(p.sun, 1); p.hemiS = tone(p.hemiS, 1);
    p.sunI *= w.dim;
  }
  if (theme === 'light') {
    // a touch airier so the scene sits well inside the light UI
    const soft = s.alt > 0 ? 0.12 : 0.05;
    for (const k of ['top', 'mid', 'hor', 'bot']) p[k] = mixA(p[k], [244, 247, 252], soft);
  }
  const night = 1 - smoothstep(-10, -2, s.alt); // 0 day … 1 night
  const twilight = smoothstep(-8, 0, s.alt) * (1 - smoothstep(4, 14, s.alt));
  // key light: sun while it's up, otherwise the moon (cool, dimmer)
  const sunUp = s.alt > -3;
  const keyAlt = sunUp ? Math.max(s.alt, 4) : Math.max(s.moonAlt, 18);
  const keyAz = sunUp ? s.az : s.moonAlt > 0 ? s.moonAz : s.az + 180;
  // The diorama is turned a little so the noon sun rakes across from the left
  // (morning light from the right, evening backlight from the back-left).
  const keyDir = dirFrom(keyAz + 40, keyAlt);
  return { ...p, night, twilight, keyDir, sunUp, phase: phaseOf(s.alt, s.az) };
}

// ── dome, stars, sun & moon sprites ──────────────────────────────────────────

// The diorama camera looks down on the island, so a physical horizon would sit
// off-screen. The sky is therefore a screen-space gradient (top → horizon haze
// low on screen) with the sun / moon mapped into the visible sky: east on the
// right, west on the left, height by altitude — like a storybook backdrop.
const domeVert = /* glsl */ `
void main() {
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = p.xyww;
}`;
const domeFrag = /* glsl */ `
uniform vec3 uTop; uniform vec3 uMid; uniform vec3 uHor; uniform vec3 uBot;
uniform vec2 uSunPos; uniform vec3 uSunCol; uniform float uSunGlow; uniform vec2 uRes;
void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float h = uv.y;
  vec3 c = mix(uBot, uHor, smoothstep(0.0, 0.34, h));
  c = mix(c, uMid, smoothstep(0.34, 0.7, h));
  c = mix(c, uTop, smoothstep(0.7, 1.05, h));
  vec2 dv = (uv - uSunPos) * vec2(uRes.x / uRes.y, 1.0);
  float r = length(dv);
  c += uSunCol * (exp(-r * r * 28.0) * 0.32 + exp(-r * r * 4.0) * 0.16) * uSunGlow;
  // warm band along the horizon when the sun is low
  c += uSunCol * smoothstep(0.55, 0.0, abs(h - 0.3)) * 0.12 * uSunGlow * smoothstep(0.75, 0.25, uSunPos.y);
  // gentle dithering against banding
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  c += (n - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
  #include <colorspace_fragment>
}`;

function glowTexture(stops) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [o, col] of stops) g.addColorStop(o, col);
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function moonTexture(fraction, phase) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const x = c.getContext('2d');
  // soft halo
  const g = x.createRadialGradient(64, 64, 10, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,248,230,0.55)');
  g.addColorStop(0.35, 'rgba(220,226,255,0.18)');
  g.addColorStop(1, 'rgba(200,210,255,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  // disc
  const r = 17;
  x.save();
  x.beginPath(); x.arc(64, 64, r, 0, Math.PI * 2); x.clip();
  x.fillStyle = '#fdf6e3';
  x.fillRect(0, 0, 128, 128);
  // craters
  x.fillStyle = 'rgba(214,206,186,0.7)';
  for (const [cx, cy, cr] of [[58, 58, 4], [70, 66, 3], [62, 72, 2.5], [72, 55, 2]]) { x.beginPath(); x.arc(cx, cy, cr, 0, 6.28); x.fill(); }
  // phase shadow (terminator approximated by an offset disc)
  const lit = Math.max(0.08, fraction);
  const dir = phase < 0.5 ? 1 : -1; // waxing → lit on the right
  x.globalCompositeOperation = 'source-atop';
  x.fillStyle = 'rgba(28,34,72,0.86)';
  x.beginPath(); x.arc(64 - dir * lit * 2 * r, 64, r * 1.02, 0, Math.PI * 2); x.fill();
  x.restore();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function createSky(scene) {
  const uniforms = {
    uTop: { value: new THREE.Color() }, uMid: { value: new THREE.Color() }, uHor: { value: new THREE.Color() }, uBot: { value: new THREE.Color() },
    uSunPos: { value: new THREE.Vector2(0.5, 0.8) }, uSunCol: { value: new THREE.Color() }, uSunGlow: { value: 1 }, uRes: { value: new THREE.Vector2(1, 1) },
  };
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(300, 32, 16),
    new THREE.ShaderMaterial({ uniforms, vertexShader: domeVert, fragmentShader: domeFrag, side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false, toneMapped: false }),
  );
  dome.renderOrder = -10;
  dome.frustumCulled = false;
  scene.add(dome);

  // stars
  const N = 520;
  const sp = new Float32Array(N * 3), sz = new Float32Array(N), ph = new Float32Array(N);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < N; i++) {
    const u = rnd(), v = rnd() * 1.75 - 0.8;
    const th = u * Math.PI * 2, y = v, r = Math.sqrt(1 - y * y);
    sp[i * 3] = Math.cos(th) * r * 250; sp[i * 3 + 1] = y * 250; sp[i * 3 + 2] = Math.sin(th) * r * 250;
    sz[i] = 1.2 + rnd() ** 3 * 3.2; ph[i] = rnd() * 6.28;
  }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
  sg.setAttribute('size', new THREE.BufferAttribute(sz, 1));
  sg.setAttribute('phase', new THREE.BufferAttribute(ph, 1));
  const starMat = new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, uAlpha: { value: 0 }, uScale: { value: 1 } },
    vertexShader: /* glsl */ `
      attribute float size; attribute float phase; uniform float uTime; uniform float uScale; varying float vTw;
      void main() {
        vTw = 0.65 + 0.35 * sin(uTime * (0.8 + fract(phase) * 1.6) + phase * 7.0);
        vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = p.xyww;
        gl_PointSize = size * uScale;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uAlpha; varying float vTw;
      void main() {
        vec2 c = gl_PointCoord - 0.5; float d = length(c);
        float a = smoothstep(0.5, 0.0, d);
        a = a * a;
        gl_FragColor = vec4(vec3(1.0, 0.97, 0.9), a * uAlpha * vTw);
      }`,
    transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending, fog: false, toneMapped: false,
  });
  const stars = new THREE.Points(sg, starMat);
  stars.renderOrder = -9;
  stars.frustumCulled = false;
  scene.add(stars);

  const sunSprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTexture([[0, 'rgba(255,252,240,1)'], [0.12, 'rgba(255,244,214,0.95)'], [0.2, 'rgba(255,226,170,0.35)'], [0.5, 'rgba(255,210,150,0.08)'], [1, 'rgba(255,200,140,0)']]),
    transparent: true, depthWrite: false, depthTest: true, fog: false, toneMapped: false, blending: THREE.AdditiveBlending,
  }));
  sunSprite.scale.setScalar(70);
  sunSprite.renderOrder = -8;
  scene.add(sunSprite);

  let moonKey = '';
  const moonMat = new THREE.SpriteMaterial({ transparent: true, depthWrite: false, depthTest: true, fog: false, toneMapped: false });
  const moonSprite = new THREE.Sprite(moonMat);
  moonSprite.scale.setScalar(46);
  moonSprite.renderOrder = -8;
  scene.add(moonSprite);

  const tmp = new THREE.Vector3();
  const ndc = new THREE.Vector3();
  // celestial body → screen position in the visible sky band
  const skyScreen = (az, alt, out) => out.set(0.5 - clamp(az, -150, 150) / 150 * 0.42, 0.33 + clamp(alt, -14, 70) / 70 * 0.6);
  const sunUv = new THREE.Vector2(), moonUv = new THREE.Vector2();
  const placeAt = (sprite, uv, camera) => {
    ndc.set(uv.x * 2 - 1, uv.y * 2 - 1, 0.5).unproject(camera).sub(camera.position).normalize();
    sprite.position.copy(camera.position).addScaledVector(ndc, 240);
  };
  const setC = (u, a) => u.value.setRGB(a[0] / 255, a[1] / 255, a[2] / 255, THREE.SRGBColorSpace);

  return {
    dome, stars,
    update(s, L, camera, time, dpr, res) {
      dome.position.copy(camera.position);
      stars.position.copy(camera.position);
      if (res) uniforms.uRes.value.set(res.x, res.y);
      setC(uniforms.uTop, L.top); setC(uniforms.uMid, L.mid); setC(uniforms.uHor, L.hor); setC(uniforms.uBot, L.bot);
      skyScreen(s.az, s.alt, sunUv);
      skyScreen(s.moonAz, s.moonAlt, moonUv);
      uniforms.uSunPos.value.copy(sunUv);
      setC(uniforms.uSunCol, L.sun);
      uniforms.uSunGlow.value = smoothstep(-8, 2, s.alt) * (1 - (L.cloudCover || 0) * 0.7);
      starMat.uniforms.uTime.value = time;
      starMat.uniforms.uAlpha.value = smoothstep(-4, -14, s.alt) * (1 - (L.cloudCover || 0) * 0.85);
      starMat.uniforms.uScale.value = dpr;
      // sun disc
      placeAt(sunSprite, sunUv, camera);
      sunSprite.material.opacity = smoothstep(-3, 2, s.alt) * (1 - (L.cloudCover || 0) * 0.75);
      sunSprite.visible = sunSprite.material.opacity > 0.01;
      // moon
      const k = `${Math.round(s.moonFraction * 20)}|${s.moonPhase < 0.5}`;
      if (k !== moonKey) {
        moonKey = k;
        moonMat.map?.dispose();
        moonMat.map = moonTexture(s.moonFraction, s.moonPhase);
        moonMat.needsUpdate = true;
      }
      placeAt(moonSprite, moonUv, camera);
      moonMat.opacity = smoothstep(-2, 6, s.moonAlt) * (0.35 + 0.65 * smoothstep(2, -8, s.alt)) * (1 - (L.cloudCover || 0) * 0.7);
      moonSprite.visible = moonMat.opacity > 0.01;
    },
    dispose() {
      for (const o of [dome, stars, sunSprite, moonSprite]) {
        scene.remove(o);
        o.geometry?.dispose?.();
        o.material?.map?.dispose?.();
        o.material?.dispose?.();
      }
    },
  };
}
