// The person's own themes (the list_themes command): what their colour names
// mean in Prism's CSS variables, and the style text of one variant. They are
// data and CSS only; themes/README.md is for their authors.

import { ACCENTS, mix, v, derived, rgb, luminance, contrast, inkOn } from './theme-colors.js';

/** A theme's colour names → the variables of styles/prism/v2-tokens.css they set. */
export const COLORS = {
  background: ['background', 'content'],
  sidebar: ['sidebar'],
  surface: ['surface-1', 'card'],
  surfaceRaised: ['surface-2'],
  surfaceStrong: ['surface-3'],
  text: ['foreground'],
  textSecondary: ['secondary-foreground'],
  textMuted: ['muted-foreground'],
  placeholder: ['placeholder'],
  accent: ['primary'],
  onAccent: ['primary-foreground'],
  link: ['link'],
  success: ['success'],
  warning: ['warning'],
  danger: ['danger'],
  border: ['border'],
  code: ['code-bg', 'code-paper'],
  codeHeader: ['code-header-bg'],
  userBubble: ['user-bubble-bg', 'bubble-paper'],
  composer: ['composer-bg', 'pc-fill'],
  popover: ['popover-bg', 'ag-cs-popover-bg', 'float-bg'],
  backdrop: ['scrim'],
  radius: ['ag-v2-radius'],
  glow: ['glow-1'],
  glow2: ['glow-2'],
  syntaxKeyword: ['tk-k'],
  syntaxString: ['tk-s'],
  syntaxNumber: ['tk-n'],
  syntaxFunction: ['tk-f'],
  syntaxType: ['tk-t'],
  syntaxComment: ['tk-c'],
};

/** What a built-in palette sets, read from Prism's own token sheet. */
function baseRule(base, mode) {
  const want = `.ag-v2-stage[data-palette="${base}"][data-theme="${mode}"]`;
  const sheet = [...document.styleSheets].find((s) => s.href?.endsWith('styles/prism/v2-tokens.css'));
  return [...(sheet?.cssRules || [])].find((r) => r.selectorText?.split(',').some((s) => s.trim() === want))?.style;
}

// A command to approve is text on one of these.
const UNDER_TEXT = ['surface', 'surfaceRaised', 'surfaceStrong', 'code', 'codeHeader', 'composer', 'popover', 'userBubble'];

// What is written with: these are never see-through, so that what was measured is what one sees.
const INKS = ['text', 'textSecondary', 'textMuted', 'placeholder', 'link', 'onAccent', 'success', 'warning', 'danger', 'syntaxKeyword', 'syntaxString', 'syntaxNumber', 'syntaxFunction', 'syntaxType', 'syntaxComment'];
/** `color` as it looks on `under`. */
const laid = (color, under) => `#${[...rgb(color, under)].slice(0, 3).map((x) => x.toString(16).padStart(2, '0')).join('')}`;

/** The colours of a theme that can be used, and the text colour with them: one
 *  that hides text (a contrast under 3) is left out, as if it weren't given. */
export function usable(colors, base) {
  const out = { ...colors };
  const bg = laid(colors.background || base.background, base.background);
  if (out.background) out.background = bg;
  for (const name of INKS) if (out[name]) out[name] = laid(out[name], name === 'onAccent' && out.accent ? laid(out.accent, bg) : bg);
  if (out.text && contrast(out.text, bg) < 3) delete out.text;
  const text = out.text || (contrast(base.text, bg) >= 4.5 ? base.text : inkOn(bg));
  for (const name of UNDER_TEXT) if (out[name] && contrast(text, laid(out[name], bg)) < 3) delete out[name];
  // The words on "Allow", and those of a command in its colours.
  if (out.onAccent && (!out.accent || contrast(out.onAccent, laid(out.accent, bg)) < 3)) delete out.onAccent;
  const paper = [bg, out.code, out.surface].filter(Boolean).map((c) => laid(c, bg));
  for (const name of INKS.slice(6)) if (out[name] && paper.some((c) => contrast(out[name], c) < 2)) delete out[name];
  for (const name of ['textSecondary', 'placeholder', 'textMuted']) {
    const least = name === 'textSecondary' ? 3 : 2;
    if (out[name] && [bg, out.code, out.composer].some((c) => c && contrast(out[name], c, bg) < least)) delete out[name];
  }
  return { colors: out, text };
}

// Prism's code colours (styles/chat.css).
const SYNTAX = {
  dark: { 'tk-k': '#c4a3f7', 'tk-s': '#efc07a', 'tk-n': '#f2949f', 'tk-f': '#8ab4ff', 'tk-t': '#7fd4e6', 'tk-p': '#b9c6e6', 'tk-d': '#f2b84b' },
  light: { 'tk-k': '#7c4fc0', 'tk-s': '#9a6200', 'tk-n': '#c2475a', 'tk-f': '#2f6fe0', 'tk-t': '#0f7894', 'tk-p': '#3d4a6b', 'tk-d': '#b07400' },
};
const GROUNDS = ['background', 'sidebar', 'surface-1', 'surface-2', 'code-bg', 'composer-bg', 'popover-bg', 'user-bubble-bg'];
// What the text colours a theme leaves out must reach, and what they move toward.
const LEGIBLE = { 'secondary-foreground': 4.5, 'muted-foreground': 4.5, placeholder: 3, link: 4.5, success: 4.5, warning: 4.5, danger: 4.5 };
const GREYS = ['secondary-foreground', 'muted-foreground', 'placeholder'];

/** Makes the text colours in `vars` that the theme didn't choose readable on its own backgrounds. */
function legible(vars, colors, from, mode) {
  if (!['background', 'text', ...UNDER_TEXT].some((n) => colors[n])) return;
  const chosen = new Set(Object.keys(colors).flatMap((n) => COLORS[n] || []));
  const full = (value) => String(value).replace(/var\(--([\w-]+)\)/g, (_, n) => full(vars[n] ?? from.getPropertyValue(`--${n}`).trim()));
  const get = (name) => full(v(name));
  const bg = get('background');
  const move = (name, start, grounds, least, to) => {
    const worst = (c) => Math.min(...grounds.map((g) => contrast(c, g, bg)));
    if (worst(start) >= least) return;
    const [a, b] = [rgb(start, bg), rgb(to, bg)];
    for (let share = 0.05; share < 1.01; share += 0.05) {
      vars[name] = `#${[0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * share).toString(16).padStart(2, '0')).join('')}`;
      if (worst(vars[name]) >= least) return;
    }
  };
  const grounds = GROUNDS.map(get);
  const far = luminance(bg) < 0.18 ? '#ffffff' : '#000000';
  for (const [name, least] of Object.entries(LEGIBLE)) {
    if (!chosen.has(name)) move(name, get(name), grounds, least, GREYS.includes(name) ? get('foreground') : far);
  }
  const code = [get('code-bg'), get('surface-1')];
  for (const [name, value] of Object.entries(SYNTAX[mode])) if (!chosen.has(name)) move(name, value, code, 4.5, far);
  // (A comment has the colour of a placeholder, but is there to be read.)
  if (!chosen.has('tk-c')) move('tk-c', get('placeholder'), code, 4.5, get('foreground'));
}

const SCALE = { radius: 'radius-scale', text: 'text-scale', motion: 'motion-speed', space: 'space-scale', line: 'line-scale', shadow: 'shadow-scale' };
/** A box-shadow with its soft parts `n` times as large; the lines in it stay. */
const scaledShadow = (value, n) => value.split(/,(?![^(]*\))/).map((x) => {
  const blur = x.replace(/\([^)]*\)/g, '').match(/-?[\d.]+(?:px)?(?=\s|$)/g)?.[2];
  return parseFloat(blur) >= 3 && !/inset/.test(x) ? x.replace(/(-?[\d.]+)px/g, (_, v) => `${+(v * n).toFixed(2)}px`) : x;
}).join(',');

/** What an installed theme's own pictures draw: only data, no code of its (parts.js). */
function pictures({ icons, logos }) {
  const own = {};
  const px = (size) => `width:${size}px;height:${size}px;flex:none;display:inline-block`;
  if (icons) own.icon = { draw() {}, markup: ({ name, size, cls }) => Object.hasOwn(icons, name) && `<span class="pr-ico is-own ${cls || ''}" aria-hidden="true" style="${px(size)};background:currentColor;-webkit-mask:url(${icons[name]}) center/contain no-repeat;mask:url(${icons[name]}) center/contain no-repeat"></span>` };
  if (logos) own.logo = { draw() {}, markup: ({ names, size }) => { const n = names.find((x) => Object.hasOwn(logos, x)); return n && `<img class="pr-logo is-own" alt="" draggable="false" src="${logos[n]}" style="${px(size)};object-fit:contain">`; } };
  return own.icon || own.logo ? own : null;
}

/** The style text of one colour style in one mode: its colours over the base's, then (`own`) its own fonts and CSS. */
export function userCss(th, palette, mode, own = true) {
  const from = baseRule(palette.base, mode);
  const of = (name) => from?.getPropertyValue(name).trim();
  const { colors, text } = from ? usable(palette[mode].colors, { background: of('--background'), text: of('--foreground') }) : palette[mode];
  const vars = derived(colors, mode === 'dark');
  // Colours that are needed to read what was given.
  if (colors.accent && !colors.onAccent) vars['primary-foreground'] = inkOn(colors.accent);
  if (colors.background && text) vars.foreground = text;
  // Prism's own small marks run through its spectrum: here they are the accent's.
  if (colors.accent) for (const k of ['p1', 'p2', 'p3', 'p4']) vars[k] = colors.accent;
  for (const [name, value] of Object.entries(colors)) for (const to of COLORS[name] || []) vars[to] = value;
  if (from) legible(vars, colors, from, mode);
  for (const [name, n] of Object.entries(th.user.scale || {})) vars[SCALE[name]] = n;
  // (The two built-in shadows are values of the base, not lengths in the style sheets.)
  if (th.user.scale?.shadow != null) for (const k of ['elevation-1', 'elevation-2']) vars[k] = scaledShadow(of(`--${k}`) || '', th.user.scale.shadow);
  const fonts = (own && th.user.fonts) || {}; // (one of signs could make a command unreadable)
  if (fonts.text) vars['font-sans'] = vars['ag-v2-font-sans'] = vars['font-control'] = fonts.text;
  if (fonts.code) vars['ag-v2-font-mono'] = fonts.code;
  if (fonts.title || fonts.text) vars['ag-v2-font-serif'] = fonts.title || fonts.text;
  const { sidebarWidth, width } = th.user.layout || {};
  if (sidebarWidth) vars['pr-panel-w'] = `${sidebarWidth}px`;
  if (width) vars['chat-width'] = `${width}px`;
  const values = Object.entries(vars).map(([k, value]) => `--${k}: ${value};`).join(' ');
  return `#stage[data-palette="${th.id}"] { ${from?.cssText || ''} ${values} }\n${own ? `${th.user.css}${palette.css}` : ''}`;
}

/** The entry of THEMES for an installed theme. `prism` gives the swatch colours a style leaves out. */
export function userEntry(theme, prism) {
  const palettes = theme.palettes.map((p) => {
    const like = prism.palettes.find((b) => b.id === p.base);
    const out = { id: p.id, name: p.name || (theme.palettes.length > 1 ? p.id : theme.name), base: p.base, preset: like.preset, css: p.css };
    for (const mode of ['dark', 'light']) {
      if (!p[mode]) continue;
      const { colors, swatch } = p[mode];
      out[mode] = {
        colors,
        swatch: swatch || [
          colors.background || like[mode].swatch[0],
          colors.surface || (colors.background ? mix(colors.background, colors.text || (mode === 'dark' ? '#fff' : '#000'), 6) : like[mode].swatch[1]),
          colors.accent || like[mode].swatch[2],
        ],
      };
    }
    return out;
  });
  return { id: `user-${theme.id}`, name: theme.name, accents: ACCENTS, custom: true, user: { themeId: theme.id, css: theme.css, scale: theme.scale, layout: theme.layout, fonts: theme.fonts, home: theme.home, pictures: pictures(theme) }, hide: theme.hide, palettes };
}
