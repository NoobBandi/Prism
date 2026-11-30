// Pixel mascots (vendor/prism/dual-mascot-rig.js) with a presence manager.
// The single rig lives in one host at a time, chosen by the current view and
// the user's "pet presence" preference:
//   • garden view            → the garden stage (pets are home)
//   • presence 'roam'        → a persistent bottom overlay across every view
//   • presence 'composer'    → the chat composer stage (classic behaviour)
//   • presence 'garden'      → hidden whenever you leave the garden
// Switching hosts cross-fades so the pets never hard-teleport between screens.

import { state, activeView, on, emit } from './state.js';
import { modelBrand, mascotCamp, lsSet } from './util.js';

let rig = null;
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
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';

export function initMascot(composerHost) {
  hosts.composer = composerHost;
  // Persistent roam overlay: lives in .ag-v2-main so it survives view switches.
  const main = document.querySelector('.ag-v2-main');
  if (main && !hosts.roam) {
    const roam = document.createElement('div');
    roam.className = 'ag-v2-mascot-stage pr-roam-stage';
    roam.hidden = true;
    main.appendChild(roam);
    hosts.roam = roam;
  }
  on('session', sync);
  on('active', sync);
  on('running', sync);
  on('view', () => applyPresence());
  on('mascot', ({ event, payload }) => notify(event, payload));
  on('typing', (text) => rig?.onUserType?.(text));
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
    hideAllHosts();
    return;
  }
  applyPresence();
}

function decide() {
  const v = state.view;
  if (v === 'garden' && hosts.garden) return { kind: 'garden', host: hosts.garden };
  if (presence === 'roam' && hosts.roam) return { kind: 'roam', host: hosts.roam };
  if (presence === 'composer' && hosts.composer) return { kind: 'composer', host: hosts.composer };
  if (presence === 'garden') return null; // pets stay home when you leave
  return hosts.composer ? { kind: 'composer', host: hosts.composer } : null;
}

function hideAllHosts() {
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

function sync() {
  if (!rig) return;
  try {
    rig.setState({ camp: camp(), streaming: !!activeView()?.running, streamTier: tier(), reducedMotion: reduce() });
  } catch {}
}

export function notify(event, payload = {}) {
  if (!rig || typeof rig.notify !== 'function') return;
  try { rig.notify(event, payload); } catch {}
}
