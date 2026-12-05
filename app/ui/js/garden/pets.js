// Garden pets (GPL-3.0-only): the care model for the two pets (hunger /
// energy / happiness kept in localStorage, decaying over real time). The 3D
// voxel pets and their behaviours live in garden/actors.js; the HUD in
// garden/hud.js.
//
// Stat model: hunger is SATIETY (100 = full, 0 = starving) so all three bars
// read "higher is better". Decay is hours-scale and elapsed decay is capped at
// 12h so coming back after a trip is never punishing.

import { lsGet, lsSet } from '../util.js';

const VERSION = 2; // v2: per-pet personalities (v1 saves keep their names)
const HOUR_MS = 3_600_000;
const DECAY_CAP_MS = 12 * HOUR_MS;
const AUTOSAVE_EVERY_MS = 60_000;

// 'clawd' is the orange terracotta one (#d97757), 'cat' the purple one
// (#947fd6). Each has its own temperament: 小橘 is bouncy and always a little
// peckish; 小紫 is a calm, sleepy cat who stays content longer.
const SEED_PETS = [
  { id: 'clawd', name: '小橘', hunger: 58, energy: 92, happiness: 84 },
  { id: 'cat', name: '小紫', hunger: 81, energy: 54, happiness: 70 },
];
// Per-pet multipliers on the hourly rates below.
const TEMPERAMENT = {
  clawd: { hunger: 1.35, energy: 0.85, happiness: 1.0 },
  cat: { hunger: 0.8, energy: 1.25, happiness: 0.75 },
};

// Per-hour rates. Night (22:00–06:00 local): pets doze, energy recovers.
const DAY_RATES = { hunger: -4, energy: -2.5, happiness: -2 };
const NIGHT_RATES = { hunger: -3, energy: +8, happiness: -1 };

const clamp100 = (v) => Math.max(0, Math.min(100, Number.isFinite(+v) ? +v : 0));
const isNightHour = (h) => h >= 22 || h < 6;

// ── care core ────────────────────────────────────────────────────────────────
export function createPetCare(opts = {}) {
  const storageKey = opts.storageKey || 'prismPetCare';
  const getNow = typeof opts.getNow === 'function' ? opts.getNow : Date.now;

  const state = { pets: [], lastTick: getNow(), version: VERSION };
  const listeners = { change: new Set(), mood: new Set() };
  const lastMood = new Map();
  let lastSaveAt = 0;
  let destroyed = false;

  function emit(event, payload) {
    for (const cb of listeners[event] || []) {
      try { cb(payload); } catch {}
    }
  }
  function moodOf(pet) {
    if (pet.hunger < 25) return 'hungry';
    if (pet.energy < 25) return 'sleepy';
    if (pet.happiness < 25) return 'sad';
    if (pet.happiness > 80 && pet.energy > 55) return 'playful';
    if (pet.happiness >= 60) return 'happy';
    return 'content';
  }
  function emitMoods() {
    for (const pet of state.pets) {
      const m = moodOf(pet);
      if (lastMood.get(pet.id) !== m) {
        const prev = lastMood.get(pet.id) || null;
        lastMood.set(pet.id, m);
        emit('mood', { id: pet.id, mood: m, prev });
      }
    }
  }
  function findPet(id) {
    return state.pets.find((p) => p.id === id) || null;
  }
  function changed(id, action) {
    emitMoods();
    emit('change', { id, action, state });
    save();
  }

  function save() {
    lastSaveAt = getNow();
    lsSet(storageKey, state);
  }
  function load() {
    const now = getNow();
    const saved = lsGet(storageKey, null);
    const ok = saved && saved.version === VERSION && Array.isArray(saved.pets);
    const old = saved && !ok && Array.isArray(saved.pets) ? saved.pets : null; // older save: keep names only
    state.pets = SEED_PETS.map((seed) => {
      const prev = ok ? saved.pets.find((p) => p && p.id === seed.id) : null;
      if (!prev) {
        const o = old && old.find((p) => p && p.id === seed.id);
        const nm = o && typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, 24) : seed.name;
        return { ...seed, name: nm };
      }
      const name = typeof prev.name === 'string' && prev.name.trim() ? prev.name.trim().slice(0, 24) : seed.name;
      return {
        id: seed.id,
        name,
        hunger: clamp100(prev.hunger ?? seed.hunger),
        energy: clamp100(prev.energy ?? seed.energy),
        happiness: clamp100(prev.happiness ?? seed.happiness),
      };
    });
    const savedTick = ok && Number.isFinite(+saved.lastTick) ? +saved.lastTick : now;
    state.lastTick = Math.min(savedTick, now); // clock moved backwards → don't decay
    state.version = VERSION;
    for (const pet of state.pets) lastMood.set(pet.id, moodOf(pet));
    return state;
  }

  function tick() {
    if (destroyed) return state;
    const now = getNow();
    const elapsed = now - state.lastTick;
    if (elapsed <= 0) { state.lastTick = Math.max(state.lastTick, now); return state; }
    const hours = Math.min(elapsed, DECAY_CAP_MS) / HOUR_MS;
    const rates = isNightHour(new Date(now).getHours()) ? NIGHT_RATES : DAY_RATES;
    for (const pet of state.pets) {
      const k = TEMPERAMENT[pet.id] || { hunger: 1, energy: 1, happiness: 1 };
      pet.hunger = clamp100(pet.hunger + rates.hunger * k.hunger * hours);
      pet.energy = clamp100(pet.energy + rates.energy * (rates.energy < 0 ? k.energy : 1 / k.energy) * hours);
      pet.happiness = clamp100(pet.happiness + rates.happiness * k.happiness * hours);
    }
    state.lastTick = now;
    emitMoods();
    emit('change', { id: null, action: 'tick', state });
    if (now - lastSaveAt >= AUTOSAVE_EVERY_MS) save();
    return state;
  }

  function apply(id, action, deltas) {
    const pet = findPet(id);
    if (!pet || destroyed) return null;
    tick(); // settle elapsed decay before the boost so it isn't lost
    for (const key of Object.keys(deltas)) pet[key] = clamp100(pet[key] + deltas[key]);
    changed(id, action);
    return pet;
  }

  load();

  return {
    state,
    tick,
    feed(id) { return apply(id, 'feed', { hunger: +26, happiness: +4 }); },
    play(id) { return apply(id, 'play', { happiness: +16, energy: -8, hunger: -3 }); },
    pet(id) { return apply(id, 'pet', { happiness: +9 }); },
    rest(id) { return apply(id, 'rest', { energy: +30, happiness: +2 }); },
    rename(id, name) {
      const pet = findPet(id);
      const clean = typeof name === 'string' ? name.trim().slice(0, 24) : '';
      if (!pet || !clean || destroyed) return null;
      pet.name = clean;
      changed(id, 'rename');
      return pet;
    },
    mood(id) {
      const pet = findPet(id);
      return pet ? moodOf(pet) : 'content';
    },
    on(event, cb) {
      if (!listeners[event] || typeof cb !== 'function') return () => {};
      listeners[event].add(cb);
      return () => listeners[event].delete(cb);
    },
    save,
    load,
    destroy() {
      if (destroyed) return;
      save();
      destroyed = true;
      listeners.change.clear();
      listeners.mood.clear();
    },
  };
}
