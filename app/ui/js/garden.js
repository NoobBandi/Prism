// 家園 (Garden) view: a real-time back-garden scene (garden/scene.js) with the
// two pixel pets living on the ground, a care HUD + behavior loop (garden/pets.js),
// and controls for pet presence, weather and a 24h time-travel preview.

import { state, on } from './state.js';
import { html, setHtml, $ } from './util.js';
import { icon } from './icons.js';
import { t, onLang } from './i18n.js';
import { mountGardenScene } from './garden/scene.js';
import { createPetCare, mountPetHud, createBehaviorLoop } from './garden/pets.js';
import { registerGardenHost, getRig, setPresence } from './mascot.js';

const WEATHERS = ['clear', 'cloudy', 'rain', 'snow'];
const PRESENCES = ['garden', 'composer', 'roam'];

let root, scene, care, hud, loop, petStage, ro;
let timeOverride = null;
let weather = 'clear';
let careTimer = 0;

// Always forwards to whichever rig instance is currently mounted.
const rigProxy = () => ({
  notify: (e, p) => getRig()?.notify?.(e, p),
  setState: (o) => getRig()?.setState?.(o),
  getLayoutSnapshot: () => getRig()?.getLayoutSnapshot?.() || { actors: [] },
  park: (b) => getRig()?.park?.(b),
  resume: () => getRig()?.resume?.(),
  setHabitatPreview: (m) => getRig()?.setHabitatPreview?.(m),
});

const isReduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';
const theme = () => (document.getElementById('stage')?.dataset.theme === 'light' ? 'light' : 'dark');
const now = () => (timeOverride != null ? timeOverride : Date.now());

export function initGarden(el) {
  root = el;
  setHtml(
    root,
    html`<div class="gd-wrap">
      <div class="gd-scene" id="gd-scene"></div>
      <div class="ag-v2-mascot-stage gd-pet-stage" id="gd-pet-stage" hidden></div>
      <header class="gd-top">
        <div class="gd-clock" id="gd-clock"></div>
        <div class="gd-controls">
          <div class="gd-seg" role="group" aria-label="${t('garden.presence')}" id="gd-presence">
            ${PRESENCES.map((p) => html`<button type="button" data-gd="presence" data-v="${p}" data-on="${state.prefs.petPresence === p}" title="${t('garden.presenceDesc')}">${t(`garden.presence.${p}`)}</button>`)}
          </div>
          <div class="gd-weather" id="gd-weather">
            <button type="button" class="gd-chip" data-gd="weather-menu">${icon('globe', 13)}<span>${t(`garden.weather.${weather}`)}</span>${icon('chevron-down', 11)}</button>
          </div>
        </div>
      </header>
      <div class="gd-timebar">
        <button type="button" class="gd-chip gd-now" data-gd="now">${icon('refresh', 12)}<span>${t('garden.now')}</span></button>
        <input type="range" class="gd-slider" id="gd-slider" min="0" max="1439" step="1" aria-label="${t('garden.time')}" />
        <span class="gd-time-label" id="gd-time-label"></span>
      </div>
      <div class="gd-hud" id="gd-hud"></div>
    </div>`,
  );

  scene = mountGardenScene($('#gd-scene', root), {
    getNow: now,
    reducedMotion: isReduced(),
    theme: theme(),
    onSceneryClick: (kind) => { if (kind === 'flower' || kind === 'pond') getRig()?.notify?.('pet', {}); },
  });
  petStage = $('#gd-pet-stage', root);
  registerGardenHost(petStage);

  care = createPetCare({ getNow: () => Date.now() });
  hud = mountPetHud($('#gd-hud', root), { care, rig: rigProxy(), getNow: () => Date.now(), t });
  loop = createBehaviorLoop({ care, rig: rigProxy(), getNow: () => Date.now(), reducedMotion: isReduced() });

  placePets();
  ro = new ResizeObserver(() => { scene.resize(); placePets(); });
  ro.observe(root);

  root.addEventListener('click', onClick);
  const slider = $('#gd-slider', root);
  slider.addEventListener('input', () => {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    timeOverride = start.getTime() + (+slider.value) * 60000;
    scene.setTimeOverride(timeOverride);
    updateClock();
  });

  careTimer = setInterval(() => { care.tick(); hud.refresh(); updateClock(); }, 5000);
  on('view', onView);
  on('config', syncEnv);
  onLang(() => { renderControls(); updateClock(); });
  onView(state.view);
  updateClock();
}

function placePets() {
  if (!petStage || !scene) return;
  const h = root.clientHeight || 0;
  const gy = scene.groundY();
  petStage.style.bottom = `${Math.max(0, h - gy)}px`;
}

function onView(v) {
  const active = v === 'garden';
  if (active) {
    scene.resize();
    placePets();
    syncEnv();
    loop.start();
    updateClock();
  } else {
    loop.stop();
  }
}

function syncEnv() {
  scene.setTheme(theme());
  scene.setReducedMotion(isReduced());
}

function onClick(e) {
  const a = e.target.closest('[data-gd]');
  if (!a) { closeWeather(); return; }
  switch (a.dataset.gd) {
    case 'presence':
      setPresence(a.dataset.v);
      renderControls();
      break;
    case 'now':
      timeOverride = null;
      scene.setTimeOverride(null);
      $('#gd-slider', root).value = String(new Date().getHours() * 60 + new Date().getMinutes());
      updateClock();
      break;
    case 'weather-menu':
      toggleWeather(a);
      break;
    case 'pick-weather':
      weather = a.dataset.v;
      scene.setWeather(weather);
      closeWeather();
      renderControls();
      break;
    default:
  }
}

let wmenu = null;
function closeWeather() { wmenu?.remove(); wmenu = null; }
function toggleWeather(anchor) {
  if (wmenu) return closeWeather();
  wmenu = document.createElement('div');
  wmenu.className = 'gd-menu';
  setHtml(wmenu, html`${WEATHERS.map((w) => html`<button type="button" data-gd="pick-weather" data-v="${w}" data-on="${w === weather}">${t(`garden.weather.${w}`)}${w === weather ? icon('check', 12) : ''}</button>`)}`);
  anchor.parentElement.appendChild(wmenu);
}

function renderControls() {
  root.querySelectorAll('[data-gd="presence"]').forEach((b) => (b.dataset.on = String(state.prefs.petPresence === b.dataset.v)));
  const wl = $('#gd-weather .gd-chip span', root);
  if (wl) wl.textContent = t(`garden.weather.${weather}`);
}

function updateClock() {
  const d = new Date(now());
  const phase = root.querySelector('.gd-scene')?.dataset.phase || 'day';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const clock = $('#gd-clock', root);
  if (clock) clock.innerHTML = `<span class="gd-phase">${t(`garden.phase.${phase}`)}</span><span class="gd-hm">${hh}:${mm}</span>${timeOverride != null ? '<span class="gd-preview">PREVIEW</span>' : ''}`;
  const lbl = $('#gd-time-label', root);
  if (lbl) lbl.textContent = `${hh}:${mm}`;
  if (timeOverride == null) {
    const s = $('#gd-slider', root);
    if (s && document.activeElement !== s) s.value = String(d.getHours() * 60 + d.getMinutes());
  }
}

export function refreshGarden() {
  if (!root) return;
  scene?.resize();
  placePets();
  hud?.refresh();
  updateClock();
}
