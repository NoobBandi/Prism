// Pixel mascots (vendor/prism/dual-mascot-rig.js) with a presence manager.
// The single rig lives in one host at a time, chosen by the current view and
// the user's "pet presence" preference:
//   • garden view            → none: the pets are 3D voxel creatures in the
//                              garden scene (a DOM host is only used if one
//                              was registered via registerGardenHost)
//   • presence 'roam'        → a persistent bottom strip across every view,
//                              run by garden/roam.js (pets wander, play and
//                              keep clear of every control; the rig is unused)
//   • presence 'composer'    → the chat composer stage (classic behaviour)
//   • presence 'garden'      → hidden whenever you leave the garden
// Switching hosts cross-fades so the pets never hard-teleport between screens.

import { state, activeView, on, emit } from './state.js';
import { modelBrand, mascotCamp, lsSet } from './util.js';
import { createRoam } from './garden/roam.js';

let rig = null;
let roam = null; // roaming engine (persists across views; only hidden/paused)
let currentHost = null;
let currentKind = null;
let seq = 0;
let enabled = !!state.prefs.mascot;
let presence = state.prefs.petPresence || 'roam';
const hosts = { composer: null, garden: null, roam: null };

function camp() {
  const v = activeView();
  const s = v?.session || state.draft;
  return mascotCamp(modelBrand(s.provider, s.model));
}
function tier() {
  const s = activeView()?.session || state.draft;
  return s.effort === 'high' ? 3 : 2;
}
// battery saver counts as reduced motion: the pets sit instead of roaming
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off' || !!state.prefs.powerSaver;

export function initMascot(composerHost) {
  hosts.composer = composerHost;
  // Persistent roam overlay: lives in .ag-v2-main so it survives view switches.
  const main = document.querySelector('.ag-v2-main');
  if (main && !hosts.roam) {
    const el = document.createElement('div');
    el.className = 'pr-roam-stage';
    el.hidden = true;
    main.appendChild(el);
    hosts.roam = el;
  }
  on('session', sync);
  on('active', sync);
  on('running', sync);
  on('power', () => { applyPresence(); roam?.rescan(); });
  on('motion', sync);
  on('view', () => { applyPresence(); roam?.rescan(); });
  on('mascot', ({ event, payload }) => notify(event, payload));
  on('typing', (text) => { rig?.onUserType?.(text); roam?.onUserType?.(text); });
  on('turn-complete', ({ id, reason }) => {
    if (id !== state.activeId) return;
    notify('streamDone', { error: reason === 'error' });
  });
  on('files-changed', () => notify('files-changed', {}));
  setEnabled(state.prefs.mascot);
}

/** garden.js registers its ground-level stage here. */
export function registerGardenHost(el) {
  hosts.garden = el;
  if (state.view === 'garden') applyPresence();
}

export function getRig() {
  return rig;
}

export function setPresence(mode) {
  presence = ['garden', 'composer', 'roam'].includes(mode) ? mode : 'roam';
  state.prefs.petPresence = presence;
  lsSet('petPresence', presence);
  applyPresence();
  emit('pet-presence', presence);
}

export function setEnabled(onOff) {
  enabled = !!onOff;
  state.prefs.mascot = enabled;
  if (!enabled) {
    disposeRig();
    roam?.hide();
    hideAllHosts();
    return;
  }
  applyPresence();
}

function decide() {
  const v = state.view;
  // In the 家園 view the pets live in the 3D scene (garden/scene3d.js), so the
  // DOM rig steps aside; it comes back (roam / composer) when you leave.
  if (v === 'garden') return hosts.garden ? { kind: 'garden', host: hosts.garden } : null;
  // Battery saver: the pets stay home, so nothing animates outside the garden.
  if (state.prefs.powerSaver) return null;
  if (presence === 'roam' && hosts.roam) return { kind: 'roam', host: hosts.roam };
  if (presence === 'composer' && hosts.composer) return { kind: 'composer', host: hosts.composer };
  if (presence === 'garden') return null; // pets stay home when you leave
  return hosts.composer ? { kind: 'composer', host: hosts.composer } : null;
}

function hideAllHosts() {
  roam?.hide();
  for (const h of Object.values(hosts)) if (h) h.hidden = true;
}

function disposeRig() {
  if (rig) {
    try { rig.dispose?.(); } catch {}
    rig = null;
  }
  if (currentHost) {
    try { currentHost.replaceChildren(); } catch {}
  }
  currentHost = null;
  currentKind = null;
}

function mountRig(host, kind) {
  const mod = globalThis.__agDualMascotRig;
  if (!mod || typeof mod.mountDualMascotStage !== 'function') return;
  try {
    rig = mod.mountDualMascotStage(host, {
      camp: camp(),
      streaming: !!activeView()?.running,
      streamTier: tier(),
      hasError: false,
      yieldMode: 'none',
      leapOffsetY: 0,
      popoverRightWidth: 0,
      miniPileEnabled: kind === 'garden',
      orchestrator: false,
      reducedMotion: reduce(),
    });
    currentHost = host;
    currentKind = kind;
    host.dataset.petHost = kind;
    sync();
  } catch (e) {
    console.warn('[prism] mascot mount failed', e);
    rig = null;
  }
}

// Cross-fade between hosts so a view switch never hard-jumps the pets.
function applyPresence() {
  const my = ++seq;
  const target = enabled ? decide() : null;
  // Leaving roam: the engine only pauses, so the pets pick up where they were.
  if (roam && target?.kind !== 'roam' && hosts.roam && !hosts.roam.hidden) {
    hosts.roam.style.opacity = '0';
    setTimeout(() => { if (my === seq) { roam.hide(); hosts.roam.hidden = true; } }, reduce() ? 0 : 180);
  }
  if (target?.kind === 'roam') { showRoam(my); return; }
  if (!target) {
    if (currentHost) currentHost.style.opacity = '0';
    setTimeout(() => { if (my === seq) { disposeRig(); hideAllHosts(); } }, reduce() ? 0 : 180);
    return;
  }
  if (rig && currentKind === target.kind && currentHost === target.host) {
    target.host.hidden = false;
    target.host.style.opacity = '1';
    sync();
    return;
  }
  const old = currentHost;
  if (old && !reduce()) old.style.opacity = '0';
  const delay = old && !reduce() ? 180 : 0;
  setTimeout(() => {
    if (my !== seq) return;
    disposeRig();
    hideAllHosts();
    const h = target.host;
    h.hidden = false;
    h.style.transition = reduce() ? 'none' : 'opacity 280ms ease';
    h.style.opacity = '0';
    mountRig(h, target.kind);
    requestAnimationFrame(() => { if (my === seq) h.style.opacity = '1'; });
  }, delay);
}

function showRoam(my) {
  const h = hosts.roam;
  const old = currentHost;
  if (old && !reduce()) old.style.opacity = '0';
  setTimeout(() => {
    if (my !== seq) return;
    disposeRig();
    for (const [k, el] of Object.entries(hosts)) if (el && k !== 'roam') el.hidden = true;
    if (!roam) roam = createRoam(h, { reduced: reduce, isRunning: () => !!activeView()?.running });
    const wasHidden = h.hidden;
    h.hidden = false;
    if (wasHidden) h.style.opacity = '0';
    roam.show();
    roam.setRunning(!!activeView()?.running);
    requestAnimationFrame(() => { if (my === seq) h.style.opacity = '1'; });
  }, old && !reduce() ? 180 : 0);
}

function sync() {
  roam?.setRunning(!!activeView()?.running);
  if (!rig) return;
  try {
    rig.setState({ camp: camp(), streaming: !!activeView()?.running, streamTier: tier(), reducedMotion: reduce() });
  } catch {}
}

export function notify(event, payload = {}) {
  if (roam && hosts.roam && !hosts.roam.hidden) { try { roam.notify(event, payload); } catch {} }
  if (!rig || typeof rig.notify !== 'function') return;
  try { rig.notify(event, payload); } catch {}
}
