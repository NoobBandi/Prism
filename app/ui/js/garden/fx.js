// Little effects for the 家園 diorama (GPL-3.0-only): pixel-art sprites
// (hearts, z's, notes, sparkles, crumbs) that pop and float, soft glow
// sprites for lamps, and fireflies.

import * as THREE from '../../vendor/three/three.module.min.js';

function pixelTexture(rows, pal) {
  const h = rows.length, w = rows[0].length, s = 4;
  const c = document.createElement('canvas');
  c.width = w * s; c.height = h * s;
  const x = c.getContext('2d');
  for (let r = 0; r < h; r++) for (let q = 0; q < w; q++) {
    const ch = rows[r][q];
    if (ch === '.' || !pal[ch]) continue;
    x.fillStyle = pal[ch];
    x.fillRect(q * s, r * s, s, s);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  return t;
}

const ART = {
  heart: [[
    '.oo.oo.',
    'ohhohho',
    'ohwhhho',
    'ohhhhho',
    '.ohhho.',
    '..oho..',
    '...o...',
  ], { o: '#c94f6d', h: '#f27a9b', w: '#ffd3df' }],
  z: [[
    'zzzzz',
    '...z.',
    '..z..',
    '.z...',
    'zzzzz',
  ], { z: '#e9e4ff' }],
  note: [[
    '..nnn',
    '..n.n',
    '..n.n',
    'nnn.n',
    'nnnnn',
    'nn...',
  ], { n: '#ffe4a3' }],
  sparkle: [[
    '...s...',
    '...s...',
    '..sWs..',
    'ssWWWss',
    '..sWs..',
    '...s...',
    '...s...',
  ], { s: '#ffe48a', W: '#fffbe8' }],
  crumb: [['cc', 'cc'], { c: '#e0a35a' }],
  drop: [['.b.', 'bbb', 'bwb', '.b.'], { b: '#8cc8f0', w: '#e6f6ff' }],
  bang: [['.y.', '.y.', '.y.', '...', '.y.'], { y: '#ffd36b' }],
};

const texCache = new Map();
function tex(name) {
  if (!texCache.has(name)) texCache.set(name, pixelTexture(...ART[name]));
  return texCache.get(name);
}

export function glowTexture() {
  if (texCache.has('glow')) return texCache.get('glow');
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,236,190,1)');
  g.addColorStop(0.18, 'rgba(255,210,140,0.55)');
  g.addColorStop(0.5, 'rgba(255,180,110,0.14)');
  g.addColorStop(1, 'rgba(255,170,100,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  texCache.set('glow', t);
  return t;
}

export function softDotTexture() {
  if (texCache.has('dot')) return texCache.get('dot');
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(16, 16, 0, 16, 16, 16);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.5, 'rgba(255,255,255,0.7)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 32, 32);
  const t = new THREE.CanvasTexture(c);
  texCache.set('dot', t);
  return t;
}

export function contactShadowTexture() {
  if (texCache.has('shadow')) return texCache.get('shadow');
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(20,16,30,0.5)');
  g.addColorStop(0.6, 'rgba(20,16,30,0.22)');
  g.addColorStop(1, 'rgba(20,16,30,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c);
  texCache.set('shadow', t);
  return t;
}

/** Floating pixel sprites with a small pool. */
export function createFx(scene) {
  const live = [];
  const pool = [];
  function spawn(name, pos, o = {}) {
    let sp = pool.pop();
    if (!sp) {
      sp = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false, fog: false }));
      sp.renderOrder = 5;
    }
    sp.material.map = tex(name);
    sp.material.needsUpdate = true;
    sp.material.opacity = 1;
    sp.material.rotation = 0;
    const size = o.size ?? 0.5;
    const img = sp.material.map.image;
    sp.scale.set(size * (img.width / img.height), size, 1);
    sp.position.copy(pos);
    sp.userData = {
      t: 0, life: o.life ?? 1.6, vx: o.vx ?? (Math.random() - 0.5) * 0.3, vy: o.vy ?? 0.9, vz: o.vz ?? 0,
      g: o.g ?? 0, sway: o.sway ?? 0.25, size, phase: Math.random() * 6.28, pop: o.pop ?? true, spin: o.spin ?? 0,
    };
    scene.add(sp);
    live.push(sp);
    return sp;
  }
  function update(dt) {
    for (let i = live.length - 1; i >= 0; i--) {
      const sp = live[i], u = sp.userData;
      u.t += dt;
      const k = u.t / u.life;
      if (k >= 1) {
        scene.remove(sp);
        live.splice(i, 1);
        pool.push(sp);
        continue;
      }
      u.vy -= u.g * dt;
      sp.position.x += (u.vx + Math.sin(u.t * 3 + u.phase) * u.sway) * dt;
      sp.position.y += u.vy * dt;
      sp.position.z += u.vz * dt;
      const pop = u.pop ? Math.min(1, u.t / 0.18) : 1;
      const s = u.size * (u.pop ? 0.6 + 0.4 * (1 - (1 - pop) ** 3) + (pop < 1 ? 0 : 0) : 1);
      const img = sp.material.map.image;
      sp.scale.set(s * (img.width / img.height), s, 1);
      sp.material.opacity = k < 0.7 ? 1 : 1 - (k - 0.7) / 0.3;
      if (u.spin) sp.material.rotation += u.spin * dt;
    }
  }
  function clear() {
    for (const sp of live) scene.remove(sp);
    pool.push(...live);
    live.length = 0;
  }
  return { spawn, update, clear };
}

/** Night fireflies drifting over the lawn, pond and bushes. */
export function createFireflies(scene, spots) {
  const N = 34;
  const pos = new Float32Array(N * 3);
  const seeds = [];
  for (let i = 0; i < N; i++) {
    const s = spots[i % spots.length];
    seeds.push({ x: s[0] + (Math.random() - 0.5) * 3, z: s[1] + (Math.random() - 0.5) * 3, y: 0.6 + Math.random() * 1.8, p: Math.random() * 100, r: 0.6 + Math.random() * 1.2 });
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const blink = new Float32Array(N);
  geo.setAttribute('blink', new THREE.BufferAttribute(blink, 1));
  const mat = new THREE.ShaderMaterial({
    uniforms: { uAlpha: { value: 0 }, uScale: { value: 1 }, uMap: { value: softDotTexture() } },
    vertexShader: /* glsl */ `
      attribute float blink; varying float vB; uniform float uScale;
      void main() { vB = blink; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv; gl_PointSize = uScale * 160.0 / -mv.z; }`,
    fragmentShader: /* glsl */ `
      uniform float uAlpha; uniform sampler2D uMap; varying float vB;
      void main() { float a = texture2D(uMap, gl_PointCoord).a; gl_FragColor = vec4(vec3(1.0, 0.93, 0.55) * (0.6 + 0.6 * vB), a * uAlpha * vB); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, toneMapped: false,
  });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  scene.add(pts);
  return {
    update(t, alpha, dpr) {
      mat.uniforms.uAlpha.value = alpha;
      mat.uniforms.uScale.value = dpr;
      pts.visible = alpha > 0.01;
      if (!pts.visible) return;
      for (let i = 0; i < N; i++) {
        const s = seeds[i], q = t * 0.25 + s.p;
        pos[i * 3] = s.x + Math.sin(q * 0.9) * s.r + Math.sin(q * 2.3) * 0.2;
        pos[i * 3 + 1] = s.y + Math.sin(q * 1.3) * 0.35;
        pos[i * 3 + 2] = s.z + Math.cos(q * 0.7) * s.r;
        blink[i] = Math.max(0, Math.sin(t * (0.9 + (i % 5) * 0.21) + s.p * 3)) ** 2;
      }
      geo.attributes.position.needsUpdate = true;
      geo.attributes.blink.needsUpdate = true;
    },
  };
}
