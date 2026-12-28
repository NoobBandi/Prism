// What is looked at on every screen of every story.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const hooks = readFileSync(path.join(import.meta.dirname, '../../ui/js/theme-hooks.js'), 'utf8');
const PLACES = [...hooks.matchAll(/^ {2}\['([\w-]+)', '(.*)'\],$/gm)].map((m) => [m[1], m[2]]);

/** Places the theme has a part for that Prism draws all the same: another name took them, or the part gave way. */
export const lostPlaces = (page) => page.evaluate(async (places) => {
  const { hasPart } = await import('/js/parts.js');
  const boxes = ['DIV', 'SECTION', 'P', 'H3', 'SPAN', 'HEADER', 'NAV', 'ASIDE'];
  const out = new Set();
  for (const [name, selector] of places) {
    if (!hasPart(name)) continue;
    for (const el of document.querySelectorAll(`#stage :is(${selector})`)) {
      if (!el.checkVisibility()) continue;
      if (el.dataset.ui !== name && !hasPart(el.dataset.ui || '-')) out.add(`${name}: taken by ${el.dataset.ui}`);
      else if (el.dataset.ui === name && boxes.includes(el.tagName) && !el.hasAttribute('data-parted')) out.add(`${name}: not drawn by the theme`);
    }
  }
  for (const el of document.querySelectorAll('#stage [data-ui-lost]')) if (hasPart(el.dataset.ui)) out.add(`${el.dataset.ui}: a <${el.localName}> can't hold the theme's part`);
  return [...out];
}, PLACES);

// Prism's own drawing that stays in every theme, and why. Anything else that shows in a theme is reported.
const STAYS = [
  /^(main|inspector|workbench|page|settings-dialog|composer-area|backdrop|provider-page|card|settings-card|image-card|image-batch)\*? \| (div|aside|section|main|figure)\S* \| (ground|line)/, // the panes themselves, coloured by the theme's palette
  /pr-(insp-head|qo-layer|br-host|wb-content)\b.* \| (ground|line)/,
  /^(job-output|browser-frame)/, // what a program wrote, and a web page
  /pr-tp|^no place \| (label|section|figure)\.>/, // the theme preview: the tool a theme is looked at with is the same in all of them
  /pr-br-progress/, // a page that loads: a line over the browser
  /gp-(me-)?bubble|pr-gh-thumb/, // words and pictures of a message, in the theme's bubble
  /pr-home-mark/, // Prism's own mark
  /dv-(foot|words|crumb|title|ghost)|\.dp-/, // a note, with its name, its properties and how long it is: content, in the theme's letters
];
/** From now on: what is painted by Prism itself for longer than a moment. Looked at all the time, as a sign that someone
 *  is at work is gone before a screen stands still. */
export const watchOwn = (page) => page.evaluate(() => {
  const clear = (c) => c === 'transparent' || /, 0\)$|\/ 0\)$/.test(c);
  const name = (el) => `${el.localName}.${String(el.className).split(' ').filter((c) => c && !/^is-|ag-v2-scroll/.test(c)).slice(0, 2).join('.')}`;
  window.ownDrawn = new Map();
  let last = new Set();
  setInterval(() => {
    const now = new Set();
    for (const el of document.querySelectorAll('#stage *')) {
      if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || el.shadowRoot || el.closest('[data-part], .pr-md, .cm-editor, .ag-v2-mascot-stage, .pr-approve, .pr-ap-dock, .pr-confirm, .pr-sp, #asked-card')) continue;
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2 || box.right < 1 || box.left > innerWidth || box.bottom < 1 || box.top > innerHeight) continue;
      const style = getComputedStyle(el);
      const place = el.closest('[data-ui]');
      const what = [];
      // Plain words in a place of a theme have its letters and colours.
      if ((!place || ['page', 'main'].includes(place.dataset.ui)) && [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) what.push('words');
      if (!clear(style.backgroundColor) || style.backgroundImage !== 'none') what.push('ground');
      if (['Top', 'Right', 'Bottom', 'Left'].some((d) => parseFloat(style[`border${d}Width`]) && style[`border${d}Style`] !== 'none' && !clear(style[`border${d}Color`]))) what.push('line');
      if (el.getAnimations().some((a) => a.effect.getTiming().iterations === Infinity)) what.push('moves');
      if (what.length) now.add(`${place ? place.dataset.ui + (place.hasAttribute('data-parted') ? '*' : '') : 'no place'} | ${el.className ? name(el) : `${name(el.parentElement)}>${el.localName}`} | ${what.join('+')}`);
    }
    for (const x of now) if (last.has(x)) window.ownDrawn.set(x, true);
    last = now;
  }, 200);
});
export const ownDrawn = async (page) => (await page.evaluate(() => [...(window.ownDrawn?.keys() || [])])).filter((x) => !STAYS.some((re) => re.test(x)));

/** Controls in Prism's own markup, by the place they stand in: a feature no theme draws yet. (Decisions stay Prism's.) */
export const ownControls = (page) => page.evaluate(() => {
  const own = [...document.querySelectorAll('#stage :is(button, input, select, textarea)')].filter((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getBoundingClientRect().width > 3
    && !el.closest('.pr-md, .pr-approve, .pr-ap-dock, .pr-sp, .pr-confirm, .cm-editor, .dv-sheet > :is(.dv-title, .dv-props), .ig-batch, .pr-table-wrap, .ag-v2-mascot-stage'));
  return [...new Set(own.map((el) => `${el.closest('[data-ui]')?.dataset.ui || 'no place'}: ${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]}`))];
});

/** What can be told to look wrong by measure: words cut, squeezed or off the window, a field too low for its words. */
export const looks = (page) => page.evaluate(() => {
  const out = new Set();
  // In a row that scrolls sideways, what is past its end is meant to be (`tabRows` looks at those).
  const scrolls = (el) => {
    for (; el; el = el.assignedSlot || el.parentElement || el.getRootNode().host) if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
    return false;
  };
  for (const el of window.every(document.body)) {
    if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) continue;
    const style = getComputedStyle(el);
    // A scroll bar that takes room does not lie over the ends of what it scrolls (seen in the desktop app).
    if (/auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1 && el.offsetWidth - el.clientWidth > 6 && el.scrollWidth > el.clientWidth + 1 && !el.closest('pre, table, .cm-scroller') && el.tagName !== 'TEXTAREA') out.add(`cut by its scroll bar: “${el.textContent.trim().slice(0, 24)}”`);
    const text = [...el.childNodes].find((n) => n.nodeType === 3 && n.data.trim());
    const said = (text?.data || el.placeholder || '').trim().slice(0, 24);
    if (el.tagName === 'TEXTAREA' && el.clientHeight < 60 && el.clientWidth > 200 && el.scrollHeight > el.clientHeight + 3) out.add(`field cut: “${said}”`);
    if (!text || el.closest('[inert], [aria-hidden=true]')) continue;
    if (/hidden|clip/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 2 && style.textOverflow !== 'ellipsis' && style.webkitLineClamp === 'none') out.add(`words cut: “${said}”`);
    const range = document.createRange();
    range.selectNodeContents(text);
    const r = range.getBoundingClientRect();
    if (r.width && (r.left > innerWidth || r.right < 0)) continue; // a closed panel
    if ((r.right > innerWidth + 2 || r.left < -2) && !scrolls(el)) out.add(`off the window: “${said}”`);
  }
  return [...out];
});

/** From now on: says when what is in the middle of a page goes aside though its box is as wide as before. (A scroll bar
 *  that takes room does it: in the desktop app with a mouse, not in a test browser.) */
export const watchSteady = (page) => page.evaluate(() => {
  const PAIRS = [['#conversation', '#stream'], ['.gp-feed', '.gp-feed-in'], ['.pr-set-main', '.pr-set-inner'], ['.pv-detail', ':scope > *'], ['.pr-insp-body', ':scope > *']];
  const was = new Map();
  window.moved = new Set();
  // An element of the conversation taken out and put back, again and again, has the page work it all out anew each time.
  const turns = new WeakMap();
  const stream = document.querySelector('#stream');
  if (stream) new MutationObserver((changes) => {
    const out = new Set(changes.flatMap((m) => [...m.removedNodes]));
    for (const n of changes.flatMap((m) => [...m.addedNodes])) {
      if (!out.has(n)) continue;
      turns.set(n, (turns.get(n) || 0) + 1);
      if (turns.get(n) === 20) window.moved.add(`the conversation: ${n.dataset?.part || n.className || n.nodeName} is moved about while nothing about its place changes`);
    }
  }).observe(stream, { childList: true });
  const step = () => {
    const lost = document.querySelector('button :is(.ag-v2-stream-caret, .pr-stream-tail)');
    if (lost) window.moved.add(`the conversation: what is being written ends in the button "${lost.closest('button').textContent.trim()}"`);
    for (const [box, inside] of PAIRS) {
      const a = document.querySelector(box);
      const b = a?.checkVisibility() && a.querySelector(inside);
      if (!b) { was.delete(box); continue; }
      const [o, i] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
      const before = was.get(box);
      const now = { width: o.width, left: i.left - o.left, el: a };
      // (A box that opens or closes changes its width on the way: only one that stands still counts.)
      if (before && before.el === a && before.width === now.width && Math.abs(before.left - now.left) > 0.6) window.moved.add(`${box}: what is in it goes aside by ${(now.left - before.left).toFixed(1)}`);
      was.set(box, now);
    }
    requestAnimationFrame(step);
  };
  step();
});
export const steady = (page) => page.evaluate(() => {
  const said = [...(window.moved || [])];
  window.moved?.clear();
  // A theme's card fills its place, so those of a row are of one height.
  for (const el of document.querySelectorAll('.pr-cn-card[data-parted]')) {
    const card = el.partBody?.shadowRoot?.firstElementChild?.firstElementChild;
    if (card && el.checkVisibility() && el.getBoundingClientRect().height - card.getBoundingClientRect().height > 1) { said.push('the cards of a row are of different heights'); break; }
  }
  // The key under the list of providers leaves the list its room.
  if ([...document.querySelectorAll('[data-ui=provider-add]')].some((el) => el.getBoundingClientRect().height > 90)) said.push('the key under the providers takes the room of the list');
  // A key is not pushed out of the window.
  const out = window.seen('button, [role=button]').find((el) => { const r = el.getBoundingClientRect(); return r.width > 8 && r.left < innerWidth && r.right > innerWidth + 1 && el.checkVisibility({ opacityProperty: true }) && !el.closest('[inert], [aria-hidden=true]'); });
  if (out) said.push(`a key is cut by the window: “${(out.getAttribute('aria-label') || out.textContent).trim().slice(0, 24)}”`);
  if (document.querySelector('.pr-math:empty')) said.push('a formula shows nothing');
  // Beside the workbench and the inspector the conversation keeps its room.
  const stage = document.querySelector('#stage');
  const main = stage?.querySelector('.ag-v2-main')?.getBoundingClientRect().width;
  if (stage?.dataset.wb === 'open' && stage.dataset.wbMoving == null && innerWidth >= 1280 && main < 380) said.push(`the conversation is ${Math.round(main)} wide beside the workbench`);
  return said;
});

/** Rows of tabs: the chosen one is in view, and a few of them fit. */
export const tabRows = (page) => page.evaluate(() => {
  const out = [];
  const name = (t) => (t.getAttribute('aria-label') || t.textContent).trim().slice(0, 16);
  for (const list of window.seen('[role=tablist]')) {
    const tabs = [...list.querySelectorAll('[role=tab]')].filter((t) => t.checkVisibility());
    // What is seen of the row: its own box, cut by every box around it that cuts.
    let [left, right] = [0, innerWidth];
    for (let el = list; el; el = el.assignedSlot || el.parentElement || el.getRootNode().host) {
      if (el !== list && getComputedStyle(el).overflowX === 'visible') continue;
      const r = el.getBoundingClientRect();
      if (el !== list || getComputedStyle(el).overflowX !== 'visible') [left, right] = [Math.max(left, r.left), Math.min(right, r.right)];
    }
    const chosen = tabs.find((t) => t.getAttribute('aria-selected') === 'true')?.getBoundingClientRect();
    if (chosen && right - left > 60 && (chosen.left + Math.min(40, chosen.width) > right + 1 || chosen.right - Math.min(40, chosen.width) < left - 1)) out.push(`the chosen tab “${name(tabs.find((t) => t.getAttribute('aria-selected') === 'true'))}” is out of view`);
    // (With a mouse a scroll bar takes room: across a row of tabs it leaves half of them.)
    for (let el = list, n = 0; el && n < 3; el = el.parentElement, n++) if (el.offsetHeight < 80 && /auto|scroll/.test(getComputedStyle(el).overflowX) && el.offsetHeight - el.clientHeight > 5) out.push(`a scroll bar lies across the tabs “${name(tabs[0])}…”`);
    const box = list.getBoundingClientRect();
    if (tabs.length > 1 && tabs.length <= 4) for (const t of tabs) { const r = t.getBoundingClientRect(); if (r.right > Math.max(box.right, 0) + 4 && r.right > right + 4) out.push(`the tab “${name(t)}” is past the end by ${Math.round(r.right - right)}`); }
  }
  return [...new Set(out)];
});

/** Types fast into every field that shows; those that don't hold every letter. */
export async function lostLetters({ page, wait }) {
  const TEXT = 'abc修改測試xyz';
  const fields = await page.evaluate(() => window.seen('input:not([type=file], [type=color], [type=checkbox], [type=radio], [type=number]), textarea').filter((el) => !el.readOnly && !el.disabled && el.getAttribute('role') !== 'combobox').filter((el) => {
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    let at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    while (at?.shadowRoot) {
      const inner = at.shadowRoot.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!inner || inner === at) break;
      at = inner;
    }
    return at === el;
  }).map((el, i) => (el.dataset.check = String(i), el.getAttribute('aria-label') || el.placeholder || `field ${i}`)));
  const out = [];
  for (const [i, name] of fields.entries()) {
    const at = await page.evaluate((i) => {
      const el = window.seen(`[data-check="${i}"]`)[0];
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return [r.left + Math.min(60, r.width / 2), r.top + Math.min(14, r.height / 2)];
    }, i);
    if (!at) continue;
    await page.mouse.click(...at);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(TEXT, { delay: 4 });
    await wait(450);
    const held = await page.evaluate(() => {
      let el = document.activeElement;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      return el?.value;
    });
    if (page.keyboard.compose) {
      // Words of an input method (the desktop app only: a test browser has none).
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('Backspace');
      await page.keyboard.compose('ㄓㄨㄥ', '中');
      await page.keyboard.compose('ㄨㄣ', '文');
      await wait(450);
      const words = await page.evaluate(() => {
        let el = document.activeElement;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        return el?.value;
      });
      if (words !== '中文') out.push(`an input method in “${name}” gives ${JSON.stringify(words)}`);
    }
    if (held !== TEXT) out.push(`letters lost in “${name}”: ${JSON.stringify(held)}`);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
  }
  return out;
}
