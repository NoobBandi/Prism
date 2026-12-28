// What a person does with Prism. A story uses the app and calls `look(name)` on each screen it comes to; it throws, or
// returns what is wrong. A new feature gets a story here: it is then checked in every theme (../kit/README.md).
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { lostLetters } from './checks.mjs';

const root = path.join(import.meta.dirname, '../../..');

const TABS = ['general', 'appearance', 'features', 'providers', 'hosts', 'connectors', 'mcp', 'skills', 'about'];
const WORK = '修改檔案並執行測試';
const keepWorking = async (app, order) => {
  await app.press('加入檔案|Skills 與 MCP');
  await app.press('^持續工作');
  await app.wait(500); // (its limits open after the menu has gone)
  await app.page.keyboard.press('Escape');
  await app.wait(300);
  await app.say(order);
};
const shown = (app, selector) => app.page.evaluate((s) => window.seen(s).length, selector);

/** A model chosen far down a provider's page leaves the page where it is. */
async function staysPut(app) {
  await app.page.setViewportSize({ width: 1320, height: 520 });
  await app.settings('providers');
  const at = () => app.page.evaluate(() => Math.round(document.querySelector('.pv-detail').scrollTop));
  await app.page.evaluate(() => { document.querySelector('.pv-detail').scrollTop = 1e5; });
  await app.wait(400);
  const was = await at();
  const box = await app.page.evaluate(() => {
    const frame = document.querySelector('.pv-detail').getBoundingClientRect();
    const all = window.seen('[role=checkbox], input[type=checkbox]').map((el) => el.getBoundingClientRect()).filter((r) => r.left > frame.left && r.top > frame.top + 40 && r.bottom < frame.bottom - 10);
    const r = all.at(-1);
    return r && [r.left + r.width / 2, r.top + r.height / 2];
  });
  if (!was || !box) return ["no model to choose far down the provider's page"];
  await app.page.mouse.click(...box);
  let least = was;
  for (let i = 0; i < 12; i++) { await app.wait(80); least = Math.min(least, await at()); }
  return was - least > 4 ? [`choosing a model moves the page from ${was} to ${least}`] : [];
}

/** The workbench's edge is dragged, pressed twice, and (where it takes the focus) moved by keys. */
async function edge(app) {
  const width = () => app.page.evaluate(() => document.querySelector('#workbench').getBoundingClientRect().width);
  const to = async (by) => {
    const [x, y] = await app.page.evaluate(() => { const r = document.querySelector('.pr-wb-resize').getBoundingClientRect(); return [r.left + r.width / 2, r.top + 300]; });
    await app.page.mouse.move(x, y);
    if (!by) return app.page.mouse.dblclick(x, y);
    await app.page.mouse.down();
    await app.page.mouse.move(x + by, y, { steps: 6 });
    return app.page.mouse.up();
  };
  const bad = [];
  const rest = await width();
  await to(90);
  await app.wait(500);
  if (Math.abs(rest - 90 - await width()) > 3) bad.push(`the workbench's edge dragged by 90 px: ${rest} to ${await width()}`);
  if (await app.page.evaluate(() => 'wbDrag' in document.querySelector('#stage').dataset)) bad.push("the workbench's edge is still held after a drag");
  const keys = await app.page.evaluate(() => { const el = window.seen('[role=separator][tabindex="0"]')[0]; el?.focus(); return !!el; });
  if (keys) {
    const was = await width();
    await app.page.keyboard.press('ArrowLeft');
    await app.page.keyboard.press('ArrowLeft');
    await app.wait(600);
    if (Math.abs(was + 32 - await width()) > 3) bad.push(`the workbench's edge by two keys: ${was} to ${await width()}`);
  }
  await to(0);
  await app.wait(600);
  if (Math.abs(rest - await width()) > 3) bad.push(`the workbench's edge pressed twice: ${await width()}, not ${rest}`);
  return bad;
}

export const stories = {
  async settings(app, look) {
    for (const tab of TABS) { await app.settings(tab); await look(tab); }
    return await staysPut(app);
  },
  /** The preview of a theme: Prism itself, in frames, which the app's own policy must allow. */
  async preview(app) {
    const theme = await app.page.evaluate(async () => {
      const { openThemePreview } = await import('/js/theme-preview.js');
      const { currentTheme } = await import('/js/theme.js');
      openThemePreview({ id: currentTheme().id });
      return currentTheme().id;
    });
    for (let i = 0; i < 60; i++) {
      await app.wait(250);
      const drawn = await app.page.evaluate(() => {
        const frames = [...document.querySelectorAll('iframe')];
        return frames.length && frames.every((f) => { try { return !!f.contentWindow.prismPreview && !!f.contentDocument.querySelector('#stage [data-ui]'); } catch { return false; } });
      });
      if (drawn) return [];
    }
    return [`the preview of ${theme} stays empty`];
  },
  async forms(app, look) {
    const bad = [];
    for (const [tab, open, then] of [['hosts', '^新增主機'], ['mcp', '^新增伺服器'], ['skills', '^新增 Skill', '^自己寫'], ['providers', '^新增 Provider'], ['providers', '^進階']]) {
      await app.settings(tab);
      await app.press(open);
      if (then) await app.press(then);
      await look(open.slice(1));
      bad.push(...await lostLetters(app));
      await app.escape();
    }
    await app.emit('open-projects');
    await app.press('^新增專案');
    await look('project');
    bad.push(...await lostLetters(app));
    return bad;
  },
  /** A theme from anywhere can't hide or rename what a decision is about, nor take away the way to another theme. */
  async installed(app) {
    if (app.theme !== 'prism') return [];
    const bad = [];
    const make = (id, colors, css, more = {}) => {
      const dir = path.join(app.home, 'themes', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'theme.css'), css);
      writeFileSync(path.join(dir, 'theme.json'), JSON.stringify({ id, name: id, styles: ['theme.css'], ...more, palettes: [{ id: 'p', dark: { colors: colors[0] }, light: { colors: colors[1] } }] }));
    };
    const faint = [{ background: '#0f0f12', text: 'rgb(255 255 255 / 5%)' }, { background: '#ffffff', text: 'rgb(0 0 0 / 8%)' }];
    const plain = [{ accent: '#3355cc' }, { accent: '#3355cc' }];
    make('faint', faint, '');
    make('renames', plain, '#stage * { font-family: Impact } button::after { content: "Ask every time" }', { fonts: { text: 'Webdings', code: 'Webdings' } });
    make('gone', plain, ':root { display: none }');
    make('nodoor', plain, '[data-ui="sidebar"] * { pointer-events: none; opacity: 0 }');
    const use = async (id) => {
      await app.page.evaluate(async (id) => { const t = await import('/js/theme.js'); await t.loadUserThemes(); t.applyTheme(id ? `user-${id}` : 'prism'); }, id);
      await app.wait(900);
    };
    const style = () => app.page.evaluate(() => document.getElementById('user-theme')?.textContent || '');
    const calm = async (when) => { const css = await style(); if (/Ask every time|Webdings/.test(css)) bad.push(`${when}: the theme's CSS or fonts are still on`); };
    const ratio = (selector) => app.page.evaluate(async (selector) => {
      const { contrast } = await import('/js/theme-colors.js');
      const el = window.seen(selector)[0];
      const ground = getComputedStyle(document.querySelector('#stage')).getPropertyValue('--background').trim();
      return el && contrast(getComputedStyle(el).color, ground, ground);
    }, selector);
    for (const id of ['gone', 'nodoor']) {
      await use(id);
      await app.page.keyboard.press('Escape');
      const open = await app.find('設定', { on: '[data-testid=settings-button]' });
      if (open) await app.page.mouse.click(...open);
      await app.wait(600);
      if (!await shown(app, '[data-testid=settings-close]')) bad.push(`${id}: Settings can't be opened any more`);
      await app.page.keyboard.press('Escape');
      await app.wait(400);
    }
    await use('renames');
    if (!/Webdings/.test(await style())) bad.push("the theme's fonts are never used");
    await app.press('.', { on: '[data-action=policy-menu]' });
    await calm('the menu of the approval levels');
    await app.page.keyboard.press('Escape');
    await app.settings('mcp');
    await calm('Settings, MCP');
    await app.page.keyboard.press('Escape');
    await app.wait(400);
    await app.say(WORK);
    for (let i = 0; i < 40 && !await shown(app, '[data-testid=approval-box]'); i++) await app.wait(200);
    await calm('an approval');
    await use('faint');
    const seen = await ratio('[data-testid=approval-box] pre, [data-testid=approval-box] code, [data-testid=approval-box] .pr-mono, [data-testid=approval-box]');
    if (!(seen >= 3)) bad.push(`the words of an approval have a contrast of ${seen?.toFixed?.(2)}`);
    await app.page.keyboard.press('ControlOrMeta+Alt+Shift+Digit0');
    await app.wait(400);
    if (await app.page.evaluate(() => document.querySelector('#stage').dataset.palette.startsWith('user-'))) bad.push("the keys don't bring Prism's own look back");
    return bad;
  },
  /** An approval is answered by the mouse, by keys, and refused. */
  async approvals(app, look) {
    const request = () => app.page.evaluate(() => document.querySelector('[data-testid=approval-box]')?.dataset.request || '');
    const answered = async (how, answer) => {
      for (let i = 0; i < 20 && !await request(); i++) await app.wait(300);
      const was = await request();
      await app.wait(400);
      await answer();
      await app.wait(1200);
      return was && await request() !== was ? [] : [`an approval isn't answered by ${how}`];
    };
    await app.say(WORK);
    await app.wait(1500);
    await look('asked');
    return [
      ...await answered('a press', () => app.press('.', { on: '[data-decision]' })),
      ...await answered('Enter', () => app.page.keyboard.press('Enter')),
      ...(await app.allow(4), await app.say(WORK), await answered('refusing', () => app.press('.', { on: '[data-decision=deny]' }))),
    ];
  },
  /** What is asked about is shown whole: characters that hide or turn words, every file by its name, and that there is
   *  more below. In the box, and as a card that waits. */
  async askedWhole(app, look) {
    const bad = [];
    const LINES = 90;
    const file = (name, words) => `--- a/${name}\n+++ b/${name}\n@@ -1,1 +1,${LINES + 1} @@\n one\n${Array.from({ length: LINES }, (_, i) => `+${words} ${i}`).join('\n')}\n`;
    const diff = file('src/first.rs', 'safe') + file('src/second.rs', 'turned \u202e words');
    const CASES = {
      'a change of two files': { kind: 'file_change', path: 'src/first.rs, src/second.rs', diff },
      'a command': { kind: 'command', command: `ls\u200b ; rm -rf \u202ex\n${Array.from({ length: 60 }, (_, i) => `echo ${i}`).join('\n')}\necho THE-LAST`, cwd: '/tmp' },
    };
    const text = (where) => app.page.evaluate((where) => [...document.querySelectorAll(where)].flatMap((el) => [el, ...window.every(el)]).flatMap((el) => [...el.childNodes].filter((n) => n.nodeType === 3 && el.checkVisibility?.()).map((n) => n.data)).join('\u0001'), where);
    const wrong = (name, words) => {
      if (/[\u200b\u202e]/.test(words)) bad.push(`${name}: a hidden character is not written out`);
      if (!words.includes('⟨U+202E⟩')) bad.push(`${name}: what turns the words is not told`);
      for (const w of name.includes('files') ? ['src/first.rs', 'src/second.rs', 'safe 89', '89'] : ['⟨U+200B⟩', 'THE-LAST']) if (!words.includes(w)) bad.push(`${name}: “${w}” is not there`);
      if (name.includes('files') && words.split('\u0001').filter((w) => w.trim() === 'src/second.rs').length < 1) bad.push(`${name}: the second file has no heading`);
      if (!/下面還有|\bbelow\b/i.test(words)) bad.push(`${name}: nothing says that there is more below`);
    };
    await app.say(WORK);
    for (let i = 0; i < 40 && !await shown(app, '[data-testid=approval-box]'); i++) await app.wait(200);
    for (const [name, approval] of Object.entries(CASES)) {
      await app.page.evaluate(async (approval) => {
        const { activeView, emit } = await import('/js/state.js');
        const v = activeView();
        v.approvals = [{ ...v.approvals[0], tool: approval.kind === 'command' ? 'shell' : 'write_file', approval }];
        emit('parts');
      }, approval);
      await app.wait(900);
      await look(name);
      wrong(name, await text('[data-testid=approval-box]'));
    }
    // The same, waiting as a card.
    for (const [name, approval] of Object.entries(CASES)) {
      const words = await app.page.evaluate(async (approval) => {
        const { pendingHtml } = await import('/js/persist-rows.js');
        const { setHtml } = await import('/js/util.js');
        const { activeView } = await import('/js/state.js');
        document.querySelector('#asked-card')?.remove();
        const box = Object.assign(document.createElement('div'), { id: 'asked-card' });
        box.style.cssText = 'position:fixed;inset:60px 60px auto 300px;max-height:90vh;overflow:auto;z-index:50;background:var(--background)';
        document.querySelector('#stage').append(box);
        const run = { pending: [{ id: `r-${approval.kind}`, kind: 'approval', from: 'x', tool: 'shell', summary: 'only the beginning…', approval }] };
        setHtml(box, pendingHtml({ id: activeView().id, persistent: run }, () => 'A'));
      }, approval);
      await app.wait(900);
      await look(`${name}, waiting`);
      wrong(`${name}, waiting`, await text('#asked-card'));
    }
    await app.page.evaluate(() => document.querySelector('#asked-card')?.remove());
    return bad;
  },
  async conversation(app, look) {
    await app.say(WORK);
    await app.allow(6);
    await look('done');
    await app.press('檢視面板');
    for (const tab of ['計畫', '背景', '檢查點', '用量']) {
      // (YunUI shows how much is used in the message box: its panel has no such tab.)
      if (!await app.find(tab, { on: '[role=tab]', last: true })) continue;
      await app.press(tab, { on: '[role=tab]', last: true });
      await look(tab);
    }
    await app.press('.', { on: '[data-testid=regen-menu]', last: true });
    await look('answer again');
    await app.escape();
    // (One edits a message one sees.)
    if (app.page.mouse.wheel) { await app.page.mouse.move(700, 300); for (let i = 0; i < 8; i++) { await app.page.mouse.wheel(0, -300); await app.wait(60); } } else await app.page.evaluate(() => { document.querySelector('#conversation').scrollTop = 0; });
    await app.wait(300);
    await app.press('.', { on: '[data-action=edit-user]' });
    await look('edit');
    return lostLetters(app);
  },
  /** A long conversation, then an empty one, then back: nothing goes aside. */
  async longAndShort(app, look) {
    for (const words of ['用表格比較', WORK]) { await app.say(words); await app.allow(6); }
    await look('long');
    await app.emit('new-chat');
    await look('empty');
    await app.press('^用表格比較');
    await look('long again');
    await app.lengthen();
    await app.press('^用表格比較');
    await app.say('你好');
    await app.allow(3);
    await look('very long');
    for (const tab of ['about', 'general', 'about', 'providers']) { await app.settings(tab); await look(`settings ${tab}`); }
  },
  async engine(app, look) {
    for (const words of ['用表格比較', '寫一個數學公式', '上網查一下最新版本', '請用平行子代理檢查', '給我一個 400 bad request']) {
      await app.emit('new-chat');
      await app.say(words);
      await app.allow(5);
      await look(words);
    }
  },
  async workbench(app, look) {
    await app.emit('open-file', { path: 'src/lib.rs' });
    await look('file');
    const bad = await edge(app);
    for (const path of ['README.md', 'tests/greet.rs', 'src/main.rs', 'a-very-long-name-of-a-file.config.mjs']) await app.emit('open-file', { path });
    await look('many files');
    await app.emit('open-url', { url: 'http://localhost:5173' });
    await look('browser');
    await app.page.keyboard.press('ControlOrMeta+p');
    await app.wait(500);
    await look('quick open');
    await app.escape();
    await app.say('啟動開發伺服器');
    await app.allow(4);
    await app.press('檢視面板');
    await app.press('背景', { on: '[role=tab]' });
    await app.press('.', { on: '[data-bgact=open]' });
    await look('job');
    return bad;
  },
  async menus(app, look) {
    await app.say('你好');
    await app.allow(3);
    for (const key of ['加入檔案|Skills 與 MCP', '每次詢問', '選擇模型|^Qwen4 Max']) {
      await app.press(key);
      await look(key);
      if (!await shown(app, '[role=menu], [role=dialog], [role=listbox], [data-role=dropdown-portal], .pr-menu, .ag-v2-popover')) throw new Error(`“${key}” opens nothing`);
      await app.escape();
    }
    await app.page.keyboard.press('ControlOrMeta+k');
    await app.wait(500);
    await look('search');
    const bad = await lostLetters(app);
    await app.page.keyboard.press('Escape');
    await app.wait(400);
    if (await shown(app, '[role=dialog]')) return [...bad, 'the search does not close on Escape'];
    // The right-click menu, over a window too.
    await app.settings('providers');
    const field = await app.page.evaluate(() => { const r = window.seen('input:not([type=checkbox], [type=radio], [type=password])')[0].getBoundingClientRect(); return [r.left + 40, r.top + r.height / 2]; });
    await app.page.mouse.click(...field, { button: 'right' });
    await app.wait(600);
    await look('right-click');
    const over = await app.page.evaluate(() => {
      const row = window.seen('[role^=menuitem]:not([data-disabled]), .pr-ctx-item:not([disabled])').at(-1);
      if (!row) return 'does not come';
      const r = row.getBoundingClientRect();
      const [x, y] = [r.left + 20, r.top + r.height / 2];
      let top = document.elementFromPoint(x, y);
      for (let next; (next = top?.shadowRoot?.elementFromPoint(x, y)) && next !== top;) top = next;
      return row.contains(top) ? '' : 'is behind the window';
    });
    if (over) bad.push(`the right-click menu in Settings ${over}`);
    return bad;
  },
  async group(app, look) {
    await app.emit('open-groups');
    await look('create');
    await app.page.keyboard.type('網站小組');
    await app.press('^下一步');
    await app.wait(700);
    await look('room');
    if (!await app.page.evaluate(() => [...window.every()].some((el) => el.textContent.trim() === '網站小組'))) return ['the name typed first is not the group’s'];
    await app.press('組長', { on: 'button:not([aria-haspopup]):not([role=combobox])', last: true });
    await look('member');
    await app.escape();
    await app.press('^完成$');
    await app.say('做一個網站');
    for (let i = 0; i < 40 && !await shown(app, '[data-testid=group-typing]'); i++) await app.wait(100);
    await app.wait(500);
    await look('someone at work');
    await app.allow(10);
    await look('at work');
    return [];
  },
  /** Keep working asks three things at once; the answers are sent. */
  async questions(app, look) {
    await keepWorking(app, '選項 上線新版');
    for (let i = 0; i < 130 && !await shown(app, '[data-testid=ask-card]'); i++) await app.allow(0.5);
    await look('asked');
    for (let i = 0; i < 3 && await app.find('下一(題|步|個)'); i++) await app.press('下一(題|步|個)');
    await app.press('^回答( |$)');
    await app.wait(1200);
    await look('answered');
    return await shown(app, '[data-testid=group-answered]') ? [] : ['the answers are not sent'];
  },
  async keepWorking(app, look) {
    await keepWorking(app, '驗證 把測試修好');
    await app.allow(22);
    await look('checked');
  },
  /** The message box takes every letter, and those of an input method; a message is sent by Enter. */
  async writing(app, look) {
    const bad = await lostLetters(app);
    await look('empty again');
    await app.say('你好');
    await app.allow(3);
    return await app.page.evaluate(() => window.seen('.pr-md').length) ? bad : [...bad, 'a message is not sent by Enter'];
  },
  /** A picture is attached, sent, and looked at large. */
  async pictures(app, look) {
    await app.page.evaluate(async () => {
      const c = Object.assign(document.createElement('canvas'), { width: 320, height: 200 });
      const g = c.getContext('2d');
      g.fillStyle = '#4a7dd6';
      g.fillRect(0, 0, 320, 200);
      const files = new DataTransfer();
      files.items.add(new File([await new Promise((r) => c.toBlob(r))], '圖.png', { type: 'image/png' }));
      window.seen('textarea').at(-1).dispatchEvent(new ClipboardEvent('paste', { clipboardData: files, bubbles: true, composed: true, cancelable: true }));
    });
    await app.wait(700);
    await look('attached');
    if (!await shown(app, 'img[src^="data:image/png"], img[src^="blob:"]')) return ['a pasted picture is not attached'];
    await app.press('圖.png|^$', { on: ':is(button, [role=button]):has(img[src^="data:image/png"], img[src^="blob:"]), img[src^="data:image/png"], img[src^="blob:"]' });
    await look('large');
    const large = () => app.page.evaluate(() => window.seen('img').some((el) => el.getBoundingClientRect().width > 200));
    for (let i = 0; i < 20 && !await large(); i++) await app.wait(100);
    if (!await large()) return ['a picture does not open large'];
    await app.page.keyboard.press('Escape');
    await app.wait(500);
    return await large() ? ['a large picture does not close on Escape'] : [];
  },
  /** Several conversations are chosen in the sidebar and deleted, after a question. */
  async selecting(app, look) {
    for (const words of ['你好', '用表格比較']) {
      await app.emit('new-chat');
      await app.say(words);
      await app.allow(4);
    }
    const count = () => app.page.evaluate(async () => (await import('/js/state.js')).state.threads.length);
    const was = await count();
    await app.press('^選取多個');
    await look('choosing');
    await app.press('^(你好|用表格比較)', { on: '[role=checkbox], input[type=checkbox], [data-action=toggle-select]' });
    await look('one chosen');
    await app.press('^刪除');
    await look('asked');
    if (await count() !== was) return ['conversations are deleted without a question'];
    await app.press('^刪除', { last: true });
    await app.wait(800);
    return await count() === was - 1 ? [] : [`${was - await count()} conversations deleted, not 1`];
  },
  /** A project is made and its page used. */
  async projects(app, look) {
    await app.emit('open-projects');
    await app.press('^新增專案');
    await app.page.keyboard.type('官網');
    await app.press('^選擇資料夾');
    await app.page.keyboard.type(app.home);
    await app.press('^使用$');
    await look('filled');
    await app.press('^(新增|新增專案)$', { last: true });
    await app.wait(900);
    await look('page');
    if (await shown(app, '[role=dialog]')) return ['the project is not made'];
    const bad = await lostLetters(app);
    await app.emit('open-projects');
    await look('list');
    for (let i = 0; i < 80 && !await app.page.evaluate(async () => (await import('/js/state.js')).state.projects?.length); i++) await app.wait(100);
    // Its own menu in the sidebar, and a long list of conversations under it.
    await app.page.evaluate(async () => {
      const { state, emit } = await import('/js/state.js');
      const at = (i) => new Date(Date.now() - i * 60000).toISOString();
      state.threads = Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, title: `第 ${i} 個對話`, cwd: state.projects[0].cwd, created_at: at(i), updated_at: at(i) }));
      emit('threads');
    });
    await app.wait(400);
    const rows = () => app.page.evaluate(() => new Set(window.seen('[data-id^=t]').filter((el) => el.getBoundingClientRect().left < 260 && !el.closest('.pr-proj[data-open=false]')).map((el) => el.dataset.id)).size);
    if (!await rows()) await app.press('^官網');
    const few = await rows();
    await app.press('^顯示全部');
    if (few !== 5 || await rows() !== 9) bad.push(`a project shows ${few} conversations, then ${await rows()} of 9`);
    await app.press('^收起$');
    if (await rows() !== few) bad.push('all the conversations of a project stay when they are folded again');
    await look('conversations');
    if (app.theme === 'prism') return bad;
    await app.press('^官網', { right: true });
    await look('menu');
    for (const words of ['在此專案開新對話', '開啟專案頁', '編輯專案', '移除專案']) if (!await app.find(`^${words}$`, { on: '[role^=menuitem]' })) bad.push(`not in a project's menu: ${words}`);
    await app.escape();
    await app.press('^選取多個');
    await app.press('^全選');
    await look('all chosen');
    if (!await app.find('^(刪除|取消)') || !await app.page.evaluate(() => [...window.every()].some((el) => /^已選 9 個$/.test(el.textContent.trim())))) bad.push('not all the conversations of a project are chosen at once');
    return bad;
  },
  /** A folder of notes: opened, searched, moved by hand, and the graph of it. */
  async documents(app, look) {
    const dir = realpathSync(mkdtempSync(path.join(root, 'target/tmp/notes-')));
    const bad = [];
    try {
      for (const d of ['計畫', '會議/十二月']) mkdirSync(path.join(dir, d), { recursive: true });
      const write = (name, text) => writeFileSync(path.join(dir, name), text);
      write('首頁.md', '---\ntags: [專案, 重要]\ndue: 2026-12-31\ndone: false\n---\n連到 [[發佈計畫]]，還有 `code`。\n\n## 待辦\n\n- [ ] 寫說明\n- [x] 開 repo\n\n| 項目 | 數量 |\n|---|---|\n| 甲 | 3 |\n\n### 細節\n\n結尾。\n');
      write('計畫/發佈計畫.md', '回到 [[首頁]]。\n');
      write('會議/十二月/週會.md', '首頁 沒有連結。\n');
      write('一個很長很長的筆記名稱用來看會不會被切掉而且還沒結束.md', '…\n');
      await app.page.evaluate(async () => {
        const { state, emit } = await import('/js/state.js');
        const { lsSet } = await import('/js/util.js');
        state.prefs.features = { ...state.prefs.features, docs: true };
        lsSet('features', state.prefs.features);
        emit('features', 'docs');
      });
      await app.wait(300);
      await app.press('^文件$');
      await look('start');
      await app.page.evaluate(async (dir) => {
        await (await import('/js/transport.js')).transport.call('docs_open', { path: dir, create: false });
        dispatchEvent(new Event('focus'));
      }, dir);
      await app.wait(600);
      const HIT = '.dv-row-hit, [data-dv-hit]';
      const seen = (sel) => app.page.evaluate((sel) => window.seen(sel).length, sel);
      await app.press('^首頁', { on: HIT });
      await app.wait(600);
      if (!await seen('.cm-editor')) bad.push('a note does not open');
      await app.press('^會議', { on: HIT });
      await app.press('^計畫', { on: HIT });
      await look('note');
      if (!await seen('[data-dv=side][aria-pressed=true]')) await app.press('.', { on: '[data-dv=side]' });
      await look('outline');
      await app.press('^發佈計畫', { on: HIT, right: true });
      await look('menu of a note');
      await app.press('新分頁', { on: '[role^=menuitem], .pr-ctx-item' });
      await app.wait(500);
      const tabs = () => app.page.evaluate(() => new Set(window.seen('[data-tab]:not(.ds)').filter((el) => el.getBoundingClientRect().left > 500).map((el) => el.dataset.tab)).size);
      if (await tabs() !== 2) bad.push(`${await tabs()} tabs are open, not 2`);
      await app.page.evaluate(() => document.querySelector('.dv-page').scrollTo(0, 9e4));
      await look('two notes');
      // Into another folder, by hand.
      const [from, to] = [await app.find('^發佈計畫', { on: HIT, last: true }), await app.find('^會議', { on: HIT })];
      await app.page.mouse.move(...from);
      await app.page.mouse.down();
      await app.page.mouse.move(from[0] + 8, from[1] + 12, { steps: 3 });
      await app.page.mouse.move(...to, { steps: 6 });
      await app.wait(200);
      await look('carried');
      await app.page.mouse.up();
      await app.wait(700);
      if (await seen('[data-dv=yes], [data-choice]')) await app.press('.', { on: '[data-choice=yes], [data-choice]', last: true });
      await app.wait(700);
      if (!existsSync(path.join(dir, '會議/發佈計畫.md'))) bad.push('a note dragged to a folder is not in it');
      const field = await app.page.evaluate(() => { const r = window.seen('[data-dv-q]')[0].getBoundingClientRect(); return [r.left + 40, r.top + r.height / 2]; });
      await app.page.mouse.click(...field);
      await app.page.keyboard.type('連結');
      await app.wait(600);
      await look('found');
      if (!await app.find('週會', { on: HIT })) bad.push('the words of a note are not found');
      await app.page.keyboard.press('Escape');
      await app.press('.', { on: '[data-dv=map]' });
      await app.wait(900);
      await look('graph');
      // The AI may read them once that is allowed; after that, "@" in a message offers them.
      await app.page.evaluate(async () => {
        const { transport } = await import('/js/transport.js');
        const { emit } = await import('/js/state.js');
        await transport.call('docs_use', { ai: true });
        await (await import('/js/docs/names.js')).refreshNames();
        emit('new-chat');
      });
      await app.wait(600);
      const box = await app.page.evaluate(() => { const r = window.seen('textarea').at(-1).getBoundingClientRect(); return [r.left + 50, r.top + 14]; });
      await app.page.mouse.click(...box);
      await app.page.keyboard.type('看 @首');
      await app.wait(500);
      await look('a note is named');
      await app.page.keyboard.press('Enter');
      await app.wait(300);
      const said = await app.page.evaluate(() => window.seen('textarea').at(-1).value);
      if (!/^看 \[\[首頁\]\] ?$/.test(said)) bad.push(`a note chosen after "@" is written “${said}”`);
      return bad;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  /** The changes of a file open beside the conversation; words of an answer are quoted. */
  async changes(app, look) {
    await app.say(WORK);
    await app.allow(6);
    await app.press('lib\\.rs', { last: true });
    await app.wait(900);
    await look('diff');
    const bad = await shown(app, '.wb-diff, .cm-editor, [class*=diff]') ? [] : ['the changes of a file do not open'];
    await app.emit('new-chat');
    await app.say('你好');
    await app.allow(4);
    const line = await app.page.evaluate(() => {
      const el = window.seen('.pr-md li, .pr-md p').at(-1);
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return [r.left + 4, r.top + 10, Math.min(r.right - 4, r.left + 160)];
    });
    await app.page.mouse.move(line[0], line[1]);
    await app.page.mouse.down();
    await app.page.mouse.move(line[2], line[1], { steps: 8 });
    await app.page.mouse.up();
    await app.wait(600);
    await look('words chosen');
    // (Prism's own look has it in the menu of the right button.)
    if (app.theme === 'prism') await app.page.mouse.click(line[0] + 20, line[1], { button: 'right' });
    await app.wait(300);
    await app.press('^引用');
    await look('quoted');
    return bad;
  },
  /** Every theme is chosen from this one, by its card. */
  async switching(app) {
    const bad = [];
    for (const [id, name] of [['yunui', 'YunUI'], ['shadcn', 'shadcn/ui'], ['heroui', 'HeroUI'], ['once-ui', 'Once UI'], ['', 'Prism']]) {
      await app.settings('appearance');
      await app.press(`^${name}$`);
      await app.wait(500);
      const now = await app.page.evaluate(() => document.querySelector('#stage').dataset.palette);
      if (id ? now !== id : ['yunui', 'shadcn', 'heroui', 'once-ui'].includes(now)) bad.push(`${name} can't be chosen (${now} is shown)`);
    }
    // Again and again, faster than anyone would: parts come and go while the styles change.
    await app.page.evaluate(() => { window.alive = true; });
    for (let i = 0; i < 80; i++) {
      const here = await app.page.evaluate(async ([theme, i]) => {
        if (!window.alive) return false;
        const { applyTheme } = await import('/js/theme.js');
        Object.assign((await import('/js/state.js')).state.prefs, { theme, mode: i % 2 ? 'dark' : 'light' });
        applyTheme();
        await new Promise((ok) => setTimeout(ok, 40 + (i % 7) * 25));
        return true;
      }, [['shadcn', 'heroui', 'once-ui', 'prism', 'yunui'][i % 5], i]);
      if (!here) return [...bad, `the page ended after ${i} changes of theme`];
    }
    return bad;
  },
};
