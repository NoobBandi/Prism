// node run.mjs [theme…] [--quick] [--story name] [--mode dark] [--lang en] [--shots folder] [--desktop]
// --quick: only what the changes since the last commit (or since `--since <commit>`) can touch: the themes whose files
//          they are, and the stories of the pages. For while something is being made; the whole of it before it is handed on.
// --desktop: in the desktop app itself (macOS; cargo build -p prism-app): what a browser can't tell, in Prism's look and
//          one theme (the engine is the same as here). `--desktop --all` for everything. Its window stays behind the others.
// The stories press what Chinese words say; in another language, only `--story settings` runs.
// Uses Prism in each theme (all of them when none is named) and says what is wrong. Ends with 1 when anything is.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { inBrowser, onDesktop } from './app.mjs';
import { looks, lostPlaces, ownControls, ownDrawn, steady, tabRows, watchOwn, watchSteady } from './checks.mjs';
import { stories } from './stories.mjs';

const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(`--${name}`); return i < 0 ? null : args.splice(i, 2)[1]; };
const [only, mode, lang, shots] = ['story', 'mode', 'lang', 'shots'].map(option);
const real = args.includes('--desktop') && args.splice(args.indexOf('--desktop'), 1);
const [quick, every] = ['quick', 'all'].map((name) => args.includes(`--${name}`) && !!args.splice(args.indexOf(`--${name}`), 1));
const since = option('since') || 'HEAD';
const ALL = ['prism', 'yunui', 'shadcn', 'heroui', 'once-ui'];

// Which stories a file of Prism's shows in. One that is not here (the shell, the styles, the kit) is in all of them.
const PAGES = [
  [/docs/, ['documents']], [/group|faces|persist|ask-card/, ['group', 'questions', 'keepWorking']], [/image|lightbox|attach/, ['pictures', 'menus']],
  [/workbench|browser|docview|changes|background/, ['workbench', 'changes', 'conversation']], [/settings|provider|hosts|mcp|skill|connector|about|form-/, ['settings', 'forms']],
  [/sidebar|project/, ['projects', 'selecting', 'conversation']], [/approval|sandbox/, ['approvals', 'askedWhole']], [/composer|editor|picker|plus-menu/, ['writing', 'menus', 'pictures']],
  [/chat|reply|regen|tools|markdown|math|quote/, ['conversation', 'longAndShort', 'engine', 'changes']], [/theme-preview|preview-frame/, ['preview', 'switching']],
];
const touched = () => {
  const files = execFileSync('git', ['diff', '--name-only', since], { cwd: import.meta.dirname, encoding: 'utf8' }).split('\n').filter(Boolean);
  const look = new Set(), told = new Set();
  let wide = false;
  for (const f of files) {
    const theme = /(?:app\/themes|app\/ui\/themes)\/([\w-]+)\//.exec(f)?.[1];
    if (ALL.includes(theme)) { look.add(theme); if (!/\.gen\.|parts\.js$|lock/.test(f)) wide = true; continue; }
    if (!/^app\/(ui|themes)\//.test(f)) continue;
    if (theme !== 'check') ALL.forEach((t) => look.add(t));
    const page = PAGES.find(([re]) => re.test(f.split('/').slice(3).join('/')))?.[1];
    if (page) page.forEach((x) => told.add(x)); else wide = true;
  }
  return { themes: [...look], stories: wide ? null : told };
};
const near = quick ? touched() : null;
// In the app: the system's keys and input methods, its web views, windows and folder dialogs, scroll bars that take room.
const APART = ['preview', 'writing', 'workbench', 'menus', 'settings', 'documents', 'longAndShort'];
const themes = args.length ? args : near ? near.themes : real && !every ? ['prism', 'yunui'] : ALL;
if (shots) mkdirSync(shots, { recursive: true });

// Left to Prism on purpose, with why.
const LEFT = [
  /^image-work/, // a picture's own keys, on the picture
  /^swatches|pr-swatch/, // YunUI has no key for a colour of one's own
];

const jobs = themes.flatMap((theme) => Object.keys(stories).filter((name) => (only ? name === only : near?.stories ? near.stories.has(name) : !real || every || APART.includes(name))).map((name) => ({ theme, name })));
const browser = real ? null : await webkit.launch();
let wrong = 0;
const later = [];
async function run({ theme, name, again }) {
  const began = Date.now();
  const found = new Set();
  let app;
  try {
    const how = { theme, mode: mode || 'light', lang: lang || 'zh-TW' };
    app = await (real ? onDesktop(how) : inBrowser(browser, how));
    const look = async (screen) => {
      for (const x of [...await lostPlaces(app.page), ...(theme === 'prism' ? [] : await ownControls(app.page)).filter((x) => !LEFT.some((re) => re.test(x))).map((x) => `drawn by Prism, not the theme: ${x}`), ...await looks(app.page), ...await tabRows(app.page), ...await steady(app.page)]) found.add(`${screen}: ${x}`);
      for (const e of await app.errors()) found.add(`${screen}: ${e.slice(0, 200)}`);
      if (shots) await app.page.screenshot({ path: path.join(shots, `${theme}-${name}-${screen.replace(/[^\p{L}\p{N}]+/gu, '-')}.png`) });
    };
    await watchSteady(app.page);
    if (theme !== 'prism' && name !== 'switching') await watchOwn(app.page); // (it goes through Prism's own look)
    for (const x of await stories[name](app, look) || []) found.add(x);
    for (const x of await ownDrawn(app.page)) found.add(`painted by Prism, not the theme: ${x}`);
    for (const e of await app.errors()) found.add(e.slice(0, 200));
  } catch (e) {
    found.add(e.message.split('\n')[0]);
    if (shots && app) try { await app.page.screenshot({ path: path.join(shots, `${theme}-${name}-stopped.png`) }); } catch { // (it is gone)
    }
  } finally {
    await app?.end();
  }
  // With many at once a slow moment can look like a fault: what fails is tried once more, by itself, at the end.
  if (found.size && !again) { later.push({ theme, name, again: true }); return; }
  wrong += found.size;
  console.log(`${found.size ? '✗' : '✓'} ${theme} ${name} ${Math.round((Date.now() - began) / 1000)}s${again && !found.size ? ' (the second time)' : ''}${[...found].map((x) => `\n    ${x}`).join('')}`);
}
const next = async () => { for (let job; (job = jobs.shift());) await run(job); };
await Promise.all(Array.from({ length: real ? 1 : Math.max(2, Math.min(+process.env.JOBS || 8, cpus().length - 2)) }, next));
for (const job of later) await run(job);
await browser?.close();
console.log(wrong ? `${wrong} to look at` : 'nothing wrong');
process.exitCode = wrong ? 1 : 0;
