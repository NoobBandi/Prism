// Bundles a theme's parts (React and the components they use) into one ES
// module Prism imports, with its styles made to work in a shadow root, and
// writes the licence of everything that is in it.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const kit = import.meta.dirname;

/** A bundled library's text, given under a name of ours. */
export const virtual = (name, contents, loader = 'json') => ({ name, setup(b) {
  b.onResolve({ filter: new RegExp(`^${name}$`) }, (a) => ({ path: a.path, namespace: name }));
  b.onLoad({ filter: /.*/, namespace: name }, () => ({ contents: loader === 'json' ? JSON.stringify(contents) : contents, loader }));
} });

/** Libraries that are imported but never used here (Prism has its own Markdown, math and code). */
export const unused = (filter) => ({ name: 'unused', setup(b) {
  b.onResolve({ filter }, (a) => ({ path: a.path, namespace: 'unused' }));
  b.onLoad({ filter: /.*/, namespace: 'unused' }, () => ({ contents: 'module.exports = {}', loader: 'js' }));
} });

/**
 * `here`: the theme's folder. `id`: its name. `entry`: its parts (or `entryText`: the text of such a file there). `source(files)`: its style sheet (Tailwind's
 * input), told which files are in the bundle. `extraCss`: styles that need nothing done. `rootish`: what else of
 * a selector means the page's root (`plain`: nothing but `:root`; its attributes are on a box inside, host.jsx). `plugins`, `alias`: esbuild's. `also`: folders whose licence belongs in too.
 */
export async function bundle({ here, id, entry, entryText, source, extraCss = '', rootish = [], plain = false, plugins = [], alias, also = [], generator }) {
  const need = createRequire(path.join(here, 'package.json'));
  const load = async (name) => { const m = await import(pathToFileURL(need.resolve(name))); return m.default ?? m; };
  const [esbuild, postcss, tailwind] = await Promise.all(['esbuild', 'postcss', '@tailwindcss/postcss'].map(load));
  const check = process.argv.includes('--check');
  const outfile = path.join(kit, `../../ui/themes/${id}/parts.js`);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  // Seen from the page, what is in a shadow root is only its host: the libraries are told what really has the focus,
  // and what was really pressed (host.jsx).
  const define = { 'process.env.NODE_ENV': '"production"', 'document.activeElement': 'globalThis.__kitActive', 'document.addEventListener': 'globalThis.__kitPage.listen', 'document.removeEventListener': 'globalThis.__kitPage.unlisten' };
  const options = { ...(entryText ? { stdin: { contents: entryText, resolveDir: here, sourcefile: 'parts.jsx', loader: 'jsx' } } : { entryPoints: [path.join(here, entry)] }), bundle: true, format: 'esm', minify: true, jsx: 'automatic', target: 'safari16.4', define, legalComments: 'none', write: false, metafile: true, outfile, logLevel: 'warning', nodePaths: [path.join(here, 'node_modules')], alias, absWorkingDir: here };
  const portal = { name: 'portal', setup(b) {
    b.onResolve({ filter: /^react-dom(-itself)?$/ }, (a) => {
      if (a.pluginData === portal) return null;
      if (a.path === 'react-dom' && /node_modules/.test(a.importer) && !/node_modules\/react-dom\//.test(a.importer)) return { path: path.join(kit, 'portal.js') };
      return b.resolve('react-dom', { kind: a.kind, resolveDir: here, pluginData: portal });
    });
  } };
  const all = [portal, ...plugins];

  // Which files are used, then only the styles those need.
  const first = await esbuild.build({ ...options, plugins: [...all, virtual('kit-styles', '', 'text')] });
  const files = Object.keys(script(first).inputs).map((f) => path.resolve(here, f));
  const root = (await postcss([tailwind({ base: here, optimize: { minify: true } })]).process(source(files), { from: path.join(here, 'parts.css') })).root;
  inShadow(root, rootish, postcss, plain);
  // Styles that come with the components' own files (CSS modules): of the files that are used.
  const used = new Set(Object.entries(script(first).inputs).filter(([, i]) => i.bytesInOutput).map(([f]) => path.resolve(here, f)));
  const wanted = new Set(Object.entries(first.metafile.inputs).filter(([f]) => used.has(path.resolve(here, f))).flatMap(([, i]) => i.imports.map((x) => path.resolve(here, x.path))).filter((f) => f.endsWith('.css')));
  const worn = { name: 'worn', setup(b) { b.onLoad({ filter: /\.css$/ }, (a) => (wanted.has(a.path) ? null : { contents: '', loader: a.path.endsWith('.module.css') ? 'local-css' : 'css' })); } };
  const styled = first.outputFiles.some((f) => f.path.endsWith('.css')) ? await esbuild.build({ ...options, plugins: [...all, worn, virtual('kit-styles', '', 'text')] }) : first;
  const beside = styled.outputFiles.find((f) => f.path.endsWith('.css'));
  if (beside) {
    const own = postcss.parse(beside.text);
    inShadow(own, rootish, postcss, plain);
    root.append(own.nodes);
  }
  const css = `@layer properties,theme,base,components,utilities;${root}${extraCss ? (await esbuild.transform(extraCss, { loader: 'css', minify: true })).code : ''}`;
  const done = await esbuild.build({ ...options, plugins: [...all, ...(styled === first ? [] : [worn]), virtual('kit-styles', css, 'text')], banner: { js: `/* Generated by app/themes/${id} (${generator}). Do not edit. */` } });

  const code = done.outputFiles.find((f) => f.path.endsWith('.js'));
  const inputs = script(done).inputs;
  const written = { 'parts.js': Buffer.from(code.contents), 'LICENSES.txt': Buffer.from(licences(here, id, inputs, also, generator)) };
  for (const [name, contents] of Object.entries(written)) {
    const file = path.join(path.dirname(outfile), name);
    if (!check) fs.writeFileSync(file, contents);
    else if (!fs.existsSync(file) || !fs.readFileSync(file).equals(contents)) {
      console.error(`${name} is out of date: npm run build`);
      process.exitCode = 1;
    }
  }
  console.log(`parts.js: ${Math.round(code.contents.length / 1024)} KB, of which styles ${Math.round(css.length / 1024)} KB`);
}

/** What the module itself was made of (a style sheet may lie beside it). */
const script = (built) => Object.entries(built.metafile.outputs).find(([f]) => f.endsWith('.js'))[1];

/** A selector's first compound, cut into its simple selectors (brackets stay whole). */
function lead(s) {
  const out = [];
  let depth = 0, from = 0, i = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (!depth && i > from && ('.[:'.includes(c)) && s[i - 1] !== ':') { out.push(s.slice(from, i)); from = i; }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (!depth && ' >+~'.includes(c)) break;
  }
  out.push(s.slice(from, i));
  return { simple: out, rest: s.slice(i) };
}

/** For a shadow root: the page's root and theme are the host. */
function inShadow(root, more, postcss, plain) {
  const ROOTISH = new RegExp(`^(${(plain ? [':root', 'html'] : ['\\.dark', ':root', 'html', '\\[data-theme\\b[^\\]]*\\]', ...more]).join('|')})$`);
  const rooted = (x) => ROOTISH.test(x) || (/^:(is|not)\(/.test(x) && x.slice(x.indexOf('(') + 1, -1).split(',').every((y) => ROOTISH.test(y.trim())));
  const host = (selector) => {
    const { simple, rest } = lead(selector);
    const pseudo = simple.findIndex((x) => x.startsWith('::'));
    const own = pseudo < 0 ? simple : simple.slice(0, pseudo);
    if (!own.length || !own.every(rooted)) return selector;
    const inside = own.filter((x) => x !== ':root' && x !== 'html').join('').replace(/\[data-theme="?dark"?\]/g, '.dark');
    return `${inside ? `:host(${inside})` : ':host'}${pseudo < 0 ? '' : simple.slice(pseudo).join('')}${rest}`;
  };
  root.walkRules((r) => {
    if (/keyframes$/.test(r.parent.name || '')) return;
    // (The page's background isn't a component's.)
    const keep = r.selectors.filter((s) => !/^body$/.test(s)).map((s) => host(s
      .replace(/:where\(\.dark[^)]*\)/g, ':where(:host(.dark) *)').replace(/:is\(\.dark \*\)/g, ':is(:host(.dark) *)')));
    if (keep.length) r.selectors = keep;
    else r.remove();
  });
  // Registered custom properties only count when the page has them: here they are plain ones with a first value.
  const props = [];
  root.walkAtRules('property', (a) => {
    const said = (prop) => a.nodes.find((n) => n.prop === prop)?.value;
    // (A length that is 0 keeps its unit: a plain 0 can't be added to one, and every ring and shadow made with it is none.)
    const value = said('initial-value');
    props.push([a.params, value === '0' && /length/.test(said('syntax') || '') ? '0px' : value]);
    a.remove();
  });
  const inits = postcss.parse(`*,::before,::after{${props.filter(([, value]) => value != null).map(([name, value]) => `${name}:${value}`).join(';')}}`);
  const layer = postcss.parse('@layer properties{}').first;
  layer.append(inits.nodes);
  root.prepend(layer);
}

/** The licence of everything that is in the bundle, with its text. */
function licences(here, id, inputs, also, generator) {
  const home = (f) => {
    const at = f.lastIndexOf('node_modules/') + 'node_modules/'.length;
    return f.slice(0, at) + f.slice(at).split('/').slice(0, f[at] === '@' ? 2 : 1).join('/');
  };
  const homes = [...new Set(Object.keys(inputs).filter((f) => inputs[f].bytesInOutput && f.includes('node_modules/')).map((f) => path.resolve(here, home(f))))];
  const texts = new Map();
  for (const dir of [...homes, ...also]) {
    const { name, version, license } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const own = fs.readdirSync(dir).filter((x) => /^(licen[cs]e|copying|notice)/i.test(x));
    const read = (p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).sort().map((x) => read(path.join(p, x))).join('\n\n') : fs.readFileSync(p, 'utf8').replace(/\r/g, '').trim());
    if (!own.length) throw new Error(`${name} comes without its licence`);
    const text = own.sort().map((x) => read(path.join(dir, x))).join('\n\n');
    texts.set(text, [...(texts.get(text) || []), `${name} ${version} (${license})`]);
  }
  return `What app/ui/themes/${id} is made of, and its licences.\nGenerated by app/themes/${id} (${generator}). Do not edit.\n${[...texts].map(([text, names]) => `\n${'='.repeat(78)}\n${names.sort().join('\n')}\n${'='.repeat(78)}\n\n${text}\n`).sort().join('')}`;
}
