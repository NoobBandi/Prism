// Power policy (GPL-3.0-only).
//
// Prism should cost nothing while nothing is happening. This module keeps two
// attributes on #stage that the rest of the UI keys off:
//
//   data-focus="true|false"   false while the page is hidden or the window is
//                             not focused: ambient loops (aura, ripple field,
//                             roaming pets, garden 3D) stand still; live
//                             status (spinners, shimmer on a running tool)
//                             keeps going so a glance still tells the truth.
//   data-power="saver|normal" Battery saver (Settings → Appearance): ambient
//                             effects off for good; pets sit, the garden
//                             renders at a few fps, the home ripple is still.
//
// JS loops check isFocused() / powerSaver() themselves (and listen to
// window blur / focus + visibilitychange); CSS uses the attributes.

import { state, emit } from './state.js';
import { lsSet } from './util.js';

const stage = () => document.getElementById('stage');

export function isFocused() {
  return !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus());
}

export function powerSaver() {
  return !!state.prefs.powerSaver;
}

export function initPower() {
  const sync = () => {
    const el = stage();
    if (!el) return;
    const f = String(isFocused());
    if (el.dataset.focus !== f) el.dataset.focus = f;
  };
  window.addEventListener('focus', sync);
  window.addEventListener('blur', sync);
  document.addEventListener('visibilitychange', sync);
  sync();
  applyPowerSaver(state.prefs.powerSaver, { quiet: true });
}

export function applyPowerSaver(on, { quiet = false } = {}) {
  state.prefs.powerSaver = !!on;
  lsSet('powerSaver', !!on);
  const el = stage();
  if (el) el.dataset.power = on ? 'saver' : 'normal';
  if (!quiet) emit('power', !!on);
}
