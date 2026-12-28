// An accent colour somebody picked: made readable where it is shown, and the variables that follow from it.

const mix = (a, b, share) => `color-mix(in srgb, ${a}, ${b} ${share}%)`;
const tint = (c, share) => `color-mix(in srgb, ${c} ${share}%, transparent)`;

/** Any CSS colour as sRGB, read back from a pixel. */
function rgb(color) {
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  c.fillStyle = color;
  c.fillRect(0, 0, 1, 1);
  return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3);
}
function luminance(color) {
  const [r, g, b] = rgb(color).map((x) => (x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/** White or near black, whichever reads better on `color`. */
const inkOn = (color) => (contrast(color, '#ffffff') >= contrast(color, '#111114') ? '#ffffff' : '#111114');

/** `color` moved toward black or white until it can be read on `bg`. */
function readable(color, bg) {
  const from = rgb(color);
  const to = luminance(bg) < 0.18 ? 255 : 0;
  let out = color;
  for (let share = 0.05; contrast(out, bg) < 4.5 && share <= 1; share += 0.05) {
    out = `#${from.map((x) => Math.round(x + (to - x) * share).toString(16).padStart(2, '0')).join('')}`;
  }
  return out;
}

/** The style text of an accent colour, over the colour style now shown. */
export function accentCss(accent, style, mode) {
  const bg = getComputedStyle(document.getElementById('stage')).getPropertyValue('--background').trim();
  const primary = readable(accent, bg);
  const p = 'var(--primary)';
  const vars = {
    primary,
    'primary-foreground': inkOn(primary),
    'primary-soft': tint(p, 14),
    'primary-border': tint(p, 40),
    link: mix(p, 'var(--foreground)', 18),
    'focus-glow': `0 0 0 3px ${tint(p, 16)}`,
    'ag-cs-focus-halo-2': `0 0 0 2px ${tint(p, 28)}`,
  };
  [22, 40, 60, 80, 100].forEach((share, i) => (vars[`ag-v2-heat-${i + 1}`] = tint(p, share)));
  return `.ag-v2-stage#stage[data-palette="${style}"][data-theme="${mode}"] { ${Object.entries(vars).map(([k, v]) => `--${k}: ${v};`).join(' ')} }`;
}
