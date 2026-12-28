// Themes and motion tier. A theme is a design (Prism, those in themes/, the
// person's own). What is chosen inside it: a colour style (`palette`) and an
// accent colour, remembered for each theme, and light or dark for all of them.

import { hideFor } from './features.js';
import { state, emit } from './state.js';
import { lsGet, lsSet } from './util.js';
import { t } from './i18n.js';
import { transport } from './transport.js';
import { freezeTransitions } from './motion.js';
import { useParts } from './parts.js';
import packs from '../themes/index.js';
import { ACCENTS, accentCss, textOf } from './theme-colors.js';
import { userCss, userEntry } from './user-themes.js';

// `swatch`: page, panel, accent. `preset`: the light preset of Prism's CSS.
const PRISM = {
  id: 'prism',
  name: 'Prism',
  accents: ACCENTS,
  custom: true,
  palettes: [
    {
      id: 'obsidian',
      name: { 'zh-TW': 'Obsidian 深空／冷晶', en: 'Obsidian' },
      preset: 'crystal',
      dark: { swatch: ['#0e0e11', '#151519', '#5b89d6'] },
      light: { swatch: ['#f4f7fb', '#ffffff', '#2563eb'] },
    },
    {
      id: 'warm',
      name: { 'zh-TW': 'Warm 暖炭／暖白', en: 'Warm' },
      preset: 'alabaster',
      dark: { swatch: ['#141110', '#1d1916', '#d47652'] },
      light: { swatch: ['#f7f3ec', '#fffdf9', '#c2410c'] },
    },
  ],
};

/** A theme here may give a handful of colours, as an installed one does (`colours`): the rest is worked out the same way. */
const worked = (th) => {
  const like = userEntry({ ...th, css: '', palettes: th.palettes.map((p) => ({ base: 'obsidian', css: '', ...p })) }, PRISM);
  return { ...th, ...like, id: th.id };
};
export const THEMES = [PRISM, ...packs.map((th) => (th.colours ? worked(th) : th))];
export const themeName = (x) => textOf(x.name);

/** A theme's own style sheets, added once; resolves when they are in. */
const sheets = new Map();
const loadStyles = (th) => Promise.all((th.styles || []).map((href) => {
  if (!sheets.has(href)) {
    sheets.set(href, new Promise((ok, fail) => {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href, onload: ok });
      link.onerror = () => { link.remove(); sheets.delete(href); fail(new Error(`could not load ${href}`)); };
      document.head.append(link);
    }));
  }
  return sheets.get(href);
}));

export const MOTION_TIERS = ['off', 'subtle', 'standard', 'ultra'];

// ── The choice ──────────────────────────────────────────────────────────────

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
systemDark.addEventListener('change', () => state.prefs.mode === 'system' && applyTheme());

/** What `th` shows with the saved choices (a style without the mode asked for shows the one it has). */
export function lookOf(th) {
  const saved = state.prefs.looks[th.id] || {};
  const palette = th.palettes.find((p) => p.id === saved.palette) || th.palettes[0];
  const want = state.prefs.mode;
  let mode = want === 'system' ? (systemDark.matches ? 'dark' : 'light') : want === 'light' ? 'light' : 'dark';
  if (!palette[mode]) mode = palette.dark ? 'dark' : 'light';
  const black = want === 'black' && !!th.black && mode === 'dark';
  const accent = th.accents?.some((a) => a.id === saved.accent) || (th.custom && /^#[0-9a-f]{6}$/i.test(saved.accent)) ? saved.accent : null;
  // The mode to mark as chosen.
  const asked = black ? 'black' : want === 'system' && palette.dark && palette.light ? 'system' : mode;
  return { palette, mode, black, accent, asked };
}

export const currentTheme = () => THEMES.find((x) => x.id === state.prefs.theme) || PRISM;

/** Changes the colour style or accent of the theme in use, or the mode. */
export function setLook({ mode, ...own }) {
  if (mode) state.prefs.mode = mode;
  const id = state.prefs.theme;
  if (Object.keys(own).length) state.prefs.looks = { ...state.prefs.looks, [id]: { ...state.prefs.looks[id], ...own } };
  applyTheme();
}

// Before themes and colours were separate choices, one id said all of it.
const OLD = {
  'obsidian-dark': ['prism', 'obsidian', 'dark'],
  'warm-dark': ['prism', 'warm', 'dark'],
  'daylight-crystal': ['prism', 'obsidian', 'light'],
  'warm-alabaster': ['prism', 'warm', 'light'],
};

function migrate() {
  const saved = state.prefs.theme;
  const [theme, palette, mode] = OLD[saved] || [];
  if (!theme) return;
  state.prefs.theme = theme;
  state.prefs.mode = mode;
  state.prefs.looks = { ...state.prefs.looks, [theme]: { ...state.prefs.looks[theme], palette } };
}

// ── The person's own themes ($PRISM_HOME/themes) ────────────────────────────
// Added to THEMES when they have been read. The one in use is also kept in
// localStorage, so the next start shows it at once.
let listed = false;
let reading = 0;

/** Reads the installed themes again; returns the list_themes result. */
export async function loadUserThemes() {
  const ticket = ++reading;
  const data = await transport.call('list_themes', {});
  if (ticket !== reading) return data;
  const builtIn = THEMES.filter((x) => !x.user || x.colours);
  THEMES.splice(0, THEMES.length, ...builtIn, ...data.themes.map((theme) => userEntry(theme, PRISM)));
  listed = true;
  unusable.clear(); // (they may have been changed)
  // Its CSS may have changed, or it may be gone (then the default is used).
  if (String(state.prefs.theme).startsWith('user-')) applyTheme();
  return data;
}

export function applyTheme(id = state.prefs.theme) {
  migrate();
  if (OLD[id]) id = state.prefs.theme;
  let th = THEMES.find((x) => x.id === id);
  if (!th && !listed && String(id).startsWith('user-')) {
    const kept = lsGet('userTheme', null);
    if (kept?.id !== id || !kept.palettes) {
      // Not read yet: the default is shown, and the choice stays.
      state.prefs.theme = id;
      return paint(PRISM, null);
    }
    THEMES.push((th = kept));
  }
  th ||= PRISM;
  state.prefs.theme = th.id;
  lsSet('theme', th.id);
  lsSet('mode', state.prefs.mode);
  lsSet('looks', state.prefs.looks);
  if (th.user && !th.colours) {
    // Removed first: one too large to keep mustn't leave an older one behind.
    localStorage.removeItem('prism.userTheme');
    lsSet('userTheme', th);
  }
  if (!th.styles && !th.parts) {
    started = true;
    return paint(th, null);
  }
  // Switched once its styles and parts are here (unless another one was chosen
  // meanwhile). Parts that don't load: Prism's own are used.
  const parts = th.parts ? import(new URL(`../${th.parts}`, import.meta.url)).then((m) => m.default, (e) => console.error('[prism] theme parts', e)) : null;
  const show = started ? null : hideStart(lookOf(th).mode);
  Promise.all([loadStyles(th), parts]).then(([, own]) => state.prefs.theme === th.id && paint(th, own), (e) => missed(th, e)).then(show);
}

/** Its files can't be read: said, and the theme that is shown is the chosen one again (at the start Prism's own is shown; the choice stays). */
function missed(th, e) {
  console.error('[prism] theme', e);
  if (state.prefs.theme !== th.id) return;
  emit('toast', { level: 'error', text: t('look.failed', { name: themeName(th) }) });
  if (!painted) return paint(PRISM, null);
  state.prefs.theme = painted.id;
  lsSet('theme', painted.id);
  emit('theme', painted);
}

// At the start of the app a theme with files of its own isn't there yet: the
// window waits for it, so Prism's own look doesn't show first. (Not for long,
// should the files hang. Opacity: what is focused meanwhile keeps the focus.)
let started = false;
function hideStart(mode) {
  started = true;
  const { style } = document.getElementById('stage');
  style.opacity = 0;
  document.documentElement.style.colorScheme = document.body.dataset.theme = mode;
  const show = () => { style.opacity = ''; };
  const late = setTimeout(show, 1500);
  return () => {
    clearTimeout(late);
    // The parts are on the page a frame later.
    requestAnimationFrame(() => requestAnimationFrame(show));
  };
}

/** A style element of the theme now shown (empty, or not there, for the others). */
function styleElement(id, css) {
  let el = document.getElementById(id);
  if (!el && !css) return;
  el ||= document.head.appendChild(Object.assign(document.createElement('style'), { id }));
  if (el.textContent !== css) el.textContent = css;
}

// What asks for a decision that matters must show what it really is: approvals, SSH logins and host keys,
// confirmations, the menu of the approval levels, and what adds or allows something (Settings, but for the page the
// themes are on, and its forms). A theme from anywhere could cover a command with other words, or give a button another
// name, so while one of these is on the page only the theme's colours are used, not its CSS and fonts. The observer runs
// before the next frame.
const DECISIONS = '.pr-ap-opt, .pr-approve, .pr-sp, .pr-confirm, .pr-menu-item[data-policy], .pr-form-data, .pr-mcp-form, .pr-host-form, .pr-settings:not([data-tab="appearance"])';
let shown = null; // [theme, palette, mode] of the person's theme now used, when it has CSS or fonts
let held = false;
const unusable = new Set(); // themes whose CSS hides the way to Settings
const watcher = new MutationObserver(() => {
  const now = !!document.querySelector(DECISIONS);
  if (now === held) return;
  held = now;
  freezeTransitions(() => styleElement('user-theme', userCss(...shown, !held)));
  if (!held) checkWayBack();
});

function useUserTheme(th, { palette, mode }) {
  watcher.disconnect();
  const own = th.user && !th.colours && !unusable.has(th.id);
  shown = own && (th.user.css || palette.css || th.user.fonts) ? [th, palette, mode] : null;
  held = !!shown && !!document.querySelector(DECISIONS);
  styleElement('user-theme', th.user ? userCss(th, palette, mode, !held && !unusable.has(th.id)) : '');
  if (!shown) return;
  watcher.observe(document.body, { childList: true, subtree: true, attributeFilter: ['data-tab'] });
  if (!held) checkWayBack();
}

/** Whether a press in the middle of `el` reaches it, and it can be seen. */
function reachable(el) {
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  let seen = 1;
  for (let at = el; at; at = at.parentElement) seen *= +getComputedStyle(at).opacity;
  return r.width > 8 && r.height > 8 && !!hit && (el.contains(hit) || hit.contains(el)) && hit !== document.body && hit !== document.documentElement && seen > 0.3 && getComputedStyle(el).visibility === 'visible';
}

/** A theme's CSS mustn't take away the way to another theme: when Settings can't be reached with it, it is left out. */
function checkWayBack() {
  const [th] = shown;
  setTimeout(() => {
    if (shown?.[0] !== th || held) return;
    const doors = () => [...document.querySelectorAll(document.querySelector('.pr-settings') ? '[data-testid="settings-close"]' : '[data-testid="settings-button"], [data-testid="mini-settings"]')];
    if (doors().some(reachable)) return;
    // Only the theme is to blame when it is there without the theme's CSS (and not when, say, a window is over it).
    const without = freezeTransitions(() => {
      styleElement('user-theme', userCss(...shown, false));
      return doors().some(reachable);
    });
    if (!without) return styleElement('user-theme', userCss(...shown, true));
    unusable.add(th.id);
    applyTheme();
    emit('toast', { level: 'error', text: t('look.noWayBack', { name: themeName(th) }) });
  }, 400);
}

// And always: ⌥⇧⌘0 (Ctrl+Alt+Shift+0) brings Prism's own look back.
window.addEventListener('keydown', (e) => {
  if (!((e.metaKey || e.ctrlKey) && e.altKey && e.shiftKey && e.code === 'Digit0')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  applyTheme(PRISM.id);
  emit('toast', { level: 'info', text: t('look.back') });
}, true);

let painted = null; // the theme shown
let dressed = []; // data- attributes the theme shown has put on the stage

function paint(th, parts) {
  const stage = document.getElementById('stage');
  const look = lookOf(th);
  const { palette, mode, black, accent } = look;
  painted = th;
  const scope = th.scope || (th.user ? th.id : palette.id);
  freezeTransitions(() => {
    useUserTheme(th, look);
    stage.dataset.palette = scope;
    stage.dataset.style = palette.id;
    stage.dataset.theme = mode;
    stage.dataset.lightPreset = palette.preset;
    stage.classList.toggle('true-black', black);
    // A theme with colours of its own to switch says so in data- attributes;
    // for the others Prism works the accent out.
    for (const name of dressed) delete stage.dataset[name];
    const data = Object.entries(th.data?.(palette, accent) || {}).filter(([, v]) => v);
    dressed = data.map(([name]) => name);
    for (const [name, value] of data) stage.dataset[name] = value;
    styleElement('theme-accent', !th.data && accent ? accentCss(accent, scope, mode) : '');
    document.documentElement.style.colorScheme = mode;
    document.body.dataset.theme = mode;
  });
  useParts(parts || th.user?.pictures);
  stage.dataset.sidebarAt = th.user?.layout?.sidebar || th.layout?.sidebar || 'left';
  hideFor(th.hide);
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
