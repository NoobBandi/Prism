// Garden pets (GPL-3.0-only): care stats + HUD + gentle behavior scheduler for
// the two pixel mascots. The creatures themselves are rendered by the existing
// rig (vendor/prism/dual-mascot-rig.js) — this module only drives it via the
// adapter { notify, setState, getLayoutSnapshot, park, resume,
// setHabitatPreview } and opportunistically uses rig.poke / rig.feed /
// rig.triggerDemo when the full rig is passed. Everything is defensive around
// a null / partial rig.
//
// Stat model: hunger is SATIETY (100 = full, 0 = starving) so all three bars
// read "higher is better". Decay is hours-scale and elapsed decay is capped at
// 12h so coming back after a trip is never punishing.

import { lsGet, lsSet, html, setHtml } from '../util.js';
import { getLang, onLang } from '../i18n.js';

const VERSION = 1;
const HOUR_MS = 3_600_000;
const DECAY_CAP_MS = 12 * HOUR_MS;
const AUTOSAVE_EVERY_MS = 60_000;

// Actor ids in the default rig roster: 'clawd' is the orange terracotta one
// (#d97757), 'cat' the purple one (#947fd6). The HUD/loop re-map defensively
// via getLayoutSnapshot().actors if the roster differs.
const SEED_PETS = [
  { id: 'clawd', name: '小橘', hunger: 82, energy: 90, happiness: 75 },
  { id: 'cat', name: '小紫', hunger: 82, energy: 90, happiness: 75 },
];

// Per-hour rates. Night (22:00–06:00 local): pets doze, energy recovers.
const DAY_RATES = { hunger: -4, energy: -2.5, happiness: -2 };
const NIGHT_RATES = { hunger: -3, energy: +8, happiness: -1 };

const clamp100 = (v) => Math.max(0, Math.min(100, Number.isFinite(+v) ? +v : 0));
const isNightHour = (h) => h >= 22 || h < 6;

// ── rig adapter helpers (never throw on a null/partial rig) ─────────────────
function rigHas(rig, method) {
  return !!rig && typeof rig[method] === 'function';
}
function rigCall(rig, method, ...args) {
  if (!rigHas(rig, method)) return undefined;
  try { return rig[method](...args); } catch { return undefined; }
}
function rigNotify(rig, event, payload = {}) {
  rigCall(rig, 'notify', event, payload);
}
function rigSnapshot(rig) {
  const snap = rigCall(rig, 'getLayoutSnapshot');
  return snap && typeof snap === 'object' ? snap : null;
}
function rigActorIds(rig) {
  const actors = rigSnapshot(rig)?.actors;
  return Array.isArray(actors) ? actors.map((a) => a?.id).filter((id) => typeof id === 'string') : [];
}
/** Map a care pet id onto a live actor id (identity match first, then slot). */
function actorIdFor(rig, petId, index) {
  const ids = rigActorIds(rig);
  if (ids.includes(petId)) return petId;
  return ids[index] || petId;
}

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
    state.pets = SEED_PETS.map((seed) => {
      const prev = ok ? saved.pets.find((p) => p && p.id === seed.id) : null;
      if (!prev) return { ...seed };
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
      pet.hunger = clamp100(pet.hunger + rates.hunger * hours);
      pet.energy = clamp100(pet.energy + rates.energy * hours);
      pet.happiness = clamp100(pet.happiness + rates.happiness * hours);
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

// ── HUD ──────────────────────────────────────────────────────────────────────
// Local fallback dict so the panel renders even when i18n lacks 'gp.*' keys.
const HUD_DICT = {
  'zh-TW': {
    'gp.feed': '餵食', 'gp.play': '玩耍', 'gp.pet': '摸摸', 'gp.rest': '睡覺',
    'gp.hunger': '飽食', 'gp.energy': '活力', 'gp.happiness': '快樂',
    'gp.rename': '幫牠改名',
    'gp.mood.happy': '開心', 'gp.mood.content': '滿足', 'gp.mood.hungry': '肚子餓',
    'gp.mood.sleepy': '想睡', 'gp.mood.sad': '悶悶的', 'gp.mood.playful': '想玩',
  },
  en: {
    'gp.feed': 'Feed', 'gp.play': 'Play', 'gp.pet': 'Pet', 'gp.rest': 'Rest',
    'gp.hunger': 'Fullness', 'gp.energy': 'Energy', 'gp.happiness': 'Happiness',
    'gp.rename': 'Rename pet',
    'gp.mood.happy': 'Happy', 'gp.mood.content': 'Content', 'gp.mood.hungry': 'Hungry',
    'gp.mood.sleepy': 'Sleepy', 'gp.mood.sad': 'Sad', 'gp.mood.playful': 'Playful',
  },
};
const MOOD_ICONS = { happy: '😊', content: '😌', hungry: '🍽️', sleepy: '😴', sad: '😿', playful: '😸' };
const STAT_DEFS = [
  { key: 'hunger', icon: '🍙' },
  { key: 'energy', icon: '⚡' },
  { key: 'happiness', icon: '💛' },
];
const ACT_DEFS = [
  { key: 'feed', icon: '🍙' },
  { key: 'play', icon: '🧶' },
  { key: 'pet', icon: '🫶' },
  { key: 'rest', icon: '🌙' },
];
const ACT_COOLDOWN_MS = 700;
const FLASH_MS = 600;

/** Visible rig reaction for a care action (shared vocabulary with the loop). */
function reactToCare(rig, action, actorId) {
  switch (action) {
    case 'feed':
      // celebrateDone → happy clips; rig.feed adds the donut-eating clip.
      rigNotify(rig, 'streamDone', { error: false });
      rigCall(rig, 'feed', actorId, 'donut');
      break;
    case 'play':
      // salute + lookNod celebration, then a walkabout when the full rig is there.
      rigNotify(rig, 'send', {});
      rigCall(rig, 'triggerDemo', 'walk');
      break;
    case 'pet':
      rigNotify(rig, 'pet', { id: actorId });
      // poke → 'pet' clip with a heart; aura-complete is the hearts fallback.
      if (rigHas(rig, 'poke')) rigCall(rig, 'poke', actorId);
      else rigNotify(rig, 'aura-complete', {});
      break;
    case 'rest':
      // triggerDemo('doze') → startDoze; roof-land is a gentle settle fallback.
      if (rigHas(rig, 'triggerDemo')) rigCall(rig, 'triggerDemo', 'doze');
      else rigNotify(rig, 'roof-land', {});
      break;
  }
}

export function mountPetHud(container, { care, rig, getNow, t } = {}) {
  const noop = { destroy() {}, refresh() {} };
  if (!container || typeof container.appendChild !== 'function' || !care) return noop;
  const now = typeof getNow === 'function' ? getNow : Date.now;
  const lang = () => { try { return getLang() === 'en' ? 'en' : 'zh-TW'; } catch { return 'zh-TW'; } };
  const tr = (key) => {
    let v;
    try { v = typeof t === 'function' ? t(key) : undefined; } catch {}
    if (typeof v === 'string' && v && v !== key) return v;
    return HUD_DICT[lang()][key] ?? HUD_DICT['zh-TW'][key] ?? key;
  };

  const panel = document.createElement('div');
  panel.className = 'gp-panel';
  setHtml(panel, html`
    ${care.state.pets.map((pet) => html`
      <section class="gp-card" data-id="${pet.id}">
        <header class="gp-head">
          <span class="gp-dot" data-pet="${pet.id}" aria-hidden="true"></span>
          <input class="gp-name" type="text" maxlength="24" spellcheck="false"
            value="${pet.name}" title="${tr('gp.rename')}" aria-label="${tr('gp.rename')}">
          <span class="gp-mood"><span class="gp-mood-ico" aria-hidden="true"></span><span class="gp-mood-text"></span></span>
        </header>
        <div class="gp-stats">
          ${STAT_DEFS.map((s) => html`
            <div class="gp-stat" data-stat="${s.key}" title="${tr('gp.' + s.key)}">
              <span class="gp-stat-ico" aria-hidden="true">${s.icon}</span>
              <span class="gp-bar"><i></i></span>
              <span class="gp-stat-num"></span>
            </div>`)}
        </div>
        <div class="gp-actions">
          ${ACT_DEFS.map((a) => html`
            <button class="gp-btn" type="button" data-act="${a.key}">
              <span class="gp-btn-ico" aria-hidden="true">${a.icon}</span>
              <span class="gp-btn-label">${tr('gp.' + a.key)}</span>
            </button>`)}
        </div>
      </section>`)}
  `);
  container.appendChild(panel);

  // Cache per-card refs so refresh() never rebuilds DOM (keeps focus/hover).
  const cards = new Map();
  for (const el of panel.querySelectorAll('.gp-card')) {
    const stats = {};
    for (const s of el.querySelectorAll('.gp-stat')) {
      stats[s.dataset.stat] = { row: s, fill: s.querySelector('.gp-bar i'), num: s.querySelector('.gp-stat-num') };
    }
    const btns = {};
    for (const b of el.querySelectorAll('.gp-btn')) btns[b.dataset.act] = b;
    cards.set(el.dataset.id, {
      el, stats, btns,
      name: el.querySelector('.gp-name'),
      mood: el.querySelector('.gp-mood'),
      moodIco: el.querySelector('.gp-mood-ico'),
      moodText: el.querySelector('.gp-mood-text'),
    });
  }

  function refresh() {
    for (const pet of care.state.pets) {
      const card = cards.get(pet.id);
      if (!card) continue;
      if (document.activeElement !== card.name && card.name.value !== pet.name) card.name.value = pet.name;
      card.name.title = tr('gp.rename');
      card.name.setAttribute('aria-label', tr('gp.rename'));
      const mood = care.mood(pet.id);
      card.mood.dataset.mood = mood;
      card.moodIco.textContent = MOOD_ICONS[mood] || '';
      card.moodText.textContent = tr('gp.mood.' + mood);
      for (const s of STAT_DEFS) {
        const ref = card.stats[s.key];
        if (!ref) continue;
        const v = Math.round(pet[s.key]);
        ref.row.title = tr('gp.' + s.key);
        ref.row.dataset.low = v < 25 ? 'true' : 'false';
        ref.fill.style.setProperty('--v', String(v / 100)); // unitless scaleX fraction
        ref.num.textContent = String(v);
      }
      for (const a of ACT_DEFS) {
        const btn = card.btns[a.key];
        if (btn) btn.querySelector('.gp-btn-label').textContent = tr('gp.' + a.key);
      }
    }
  }

  const cooldowns = new Map();
  const flashTimers = new Set();
  function onClick(evt) {
    const btn = evt.target.closest?.('.gp-btn');
    if (!btn || !panel.contains(btn)) return;
    const cardEl = btn.closest('.gp-card');
    const id = cardEl?.dataset.id;
    if (!id || typeof care[btn.dataset.act] !== 'function') return;
    const key = `${id}:${btn.dataset.act}`;
    const at = now();
    if (at - (cooldowns.get(key) || 0) < ACT_COOLDOWN_MS) return;
    cooldowns.set(key, at);
    care[btn.dataset.act](id);
    const index = care.state.pets.findIndex((p) => p.id === id);
    reactToCare(rig, btn.dataset.act, actorIdFor(rig, id, index));
    btn.setAttribute('data-flash', 'true');
    const timer = setTimeout(() => {
      flashTimers.delete(timer);
      btn.removeAttribute('data-flash');
    }, FLASH_MS);
    flashTimers.add(timer);
  }
  function onNameChange(evt) {
    const input = evt.target;
    if (!input.classList?.contains('gp-name')) return;
    const id = input.closest('.gp-card')?.dataset.id;
    if (!id) return;
    const pet = care.rename(id, input.value);
    input.value = pet ? pet.name : (care.state.pets.find((p) => p.id === id)?.name || '');
  }
  panel.addEventListener('click', onClick);
  panel.addEventListener('change', onNameChange);

  const offChange = care.on('change', refresh);
  const offMood = care.on('mood', refresh);
  let offLang = () => {};
  try { offLang = onLang(refresh); } catch {}
  refresh();

  return {
    refresh,
    destroy() {
      offChange();
      offMood();
      offLang();
      panel.removeEventListener('click', onClick);
      panel.removeEventListener('change', onNameChange);
      for (const timer of flashTimers) clearTimeout(timer);
      flashTimers.clear();
      panel.remove();
    },
  };
}

// ── behavior loop ────────────────────────────────────────────────────────────
const NIGHT_PROPS = ['lamp', 'lantern', 'campfire'];

export function createBehaviorLoop({ care, rig, getNow, reducedMotion } = {}) {
  const now = typeof getNow === 'function' ? getNow : Date.now;
  const isReduced = () => {
    try {
      if (typeof reducedMotion === 'function') return !!reducedMotion();
      if (typeof reducedMotion === 'boolean') return reducedMotion;
      return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch { return false; }
  };
  const isHidden = () => { try { return typeof document !== 'undefined' && !!document.hidden; } catch { return false; } };

  let running = false;
  let timer = 0;
  let lastNight = null;
  let nextActAt = 0;

  const doze = () => {
    if (rigHas(rig, 'triggerDemo')) rigCall(rig, 'triggerDemo', 'doze');
    else rigNotify(rig, 'roof-land', {});
  };
  const rippleAt = (petId, index) => {
    const snap = rigSnapshot(rig);
    const actors = Array.isArray(snap?.actors) ? snap.actors : [];
    const actor = actors.find((a) => a?.id === petId) || actors[index] || actors[0];
    const x = Number.isFinite(+actor?.x) ? +actor.x + (Math.random() * 60 - 30) : 120;
    rigNotify(rig, 'ripple', { x });
  };
  const wander = () => {
    if (rigHas(rig, 'triggerDemo')) rigCall(rig, 'triggerDemo', 'walk');
    else rippleAt(null, Math.random() < 0.5 ? 0 : 1);
  };
  const groom = () => {
    if (rigHas(rig, 'triggerDemo')) rigCall(rig, 'triggerDemo', 'groom');
    else rippleAt(null, 0);
  };
  const nod = () => {
    if (rigHas(rig, 'triggerDemo')) rigCall(rig, 'triggerDemo', 'lookNod');
    else rigNotify(rig, 'activity', {});
  };
  const chase = () => {
    if (rigHas(rig, 'triggerDemo')) rigCall(rig, 'triggerDemo', 'passBy');
    else rigNotify(rig, 'send', {});
  };
  const beg = (pet, index) => {
    if (rigHas(rig, 'triggerDemo')) rigCall(rig, 'triggerDemo', 'worry');
    else rippleAt(pet?.id, index);
  };
  const celebrate = () => {
    if (rigHas(rig, 'triggerDemo')) rigCall(rig, 'triggerDemo', 'theater');
    else rigNotify(rig, 'aura-complete', {});
  };

  function runCycle() {
    try { care?.tick?.(); } catch {}
    const at = now();
    const night = isNightHour(new Date(at).getHours());
    if (night !== lastNight) {
      lastNight = night;
      if (night) {
        rigCall(rig, 'setHabitatPreview', NIGHT_PROPS[Math.floor(at / 86_400_000) % NIGHT_PROPS.length]);
        doze();
      } else {
        rigCall(rig, 'setHabitatPreview', 'auto');
        rigNotify(rig, 'activity', {}); // wake from doze
      }
      nextActAt = at + 4000;
      return;
    }
    if (at < nextActAt) return; // sparse gate: visible acts every ~6–14s, not every tick
    const pets = Array.isArray(care?.state?.pets) ? care.state.pets : [];
    if (night) {
      // Low activity: only re-doze if something woke the rig.
      if (rigSnapshot(rig)?.dozing === false) doze();
      nextActAt = at + 20_000 + Math.random() * 20_000;
      return;
    }
    const hungryIdx = pets.findIndex((p) => p.hunger < 25);
    if (hungryIdx >= 0) {
      beg(pets[hungryIdx], hungryIdx);
      nextActAt = at + 15_000 + Math.random() * 10_000;
      return;
    }
    if (isReduced()) {
      // Minimal autonomous motion: an occasional gentle nod, nothing that moves.
      if (Math.random() < 0.5) nod();
      nextActAt = at + 18_000 + Math.random() * 12_000;
      return;
    }
    const playful = pets.some((p) => p.happiness > 80 && p.energy > 50);
    const roll = Math.random();
    if (playful && roll < 0.3) celebrate();
    else if (roll < 0.55) wander();
    else if (roll < 0.72) groom();
    else if (roll < 0.85) nod();
    else chase();
    nextActAt = at + 6000 + Math.random() * 8000;
  }

  function schedule() {
    if (!running || timer || isHidden()) return;
    const base = isReduced() ? 6000 : 2000;
    timer = setTimeout(step, base + Math.random() * 2000); // ~2–4s jitter (6–8s reduced)
  }
  function step() {
    timer = 0;
    if (!running) return;
    try { runCycle(); } catch {}
    schedule();
  }
  function onVisibility() {
    if (isHidden()) {
      if (timer) { clearTimeout(timer); timer = 0; }
    } else {
      schedule();
    }
  }
  let visibilityBound = false;

  return {
    start() {
      if (running) return;
      running = true;
      lastNight = null;
      nextActAt = 0;
      try {
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility);
          visibilityBound = true;
        }
      } catch {}
      schedule();
    },
    stop() {
      running = false;
      if (timer) { clearTimeout(timer); timer = 0; }
      try {
        if (visibilityBound) document.removeEventListener('visibilitychange', onVisibility);
      } catch {}
      visibilityBound = false;
    },
    tick() {
      nextActAt = 0; // manual advance: force one cycle now
      try { runCycle(); } catch {}
    },
  };
}
