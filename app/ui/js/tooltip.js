// Small floating tooltips for elements with `data-tip` (and an optional
// second line in `data-tip-desc`), after Claude's desktop app: a short bold
// title and a muted sentence, above the control, flipped below near the top
// edge. One shared element, shown after a short delay; moving to the next
// control while a tip is up switches it immediately.

import { describe, redraw } from './theme-hooks.js';

let tip = null;
let target = null;
let timer = 0;
let lastHide = 0;
let watcher = null;
let fadeT = 0;
const FADE_MS = 120; // .pr-tip's opacity transition

// A theme's tooltip: the words, and the control's place for it to stand by.
describe('tooltip', () => {
  const r = target?.getBoundingClientRect();
  const desc = target?.dataset.tipDesc || '';
  const rows = target?.dataset.tipRows !== undefined;
  return {
    props: {
      shown: !!target,
      title: target?.dataset.tip || '',
      desc: rows ? '' : desc,
      rows: rows ? desc.split('\n').map((line) => line.split('\t')) : [],
      side: tip?.dataset.side || 'top',
      box: r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null,
    },
    act: {},
  };
});

function ensure() {
  if (tip) return tip;
  tip = document.createElement('div');
  tip.className = 'pr-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  (document.getElementById('stage') || document.body).appendChild(tip);
  return tip;
}

function fill(el) {
  const t = ensure();
  t.replaceChildren();
  const title = document.createElement('div');
  title.className = 'pr-tip-title';
  title.textContent = el.dataset.tip || '';
  t.appendChild(title);
  if (el.dataset.tipDesc) {
    const d = document.createElement('div');
    d.className = 'pr-tip-desc';
    // `data-tip-rows`: a name and a value on each line (a tab between them).
    if (el.dataset.tipRows !== undefined) {
      d.classList.add('is-rows');
      for (const line of el.dataset.tipDesc.split('\n')) {
        for (const text of line.split('\t')) d.appendChild(document.createElement('span')).textContent = text;
      }
    } else d.textContent = el.dataset.tipDesc;
    t.appendChild(d);
  }
}

function place(el) {
  const t = ensure();
  const r = el.getBoundingClientRect();
  t.hidden = false;
  t.dataset.side = 'top';
  const w = t.offsetWidth;
  const h = t.offsetHeight;
  // `data-tip-side="right"`: beside the control (a rail of icons along the left edge).
  if (el.dataset.tipSide === 'right') {
    t.dataset.side = 'right';
    const y = Math.max(8, Math.min(r.top + r.height / 2 - h / 2, window.innerHeight - h - 8));
    t.style.transform = `translate(${Math.round(r.right + 8)}px, ${Math.round(y)}px)`;
    return;
  }
  let top = r.top - h - 8;
  if (top < 8) {
    top = r.bottom + 8;
    t.dataset.side = 'bottom';
  }
  let left = r.left + r.width / 2 - w / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  t.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

function show(el) {
  clearTimeout(fadeT);
  target = el;
  fill(el);
  place(el);
  requestAnimationFrame(() => tip && target === el && tip.classList.add('is-on'));
  watcher?.disconnect();
  watcher = new MutationObserver(() => {
    if (target !== el) return;
    if (!el.isConnected || !el.dataset.tip) return hide();
    fill(el);
    place(el);
  });
  watcher.observe(el, { attributes: true, attributeFilter: ['data-tip', 'data-tip-desc'] });
  redraw('tooltip');
}

/** Hides the tip: at once (a click, a key, the next control), or fading out
 *  like it came in when the pointer just leaves (`fade`). */
export function hide(fade = false) {
  clearTimeout(timer);
  clearTimeout(fadeT);
  watcher?.disconnect();
  watcher = null;
  if (target) lastHide = performance.now();
  const was = target;
  target = null;
  redraw('tooltip');
  if (!tip) return;
  tip.classList.remove('is-on');
  if (fade && was) fadeT = setTimeout(() => { if (!target) tip.hidden = true; }, FADE_MS);
  else tip.hidden = true;
}

export function initTooltips() {
  document.addEventListener('pointerover', (e) => {
    const el = e.target.closest?.('[data-tip]');
    if (el === target) return;
    if (!el) return;
    clearTimeout(timer);
    const quick = target || performance.now() - lastHide < 500;
    if (target) hide();
    timer = setTimeout(() => el.isConnected && el.matches(':hover') && show(el), quick ? 0 : 450);
  });
  document.addEventListener('pointerout', (e) => {
    const el = e.target.closest?.('[data-tip]');
    if (!el) return;
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    if (el === target) hide(true);
    else clearTimeout(timer);
  });
  for (const ev of ['pointerdown', 'wheel', 'keydown', 'blur']) window.addEventListener(ev, (e) => {
    // Clicking copy keeps the tip so the "Copied" confirmation is seen.
    if (ev === 'pointerdown' && target && target.contains(e.target) && target.dataset.tipKeep !== undefined) return;
    hide();
  }, { capture: true, passive: true });
}
