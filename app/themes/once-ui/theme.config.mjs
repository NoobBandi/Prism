// Once UI as a theme of Prism (../kit/README.md): its components, and its own colour schemes from its own tokens.
import fs from 'node:fs';

const D = './node_modules/@once-ui-system/core/dist';
const tokens = fs.readFileSync(new URL(`${D}/css/tokens.css`, import.meta.url), 'utf8');
/** One step of one of its colour schemes. */
const step = (scheme, n) => new RegExp(`--scheme-${scheme}-${n}: ?([^;}]+)`).exec(tokens)[1];

// Its schemes that go together: [id, name, brand, accent, neutral].
const STYLES = [
  ['cyan', '青', 'Cyan', 'cyan', 'blue', 'gray'],
  ['violet', '紫', 'Violet', 'violet', 'magenta', 'dusk'],
  ['emerald', '翠綠', 'Emerald', 'emerald', 'aqua', 'mint'],
  ['orange', '橙', 'Orange', 'orange', 'red', 'sand'],
  ['pink', '粉', 'Pink', 'pink', 'violet', 'rose'],
];
/** What its roles are made of, in each mode (tokens.css: page-background, neutral-background-*, …). */
const colours = (brand, neutral, dark) => {
  const n = (x) => step(neutral, x);
  const b = (x) => step(brand, x);
  return dark
    ? { background: n(100), sidebar: n(100), surface: n(200), surfaceRaised: n(200), surfaceStrong: n(300), text: '#ffffff', textMuted: n(700), placeholder: n(700), accent: b(500), onAccent: '#ffffff', link: b(700), border: n(300), code: n(200), codeHeader: n(200), userBubble: n(300), composer: n(200), popover: n(200), success: step('green', 700), warning: step('yellow', 700), danger: step('red', 700), backdrop: 'rgb(0 0 0 / 0.6)', glow: n(100), glow2: n(100), radius: '12px' }
    : { background: n(1200), sidebar: n(1200), surface: '#ffffff', surfaceRaised: n(1000), surfaceStrong: n(800), text: n(100), textMuted: n(400), placeholder: n(400), accent: b(500), onAccent: '#ffffff', link: b(400), border: n(900), code: n(1000), codeHeader: n(1000), userBubble: n(1000), composer: '#ffffff', popover: '#ffffff', success: step('green', 400), warning: step('yellow', 400), danger: step('red', 400), backdrop: 'rgb(0 0 0 / 0.4)', glow: n(1200), glow2: n(1200), radius: '12px' };
};
const swatch = (c) => [c.surface, c.surfaceRaised, c.accent];

export default {
  id: 'once-ui',
  name: 'Once UI',
  css: `@import "${D}/css/tokens.css"; @import "${D}/css/styles.css";
:root { --font-body: var(--ag-v2-font-sans); --font-heading: var(--ag-v2-font-sans); --font-label: var(--ag-v2-font-sans); --font-code: var(--ag-v2-font-mono); }
.kit-face * { color: #fff !important; }
/* (Its border has no colour of its own: it took the text's.) */
[role="progressbar"] { border-width: 0 !important; }
/* A desktop app's sizes, not a web page's: its own steps of type, each a little smaller (its scaling, below, is of room only). */
:root { --font-size-body-xs: 0.71875rem; --font-size-body-s: 0.8125rem; --font-size-body-m: 0.875rem; --font-size-body-l: 1rem; --font-size-label-xs: 0.71875rem; --font-size-label-s: 0.8125rem; --font-size-label-m: 0.8125rem; --font-size-label-l: 0.875rem; --font-size-code-xs: 0.71875rem; --font-size-code-s: 0.78125rem; --font-size-heading-xs: 0.8125rem; --font-size-heading-s: 0.875rem; --font-size-heading-m: 0.9375rem; --font-size-heading-l: 1.125rem; }`,
  host: {
    attributes: ['data-style'],
    exempt: 'data-overlay-exempt',
    inside: {
      all: { 'data-solid': 'color', 'data-solid-style': 'flat', 'data-border': 'playful', 'data-surface': 'filled', 'data-transition': 'all', 'data-scaling': '90', 'data-density': 'compact' },
      by: Object.fromEntries(STYLES.map(([id, , , brand, accent, neutral]) => [id, { 'data-brand': brand, 'data-accent': accent, 'data-neutral': neutral }])),
    },
  },
  styles: ['theme.css'],
  scale: { shadow: 0.5, radius: 1.1 },
  fonts: { title: '-apple-system, BlinkMacSystemFont, Segoe UI, PingFang TC, Microsoft JhengHei, sans-serif' },
  palettes: STYLES.map(([id, zh, en, brand, , neutral]) => {
    const [light, dark] = [colours(brand, neutral, false), colours(brand, neutral, true)];
    return { id, name: { 'zh-TW': zh, en }, light: { colors: light, swatch: swatch(light) }, dark: { colors: dark, swatch: swatch(dark) } };
  }),
};
