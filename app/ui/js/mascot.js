// Pixel mascots (vendor/prism/dual-mascot-rig.js) reacting to engine events:
// TurnStarted -> streaming, TurnComplete -> celebration / error, sends, typing.

import { state, activeView, on } from './state.js';
import { modelBrand, mascotCamp } from './util.js';

let rig = null;
let host = null;

function camp() {
  const v = activeView();
  const s = v?.session || state.draft;
  return mascotCamp(modelBrand(s.provider, s.model));
}

function tier() {
  const s = activeView()?.session || state.draft;
  return s.effort === 'high' ? 3 : 2;
}

export function initMascot(hostEl) {
  host = hostEl;
  on('session', sync);
  on('active', sync);
  on('running', sync);
  on('mascot', ({ event, payload }) => notify(event, payload));
  on('typing', (text) => rig?.onUserType?.(text));
  on('turn-complete', ({ id, reason }) => {
    if (id !== state.activeId) return;
    notify('streamDone', { error: reason === 'error' });
  });
  on('files-changed', () => notify('files-changed', {}));
  setEnabled(state.prefs.mascot);
}

export function setEnabled(onOff) {
  state.prefs.mascot = !!onOff;
  if (!host) return;
  if (!onOff) {
    try { rig?.dispose?.(); } catch {}
    rig = null;
    host.replaceChildren();
    host.hidden = true;
    return;
  }
  host.hidden = false;
  if (rig) return;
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
      miniPileEnabled: false,
      orchestrator: false,
    });
  } catch (e) {
    console.warn('[prism] mascot mount failed', e);
    rig = null;
  }
}

function sync() {
  if (!rig) return;
  try {
    rig.setState({ camp: camp(), streaming: !!activeView()?.running, streamTier: tier() });
  } catch {}
}

export function notify(event, payload = {}) {
  if (!rig || typeof rig.notify !== 'function') return;
  try { rig.notify(event, payload); } catch {}
}
