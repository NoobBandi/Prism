// HeroUI as a theme of Prism (../kit/README.md): its components and its default theme, from its own packages.
import fs from 'node:fs';

const S = './node_modules/@heroui/styles/dist';
const text = fs.readFileSync(new URL(`${S}/themes/default/variables.css`, import.meta.url), 'utf8');
/** The values of its default theme, for one mode. */
const values = (dark) => {
  const [common, light, night] = [text.indexOf(':root,'), text.indexOf('.light,'), text.indexOf('.dark,')];
  const own = `${text.slice(common, light)}${dark ? text.slice(night) : text.slice(light, night)}`;
  const all = {};
  for (const [, k, v] of own.matchAll(/--([\w-]+):\s*([^;]+);/g)) all[k] = v.trim();
  const read = (v) => (/^var\(--([\w-]+)\)$/.test(v) ? read(all[v.slice(6, -1)]) : v);
  return (k) => read(all[k]);
};
const colours = (dark) => {
  const v = values(dark);
  return {
    background: v('background'), sidebar: v('background'), surface: v('surface'), surfaceRaised: v('surface-secondary'), surfaceStrong: v('surface-tertiary'),
    text: v('foreground'), textMuted: v('muted'), placeholder: v('muted'), accent: v('accent'), onAccent: v('accent-foreground'), link: v('accent'), // (Prism writes with these: its light ones are grounds, too pale for words.)
    success: dark ? v('success') : 'oklch(0.5 0.14 150.81)', warning: dark ? v('warning') : 'oklch(0.53 0.12 72.33)', danger: dark ? v('danger') : 'oklch(0.53 0.2 25.74)',
    border: v('border'), code: v('surface-secondary'), codeHeader: v('surface-secondary'), userBubble: v('default'), composer: v('surface'), popover: v('overlay'), backdrop: 'rgb(0 0 0 / 0.5)', glow: v('background'), glow2: v('background'), radius: '12px',
  };
};
const [light, dark] = [colours(false), colours(true)];

export default {
  id: 'heroui',
  name: 'HeroUI',
  // Its index.css, but Tailwind looks only at the files that are used.
  css: `@layer theme, base, components, utilities;
@import "tailwindcss" source(none);
@import "tw-animate-css";
@import "${S}/base/base.css" layer(base);
@import "${S}/components/index.css" layer(components);
@import "${S}/themes/default/index.css" layer(theme);
@import "${S}/utilities/index.css";
@import "${S}/variants/index.css";
@layer base { :root { font-family: var(--ag-v2-font-sans); color: var(--foreground); } }`,
  // `exempt`: a dialog over a dialog. The first would make the second inert.
  host: { accent: ['--accent', '--accent-foreground'], exempt: 'data-react-aria-top-layer' },
  licences: ['tailwindcss', 'tw-animate-css', '@heroui/styles'],
  // A desktop app's sizes, not a web page's: the library's own measures, a step smaller (Prism's rows are 13px).
  extraCss: ':host { --spacing: 0.225rem; --text-xs: 0.71875rem; --text-sm: 0.8125rem; --text-base: 0.875rem; --text-lg: 1rem; }',
  styles: ['theme.css'],
  scale: { shadow: 0.6, radius: 1.3 },
  fonts: { title: '-apple-system, BlinkMacSystemFont, Segoe UI, PingFang TC, Microsoft JhengHei, sans-serif' },
  palettes: [{ id: 'default', name: 'HeroUI', light: { colors: light, swatch: [light.sidebar, light.background, light.accent] }, dark: { colors: dark, swatch: [dark.sidebar, dark.background, dark.accent] } }],
};
