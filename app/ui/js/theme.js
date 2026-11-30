// Themes (Prism's four flagship presets) and motion tier.

import { state, emit } from './state.js';
import { lsSet } from './util.js';
import { freezeTransitions } from './motion.js';

export const THEMES = [
  { id: 'obsidian-dark', palette: 'obsidian', theme: 'dark', light: 'crystal', swatch: ['#0e0e11', '#151519', '#5b89d6'] },
  { id: 'warm-dark', palette: 'warm', theme: 'dark', light: 'alabaster', swatch: ['#141110', '#1d1916', '#d47652'] },
  { id: 'daylight-crystal', palette: 'obsidian', theme: 'light', light: 'crystal', swatch: ['#f4f7fb', '#ffffff', '#2563eb'] },
  { id: 'warm-alabaster', palette: 'warm', theme: 'light', light: 'alabaster', swatch: ['#f7f3ec', '#fffdf9', '#c2410c'] },
];

export const MOTION_TIERS = ['off', 'subtle', 'standard', 'ultra'];

export function applyTheme(id = state.prefs.theme) {
  const th = THEMES.find((x) => x.id === id) || THEMES[0];
  state.prefs.theme = th.id;
  lsSet('theme', th.id);
  const stage = document.getElementById('stage');
  freezeTransitions(() => {
    stage.dataset.palette = th.palette;
    stage.dataset.theme = th.theme;
    stage.dataset.lightPreset = th.light;
    document.documentElement.style.colorScheme = th.theme;
    document.body.dataset.theme = th.theme;
  });
  emit('theme', th);
}

export function applyMotion(tier = state.prefs.motion) {
  const m = MOTION_TIERS.includes(tier) ? tier : 'ultra';
  state.prefs.motion = m;
  lsSet('motion', m);
  document.getElementById('stage').dataset.motion = m;
  document.documentElement.setAttribute('data-ag-cs-motion', m === 'off' ? 'off' : 'on');
  emit('motion', m);
}

export function applySerif(on = state.prefs.serif) {
  state.prefs.serif = !!on;
  lsSet('serif', !!on);
  document.getElementById('stage').dataset.serif = on ? 'on' : 'off';
}
