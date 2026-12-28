// Prism in a browser, on the mock engine, and the hands to use it with: everything is pressed and typed as a person does.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { desktopPage } from './desktop.mjs';

const root = path.join(import.meta.dirname, '../../..');

const freePort = () => new Promise((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => done(port));
  });
});

/** A server of its own, with an empty home. Returns its address and how to end it. */
async function serve() {
  const home = mkdtempSync(path.join(tmpdir(), 'prism-check-'));
  const port = await freePort();
  const child = spawn(path.join(root, 'target/debug/prism-devserver'), ['--mock', '--port', port, '--ui', path.join(root, 'app/ui')], {
    env: { ...process.env, PRISM_HOME: home, PRISM_NO_KEYRING: '1', PRISM_OFFLINE_CATALOG: '1' },
    stdio: 'ignore',
  });
  const missing = new Promise((_, fail) => child.once('error', () => fail(new Error('no devserver: cargo build -p prism-bridge --bin prism-devserver'))));
  const url = `http://127.0.0.1:${port}`;
  const up = async () => {
    for (let i = 0; i < 50; i++) {
      if (await fetch(url).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the devserver did not start');
  };
  await Promise.race([up(), missing]);
  return { url, home, end: () => { child.kill(); rmSync(home, { recursive: true, force: true }); } };
}

// Known here: what the page itself can't help.
const HARMLESS = /ResizeObserver|not YunUI palettes|Could not connect to the server|ERR_CONNECTION_REFUSED/;
const PRESSED = 'button,[role=button],[role=tab],[role=switch],[role=option],[role=radio],[role^=menuitem],a';

const choose = ([t, m, l]) => {
  const keep = (k, v) => localStorage.setItem(`prism.${k}`, JSON.stringify(v));
  if (localStorage.getItem('prism.theme')) return;
  keep('theme', t); keep('mode', m); keep('lang', l); keep('mascot', false);
};
const helpers = () => {
  // Everything on the page, in the parts' shadow roots too.
  window.every = function* every(from = document) {
    for (const el of from.querySelectorAll('*')) {
      yield el;
      if (el.shadowRoot) yield* window.every(el.shadowRoot);
    }
  };
  window.seen = (selector) => [...window.every()].filter((el) => el.matches(selector) && el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 3);
};

/** Prism in a browser, on a server of its own. */
export async function inBrowser(browser, { theme, mode = 'light', lang = 'zh-TW' }) {
  const server = await serve();
  const page = await (await browser.newContext({ viewport: { width: 1320, height: 860 }, deviceScaleFactor: +process.env.SCALE || 1 })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript(choose, [theme, mode, lang]);
  await page.goto(server.url);
  await page.waitForTimeout(1200);
  if (lang === 'en') {
    // As Settings does: the engine keeps it.
    await page.evaluate(async () => {
      const { transport } = await import('/js/transport.js');
      const { state } = await import('/js/state.js');
      await transport.call('save_config', { config: { ...state.config, language: 'en' } });
    });
    const source = await (await fetch(`${server.url}/js/i18n.js`)).text();
    await page.route('**/js/i18n.js', (r) => r.fulfill({ contentType: 'text/javascript', body: `${source}\nwindow.inChinese = new Map(); for (const k in en) if (typeof en[k] === 'string') window.inChinese.set(en[k], [...(window.inChinese.get(en[k]) || []), String(zhTW[k])]);` }));
    await page.reload();
    await page.waitForTimeout(1200);
    if (await page.evaluate(() => document.documentElement.lang) !== 'en') throw new Error('the app is not in English');
  }
  await page.evaluate(helpers);
  return hands(page, { theme, home: server.home, errors: () => errors.splice(0), end: async () => { await page.context().close(); server.end(); } });
}

/** The desktop app itself (desktop.mjs). */
export async function onDesktop({ theme, mode = 'light', lang = 'zh-TW' }) {
  const { page, home, end } = await desktopPage();
  // (The app has chosen its own already.)
  await page.evaluate(() => localStorage.clear());
  await page.evaluate(choose, [theme, mode, lang]);
  await page.reload();
  if (await page.evaluate(() => JSON.parse(localStorage.getItem('prism.theme'))) !== theme) throw new Error(`the app is not in ${theme}`);
  await page.evaluate(() => {
    window.wrong = [];
    addEventListener('error', (e) => window.wrong.push(e.message));
    addEventListener('unhandledrejection', (e) => window.wrong.push(String(e.reason?.message || e.reason)));
    addEventListener('securitypolicyviolation', (e) => window.wrong.push(`refused by the app's policy: ${e.violatedDirective} ${e.blockedURI}`));
    const say = console.error;
    console.error = (...a) => { window.wrong.push(a.map((x) => x?.message || String(x)).join(' ')); say(...a); };
  });
  await page.waitForTimeout(1200);
  await page.evaluate(helpers);
  // The system's own folder window is not the theme's: it is answered for.
  await page.evaluate(async () => { (await import('/js/transport.js')).transport.pickFolder = null; });
  return hands(page, { theme, home, errors: () => page.evaluate(() => (window.wrong ? window.wrong.splice(0) : ['the page ended and began anew: look for a crash of WebKit'])), end });
}

/** What a story needs, over a page. */
function hands(page, { theme, home, errors, end }) {
  const wait = (ms) => page.waitForTimeout(ms);
  /** The middle of what says `text` (a regular expression), brought into view. */
  const find = (text, { on = PRESSED, last = false } = {}) => page.evaluate(([text, on, last]) => {
    const re = new RegExp(text);
    // (The stories name things in Chinese: in English, by what they are called there.)
    const says = (words) => re.test(words) || (window.inChinese?.get(words) || []).some((w) => re.test(w));
    const all = window.seen(on).filter((el) => says((el.getAttribute('aria-label') || '').trim()) || says(el.textContent.trim()) || (window.inChinese && [...el.querySelectorAll('*')].some((x) => says(x.textContent.trim()))));
    const el = last ? all.at(-1) : all[0];
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  }, [text, on, last]);
  /** Until nothing has changed for a moment, or `ms` are over. */
  const still = (ms = 500) => page.evaluate(async (ms) => {
    // (A field that is to have the focus gets it a few frames later: nobody types sooner.)
    await new Promise((r) => { let n = 6; const go = () => (n-- ? requestAnimationFrame(go) : r()); go(); });
    const end = performance.now() + ms;
    let last = performance.now();
    const seen = new MutationObserver(() => { last = performance.now(); });
    for (const root of [document, ...[...window.every()].map((el) => el.shadowRoot).filter(Boolean)]) seen.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
    const moving = () => document.getAnimations().some((a) => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity);
    while (performance.now() < end && (performance.now() - last < 120 || moving())) await new Promise((r) => setTimeout(r, 30));
    seen.disconnect();
  }, ms);
  const press = async (text, options = {}) => {
    const at = await find(text, options);
    if (!at) throw new Error(`nothing to press: ${text}`);
    await page.mouse.click(...at, { button: options.right ? 'right' : 'left' });
    await still();
    if (options.right) await wait(300); // (a library may fetch its menu the first time)
  };
  const emit = async (...args) => {
    await page.evaluate(async (args) => (await import('/js/state.js')).emit(...args), args);
    await still(600);
  };
  const say = async (text) => {
    const at = await page.evaluate(() => {
      const r = window.seen('textarea').filter((el) => el.getBoundingClientRect().top > 300).at(-1).getBoundingClientRect();
      return [r.left + 50, r.top + Math.min(14, r.height / 2)];
    });
    await page.mouse.click(...at);
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };
  /** Allows what is asked for, for `seconds`. */
  const allow = async (seconds) => {
    const end = Date.now() + seconds * 1000;
    for (let rest = 0, began = false, i = 0; Date.now() < end && rest < 4; i++) {
      await wait(200);
      const at = await find('.', { on: '[data-decision=approve],.pr-ap-opt[data-n="1"]' });
      if (at) await page.mouse.click(...at);
      // Over before the time is up: the answer is there and nothing works any more.
      const busy = await page.evaluate(async () => { const { state, activeView } = await import('/js/state.js'); return !!activeView()?.running || [...state.views.values()].some((v) => v.running) || !!document.querySelector('[data-testid=group-typing]'); });
      began ||= busy;
      rest = at || busy || (!began && i < 8) ? 0 : rest + 1;
    }
  };
  /** The newest conversation as if it had been said `times` over, opened. */
  const lengthen = async (times = 30) => {
    await page.evaluate(async (times) => {
      const { transport } = await import('/js/transport.js');
      const { state } = await import('/js/state.js');
      const call = transport.call.bind(transport);
      transport.call = async (cmd, a) => {
        const r = await call(cmd, a);
        if (cmd !== 'get_thread' || !r?.messages) return r;
        return { ...r, messages: Array.from({ length: times }, (_, i) => JSON.parse(JSON.stringify(r.messages).replaceAll('call_', `call_${i}_`))).flat() };
      };
      state.views.clear();
    }, times);
    await emit('new-chat');
  };
  const settings = (tab) => emit('open-settings', tab);
  const escape = async () => { for (let i = 0; i < 4; i++) { await page.keyboard.press('Escape'); await wait(120); } };
  return { page, theme, home, wait, still, find, press, emit, say, allow, lengthen, settings, escape, end, errors: async () => (await errors()).filter((e) => !HARMLESS.test(e)) };
}
