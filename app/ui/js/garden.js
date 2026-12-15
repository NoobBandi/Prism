// 家園 (Garden) view: a floating voxel island home (garden/scene3d.js) where
// the two pets live as 3D voxel creatures, with the real Taipei sky and a
// gentle automatic weather, floating name tags and a compact care dock. Time
// and weather are read-only: the garden always shows "now".
// While this view is open the DOM pixel rig (mascot.js) steps aside — the
// pets are "at home" in the scene.

import { state, on } from './state.js';
import { html, setHtml, $ } from './util.js';
import { t, onLang } from './i18n.js';
import { mountGardenScene } from './garden/scene3d.js';
import { loadWorld } from './garden/world-data.js';
import { createPetCare } from './garden/pets.js';
import { mountHud, gdIcon } from './garden/hud.js';
import { autoWeather } from './garden/weather.js';
import { setPresence } from './mascot.js';

const PRESENCES = ['garden', 'composer', 'roam'];
const WEATHER_ICON = { clear: 'sun', cloudy: 'cloud', rain: 'rain', snow: 'snow' };

let root, scene, care, hud;
let weather = autoWeather(Date.now());
let careTimer = 0;
const lastDoing = new Map();

const isReduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off' || !!state.prefs.powerSaver;
const theme = () => (document.getElementById('stage')?.dataset.theme === 'light' ? 'light' : 'dark');

export function initGarden(el) {
  root = el;
  setHtml(
    root,
    html`<div class="gd-wrap">
      <div class="gd-scene" id="gd-scene"></div>
      <header class="gd-top">
        <div class="gd-clock" id="gd-clock" role="status" aria-live="off"></div>
        <div class="gd-controls">
          <div class="gd-seg" role="group" aria-label="${t('garden.presence')}" id="gd-presence">
            ${PRESENCES.map((p) => html`<button type="button" data-gd="presence" data-v="${p}" data-on="${state.prefs.petPresence === p}" title="${t('garden.presenceDesc')}">${t(`garden.presence.${p}`)}</button>`)}
          </div>
        </div>
      </header>
    </div>`,
  );
  care = createPetCare({ getNow: () => Date.now() });
  root.addEventListener('click', onClick);

  on('view', onView);
  on('config', syncEnv);
  on('power', syncEnv);
  on('motion', syncEnv);
  onLang(() => { renderControls(); updateClock(); hud?.refresh(); });
  onView(state.view);
  updateClock();
}

// The 3D scene is created the first time the view opens, so app start-up
// never pays for it; the island itself is built in a worker (loadWorld).
function ensureScene(world) {
  if (scene) return;
  const wrap = $('.gd-wrap', root);
  scene = mountGardenScene($('#gd-scene', root), {
    world,
    getNow: () => Date.now(),
    reducedMotion: isReduced(),
    theme: theme(),
    care,
    selected: care.state.pets[0]?.id,
    onSelect: () => hud?.refresh(),
  });
  scene.setWeather(weather);
  hud = mountHud(wrap, {
    care,
    onAction: (id, action) => { scene.react(id, action); setTimeout(() => hud.refresh(), 60); },
    onSelect: (id) => { scene.select(id); hud.refresh(); },
    getSelected: () => scene.getSelected(),
    getDoing: (id) => scene.doing(id),
  });
  scene.onFrame(() => {
    let changed = false;
    const pos = [];
    for (const pet of care.state.pets) {
      const s = scene.petScreen(pet.id);
      if (s) pos.push({ id: pet.id, ...s });
      const d = scene.doing(pet.id);
      if (lastDoing.get(pet.id) !== d) { lastDoing.set(pet.id, d); changed = true; }
    }
    // keep the two name tags from overlapping when the pets cuddle up
    if (pos.length === 2) {
      const [a, b] = pos;
      const dx = b.x - a.x, dy = b.y - a.y, minX = 104;
      if (Math.abs(dy) < 28 && Math.abs(dx) < minX) {
        const push = (minX - Math.abs(dx)) / 2, sgn = dx >= 0 ? 1 : -1;
        a.x -= push * sgn; b.x += push * sgn;
      }
    }
    for (const p of pos) hud.place(p.id, p.x, p.y, p.vis, p.sleeping);
    if (changed) hud.refresh();
  });
}

// Care decay, weather and the clock are computed from elapsed time, so the
// 5 s ticker only runs while the garden is on screen (care.tick() on entry
// settles whatever passed in between).
function setCareTimer(on) {
  if (on && !careTimer) {
    careTimer = setInterval(() => {
      if (document.hidden) return;
      care.tick();
      hud?.refresh();
      syncWeather();
      updateClock();
    }, 5000);
  } else if (!on && careTimer) {
    clearInterval(careTimer);
    careTimer = 0;
  }
}

// Leaving the garden pauses the scene at once; after ten minutes away the 3D
// scene is released altogether (GPU memory, WebGL context), and built
// again (island in a worker) the next time the garden opens.
const RELEASE_AFTER_MS = 10 * 60_000;
let releaseTimer = 0;
function releaseScene() {
  releaseTimer = 0;
  if (!scene || state.view === 'garden') return;
  try { hud?.destroy(); } catch {}
  try { scene.destroy(); } catch {}
  hud = null;
  scene = null;
  lastDoing.clear();
  const el = $('#gd-scene', root);
  if (el) el.replaceChildren();
}

function onView(v) {
  const active = v === 'garden';
  clearTimeout(releaseTimer);
  releaseTimer = 0;
  if (!active && scene) releaseTimer = setTimeout(releaseScene, RELEASE_AFTER_MS);
  if (active && !scene) {
    // First open: the island is built in a worker while the view switch
    // plays; the scene fades in when it arrives.
    setCareTimer(true);
    updateClock();
    loadWorld().then((world) => { if (state.view === 'garden' && !scene) { ensureScene(world); onView('garden'); } });
    return;
  }
  scene?.setActive(active);
  setCareTimer(active);
  if (active) {
    syncEnv();
    syncWeather();
    care.tick();
    hud.refresh();
    updateClock();
  }
}

function syncEnv() {
  scene?.setTheme(theme());
  scene?.setReducedMotion(isReduced());
}

function onClick(e) {
  const a = e.target.closest('[data-gd]');
  if (a?.dataset.gd === 'presence') {
    setPresence(a.dataset.v);
    renderControls();
  }
}

// Weather follows the clock (a calm, deterministic forecast per 3-hour block),
// so it is never something to fiddle with.
function syncWeather() {
  const w = autoWeather(Date.now());
  if (w === weather) return;
  weather = w;
  scene?.setWeather(weather);
  updateClock();
}

function renderControls() {
  root.querySelectorAll('[data-gd="presence"]').forEach((b) => {
    b.dataset.on = String(state.prefs.petPresence === b.dataset.v);
    b.textContent = t(`garden.presence.${b.dataset.v}`);
  });
}

function updateClock() {
  const d = new Date();
  const phase = root.querySelector('.gd-scene')?.dataset.phase || 'day';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const clock = $('#gd-clock', root);
  if (!clock) return;
  setHtml(clock, html`<span class="gd-phase-ico" data-phase="${phase}">${gdIcon(phase === 'night' ? 'moon' : 'sun', 14)}</span><span class="gd-phase">${t(`garden.phase.${phase}`)}</span><span class="gd-hm">${hh}:${mm}</span><span class="gd-sep" aria-hidden="true"></span><span class="gd-wx" title="${t('garden.weather')}"><span class="gd-wx-ico">${gdIcon(WEATHER_ICON[weather], 14)}</span><span class="gd-wx-label">${t(`garden.weather.${weather}`)}</span></span>`);
}

export function refreshGarden() {
  if (!root) return;
  scene?.resize();
  hud?.refresh();
  updateClock();
}
