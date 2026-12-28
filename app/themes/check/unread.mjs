// node unread.mjs [theme…] [--story name]
// What Prism tells a theme and the theme never looks at: a total without its number, a hint nobody sees.
// It goes through the stories and lists, part by part, the data that had something in it and was not read.
// Not every line is a fault (a key only Prism needs, words said another way): read it after a change of what a part is told.
import { cpus } from 'node:os';
import { webkit } from 'playwright';
import { inBrowser } from './app.mjs';
import { stories } from './stories.mjs';

const args = process.argv.slice(2);
const only = (() => { const i = args.indexOf('--story'); return i < 0 ? null : args.splice(i, 2)[1]; })();
const themes = args.length ? args : ['yunui', 'shadcn', 'heroui', 'once-ui'];

const listen = async (theme) => {
  const own = (await import(`/themes/${theme}/parts.js`)).default;
  const [told, read] = [window.told, window.read] = [new Map(), new Set()];
  const plain = (v) => v && typeof v === 'object' && (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype);
  const note = (path, v) => {
    if (Array.isArray(v)) { for (const x of v) note(`${path}[]`, x); return; }
    if (plain(v)) { for (const [k, x] of Object.entries(v)) note(`${path}.${k}`, x); return; }
    if (v !== '' && v != null && v !== false && v !== 0 && typeof v !== 'function' && !told.has(path)) told.set(path, String(v).replace(/\s+/g, ' ').slice(0, 60));
  };
  const all = (path, v) => { if (Array.isArray(v)) v.forEach((x) => all(`${path}[]`, x)); else if (plain(v)) Object.entries(v).forEach(([k, x]) => all(`${path}.${k}`, x)); else read.add(path); };
  const watch = (path, v) => (!plain(v) ? v : new Proxy(v, {
    get(o, k) {
      const x = o[k];
      if (typeof k === 'symbol' || typeof x === 'function') return x;
      if (Array.isArray(o)) return /^\d+$/.test(k) ? watch(`${path}[]`, x) : x;
      if (!plain(x)) read.add(`${path}.${k}`);
      return plain(x) && Object.getOwnPropertyDescriptor(o, k)?.configurable !== false ? watch(`${path}.${k}`, x) : x;
    },
    // Taken whole ({...x}, JSON): all that is in it counts as looked at.
    ownKeys(o) { if (!Array.isArray(o)) all(path, o); return Reflect.ownKeys(o); },
  }));
  for (const [name, part] of Object.entries(own)) {
    if (!part?.draw) continue;
    const draw = part.draw;
    part.draw = function drawn(el, props, ...rest) { note(name, props); return draw.call(this, el, watch(name, props), ...rest); };
  }
};

const jobs = themes.flatMap((theme) => Object.keys(stories).filter((s) => (only ? s === only : !['switching', 'preview'].includes(s))).map((story) => ({ theme, story })));
const browser = await webkit.launch();
const found = Object.fromEntries(themes.map((t) => [t, { told: new Map(), read: new Set() }]));
const next = async () => {
  for (let job; (job = jobs.shift());) {
    const app = await inBrowser(browser, { theme: job.theme });
    try {
      await app.page.evaluate(listen, job.theme);
      await app.emit('new-chat');
      await stories[job.story](app, async () => {});
    } catch (e) { console.error(`${job.theme} ${job.story}: ${e.message.split('\n')[0]}`); }
    const [told, read] = await app.page.evaluate(() => [[...window.told], [...window.read]]);
    for (const [k, v] of told) if (!found[job.theme].told.has(k)) found[job.theme].told.set(k, v);
    for (const k of read) found[job.theme].read.add(k);
    await app.end();
  }
};
await Promise.all(Array.from({ length: Math.max(2, Math.min(+process.env.JOBS || 3, cpus().length - 2)) }, next));
await browser.close();
const rows = new Map();
for (const t of themes) for (const [k, v] of found[t].told) if (!found[t].read.has(k)) (rows.get(k) || rows.set(k, { v, in: [] }).get(k)).in.push(t);
for (const [k, { v, in: where }] of [...rows].sort()) console.log(`${k} = ${v}   (${where.length === themes.length ? 'all' : where.join(', ')})`);
