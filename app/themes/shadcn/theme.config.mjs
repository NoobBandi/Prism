// shadcn/ui as a theme of Prism (../kit/README.md). Its components are in components/ui as its CLI adds them, its
// base colours in colors/ as its registry has them (https://ui.shadcn.com/r/colors/<name>.json).
import fs from 'node:fs';

const BASES = { neutral: '中性', zinc: '鋅灰', stone: '石灰', slate: '板岩', gray: '冷灰' };
const read = (name) => JSON.parse(fs.readFileSync(new URL(`colors/${name}.json`, import.meta.url), 'utf8')).cssVarsV4;
const vars = (o) => Object.entries(o).map(([k, v]) => `--${k}: ${v};`).join(' ');

/** What Prism itself takes from a base colour. */
const colours = (v, dark) => ({
  background: v.background, sidebar: v.sidebar, surface: v.card, surfaceRaised: v.muted, surfaceStrong: v.accent, text: v.foreground, textMuted: v['muted-foreground'], placeholder: v['muted-foreground'],
  accent: v.primary, onAccent: v['primary-foreground'], link: v.foreground, border: dark ? 'oklch(0.27 0 0)' : v.border, danger: v.destructive, code: v.muted, codeHeader: v.muted, userBubble: v.secondary, composer: v.background, popover: v.popover,
  backdrop: 'rgb(0 0 0 / 0.5)', glow: v.background, glow2: v.background, radius: '10px',
});

export default {
  id: 'shadcn',
  name: 'shadcn/ui',
  css: `@import "tailwindcss" source(none);
@import "tw-animate-css";
@custom-variant dark (&:is(.dark *));
@theme inline {
  --font-sans: var(--ag-v2-font-sans); --font-mono: var(--ag-v2-font-mono);
  --radius-sm: calc(var(--radius) * 0.6); --radius-md: calc(var(--radius) * 0.8); --radius-lg: var(--radius); --radius-xl: calc(var(--radius) * 1.4);
  ${Object.keys(read('neutral').light).filter((k) => k !== 'radius').map((k) => `--color-${k}: var(--${k});`).join(' ')}
}
@layer base { * { @apply border-border outline-ring/50; } :root { color: var(--foreground); font-family: var(--font-sans); } }
${Object.keys(BASES).map((n, i) => `${i ? `[data-style="${n}"]` : ':root'} { ${vars(read(n).light)} } ${i ? `.dark[data-style="${n}"]` : '.dark'} { ${vars(read(n).dark)} }`).join('\n')}`,
  rootish: ['\\[data-style\\b[^\\]]*\\]'],
  licences: ['tailwindcss', 'tw-animate-css'],
  host: { attributes: ['data-style'], accent: ['--primary', '--primary-foreground'] },
  // A desktop app's sizes, not a web page's: the library's own measures, a step smaller (Prism's rows are 13px).
  extraCss: ':host { --spacing: 0.225rem; --text-xs: 0.71875rem; --text-sm: 0.8125rem; --text-base: 0.875rem; --text-lg: 1rem; }',
  styles: ['theme.css'],
  scale: { shadow: 0.5 },
  fonts: { title: '-apple-system, BlinkMacSystemFont, Segoe UI, PingFang TC, Microsoft JhengHei, sans-serif' },
  palettes: Object.entries(BASES).map(([id, zh]) => {
    const { light, dark } = read(id);
    return { id, name: { 'zh-TW': zh, en: id[0].toUpperCase() + id.slice(1) }, light: { colors: colours(light), swatch: [light.sidebar, light.background, light.primary] }, dark: { colors: colours(dark, true), swatch: [dark.sidebar, dark.background, dark.primary] } };
  }),
};
