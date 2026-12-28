// Prism's look (colour style, light or dark, accent colour) and motion tier.

import { state, emit } from './state.js';
import { lsSet } from './util.js';
import { freezeTransitions } from './motion.js';
import { accentCss } from './theme-colors.js';

/** The colour styles. `swatch`: page, panel, accent. `light`: the light preset of Prism's CSS that belongs to it. */
export const STYLES = [
  { id: 'obsidian', preset: 'crystal', dark: ['#0e0e11', '#151519', '#5b89d6'], light: ['#f4f7fb', '#ffffff', '#2563eb'] },
  { id: 'warm', preset: 'alabaster', dark: ['#141110', '#1d1916', '#d47652'], light: ['#f7f3ec', '#fffdf9', '#c2410c'] },
];
export const MODES = ['light', 'dark', 'system'];
export const ACCENTS = ['#3b82f6', '#14b8a6', '#22c55e', '#f59e0b', '#f97316', '#ef4444', '#ec4899', '#8b5cf6'];

export const MOTION_TIERS = ['off', 'subtle', 'standard', 'ultra'];

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
systemDark.addEventListener('change', () => state.prefs.mode === 'system' && applyLook());

// Until 0.3.2 one name said style and mode together.
const OLD = { 'obsidian-dark': ['obsidian', 'dark'], 'warm-dark': ['warm', 'dark'], 'daylight-crystal': ['obsidian', 'light'], 'warm-alabaster': ['warm', 'light'] };

/** What the choices come to: the style, light or dark, and the accent colour (null: the style's own). */
export function currentLook() {
  const p = state.prefs;
  if (!p.look) [p.look, p.mode] = OLD[p.theme] || ['obsidian', 'dark'];
  const style = STYLES.find((x) => x.id === p.look) || STYLES[0];
  const mode = p.mode === 'system' ? (systemDark.matches ? 'dark' : 'light') : p.mode === 'light' ? 'light' : 'dark';
  return { style, mode, accent: /^#[0-9a-f]{6}$/i.test(p.accent) ? p.accent : null };
}

/** Changes `look` (a style's id), `mode` or `accent` (null: the style's own) and shows it. */
export function setLook(change) {
  Object.assign(state.prefs, change);
  applyLook();
}

export function applyLook() {
  const { style, mode, accent } = currentLook();
  for (const k of ['look', 'mode', 'accent']) lsSet(k, state.prefs[k]);
  const stage = document.getElementById('stage');
  freezeTransitions(() => {
    stage.dataset.palette = style.id;
    stage.dataset.theme = mode;
    stage.dataset.lightPreset = style.preset;
    document.documentElement.style.colorScheme = mode;
    document.body.dataset.theme = mode;
    // (First without the old one: the new one is made to be read on the style's own background.)
    const sheet = document.getElementById('look-accent') || document.head.appendChild(Object.assign(document.createElement('style'), { id: 'look-accent' }));
    sheet.textContent = '';
    if (accent) sheet.textContent = accentCss(accent, style.id, mode);
  });
  emit('theme', { style: style.id, mode, accent });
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
