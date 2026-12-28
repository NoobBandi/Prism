#!/usr/bin/env node
// The list of places a theme can reach (docs/THEME-HOOKS.md) against the code:
// every name there is in the code and the other way round, what a name is
// matched by is still drawn somewhere, and the props listed as stable are still
// made. No dependencies: `node scripts/theme-hooks.mjs`.

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(root + p, 'utf8');
const all = (text, re) => [...text.matchAll(re)].map((m) => m[1]);

const scripts = readdirSync(`${root}app/ui/js`, { recursive: true })
  .filter((f) => f.endsWith('.js') && !['parts.js', 'theme-hooks.js'].includes(f))
  .map((f) => read(`app/ui/js/${f}`))
  .join('\n');
const hooks = read('app/ui/js/theme-hooks.js');
const table = hooks.slice(hooks.indexOf('export const PLACES'), hooks.indexOf('\n];'));
const places = [...table.matchAll(/^ {2}\['([\w-]+)', '(.*)'\],$/gm)].map((m) => ({ name: m[1], selector: m[2] }));

// Parts that pieces ask for by name.
const parts = [
  ...all(read('app/ui/js/parts.js'), /markupOf\('(\w+)', who\)/g),
  ...all(scripts, /(?:drawPart|hasPart|partSlot|floating)\(\s*'(\w+)'/g),
  ...all(scripts, /surface\([^,()]+, '(\w+)'/g),
  ...all(scripts, /^ {4}name: '(\w+)',\n {4}match:/gm),
  ...all(scripts.match(/const BLOCK_PARTS = \{([\s\S]*?)\n\};/)?.[1] || '', /\['(\w+)'/g),
];
const code = new Set([...parts, ...places.map((p) => p.name)]);

const docs = read('docs/THEME-HOOKS.md');
const [hooksTable, stable = ''] = docs.split('\n## What is promised');
const listed = all(hooksTable, /^\| `([\w-]+)` \|/gm);
const readme = read('app/ui/themes/README.md');

const problems = [];
const say = (what, names) => names.length && problems.push(`${what}: ${names.join(', ')}`);
say('in the code, not in docs/THEME-HOOKS.md', [...code].filter((n) => !listed.includes(n)));
say('in docs/THEME-HOOKS.md, not in the code', listed.filter((n) => !code.has(n)));
say('listed twice', listed.filter((n, i) => listed.indexOf(n) !== i));
say('not in app/ui/themes/README.md', places.map((p) => p.name).filter((n) => !readme.includes(`\`${n}\``)));

// A place is drawn by the part of its own name: one that code draws itself would be drawn twice.
const made = new Set(all(scripts, /(?:drawPart|floating|partSlot)\('([\w-]+)'/g).concat(all(scripts, /surface\([^,]+, '([\w-]+)'/g)));
say('a place and a part of the same name', places.map((p) => p.name).filter((n) => made.has(n)));

// A renamed class would leave its place without a name, silently.
const drawn = scripts + read('app/ui/index.html');
const gone = places.flatMap(({ name, selector }) =>
  all(selector.replace(/:not\([^)]*\)/g, ''), /(?:\.|#|data-testid=")([\w-]+)/g)
    .filter((token) => !new RegExp(`(?<![\\w-])${token}(?![\\w-])`).test(drawn))
    .map((token) => `${token} (${name})`));
say('matched by PLACES, drawn nowhere', gone);

// A stable prop is still a key of an object in the file that makes it (as far
// as that can be told without running it).
const promised = [...stable.matchAll(/^\| `([\w-]+)` \| ([\w/.-]+) \| (.*) \|$/gm)];
const lost = promised.flatMap(([, name, file, props]) => {
  const source = read(`app/ui/js/${file}`);
  return all(props, /`(\w+)`/g)
    .filter((prop) => !new RegExp(`(?<![\\w.'-])${prop}\\s*(?:[:,}\\n]|\\([^)]*\\)\\s*\\{)|[{,]\\s*${prop}(?![\\w-])`).test(source))
    .map((prop) => `${prop} (${name}, ${file})`);
});
say('promised as stable, not made', lost);
say('stable props for a name that is not listed', promised.map((m) => m[1]).filter((n) => !listed.includes(n)));

// What Prism offers a theme to draw, the kit draws, once for every theme (app/themes/kit). A new feature that has its
// own data and no part there is left in Prism's look in all of them: say why here when that is meant.
const LEFT = {
  reasoning: 'inside reply', tool: 'inside reply', rowHead: 'inside agent-row', versions: 'inside reply', modelMenu: 'inside composer', plusMenu: 'inside composer', logo: "a theme's own pictures of makers",
  inspector: 'its parts are drawn one by one', 'job-output': 'what a program wrote', 'workbench-resize': 'few libraries have a handle alone; Prism has one', 'settings-nav': 'inside settings-dialog', 'context-meter': 'inside composer', 'ssh-prompt': "a decision: Prism's own",
  'image-work': 'inside works-grid', 'image-menu': 'inside image-composer', 'room-menu': 'inside room-rail', 'mention-menu': 'inside composer', 'message-actions': 'inside message and reply',
};
const kit = readdirSync(`${root}app/themes/kit`).filter((f) => f.endsWith('.jsx')).map((f) => read(`app/themes/kit/${f}`)).join('\n');
const drawnByKit = new Set(['icon', ...all(kit, /\badd\('([\w-]+)'/g)]);
const told = hooks.slice(hooks.indexOf('const MORE'), hooks.indexOf('function propsOf'));
const offered = new Set([...parts, ...all(scripts, /\bdescribe\('([\w-]+)'/g), ...all(told, /^ {2}'?([\w-]+)'?: \(el\)/gm)]);
say('told to themes, but not drawn by app/themes/kit (add a part there, or say why not in LEFT)', [...offered].filter((n) => !drawnByKit.has(n) && !(n in LEFT)));
say('in LEFT, but gone or drawn', Object.keys(LEFT).filter((n) => !offered.has(n) || drawnByKit.has(n)));
say("drawn by the kit, but no name of Prism's", [...drawnByKit].filter((n) => !code.has(n)));

// Prism's line icons (js/icons.js) are each theme's own. A new one gets a line in every theme, or here when its library
// has none for it: that one stays Prism's.
const NO_ICON = {
  heroui: ['ban', 'circle-dot', 'infinity', 'gauge', 'fit'],
  'once-ui': ['wand', 'folder-plus', 'select-all', 'list-numbered', 'file-edit', 'x-circle', 'circle', 'circle-dot', 'git-branch', 'plug', 'pin', 'infinity', 'stop', 'graph', 'fit', 'panel-split'],
};
const drawings = read('app/ui/js/icons.js');
const icons = all(drawings.slice(drawings.indexOf('const EXTRA'), drawings.indexOf('export function icon')), /^ {2}'?([\w-]+)'?: '</gm);
for (const [theme, file] of [['yunui', 'lines.mjs'], ['shadcn', 'glyphs.js'], ['heroui', 'glyphs.js'], ['once-ui', 'glyphs.jsx']]) {
  const has = new Set(all(read(`app/themes/${theme}/${file}`), /(?<=[\s,{'])([\w-]+)(?='?\s*[:,])/g));
  say(`icons of Prism's with none in ${theme} (${file})`, [...icons].filter((n) => !has.has(n) && !NO_ICON[theme]?.includes(n)));
  say(`in NO_ICON, but ${theme} has it`, (NO_ICON[theme] || []).filter((n) => has.has(n)));
}

// The first name that fits a thing is its name: a general one before a particular one takes its place, silently.
const general = places.findIndex((p) => p.name === 'dialog-layer');
if (general !== places.length - 1) problems.push('dialog-layer must be the last of PLACES: it fits every window');

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`theme hooks: ${code.size} names, all listed; stable props of ${promised.length} places are made`);
