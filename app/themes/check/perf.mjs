// node perf.mjs [theme…] [--parts]
// What each theme costs beside Prism's own look: opening, a long conversation, typing in it, an answer coming in, Settings.
// First the processor's time of the page and of what paints it, in milliseconds; then the longest wait for a frame.
// --parts: which parts were drawn, how often, and for how long. Run it with nothing else going on (macOS, Linux).
import { execFileSync } from 'node:child_process';
import { webkit } from 'playwright';
import { inBrowser } from './app.mjs';

const args = process.argv.slice(2);
const parts = args.includes('--parts') && args.splice(args.indexOf('--parts'), 1);
const themes = args.length ? args : ['prism', 'yunui', 'shadcn', 'heroui', 'once-ui'];
const ROUNDS = +process.env.ROUNDS || 3;

/** The processor's time, in ms, of every page and painter of the test browser. */
const used = () => execFileSync('ps', ['-axo', 'pid=,time=,command=']).toString().split('\n').filter((l) => /webkit-\d+.*(WebContent|GPU|WPEWebProcess)/.test(l))
  .map((l) => l.trim().split(/\s+/)).reduce((n, [, t]) => n + t.split(/[:-]/).reduce((sum, x) => sum * 60 + +x, 0) * 1000, 0);

const instruments = async (theme) => {
  let [last, on, worst] = [0, false, 0];
  const frame = (now) => {
    if (last) worst = Math.max(worst, now - last);
    last = now;
    if (on) requestAnimationFrame(frame);
  };
  window.meter = {
    start() { [last, worst, on] = [0, 0, true]; requestAnimationFrame(frame); },
    stop() { on = false; return Math.round(worst); },
  };
  window.draws = {};
  if (theme === 'prism') return;
  const own = (await import(`/themes/${theme}/parts.js`)).default;
  for (const [name, part] of Object.entries(own)) {
    if (!part.draw) continue;
    const draw = part.draw;
    part.draw = function drawn(...a) {
      const t = performance.now();
      try { return draw.apply(this, a); } finally { const d = (window.draws[name] ??= { n: 0, ms: 0 }); d.n++; d.ms += performance.now() - t; }
    };
  }
};

async function measure(browser, theme) {
  const out = {};
  const before = used();
  const app = await inBrowser(browser, { theme });
  const { page } = app;
  out.opening = { cpu: Math.round(used() - before), worst: 0 };
  await app.say('修改檔案並執行測試');
  await app.allow(6);
  await page.evaluate(instruments, theme);
  const step = async (name, act, rest = 400) => {
    await page.evaluate(() => { window.draws = {}; window.meter.start(); });
    const before = used();
    await act();
    await app.wait(rest);
    const cpu = used() - before;
    out[name] = { cpu: Math.round(cpu), ...await page.evaluate(() => ({ worst: window.meter.stop(), draws: window.draws })) };
  };
  await app.lengthen();
  await step('long chat', () => app.press('^修改檔案並執行測試'), 1200);
  out.turns = await page.evaluate(() => document.querySelectorAll('.pr-md').length);
  const at = await page.evaluate(() => { const r = window.seen('textarea').at(-1).getBoundingClientRect(); return [r.left + 50, r.top + 14]; });
  await page.mouse.click(...at);
  await step('typing 30', () => page.keyboard.type('abcdefghij'.repeat(3), { delay: 25 }));
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('用表格比較');
  await step('an answer', async () => { await page.keyboard.press('Enter'); await app.wait(5000); });
  await step('scrolling', () => page.evaluate(async () => { const el = document.querySelector('#conversation'); for (let i = 0; i < 60; i++) { el.scrollTop = el.scrollHeight * (1 - i / 60); await new Promise(requestAnimationFrame); } }), 100);
  for (const tab of ['appearance', 'providers', 'connectors']) await step(`Settings: ${tab}`, () => app.settings(tab), 300);
  await app.escape();
  await step('groups', () => app.emit('open-groups'), 300);
  await step('resting', () => app.wait(1500), 0);
  await app.end();
  return out;
}

const browser = await webkit.launch();
const all = {};
for (let i = 0; i < ROUNDS; i++) for (const t of themes) (all[t] ??= []).push(await measure(browser, t));
await browser.close();
const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const steps = Object.keys(all[themes[0]][0]).filter((k) => k !== 'turns');
console.log(`(processor / longest frame, ms; the middle of ${ROUNDS}; ${all[themes[0]][0].turns} answers in the long chat)`);
console.log(''.padEnd(24) + themes.map((t) => t.padStart(13)).join(''));
for (const s of steps) console.log(s.padEnd(24) + themes.map((t) => `${middle(all[t].map((r) => r[s].cpu))} / ${middle(all[t].map((r) => r[s].worst))}`.padStart(13)).join(''));
if (parts) for (const t of themes) for (const s of steps) {
  const d = Object.entries(all[t].at(-1)[s].draws || {}).sort((a, b) => b[1].ms - a[1].ms).slice(0, 5);
  if (d.length) console.log(`${t} · ${s}: ${d.map(([n, x]) => `${n} ×${x.n} ${Math.round(x.ms)}ms`).join(', ')}`);
}
