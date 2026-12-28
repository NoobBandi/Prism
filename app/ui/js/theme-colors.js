// Colours of a theme: what follows from the ones it gives, as Prism's CSS
// variables, and how well one reads on another.

import { getLang } from './i18n.js';

/** The accent colours offered for Prism and installed themes (and any other can be picked). */
export const ACCENTS = ['#3b82f6', '#14b8a6', '#22c55e', '#f59e0b', '#f97316', '#ef4444', '#ec4899', '#8b5cf6'].map((id) => ({ id, color: id }));

export const textOf = (name) => (typeof name === 'string' ? name : name?.[getLang()] || name?.en || name?.['zh-TW'] || '');

export const mix = (a, b, share) => `color-mix(in srgb, ${a}, ${b} ${share}%)`;
const tint = (c, share) => `color-mix(in srgb, ${c} ${share}%, transparent)`;
export const v = (name) => `var(--${name})`;

/** The variables that follow from the colours given; the rest stay the base's. */
export function derived(colors, dark) {
  const out = {};
  const bg = v('background');
  const fg = v('foreground');
  const has = (...names) => names.some((n) => colors[n]);
  if (has('background', 'text')) {
    Object.assign(out, {
      sidebar: dark ? mix(bg, '#000', 30) : mix(bg, fg, 5),
      'surface-1': dark ? mix(bg, fg, 4) : mix(bg, '#fff', 70),
      'surface-2': dark ? mix(bg, fg, 7) : mix(bg, fg, 3),
      'surface-3': dark ? mix(bg, fg, 11) : mix(bg, fg, 8),
      card: v('surface-1'),
      'secondary-foreground': mix(bg, fg, 80),
      'muted-foreground': mix(bg, fg, 64),
      placeholder: mix(bg, fg, 46),
      'hover-wash': tint(fg, 6),
      'active-wash': tint(fg, 10),
      border: tint(fg, 12),
      'border-etched': tint(fg, 8),
      'border-subtle': tint(fg, 7),
      'border-strong': tint(fg, 21),
      'code-bg': dark ? mix(bg, '#000', 30) : mix(bg, fg, 5),
      'code-header-bg': tint(fg, 4),
      'user-bubble-bg': tint(fg, 6),
      'code-paper': v('code-bg'),
      'bubble-paper': v('user-bubble-bg'),
    });
  } else if (has('surface')) {
    Object.assign(out, { 'surface-2': mix(v('surface-1'), fg, 4), 'surface-3': mix(v('surface-1'), fg, 8) });
  }
  if (has('background', 'text', 'surface', 'surfaceRaised', 'sidebar')) {
    Object.assign(out, {
      'composer-bg': v('surface-1'),
      // Where Prism's light look is plain white: a panel, a menu, the message box.
      paper: v('surface-1'),
      'float-bg': v('ag-cs-popover-bg'),
      'pc-fill': v('composer-bg'),
      'glass-bg': tint(v('surface-1'), 84),
      'popover-bg': tint(v(dark ? 'surface-2' : 'surface-1'), 96),
      'ag-cs-popover-bg': v(dark ? 'surface-2' : 'surface-1'),
      'ag-cs-tonal-0': v('sidebar'),
      'ag-cs-tonal-1': bg,
      'ag-cs-tonal-2': v('surface-1'),
      'ag-cs-tonal-3': v('surface-2'),
      'ag-cs-tonal-4': v('surface-3'),
      'ag-cs-tonal-wash': v('hover-wash'),
      'ag-cs-border-1': v('border-subtle'),
      'ag-cs-border-2': v('border'),
      'ag-v2-ripple-ink': v('muted-foreground'),
      'ag-v2-ripple-wave': fg,
      'chosen-wash': tint(fg, 7),
    });
  }
  if (colors.border) Object.assign(out, { 'border-etched': tint(colors.border, 70), 'border-subtle': tint(colors.border, 65), 'border-strong': mix(colors.border, fg, 18) });
  if (colors.accent) {
    const a = v('primary');
    Object.assign(out, {
      'primary-soft': tint(a, 14),
      'primary-border': tint(a, 40),
      link: mix(a, fg, 18),
      'focus-glow': `0 0 0 3px ${tint(a, 16)}`,
      'ag-cs-focus-halo-2': `0 0 0 2px ${tint(a, 28)}`,
      'ag-pool-claude': a,
      'ag-v2-heat-0': tint(fg, 5),
      'glow-1': a,
      'glow-2': mix(a, '#fff', 45),
    });
    [22, 40, 60, 80, 100].forEach((share, i) => (out[`ag-v2-heat-${i + 1}`] = tint(a, share)));
  }
  for (const name of ['success', 'warning', 'danger']) if (colors[name]) out[`${name}-soft`] = tint(v(name), 14);
  if (colors.danger) out['danger-foreground'] = inkOn(colors.danger);
  for (const [name, part] of [['success', 'add'], ['danger', 'del']]) {
    if (colors[name]) Object.assign(out, { [`ag-cs-diff-${part}-bg`]: tint(v(name), 12), [`ag-cs-diff-${part}-bar`]: v(name), [`ag-cs-diff-${part}-word`]: tint(v(name), 28) });
  }
  return out;
}

/** Any CSS colour as sRGB, read back from a pixel (`under`: what a translucent one lies on). */
export function rgb(color, under = '') {
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (under) {
    c.fillStyle = under;
    c.fillRect(0, 0, 1, 1);
  }
  c.fillStyle = color;
  c.fillRect(0, 0, 1, 1);
  return c.getImageData(0, 0, 1, 1).data;
}
export const luminance = (color, under) => {
  const [r, g, b] = [...rgb(color, under)].slice(0, 3).map((x) => (x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a, b, under) => {
  const [hi, lo] = [luminance(a, under), luminance(b, under)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** White or near black, whichever reads better on `color`. */
export const inkOn = (color) => (contrast(color, '#ffffff') >= contrast(color, '#111114') ? '#ffffff' : '#111114');

/** `color` moved toward black or white until it can be read on `bg`. */
function readable(color, bg) {
  const from = [...rgb(color)].slice(0, 3);
  const to = luminance(bg) < 0.18 ? 255 : 0;
  let out = color;
  for (let share = 0.05; contrast(out, bg) < 4.5 && share <= 1; share += 0.05) {
    out = `#${from.map((x) => Math.round(x + (to - x) * share).toString(16).padStart(2, '0')).join('')}`;
  }
  return out;
}

/** The style text of a chosen accent colour, over the colour style now shown. */
export function accentCss(accent, scope, mode) {
  const bg = getComputedStyle(document.getElementById('stage')).getPropertyValue('--background').trim();
  const primary = readable(accent, bg);
  const vars = { primary, 'primary-foreground': inkOn(primary), ...derived({ accent: primary }, mode === 'dark') };
  const values = Object.entries(vars).map(([k, value]) => `--${k}: ${value};`).join(' ');
  return `#stage[data-palette="${scope}"][data-theme="${mode}"][data-style] { ${values} }`;
}
