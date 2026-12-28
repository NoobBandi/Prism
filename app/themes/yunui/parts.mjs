// npm run build:parts: bundles parts/ (React, the YunUI components used there
// and their styles) into app/ui/themes/yunui/parts.js, an ES module Prism imports.
import fs from 'node:fs';
import path from 'node:path';
import { bundle, unused, virtual } from '../kit/bundle.mjs';

const here = import.meta.dirname;
const outfile = path.join(here, '../../ui/themes/yunui/parts.js');

// YunUI's pictures of makers and services, copied beside parts.js: every one its rules can find, since anybody can
// connect any provider. The bundle has the list.
const { getIconPath, getProviderIconOptions } = await import('@yuhuanowo/yunui/ai');
const { getModelIconPath } = await import('@yuhuanowo/yunui/model');
const artFrom = path.join(here, 'node_modules/@yuhuanowo/yunui');
const artTo = path.dirname(outfile);
const stems = ['models', 'providers'].flatMap((d) => fs.readdirSync(path.join(artFrom, 'icons', d))).map((f) => f.replace(/\.\w+$/, ''));
const shipped = [...new Set([...stems.flatMap((n) => [getIconPath(n), getModelIconPath('', n)]), ...getProviderIconOptions().map((o) => o.value)])]
  .filter((f) => f && fs.existsSync(path.join(artFrom, f))).sort();
// The line icons: lucide's own drawings, under Prism's names (lines.mjs).
const { NAMES, OTHER, FILLED } = await import('./lines.mjs');
const drawing = async (name) => {
  const file = path.join(here, `node_modules/lucide-react/dist/esm/icons/${name}.mjs`);
  // (An older name only points to the file of the new one.)
  const { __iconNode } = await import(file).then((m) => (m.__iconNode ? m : import(path.join(path.dirname(file), fs.readFileSync(file, 'utf8').match(/from '(.+?)'/)[1]))));
  return __iconNode.map(([tag, { key, ...at }]) => `<${tag} ${Object.entries(at).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`).join('');
};
const lines = Object.fromEntries(await Promise.all([...NAMES.map((n) => [n, n]), ...Object.entries(OTHER)].map(async ([n, from]) => [n, { from, body: await drawing(from), fill: FILLED.includes(n) || undefined }])));

await bundle({
  here,
  id: 'yunui',
  entry: 'parts/index.jsx',
  generator: 'npm run build:parts',
  plugins: [
    virtual('yunui-icons', shipped),
    virtual('yunui-lines', lines),
    // YunUI's `content` entry also holds its Markdown, math and code components.
    unused(/^(shiki|katex|react-markdown|remark-|rehype-|mdast-util-to-markdown)/),
  ],
  // Only the styles of YunUI's files that are used.
  source: (all) => {
    const files = all.filter((f) => f.includes('@yuhuanowo/yunui/dist'));
    return `@import "tailwindcss" source(none);\n@import "@yuhuanowo/yunui/css";\n${files.map((f) => `@source "${path.resolve(f)}";`).join('\n')}\n@source "${path.join(here, 'parts')}";`;
  },
  // What YunUI reads from the page's root, lib.jsx puts on every host.
  rootish: ['\\.true-black', '\\[data-(brand|accent|neutral|accent-source)\\b[^\\]]*\\]'],
  // Sonner (YunUI's toasts) puts its own styles in the page's head, which a shadow root doesn't see.
  extraCss: fs.readFileSync(path.join(here, 'node_modules/sonner/dist/styles.css'), 'utf8'),
  also: [path.join(here, 'node_modules/tailwindcss')],
});

// Copied as they are; one that isn't asked for any more goes.
const shown = path.join(artTo, 'icons');
const there = fs.existsSync(shown) ? fs.readdirSync(shown, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => `/icons/${path.relative(shown, path.join(d.parentPath, d.name)).split(path.sep).join('/')}`) : [];
const stale = there.filter((f) => !shipped.includes(f));
const wrong = shipped.filter((f) => !there.includes(f) || !fs.readFileSync(path.join(artTo, f)).equals(fs.readFileSync(path.join(artFrom, f))));
if (process.argv.includes('--check')) {
  if (stale.length || wrong.length) {
    console.error('icons/ is out of date: npm run build:parts');
    process.exitCode = 1;
  }
} else {
  for (const f of stale) fs.rmSync(path.join(artTo, f));
  for (const f of wrong) {
    fs.mkdirSync(path.dirname(path.join(artTo, f)), { recursive: true });
    fs.copyFileSync(path.join(artFrom, f), path.join(artTo, f));
  }
}
console.log(`icons: ${shipped.length} files, ${Math.round(shipped.reduce((n, f) => n + fs.statSync(path.join(artFrom, f)).size, 0) / 1024)} KB`);
