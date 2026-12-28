// Builds app/ui/themes/yunui/<area>.gen.css for every map/<area>.mjs: the styles of real YunUI components
// (pinned to a commit in package.json) on Prism's own controls,
// as those files pair them. Prism's markup and scripts stay as they are.
//
//   npm run build      write the files, and parts.js (parts.mjs)
//   npm run build:css  only these files (or some: npm run build:css -- <area> …)
//   npm run update  pin YunUI's newest commit (or: npm run update -- <commit|tag>), then build
//   npm run check   fail if a file is out of date, or a control in a map
//                   is gone from Prism's UI (run after merging upstream)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const ui = path.join(here, '../../ui');
const checking = process.argv.includes('--check');
const asked = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const areas = fs.readdirSync(path.join(here, 'map')).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4)).filter((a) => !asked.length || asked.includes(a)).sort();

// Dialogs, menus and tooltips only exist in a page: render into one.
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
for (const k of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'NodeFilter', 'MutationObserver', 'getComputedStyle', 'DocumentFragment', 'CustomEvent', 'Event', 'KeyboardEvent', 'HTMLInputElement', 'HTMLFormElement', 'SVGElement']) globalThis[k] = k === 'window' ? dom.window : dom.window[k];
dom.window.HTMLCanvasElement.prototype.getContext = () => null;
globalThis.requestAnimationFrame = (f) => setTimeout(() => f(Date.now()), 0);
globalThis.cancelAnimationFrame = clearTimeout;
const idle = class { observe() {} unobserve() {} disconnect() {} };
globalThis.ResizeObserver = dom.window.ResizeObserver = idle;
globalThis.IntersectionObserver = dom.window.IntersectionObserver = idle;
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });

const { default: postcss } = await import('postcss');
const { default: tailwind } = await import('@tailwindcss/postcss');
const { createRoot } = await import('react-dom/client');
const pkg = path.join(here, 'node_modules/@yuhuanowo/yunui');
const commit = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).devDependencies['@yuhuanowo/yunui'].split('#')[1] || '';
const version = `${JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version} (${commit.slice(0, 7)})`;

const SCOPE = '#stage[data-palette="yunui"]';
const DARK = `${SCOPE}[data-theme="dark"]`;
const LOOK = /^(background|border|box-shadow|color$|outline|--tw-(shadow|ring|inset|border|outline|gradient))/;
// Where an element stands, and how much room it takes of its neighbours.
const PLACE = /^(position|top|right|bottom|left|inset|z-index|margin|translate|transform|scale|rotate|width|min-width|max-width|max-height|justify-content|flex($|-grow|-shrink|-basis|-direction|-wrap)|display|grid|order|align-self|justify-self|overflow|white-space|text-overflow|animation|visibility|opacity|pointer-events|--tw-(translate|scale|rotate|enter|exit))/;

/** Renders the YunUI component of a map entry and hands its element to `read`. */
async function withElement({ to, from, pick }, read) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  root.render(from);
  let el = null;
  for (let i = 0; i < 40 && !el; i++) {
    await new Promise((r) => setTimeout(r, 5));
    el = pick ? document.querySelector(`body ${pick}`) : host.firstElementChild;
  }
  if (!el?.classList.length) throw new Error(`YunUI ${version}: no element or no classes for ${to}${pick ? ` (${pick})` : ''}`);
  const got = read(el);
  root.unmount();
  await new Promise((r) => setTimeout(r, 5));
  document.body.replaceChildren();
  return got;
}

// Everything YunUI's stylesheet has, compiled for the package's own classes.
const source = `@layer theme, base, components, utilities;
@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/utilities.css" layer(utilities) source(none);
@import "@yuhuanowo/yunui/css";
@source "./node_modules/@yuhuanowo/yunui/dist";`;
const sheet = (await postcss([tailwind({ base: here, optimize: { minify: false } })]).process(source, { from: path.join(here, 'theme.css') })).root;

const esc = (c) => `.${c.replace(/^(\d)/, '\\3$1 ').replace(/[^\w\\ -]/g, (m) => `\\${m}`)}`;
const insideKeyframes = (n) => { for (let p = n.parent; p; p = p.parent) if (/keyframes$/.test(p.name || '')) return true; return false; };

const LAYERS = ['theme', 'base', 'components', 'utilities'];
const layerOf = (n) => { for (let p = n.parent; p; p = p.parent) if (p.name === 'layer') return LAYERS.indexOf(p.params.split('.')[0]); return LAYERS.length; };
// What the pointer, the keyboard or `disabled` changes, and the parts of an element.
const STATE = /:not\(:(?:disabled|hover|active)\)|::?(?:before|after|placeholder|selection|-webkit-[\w-]+)|:(?:hover|focus-visible|focus-within|focus|active|disabled|enabled)(?![\w-])/g;

/** Whether YunUI's rule is about `el`, as it stands now: its state and part, theme and weight. */
function about(el, selector, names) {
  if (!names.some((c) => selector.includes(c))) return null;
  // YunUI's opt-ins: a brand colour, and true black.
  const plain = selector.replace(/:where\([^)]*\)/g, '');
  const brand = /data-accent-source/.test(plain);
  const black = /true-black(?!\s*[,*)])/.test(plain);
  const dark = /\.dark\b|\[data-theme="?dark"?\]/.test(selector);
  const states = selector.match(STATE) || [];
  const still = selector.replace(STATE, '');
  // The state of another element (a hovered parent) has no counterpart in Prism.
  if (states.length && !selector.endsWith(states.at(-1)) && !/^[^ >+~]*$/.test(selector.slice(selector.indexOf(states[0])).replace(/\([^)]*\)/g, ''))) return null;
  document.documentElement.className = `${dark ? 'dark' : ''} ${black ? 'true-black' : ''}`;
  if (brand) document.documentElement.setAttribute('data-accent-source', 'brand');
  else document.documentElement.removeAttribute('data-accent-source');
  try { if (!el.matches(still)) return null; } catch { return null; }
  const flat = selector.replace(/:where\([^)]*\)/g, '').replace(/\\./g, '_');
  return { dark, brand, black, states: states.join(''), weight: (flat.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):(?!not|is|where)[\w-]+/g) || []).length };
}

// The variables those rules use, and what they are made of: renamed, so they
// can't meet Prism's own (--success, --code-bg … exist in both).
const light = new Map();
const dark = new Map();
/** Said only for some (less motion, a coarse pointer): not what holds for everybody. */
const conditional = (rule) => { for (let p = rule.parent; p; p = p.parent) if (p.type === 'atrule' && p.name === 'media') return true; return false; };
sheet.walkRules((rule) => {
  if (insideKeyframes(rule) || conditional(rule)) return;
  const is = (re) => rule.selectors.some((s) => re.test(s.trim()));
  const into = is(/^(:root)?(\.dark|\[data-theme="dark"\])$/) ? dark : is(/^(:root|:host)$/) ? light : null;
  if (into) rule.walkDecls(/^--(?!tw-)/, (d) => into.set(d.prop, d.value));
});

// What only a brand colour declares (--brand-ink, --fill-ink …).
const branded = new Map();
const brandedDark = new Map();
sheet.walkRules((rule) => {
  const into = rule.selector === '[data-accent-source="brand"]' ? branded : rule.selector.startsWith('[data-accent-source="brand"]:is(.dark') ? brandedDark : null;
  if (into) rule.walkDecls(/^--/, (d) => into.set(d.prop, d.value));
});
if (!branded.size || !brandedDark.size) throw new Error(`YunUI ${version} has no [data-accent-source="brand"] rules`);

/** The YunUI variables in `texts`, and what those are made of, as CSS (`rename`: under names of their own). */
const rename = (text) => String(text).replace(/--(?!tw-|yunui-theme-)([\w-]+)/g, (all, v) => ([light, dark, branded].some((vars) => vars.has(`--${v}`)) ? `--yunui-theme-${v}` : all));
function variables(texts) {
  const used = new Set();
  const need = (text) => {
    for (const [, v] of String(text).matchAll(/var\(\s*(--(?!tw-)[\w-]+)/g)) {
      if (used.has(v)) continue;
      used.add(v);
      need(light.get(v) ?? '');
      need(dark.get(v) ?? '');
    }
  };
  texts.forEach(need);
  const block = (sel, vars) => `${sel} {\n${[...used].filter((v) => vars.has(v)).sort().map((v) => `  ${rename(v)}: ${rename(vars.get(v))};`).join('\n')}\n}\n`;
  return { css: block(SCOPE, light) + block(DARK, dark), missing: [...used].filter((v) => !light.has(v) && !dark.has(v)) };
}
/** Writes a file, or with --check says whether it is as it should be. */
function put(target, css, done) {
  if (!checking) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, css);
  } else if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== css) {
    console.error(`${path.basename(target)} is out of date: npm run build`);
    process.exitCode = 1;
    return;
  }
  console.log(`${done} from YunUI ${version} (${Math.round(css.length / 1024)} KB)`);
}

if (!asked.length || asked.includes('tokens')) {
  const { default: tokens } = await import('./tokens.mjs');
  const { css, missing } = variables(Object.values(tokens));
  if (missing.length) throw new Error(`YunUI ${version} has no ${missing.join(', ')} (tokens.mjs)`);
  put(path.join(ui, 'themes/yunui/tokens.gen.css'), `/* Generated by app/themes/yunui (tokens.mjs, npm run build) from YunUI ${version}. Do not edit. */
${css}${SCOPE} {\n${Object.entries(tokens).map(([k, v]) => `  ${k}: ${rename(v)};`).join('\n')}\n}\n`, `tokens: ${Object.keys(tokens).length} colours`);
}

const prismKeyframes = new Set(fs.readdirSync(path.join(ui, 'styles'), { recursive: true }).filter((f) => f.endsWith('.css')).flatMap((f) => [...fs.readFileSync(path.join(ui, 'styles', f), 'utf8').matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1])));

// (Not indented: one round for each area.)
for (const area of areas) {
const target = path.join(ui, `themes/yunui/${area}.gen.css`);
const { default: map } = await import(`./map/${area}.mjs`);
const out = postcss.root();
const report = [];
for (const m of map) {
  const arrow = /[.-]select$/.test(m.to); // Prism draws a select's arrow as its background
  const pseudo = m.to.match(/::\w+$/)?.[0] || '';
  const to = m.to.slice(0, m.to.length - pseudo.length);
  const rules = [];
  let inline = [];
  const classes = await withElement(m, (el) => {
    const names = [...el.classList].map(esc);
    sheet.walkRules((rule) => {
      if (insideKeyframes(rule)) return;
      for (const s of rule.selectors) {
        const hit = about(el, s, names);
        if (!hit || (pseudo && /::?(before|after|placeholder)/.test(hit.states))) continue;
        // Order alone decides from here on (see the sort), so nothing below adds weight.
        const part = hit.states.match(/::?(before|after|placeholder|selection|-webkit-[\w-]+)/)?.[0] || '';
        const state = hit.states.replace(part, '');
        const when = `${hit.brand ? ':where([data-brand])' : ''}${hit.black ? ':where(.true-black)' : ''}${hit.dark ? ':where([data-theme="dark"])' : ''}`;
        const node = rule.clone({ selectors: [`${SCOPE}${when} ${to}${state ? `:where(${state})` : ''}${part}${pseudo}`] });
        rules.push({ rule, node, layer: layerOf(rule), weight: hit.weight, at: rules.length });
      }
    });
    // Sizes a component sets on the element itself.
    inline = (m.also || []).map((k) => [k, el.style.getPropertyValue(k)]).filter(([, v]) => v);
    // (For the comment. Some components add these only after a moment.)
    return [...el.classList].filter((c) => !/transition|duration|\bease/.test(c));
  });
  rules.sort((a, b) => a.layer - b.layer || a.weight - b.weight || a.at - b.at);
  out.append(postcss.comment({ text: `${m.to}  ←  ${classes.join(' ').replace(/\*\//g, '')}` }));
  out.append(postcss.parse(`${SCOPE} ${m.to} { box-sizing: border-box; box-shadow: none; -webkit-backdrop-filter: none; backdrop-filter: none; ${arrow ? '' : 'background-image: none;'} ${/seg|pill|mini|btn/.test(m.to) ? 'border: 0 solid transparent;' : ''} ${inline.map(([k, v]) => `${k}: ${v};`).join(' ')} ${m.extra || ''} }`));
  let n = 0;
  for (const { rule, node: inner } of rules) {
    let node = inner;
    // A ::before or ::after is YunUI's own drawing, placed in its element: it
    // needs that element to be `position: relative`, else only its paint.
    const own = /::?(before|after)$/.test(node.selectors[0]);
    const drop = m.look || (m.fit && own && !/position: relative/.test(m.extra)) ? (p) => !LOOK.test(p) : m.fit && !own ? (p) => PLACE.test(p) : null;
    if (drop) node.walkDecls((d) => { if (drop(d.prop) && !m.also?.includes(d.prop)) d.remove(); });
    if (arrow) node.walkDecls('background', (d) => { d.prop = 'background-color'; });
    if (!node.nodes.length) continue;
    for (let p = rule.parent; p?.type === 'atrule'; p = p.parent) {
      if (p.name === 'layer') continue;
      const wrap = p.clone({ nodes: [] });
      wrap.append(node);
      node = wrap;
    }
    out.append(node);
    n++;
  }
  if (!n) throw new Error(`YunUI ${version}: no styles found for ${m.to}`);
  report.push(`${String(n).padStart(3)} rules  ${m.to}`);
}

// The animations those rules play. Names are the page's: one that Prism has too would change Prism's.
const played = new Set();
out.walkDecls(/^(animation|animation-name|--.*animat.*)$/, (d) => { for (const w of `${d.value} ${light.get(d.value.match(/var\((--[\w-]+)/)?.[1]) || ''}`.match(/[\w-]+/g) || []) played.add(w); });
sheet.walkAtRules(/keyframes$/, (k) => {
  if (!played.has(k.params) || out.nodes.some((n) => n.name === k.name && n.params === k.params)) return;
  if (prismKeyframes.has(k.params)) throw new Error(`Prism has an animation called ${k.params} too`);
  out.append(k.clone());
});
const vars = [];
out.walkDecls((d) => { vars.push(d.value); d.value = rename(d.value); });
// Every value that follows the theme is worked out again where the theme is set.
const tw = new Set([...out.toString().matchAll(/--tw-[\w-]+/g)].map((m) => m[0]));
const properties = [];
sheet.walkAtRules('property', (a) => { if (tw.has(a.params)) properties.push(a.toString()); });

const css = `/* Generated by app/themes/yunui (map/${area}.mjs, npm run build) from YunUI ${version}
   (https://github.com/YuhuanStudio/YunUI, Apache-2.0) and Tailwind CSS (MIT). Do not edit. */
${variables(vars).css}${out.toString()}\n${[...new Set(properties)].join('\n')}\n`;

// Controls that Prism's UI no longer has.
const scripts = fs.readdirSync(path.join(ui, 'js'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(ui, 'js', f), 'utf8')).join('\n');
const gone = [...new Set(map.flatMap((m) => [...m.to.matchAll(/\.((?:pr|pv|gp|gf|ig|cg|ag-v2)-[\w-]+)/g)].map((x) => x[1])))].filter((c) => !new RegExp(`\\b${c}\\b`).test(scripts));
if (gone.length) { console.error(`Not in Prism's UI any more: ${gone.join(', ')} (map/${area}.mjs)`); process.exitCode = 1; }

if (asked.length && !checking) console.log(report.join('\n'));
put(target, css, `${area}: ${map.length} controls`);
}
// ── Colour presets, palettes and true black (palettes.gen.css and .js) ──────
// YunUI switches these with attributes and a class on the page; here they are
// on Prism's stage, and only the variables that change are written.
{
const themeDir = path.join(ui, 'themes/yunui');
const declsOf = (selector, only = () => true) => {
  const out = new Map();
  // (Some rules say it of the page's root: `:root.true-black`.)
  sheet.walkRules((r) => { if (r.selectors.some((x) => x.replace(/^:root(?=[.[])/, '') === selector) && r.selectors.every(only)) r.walkDecls(/^--/, (d) => out.set(d.prop, d.value)); });
  if (!out.size) throw new Error(`YunUI ${version} has no ${selector}`);
  return out;
};
const black = declsOf('.true-black', (s) => /true-black/.test(s)); // only what true black alone says
const { prism, controls } = await import('./tokens.mjs');
const { YUNUI_PALETTES, YUNUI_THEME_PRESETS } = await import('@yuhuanowo/yunui/theme');
const names = await import('./names.mjs');
// (All gray is the default monochrome again.)
const presets = Object.entries(YUNUI_THEME_PRESETS).filter(([, p]) => ![p.brand, p.accent, p.neutral].every((c) => c === 'gray'));

/** `from` and every YunUI variable they are made of. */
function closure(from) {
  const out = new Set();
  const need = (text) => {
    for (const [, v] of String(text).matchAll(/var\(\s*(--(?!tw-)[\w-]+)/g)) {
      if (out.has(v)) continue;
      out.add(v);
      need(light.get(v) ?? '');
      need(dark.get(v) ?? '');
      need(black.get(v) ?? '');
      need(branded.get(v) ?? '');
      need(brandedDark.get(v) ?? '');
    }
  };
  from.forEach(need);
  return out;
}
const referenced = fs.readdirSync(themeDir).filter((f) => f.endsWith('.gen.css') && f !== 'palettes.gen.css')
  .flatMap((f) => [...fs.readFileSync(path.join(themeDir, f), 'utf8').matchAll(/var\(\s*--yunui-theme-([\w-]+)/g)].map((m) => `--${m[1]}`));
const used = closure(referenced.map((v) => `var(${v})`));

const block = (selector, entries) => (entries.length ? `${selector} {\n${entries.map(([k, v]) => `  ${rename(k)}: ${rename(v)};`).join('\n')}\n}\n` : '');
const changed = [...branded].filter(([k]) => used.has(k));
const changedDark = [...brandedDark].filter(([k]) => used.has(k));
const WHEN = `${SCOPE}[data-accent-source="brand"][data-brand]`;
const IN = { all: '', light: '[data-theme="light"]', dark: '[data-theme="dark"]', black: '[data-theme="dark"].true-black' };
const tokensOf = [...Object.values(controls).flatMap(Object.values)].flatMap((m) => Object.values(m)).map((v) => `var(${v})`);
const needed = closure([...[...changed, ...changedDark].map(([, v]) => v), ...tokensOf, ...Object.values(prism).flatMap(Object.values)]);
// YunUI's semantic tokens (the flat variables are the areas' own, the steps the palettes').
const semantic = [...needed].filter((v) => /^--(brand|neutral|accent|static|page|surface)-(background|on|border|alpha|solid|white|black|transparent)/.test(v)).sort();
/** The value of a variable with every var() in it filled in from `map`. */
const literal = (v) => String(light.get(v)).replace(/var\((--[\w-]+)\)/g, (_, x) => literal(x));
// The steps as they are without a data- attribute (the default neutral is gray).
const steps = [...new Set([...used, ...needed])].filter((v) => /^--function-(accent|neutral)-/.test(v)).sort().map((v) => [v, literal(v)]);
/** `vars` of a mode as declarations: YunUI's names get the yunui-theme- prefix, Prism's stay. */
const rule = (selector, lines) => (lines.length ? `${selector} {\n${lines.join('\n')}\n}\n` : '');
const theirs = (map = {}) => Object.entries(map).map(([k, v]) => `  ${rename(k)}: ${rename(`var(${v})`)};`);
let css = `/* Generated by app/themes/yunui (npm run build) from YunUI ${version}. Do not edit. */\n`;
css += block(`${SCOPE}[data-theme="dark"].true-black`, [...black].filter(([k]) => used.has(k)));
css += block(`${SCOPE}[data-brand]`, [...steps, ...semantic.filter((v) => light.has(v)).map((v) => [v, light.get(v)])]);
css += block(`${SCOPE}[data-brand][data-theme="dark"]`, semantic.filter((v) => dark.has(v)).map((v) => [v, dark.get(v)]));
css += block(`${SCOPE}[data-brand][data-theme="dark"].true-black`, semantic.filter((v) => black.has(v)).map((v) => [v, black.get(v)]));
css += block(WHEN, changed);
css += block(`${WHEN}[data-theme="dark"]`, changedDark);
for (const mode of Object.keys(IN)) {
  css += rule(`${WHEN}${IN[mode]}`, Object.entries(prism[mode] || {}).map(([k, v]) => `  ${k}: ${rename(v)};`));
  for (const [to, map] of Object.entries(controls[mode] || {})) css += rule(`${WHEN}${IN[mode]} ${to}`, theirs(map));
}
for (const role of ['brand', 'accent', 'neutral']) {
  const own = [...new Set([...used, ...needed])].filter((v) => v.startsWith(`--function-${role}-`)).sort();
  if (role === 'neutral') own.push('--tint-h', '--tint-c'); // how much, and which hue, the greys take
  if (!own.length) continue;
  // Every palette can be the brand and so the accent; neutrals come with the presets.
  for (const colour of role === 'neutral' ? [...new Set(presets.map(([, p]) => p.neutral))] : YUNUI_PALETTES) {
    const map = declsOf(`[data-${role}="${colour}"]`);
    css += block(`${SCOPE}[data-${role}="${colour}"]`, own.map((v) => [v, map.get(v).replace(/var\((--[\w-]+)\)/, (all, x) => light.get(x))]));
  }
}
// A neutral other than gray tints the greys, in YunUI's own rules. (True black is
// not `dark` as well to YunUI, so its dark tints stay off it here.)
const TINT = '[data-neutral]:not([data-neutral="gray"])';
const tints = [];
sheet.walkRules((r) => {
  if (!r.selector.startsWith(TINT)) return;
  const says = r.selector.replace(/:not\([^)]*\)/g, ''); // (dark is `.dark:not(.true-black)`)
  const mode = /true-black/.test(says) ? 'black' : /dark/.test(says) ? 'dark' : 'light';
  const decls = r.nodes.filter((d) => d.prop && used.has(d.prop)).map((d) => [d.prop, d.value]);
  tints.push({ mode, decls });
});
if (tints.map((x) => x.mode).sort().join() !== 'black,dark,light') throw new Error(`YunUI ${version}: the neutral tint rules have changed`);
css += `@supports (color: oklch(from red l c h)) {\n${tints.map((x) => block(`${SCOPE}${TINT}${{ light: '', dark: `${IN.dark}:not(.true-black)`, black: IN.black }[x.mode]}`, x.decls)).join('')}}\n`;
put(path.join(themeDir, 'palettes.gen.css'), css, `palettes: ${YUNUI_PALETTES.length} colours, ${presets.length} presets`);

/** A variable's colour in a mode, as the stage has it with a preset (none: the default monochrome). */
function colour(name, mode, preset) {
  const tint = preset && preset.neutral !== 'gray' && tints.find((x) => x.mode === mode)?.decls.find(([k]) => k === name)?.[1];
  if (tint) {
    const hue = declsOf(`[data-neutral="${preset.neutral}"]`);
    return tint.replace(/var\((--tint-[hc])\)/g, (_, v) => hue.get(v));
  }
  const value = (preset && ((mode === 'dark' && brandedDark.get(name)) || branded.get(name))) || (mode === 'dark' && dark.get(name)) || light.get(name);
  return value.replace(/var\((--[\w-]+)\)/g, (_, v) => colour(v.replace(/^--function-(brand|accent|neutral)-/, (all, role) => (preset ? `--scheme-${preset[role]}-` : all)), mode, preset));
}
// Card dots: the page, the sidebar (or a card), the accent.
const swatches = (preset) => Object.fromEntries(['dark', 'light'].map((mode) => [mode, {
  swatch: ['--bg-base', preset ? '--neutral-background-medium' : '--bg-card', '--accent'].map((v) => colour(v, mode, preset)),
}]));
const both = (zh, en) => ({ 'zh-TW': zh || en, en });
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const list = (items) => `[\n${items.map((x) => `  ${JSON.stringify(x)},`).join('\n')}\n]`;
put(path.join(themeDir, 'palettes.gen.js'), `// Generated by app/themes/yunui (npm run build) from YunUI ${version}. Do not edit.
export const mono = ${JSON.stringify({ name: names.mono, ...swatches() })};
export const presets = ${list(presets.map(([id, p]) => ({ id, name: both(names.presets[id], p.label), brand: p.brand, accent: p.accent, neutral: p.neutral, ...swatches(p) })))};
export const palettes = ${list(YUNUI_PALETTES.map((id) => ({ id, name: both(names.palettes[id], cap(id)), color: light.get(`--scheme-${id}-600`) })))};
`, 'palette list');
}
process.exit(process.exitCode || 0);
