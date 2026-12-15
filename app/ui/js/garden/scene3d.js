// 家園 3D diorama (GPL-3.0-only): renderer, camera, lights, real-time sky,
// weather, the island and its two voxel pets. Replaces the old 2D canvas
// scene; garden.js mounts it via mountGardenScene().
//
// The garden always shows the real Taipei sky; weather comes from garden.js.
//
// Performance: one static island mesh + one merged "detail" mesh of fine
// props (face-culled, AO baked into vertex colours), instanced flowers, grass
// and butterflies, a single shadow-casting light (2048 PCF soft), DPR capped
// at 2 and lowered adaptively, rendering paused while the view / window is
// hidden or the window is not focused, ~30 fps while nobody is steering the
// camera (full rate for 2 s after input), ~4 fps and no camera drift with
// reduced motion.

import * as THREE from '../../vendor/three/three.module.min.js';
import { buildWorld, LAYOUT, flowerModels, grassModel, scatter, lilyModel, cattailModel, lanternModel, doorModel, flagModel, laundryModel, letterModel, wingModel } from './world.js';
import { createNav } from './nav.js';
import { createSky, solar, lighting, smoothstep } from './sky.js';
import { createWeather } from './weather.js';
import { createFx, createFireflies, glowTexture } from './fx.js';
import { createPets } from './actors.js';

const TARGET = new THREE.Vector3(0.2, -1.9, 0.9);
const AZ0 = 0.38, EL0 = 0.5;
const lerpC = (u, a, k = 1) => u.setRGB((a[0] / 255) * k, (a[1] / 255) * k, (a[2] / 255) * k, THREE.SRGBColorSpace);

export function mountGardenScene(container, opts = {}) {
  const getNow = typeof opts.getNow === 'function' ? opts.getNow : Date.now;
  let theme = opts.theme === 'light' ? 'light' : 'dark';
  let weather = 'clear';
  let reducedOpt = !!opts.reducedMotion;
  const mq = matchMedia('(prefers-reduced-motion: reduce)');
  const reduced = () => reducedOpt || mq.matches;
  let destroyed = false;
  let active = true;
  let ready = false; // shaders compiled (see compileAsync below)
  let blurred = typeof document.hasFocus === 'function' ? !document.hasFocus() : false;

  container.classList.add('gd-host');

  // ── renderer ──────────────────────────────────────────────────────────────
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'default', alpha: false });
  } catch (e) {
    container.dataset.webgl = 'off';
    console.warn('[garden] WebGL unavailable', e);
    return fallbackHandle(container);
  }
  let dprCap = Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(dprCap);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const canvas = renderer.domElement;
  canvas.className = 'gd-canvas';
  container.appendChild(canvas);

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xcfe8f7, 80, 200);
  const camera = new THREE.PerspectiveCamera(30, 1, 0.5, 1200);

  // ── world ─────────────────────────────────────────────────────────────────
  // Built in a worker when the Garden opens (garden.js → loadWorld()).
  const W = opts.world || buildWorld();
  const worldMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  const island = new THREE.Mesh(W.worldGeo, worldMat);
  island.castShadow = true;
  island.receiveShadow = true;
  scene.add(island);
  const detail = new THREE.Mesh(W.detailGeo, worldMat);
  detail.castShadow = true;
  detail.receiveShadow = true;
  scene.add(detail);

  const foliagePivot = new THREE.Group();
  foliagePivot.position.copy(W.foliagePivot);
  W.foliageGeo.translate(-W.foliagePivot.x, -W.foliagePivot.y, -W.foliagePivot.z);
  const foliage = new THREE.Mesh(W.foliageGeo, worldMat);
  foliage.castShadow = true;
  foliage.receiveShadow = true;
  foliagePivot.add(foliage);
  W.foliageSnowGeo.translate(-W.foliagePivot.x, -W.foliagePivot.y, -W.foliagePivot.z);
  const foliageSnow = new THREE.Mesh(W.foliageSnowGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }));
  foliageSnow.visible = false;
  foliagePivot.add(foliageSnow);
  scene.add(foliagePivot);

  const snowMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
  const snowCaps = new THREE.Mesh(W.snowGeo, snowMat);
  snowCaps.receiveShadow = true;
  snowCaps.visible = false;
  scene.add(snowCaps);

  // water: pond + stream (planes; the grass hides the overhang) + waterfall
  const waterMat = new THREE.MeshPhongMaterial({ color: 0x67b9e3, specular: 0xffffff, shininess: 90, transparent: true, opacity: 0.82, depthWrite: false });
  const P = W.pond;
  const pondGeo = new THREE.PlaneGeometry(P.rx * 2 + 0.6, P.rz * 2 + 0.6, 28, 20);
  pondGeo.rotateX(-Math.PI / 2);
  const pond = new THREE.Mesh(pondGeo, waterMat);
  pond.position.set(P.x, P.y, P.z);
  pond.receiveShadow = true;
  pond.renderOrder = 2;
  scene.add(pond);
  const S = W.stream;
  const edgeX = W.RX * Math.pow(1 - Math.pow(Math.abs(S.z) / W.RZ, 2.7), 1 / 2.7);
  const streamGeo = new THREE.PlaneGeometry(edgeX - S.x0 + 0.9, S.w * 1.6, 12, 2);
  streamGeo.rotateX(-Math.PI / 2);
  const stream = new THREE.Mesh(streamGeo, waterMat);
  stream.position.set((S.x0 + edgeX) / 2 - 0.35, -0.22, S.z);
  stream.renderOrder = 2;
  scene.add(stream);
  const pondBase = pondGeo.attributes.position.array.slice();

  const fallTex = (() => {
    const c = document.createElement('canvas');
    c.width = 32; c.height = 128;
    const x = c.getContext('2d');
    for (let i = 0; i < 32; i++) for (let j = 0; j < 128; j += 4) {
      const v = 200 + Math.random() * 55;
      x.fillStyle = `rgba(${v - 40},${v - 10},${v},${0.55 + Math.random() * 0.45})`;
      x.fillRect(i, j + ((i * 7) % 4), 1, 3 + Math.random() * 4);
    }
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  })();
  const fallAlpha = (() => {
    const c = document.createElement('canvas');
    c.width = 4; c.height = 64;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 0, 64);
    g.addColorStop(0, '#fff'); g.addColorStop(0.45, '#bbb'); g.addColorStop(1, '#000');
    x.fillStyle = g; x.fillRect(0, 0, 4, 64);
    return new THREE.CanvasTexture(c);
  })();
  const FALL_H = 4.6;
  const fallMat = new THREE.MeshBasicMaterial({ color: 0xcdeeff, map: fallTex, alphaMap: fallAlpha, transparent: true, opacity: 0.9, depthWrite: false, fog: true });
  const fallGeo = new THREE.BoxGeometry(0.3, FALL_H, S.w * 1.4, 1, 1, 1);
  const fall = new THREE.Mesh(fallGeo, fallMat);
  fall.position.set(edgeX + 0.18, -0.22 - FALL_H / 2, S.z);
  scene.add(fall);
  const fallTop = new THREE.Mesh(new THREE.PlaneGeometry(0.6, S.w * 1.3), new THREE.MeshPhongMaterial({ color: 0x9fd6f2, transparent: true, opacity: 0.8, depthWrite: false }));
  fallTop.rotation.set(-Math.PI / 2, 0, 0);
  fallTop.rotation.y = 0;
  fallTop.position.set(edgeX - 0.15, -0.21, S.z);
  scene.add(fallTop);

  // lily pads + cattails
  const lilies = [];
  const lilyGeo = [lilyModel(false), lilyModel(true)];
  const lilyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 });
  for (const [dx, dz, f, r] of [[-1.4, -0.5, 1, 0.4], [1.2, 0.7, 0, 2.1], [-0.3, 1.1, 0, 4.0], [0.9, -0.9, 1, 5.2], [-2.1, 0.6, 0, 1.0]]) {
    const m = new THREE.Mesh(lilyGeo[f], lilyMat);
    m.position.set(P.x + dx, P.y + 0.01, P.z + dz);
    m.rotation.y = r;
    m.receiveShadow = true;
    m.userData = { x: m.position.x, z: m.position.z, p: r };
    scene.add(m);
    lilies.push(m);
  }
  const cat = cattailModel();
  for (const [x, z, r] of [[P.x - P.rx + 0.1, P.z + 0.9, 0.3], [P.x + 1.2, P.z - P.rz + 0.05, 1.7]]) {
    const m = new THREE.Mesh(cat, lilyMat);
    m.position.set(x, -0.1, z);
    m.rotation.y = r;
    m.castShadow = true;
    scene.add(m);
  }

  // flowers + grass tufts (instanced, swaying)
  const sc = scatter(77);
  const flowerGeos = flowerModels();
  const plantMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 });
  const flowerSets = flowerGeos.map((geo, type) => {
    const list = sc.flowers.filter((f) => f.type === type);
    const im = new THREE.InstancedMesh(geo, plantMat, Math.max(1, list.length));
    im.count = list.length;
    im.castShadow = true;
    im.receiveShadow = true;
    scene.add(im);
    return { im, list };
  });
  const tuftIm = new THREE.InstancedMesh(grassModel(), plantMat, sc.tufts.length);
  tuftIm.receiveShadow = true;
  scene.add(tuftIm);
  const m4 = new THREE.Matrix4(), q4 = new THREE.Quaternion(), e4 = new THREE.Euler(), v4 = new THREE.Vector3(), s4 = new THREE.Vector3();
  function swayPlants(t, calm) {
    const wind = (weather === 'rain' ? 2.2 : weather === 'cloudy' ? 1.4 : 1) * (calm ? 0 : 1);
    for (const { im, list } of flowerSets) {
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        e4.set(Math.sin(t * 1.3 + f.phase) * 0.06 * wind, f.phase, Math.sin(t * 1.7 + f.phase * 1.3) * 0.1 * wind);
        q4.setFromEuler(e4);
        m4.compose(v4.set(f.x, 0, f.z), q4, s4.setScalar(f.s));
        im.setMatrixAt(i, m4);
      }
      im.instanceMatrix.needsUpdate = true;
    }
    for (let i = 0; i < sc.tufts.length; i++) {
      const g = sc.tufts[i];
      e4.set(0, g.r, Math.sin(t * 1.6 + g.phase + g.x * 0.3) * 0.12 * wind);
      q4.setFromEuler(e4);
      m4.compose(v4.set(g.x, 0, g.z), q4, s4.setScalar(g.s));
      tuftIm.setMatrixAt(i, m4);
    }
    tuftIm.instanceMatrix.needsUpdate = true;
  }
  swayPlants(0, true);

  // window glass: see-through, so the room (and a pet at the window) shows;
  // warm at night. All panes share one material; the attic pane stays opaque.
  const glassMat = new THREE.MeshStandardMaterial({ color: 0xcfe8f4, roughness: 0.15, metalness: 0, transparent: true, opacity: 0.22, depthWrite: false, emissive: new THREE.Color(0xffc777), emissiveIntensity: 0 });
  const atticMat = new THREE.MeshStandardMaterial({ color: 0x9fd0ea, roughness: 0.25, metalness: 0, emissive: new THREE.Color(0xffc777), emissiveIntensity: 0 });
  for (const g of W.glassPanes) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(g.w, g.h), g.attic ? atticMat : glassMat);
    m.position.set(g.x, g.y, g.z);
    if (g.axis === 'x') m.rotation.y = Math.PI / 2;
    if (g.diamond) m.rotation.x = Math.PI / 4;
    m.renderOrder = 2;
    scene.add(m);
  }
  // lanterns: framed voxel heads whose glass glows (emissive ∝ vertex colour²)
  const lampGlow = { value: 0 };
  const lampMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0 });
  lampMat.onBeforeCompile = (sh) => {
    sh.uniforms.uGlow = lampGlow;
    sh.fragmentShader = 'uniform float uGlow;\n' + sh.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance += vColor.rgb * vColor.rgb * vec3(1.0, 0.78, 0.45) * uGlow;');
  };
  const lanternGeo = lanternModel();
  const L = LAYOUT;
  const lampSpots = [
    { x: L.lantern.x, y: L.lantern.y - 0.25, z: L.lantern.z, s: 0.75, glow: 1.6 },
    { x: L.lamp.x, y: 2.5, z: L.lamp.z, s: 1.15, glow: 2.4 },
    { x: L.gardenLantern.x, y: 1.0, z: L.gardenLantern.z, s: 0.9, glow: 2.0 },
    { x: L.dockLantern.x, y: L.dock.y + 1.25, z: L.dockLantern.z, s: 0.7, glow: 1.6 },
  ];
  const lampLights = [];
  const glowSprites = [];
  const glowMatBase = new THREE.SpriteMaterial({ map: glowTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, toneMapped: false });
  for (const sp of lampSpots) {
    const m = new THREE.Mesh(lanternGeo, lampMat);
    m.position.set(sp.x, sp.y, sp.z);
    m.scale.setScalar(sp.s);
    m.castShadow = true;
    scene.add(m);
    const cy = sp.y + 0.3 * sp.s;
    const pl = new THREE.PointLight(0xffb560, 0, 11, 1.6);
    pl.position.set(sp.x, cy, sp.z + 0.4);
    scene.add(pl);
    lampLights.push(pl);
    const gs = new THREE.Sprite(glowMatBase.clone());
    gs.position.set(sp.x, cy, sp.z);
    gs.scale.setScalar(sp.glow);
    scene.add(gs);
    glowSprites.push(gs);
  }
  // window glow sprites, a warm lamp inside the room, and spill onto the porch
  for (const g of W.glassPanes) {
    const gs = new THREE.Sprite(glowMatBase.clone());
    gs.position.set(g.x + (g.axis === 'x' ? 0.35 : 0), g.y, g.z + (g.axis === 'z' ? 0.35 : 0));
    gs.scale.setScalar(g.diamond ? 1.6 : 2.4);
    gs.userData.window = true;
    gs.userData.seat = Math.abs(g.x - L.windowSeat.x) < 0.1 && g.axis === 'z';
    scene.add(gs);
    glowSprites.push(gs);
  }
  const roomLight = new THREE.PointLight(0xffb15c, 0, 9, 1.2);
  roomLight.position.set(-8.75, 2.9, -8.2);
  scene.add(roomLight);
  const windowLight = new THREE.PointLight(0xffb866, 0, 11, 1.4);
  windowLight.position.set(L.door.x, 2.2, L.house.z1 + 1.6);
  scene.add(windowLight);

  // front door (hinged, opens inwards when a pet comes or goes)
  const doorPivot = new THREE.Group();
  doorPivot.position.set(L.door.x - L.door.w / 2, L.house.floor, L.house.z1 - 0.25);
  const doorLeaf = new THREE.Mesh(doorModel(), worldMat);
  // (the model spans x ∈ [0, w] from its hinge)
  doorLeaf.castShadow = true;
  doorPivot.add(doorLeaf);
  scene.add(doorPivot);
  const door = { open: 0, target: 0, holders: new Set(), closeAt: 0 };

  // mailbox flag (up = there's mail)
  const flag = new THREE.Mesh(flagModel(), worldMat);
  flag.position.set(L.mailbox.x + 0.1, 1.35, L.mailbox.z + 0.36);
  flag.castShadow = true;
  scene.add(flag);
  const mail = { up: true, angle: 0, nextAt: 0 };

  // laundry (sways in the wind as one piece)
  const laundryGeo = laundryModel();
  laundryGeo.translate(0, -L.laundry.y, 0);
  const laundry = new THREE.Mesh(laundryGeo, worldMat);
  laundry.position.set(0, L.laundry.y, L.laundry.z);
  laundry.castShadow = true;
  scene.add(laundry);

  // butterflies: instanced wing pairs flitting between the flower beds (day only)
  const wingGeo = wingModel();
  wingGeo.translate(0, 0, -0.25);
  const BF = 5;
  const wings = new THREE.InstancedMesh(wingGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide, emissive: 0xffffff, emissiveIntensity: 0.12 }), BF * 2);
  wings.castShadow = false;
  const bfCols = [0xfff1a8, 0xf7c0d8, 0xd4e8ff, 0xffd8a8, 0xe2d4ff];
  for (let i = 0; i < BF; i++) for (const s of [0, 1]) wings.setColorAt(i * 2 + s, new THREE.Color(bfCols[i]));
  scene.add(wings);
  const bfHomes = [[L.bed.x, L.bed.z], [-9.0, -2.4], [L.pond.x - 3.5, L.pond.z - 2.8], [L.veg.x1 + 1.2, 3.2], [L.shed.x0 + 1.8, L.shed.z1 + 1.4]];
  const butterflies = bfHomes.map(([x, z], i) => ({ home: [x, z], pos: new THREE.Vector3(x, 1.2, z), p: Math.random() * 100, h: i, vis: 0 }));
  const bfActive = [];

  // chimney smoke
  const smokeGeo = new THREE.BoxGeometry(0.42, 0.42, 0.42);
  const smoke = [];
  for (let i = 0; i < 8; i++) {
    const m = new THREE.Mesh(smokeGeo, new THREE.MeshStandardMaterial({ color: 0xf2f0f4, roughness: 1, transparent: true, opacity: 0, depthWrite: false }));
    m.userData = { t: i / 8 };
    scene.add(m);
    smoke.push(m);
  }

  // tree swing: idles in the breeze, settles when a pet wants on, swings higher with a rider
  const swing = new THREE.Group();
  const swingLen = L.swing.top - L.swing.seat;
  swing.position.set(L.swing.x, L.swing.top, L.swing.z);
  {
    const ropeMat = new THREE.MeshStandardMaterial({ color: 0xd9c4a0, roughness: 1 });
    const seatMat = new THREE.MeshStandardMaterial({ color: 0xc9614f, roughness: 0.8 });
    for (const dx of [-(L.swing.w / 2 - 0.12), L.swing.w / 2 - 0.12]) {
      const r = new THREE.Mesh(new THREE.BoxGeometry(0.06, swingLen, 0.06), ropeMat);
      r.position.set(dx, -swingLen / 2, 0);
      r.castShadow = true;
      swing.add(r);
    }
    const seat = new THREE.Mesh(new THREE.BoxGeometry(L.swing.w, 0.14, 0.62), seatMat);
    seat.position.y = -swingLen;
    seat.castShadow = true;
    swing.add(seat);
  }
  scene.add(swing);
  const swingState = { amp: 0.14, ampT: 0.14, phase: 0, hold: false, ride: false, angle: 0 };

  // ── lights ────────────────────────────────────────────────────────────────
  const hemi = new THREE.HemisphereLight(0xcfe6ff, 0x8a9a62, 1.2);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xfff3dc, 3);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  const sc2 = key.shadow.camera;
  sc2.left = -25; sc2.right = 25; sc2.top = 25; sc2.bottom = -25; sc2.near = 1; sc2.far = 130;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.035;
  key.target.position.set(0, -1, 0);
  scene.add(key, key.target);
  const rim = new THREE.DirectionalLight(0xbfd4ff, 0.35); // soft fill from the camera side so fronts never go muddy
  scene.add(rim);

  // ── sky, weather, fx, pets ────────────────────────────────────────────────
  const sky = createSky(scene);
  const wx = createWeather(scene, { pond: P });
  const fx = createFx(scene);
  const flies = createFireflies(scene, [[P.x, P.z], [P.x - 3, P.z + 1], [L.bed.x, L.bed.z], [L.veg.x1, 3.2], [L.tree.x - 2, L.tree.z + 2], [-8.75, -2.5], [1.5, -5], [L.bridge.x, 3.25], [-4, 9.5]]);
  const nav = createNav();
  const v3 = new THREE.Vector3();
  const props = {
    letterGeo: letterModel(),
    ripple: (x, z, s) => wx.ripple(x, z, s),
    door: {
      open(id) { door.holders.add(id); door.target = 1; },
      close(id, delay = 0) { door.holders.delete(id); door.closeAt = clock.t + delay; },
      openness: () => door.open,
    },
    swing: {
      seat(out) {
        // seat top in world space (rotation about x)
        const a = swingState.angle;
        return out.set(L.swing.x, L.swing.top - Math.cos(a) * swingLen + 0.07, L.swing.z + Math.sin(a) * swingLen);
      },
      angle: () => swingState.angle,
      hold(on) { swingState.hold = !!on; },
      ride(on) { swingState.ride = !!on; if (on) swingState.hold = false; },
      still: () => Math.abs(swingState.angle) < 0.02 && swingState.amp < 0.03,
    },
    mail: {
      up: () => mail.up,
      take() { mail.up = false; mail.nextAt = clock.t + 240 + Math.random() * 360; },
    },
    butterflies: () => bfActive,
  };
  const pets = createPets(scene, {
    care: opts.care,
    fx,
    getCamera: () => camera,
    reduced,
    nav,
    props,
  });

  // selection ring
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.92, 1.04, 64), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6, depthWrite: false }));
  ring.rotation.x = -Math.PI / 2;
  ring.renderOrder = 3;
  ring.visible = false;
  scene.add(ring);
  let selected = opts.selected || 'clawd';
  let ringPulse = 0;

  // ── camera rig ────────────────────────────────────────────────────────────
  const cam = { az: AZ0, el: EL0, zoom: 1, tAz: AZ0, tEl: EL0, tZoom: 1, lastInput: -1e9, dist: 60 };
  let W0 = 1, H0 = 1;
  function fitDistance() {
    const vf = (camera.fov * Math.PI) / 360;
    const hf = Math.atan(Math.tan(vf) * camera.aspect);
    return Math.max(24.5 / Math.tan(hf), 17.2 / Math.tan(vf));
  }
  function placeCamera(t) {
    const drift = reduced() ? 0 : smoothstep(6, 12, t - cam.lastInput) * Math.sin(t * 0.045) * 0.1;
    const az = cam.az + drift;
    const d = cam.dist * cam.zoom;
    camera.position.set(TARGET.x + Math.sin(az) * Math.cos(cam.el) * d, TARGET.y + Math.sin(cam.el) * d, TARGET.z + Math.cos(az) * Math.cos(cam.el) * d);
    camera.lookAt(TARGET);
  }

  function resize() {
    const r = container.getBoundingClientRect();
    W0 = Math.max(1, Math.round(r.width));
    H0 = Math.max(1, Math.round(r.height));
    renderer.setSize(W0, H0, false);
    camera.aspect = W0 / H0;
    camera.updateProjectionMatrix();
    cam.dist = fitDistance();
    wake();
  }

  // ── input: orbit / zoom / pick ────────────────────────────────────────────
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let drag = null;
  function onDown(e) {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, az: cam.tAz, el: cam.tEl, moved: false, id: e.pointerId };
    canvas.setPointerCapture?.(e.pointerId);
  }
  function onMove(e) {
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (drag.moved) {
        cam.tAz = Math.max(AZ0 - 0.75, Math.min(AZ0 + 0.75, drag.az - dx * 0.0055));
        cam.tEl = Math.max(0.26, Math.min(1.05, drag.el + dy * 0.0045));
        cam.lastInput = clock.t;
        canvas.style.cursor = 'grabbing';
        wake();
      }
      return;
    }
    hoverAt(e.clientX, e.clientY);
  }
  function onUp(e) {
    if (!drag) return;
    const wasClick = !drag.moved;
    canvas.releasePointerCapture?.(drag.id);
    drag = null;
    canvas.style.cursor = '';
    if (wasClick) pickAt(e.clientX, e.clientY);
  }
  function onWheel(e) {
    e.preventDefault();
    cam.tZoom = Math.max(0.55, Math.min(1.35, cam.tZoom * Math.exp(e.deltaY * 0.0012)));
    cam.lastInput = clock.t;
    wake();
  }
  function onDbl() {
    cam.tAz = AZ0; cam.tEl = EL0; cam.tZoom = 1;
    wake();
  }
  function petUnder(cx, cy) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(pets.meshes(), false)[0];
    if (hit) return hit.object.userData.petId;
    // forgiving: nearest pet centre within ~44px
    let best = null, bd = 44;
    for (const p of pets.pets) {
      const s = project(p.head().setY(0.9));
      const d = Math.hypot(s.x - (cx - r.left), s.y - (cy - r.top));
      if (d < bd) { bd = d; best = p.id; }
    }
    return best;
  }
  let hoverT = 0;
  function hoverAt(cx, cy) {
    const now = performance.now();
    if (now - hoverT < 80) return;
    hoverT = now;
    canvas.style.cursor = petUnder(cx, cy) ? 'pointer' : '';
  }
  function pickAt(cx, cy) {
    const id = petUnder(cx, cy);
    if (id) {
      select(id);
      pets.react(id, 'click');
      opts.onSelect?.(id);
      return;
    }
    const r = canvas.getBoundingClientRect();
    ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hp = ray.intersectObject(pond, false)[0];
    if (hp) { wx.ripple(hp.point.x, hp.point.z, 0.9); return; }
    const ht = ray.intersectObject(foliage, false)[0];
    if (ht) { treeShake = 1; for (let i = 0; i < 4; i++) fx.spawn('sparkle', ht.point.clone().add(new THREE.Vector3((Math.random() - 0.5) * 2, 0, 0)), { size: 0.45, vy: -0.8, life: 1.2 }); }
  }
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('dblclick', onDbl);

  function select(id) {
    selected = id;
    ringPulse = 1;
  }

  // ── projection helper for the HUD ─────────────────────────────────────────
  const pv = new THREE.Vector3();
  const resV = new THREE.Vector2();
  function project(v) {
    pv.copy(v).project(camera);
    return { x: (pv.x * 0.5 + 0.5) * W0, y: (-pv.y * 0.5 + 0.5) * H0, vis: pv.z < 1 };
  }

  // ── frame ─────────────────────────────────────────────────────────────────
  const clock = { t: 0, last: performance.now() };
  let raf = 0, slowTimer = 0;
  let debug = null;
  let lastSolarAt = -1, S0 = null, Lc = null;
  let treeShake = 0;
  let perf = { n: 0, sum: 0, done: false };
  const frameCbs = new Set();
  let hour = 12;

  function updateEnvironment(force) {
    const ms = getNow();
    if (!force && S0 && Math.abs(ms - lastSolarAt) < 20_000) return;
    lastSolarAt = ms;
    S0 = solar(ms);
    Lc = lighting(S0, weather, theme);
    const tpe = new Date(ms + 8 * 3600_000); // Asia/Taipei (no DST)
    hour = tpe.getUTCHours() + tpe.getUTCMinutes() / 60;
    container.dataset.phase = Lc.phase;
  }

  function applyLighting(t) {
    const L2 = Lc;
    L2.cloudCover = wx.cover;
    sky.update(S0, L2, camera, t, renderer.getPixelRatio(), renderer.getDrawingBufferSize(resV));
    lerpC(scene.fog.color, L2.hor);
    const d = cam.dist * cam.zoom;
    scene.fog.near = d * 1.05;
    scene.fog.far = d * 3.4;
    renderer.toneMappingExposure = L2.exp;
    lerpC(hemi.color, L2.hemiS);
    lerpC(hemi.groundColor, L2.hemiG);
    hemi.intensity = L2.hemiI * (1 - wx.cover * 0.12);
    lerpC(key.color, L2.sun);
    key.intensity = L2.sunI * (1 - wx.cover * 0.45);
    key.position.copy(key.target.position).addScaledVector(L2.keyDir, 50);
    rim.position.copy(camera.position);
    rim.intensity = 0.18 + L2.night * 0.22;
    // night glow
    const n = L2.night;
    const glow = Math.max(n, L2.twilight * 0.55);
    // a pet sitting at the window should read through the glass, not glare
    const winPet = pets.pets.some((p) => p.loc === 'window' && p.alpha > 0.2);
    glassMat.emissiveIntensity = glow * (winPet ? 0.15 : 0.55);
    glassMat.opacity = winPet ? 0.12 : 0.22 + glow * 0.12;
    atticMat.emissiveIntensity = glow * 2.2;
    lampGlow.value = 0.05 + glow * 2.6;
    for (const l of lampLights) l.intensity = glow * 8;
    roomLight.intensity = 1.2 + glow * 11;
    windowLight.intensity = glow * 5;
    for (const s of glowSprites) s.material.opacity = glow * (s.userData.window ? (winPet && s.userData.seat ? 0.08 : 0.45) : 0.85);
    // water picks up some sky
    const wc = waterMat.color;
    wc.setRGB(0.4, 0.73, 0.89, THREE.SRGBColorSpace);
    const skyMid = new THREE.Color().setRGB(L2.mid[0] / 255, L2.mid[1] / 255, L2.mid[2] / 255, THREE.SRGBColorSpace);
    wc.lerp(skyMid, 0.4);
    snowCaps.visible = weather === 'snow';
    foliageSnow.visible = snowCaps.visible;
  }

  let frameAt = 0;
  function frame() {
    raf = 0;
    if (destroyed || !active) return;
    const now = performance.now();
    frameAt = now;
    let dt = Math.min(0.05, (now - clock.last) / 1000) * (debug?.dtScale || 1);
    clock.last = now;
    clock.t += dt;
    const t = clock.t;
    const R = reduced();

    updateEnvironment(false);
    // camera easing
    const k = Math.min(1, dt * 7);
    cam.az += (cam.tAz - cam.az) * k;
    cam.el += (cam.tEl - cam.el) * k;
    cam.zoom += (cam.tZoom - cam.zoom) * k;
    placeCamera(t);
    applyLighting(t);

    // world animation
    if (!R) {
      swayPlants(t, false);
      treeShake = Math.max(0, treeShake - dt * 1.2);
      foliagePivot.rotation.z = Math.sin(t * 0.9) * 0.012 * (weather === 'rain' ? 2 : 1) + Math.sin(t * 18) * 0.04 * treeShake;
      foliagePivot.rotation.x = Math.sin(t * 0.7 + 1) * 0.008;
      laundry.rotation.x = Math.sin(t * 1.4) * 0.05 * (weather === 'rain' ? 2 : weather === 'cloudy' ? 1.4 : 1) + Math.sin(t * 3.1) * 0.015;
      // pond waves
      const pa = pondGeo.attributes.position;
      for (let i = 0; i < pa.count; i++) {
        const x = pondBase[i * 3], z = pondBase[i * 3 + 2];
        pa.array[i * 3 + 1] = Math.sin(x * 2.1 + t * 1.6) * 0.022 + Math.cos(z * 2.6 - t * 1.2) * 0.018;
      }
      pa.needsUpdate = true;
      pondGeo.computeVertexNormals();
      for (const m of lilies) { m.position.y = P.y + 0.01 + Math.sin(t * 1.3 + m.userData.p) * 0.015; m.rotation.y = m.userData.p + Math.sin(t * 0.3 + m.userData.p) * 0.08; }
      fallTex.offset.y = (t * 1.6) % 1;
      // smoke
      for (const m of smoke) {
        const u = m.userData;
        u.t = (u.t + dt / 6.5) % 1;
        const s = 0.45 + u.t * 1.2;
        m.scale.setScalar(s);
        m.position.set(L.chimney.x + u.t * 1.2 + Math.sin(u.t * 6 + t) * 0.12, L.chimney.top + 0.15 + u.t * 2.6, L.chimney.z - u.t * 0.5);
        m.rotation.set(u.t * 2, u.t * 3, 0);
        m.material.opacity = Math.sin(Math.PI * Math.min(1, u.t * 1.1)) * 0.5 * (weather === 'rain' ? 0.5 : 1);
        m.material.color.setRGB(0.95 - Lc.night * 0.45, 0.94 - Lc.night * 0.42, 0.97 - Lc.night * 0.32);
      }
    }
    // flicker lanterns
    for (let i = 0; i < lampLights.length; i++) lampLights[i].intensity *= R ? 1 : 0.94 + Math.sin(t * 9 + i * 2) * 0.03 + Math.sin(t * 23 + i) * 0.03;
    wx.set(weather);
    wx.update(dt, t, Lc, W.radial);
    flies.update(t, R ? 0 : smoothstep(0.55, 0.95, Lc.night) * (weather === 'rain' || weather === 'snow' ? 0.2 : 1), renderer.getPixelRatio());
    fx.update(dt);
    updateProps(dt, t, R);
    pets.update(dt, t, { night: Lc.night, hour, weather, sun: S0.alt / 60 });

    // selection ring
    const sp = pets.byId(selected);
    if (sp) {
      ring.visible = sp.visible && !sp.loc;
      ring.position.set(sp.x, sp.root.position.y + 0.03, sp.z);
      ringPulse = Math.max(0, ringPulse - dt * 1.6);
      const s = 1 + ringPulse * 0.25 + (R ? 0 : Math.sin(t * 2.4) * 0.025);
      ring.scale.set(s, s, 1);
      ring.material.opacity = 0.42 + ringPulse * 0.4;
    }

    renderer.render(scene, camera);
    for (const cb of frameCbs) { try { cb(t); } catch {} }

    // adaptive resolution: if the first ~2s run slow, drop the pixel ratio
    if (!perf.done) {
      perf.n++; perf.sum += dt;
      if (perf.n === 120) {
        const avg = perf.sum / perf.n;
        perf.done = true;
        if (avg > 0.026 && dprCap > 1) { dprCap = Math.max(1, dprCap * 0.7); renderer.setPixelRatio(dprCap); }
      }
    }
    schedule();
  }

  // door, swing, mailbox flag, butterflies
  const bfM = new THREE.Matrix4(), bfQ = new THREE.Quaternion(), bfE = new THREE.Euler(), bfS = new THREE.Vector3(1, 1, 1), bfP = new THREE.Vector3();
  function updateProps(dt, t, R) {
    // door: eased swing inwards; closes once nobody is passing
    if (!door.holders.size && clock.t >= door.closeAt) door.target = 0;
    door.open += (door.target - door.open) * Math.min(1, dt * (door.target ? 5 : 3.5));
    doorPivot.rotation.y = door.open * 1.75;
    // swing: damped pendulum feel without physics
    const want = swingState.hold ? 0 : swingState.ride ? 0.34 : R ? 0 : 0.12 * (weather === 'rain' ? 1.6 : 1);
    swingState.amp += (want - swingState.amp) * Math.min(1, dt * (swingState.hold ? 1.6 : 0.6));
    swingState.phase += dt * 1.55;
    swingState.angle = Math.sin(swingState.phase) * swingState.amp;
    swing.rotation.x = swingState.angle;
    // mailbox flag
    if (!mail.up && clock.t > mail.nextAt && mail.nextAt > 0) mail.up = true;
    mail.angle += ((mail.up ? 0 : -Math.PI / 2) - mail.angle) * Math.min(1, dt * 6);
    flag.rotation.x = mail.angle;
    // butterflies (daytime, not in rain / snow)
    const day = Lc.night < 0.3 && (weather === 'clear' || weather === 'cloudy') && !R;
    bfActive.length = 0;
    for (let i = 0; i < BF; i++) {
      const b = butterflies[i];
      b.vis += ((day ? 1 : 0) - b.vis) * Math.min(1, dt * 0.8);
      const tt = t * 0.32 + b.p;
      const wx2 = b.home[0] + Math.sin(tt * 1.3) * 2.2 + Math.sin(tt * 3.1) * 0.5;
      const wz2 = b.home[1] + Math.cos(tt * 0.9) * 1.8 + Math.sin(tt * 2.3) * 0.4;
      const wy = 1.7 + Math.sin(tt * 4.1) * 0.35 + Math.sin(tt * 1.7) * 0.3;
      const prev = bfP.copy(b.pos);
      b.pos.set(wx2, wy, wz2);
      const heading = Math.atan2(b.pos.x - prev.x, b.pos.z - prev.z);
      const flap = Math.sin(t * 22 + i) * 0.9 + 0.35;
      const s = b.vis * 0.8;
      for (const side of [0, 1]) {
        // the second wing is the first one mirrored across the body axis
        bfS.set(Math.max(0.0001, s) * (side ? -1 : 1), Math.max(0.0001, s), Math.max(0.0001, s));
        bfE.set(0, heading + Math.PI, side ? -flap : flap, 'YXZ');
        bfQ.setFromEuler(bfE);
        bfM.compose(b.pos, bfQ, bfS);
        wings.setMatrixAt(i * 2 + side, bfM);
      }
      if (b.vis > 0.5) bfActive.push(b.pos);
    }
    wings.instanceMatrix.needsUpdate = true;
    wings.visible = butterflies.some((b) => b.vis > 0.01);
  }

  function schedule() {
    if (raf || slowTimer || destroyed || !active || document.hidden || blurred) return;
    if (reduced()) slowTimer = setTimeout(() => { slowTimer = 0; clock.last = performance.now() - 250; raf = requestAnimationFrame(frame); }, 250);
    // ambient life (sway, water, pets) reads the same at 30 fps; steering the
    // camera (and its easing) gets every frame
    else if (clock.t - cam.lastInput > 2) slowTimer = setTimeout(() => { slowTimer = 0; raf = requestAnimationFrame(frame); }, Math.max(1, 29 - (performance.now() - frameAt)));
    else raf = requestAnimationFrame(frame);
  }
  function wake() {
    if (!ready) return;
    if (!raf && !slowTimer) schedule();
  }
  function sleep() {
    if (raf) cancelAnimationFrame(raf);
    if (slowTimer) clearTimeout(slowTimer);
    raf = 0; slowTimer = 0;
  }
  const onVis = () => { if (document.hidden) sleep(); else { clock.last = performance.now(); wake(); } };
  document.addEventListener('visibilitychange', onVis);
  const onBlur = () => { blurred = true; sleep(); };
  const onFocus = () => { if (!blurred) return; blurred = false; clock.last = performance.now(); wake(); };
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  const onMq = () => wake();
  mq.addEventListener?.('change', onMq);

  // ?gdebug: a handle for visual checks (camera target, plans, time scale)
  if (location.search.includes('gdebug')) debug = globalThis.__gardenDebug = { cam, pets, scene, camera, wake, renderer, nav, props, target: TARGET, dtScale: 1 };
  const ro = new ResizeObserver(() => resize());
  ro.observe(container);
  updateEnvironment(true);
  resize();
  // Compile the shaders before the first frame (in parallel where the GPU
  // driver allows), so that frame doesn't stall the window; the canvas fades
  // in once it is drawn.
  const begin = () => { if (ready || destroyed) return; ready = true; wake(); requestAnimationFrame(() => canvas.classList.add('is-ready')); };
  Promise.resolve().then(() => renderer.compileAsync(scene, camera)).then(begin, begin);

  return {
    resize,
    setTheme(next) { theme = next === 'light' ? 'light' : 'dark'; updateEnvironment(true); wake(); },
    setReducedMotion(flag) { reducedOpt = !!flag; wake(); },
    setWeather(w) { weather = ['cloudy', 'rain', 'snow'].includes(w) ? w : 'clear'; updateEnvironment(true); wake(); },
    setActive(on) {
      active = !!on;
      if (active) { clock.last = performance.now(); resize(); wake(); } else sleep();
    },
    select(id) { select(id); wake(); },
    getSelected: () => selected,
    react(id, action) { pets.react(id, action); wake(); },
    doing: (id) => pets.byId(id)?.doing || null,
    petScreen(id) {
      const p = pets.byId(id);
      if (!p) return null;
      const s = project(p.head().add(new THREE.Vector3(0, 0.36, 0)));
      return { ...s, vis: s.vis && p.visible, sleeping: p.doing === 'sleep' };
    },
    onFrame(cb) { frameCbs.add(cb); return () => frameCbs.delete(cb); },
    groundY: () => H0,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      sleep();
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      mq.removeEventListener?.('change', onMq);
      sky.dispose();
      scene.traverse((o) => { o.geometry?.dispose?.(); if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => { m.map?.dispose?.(); m.dispose?.(); }); });
      renderer.dispose();
      canvas.remove();
      container.classList.remove('gd-host');
      delete container.dataset.phase;
    },
  };
}

function fallbackHandle(container) {
  container.dataset.phase = 'day';
  const noop = () => {};
  return { resize: noop, setTheme: noop, setReducedMotion: noop, setWeather: noop, setActive: noop, select: noop, getSelected: () => 'clawd', react: noop, doing: () => null, petScreen: () => null, onFrame: () => noop, groundY: () => 0, destroy: noop };
}
