// The panel beside a note: its outline, and the notes around it. It is one
// piece of page that is kept; closed, it works out nothing.

import { html, setHtml, $, debounce, lsGet, lsSet } from '../util.js';
import { t, onLang } from '../i18n.js';
import { createGraph } from './graph.js';
import { around } from './graph-data.js';
import { closestOf, partQuery } from '../parts.js';
import { describe, redraw } from '../theme-hooks.js';

/**
 * `load()`: the shaped graph; `headings()`: `[{ level, text, line }]` of the note;
 * `topLine()`: the line at the top of what is read; `goTo(line)`.
 */
export function createSide({ load, headings, topLine, goTo, onOpen, onMenu, onMap }) {
  const el = document.createElement('div');
  el.className = 'ds';
  const kept = lsGet('docsSide', null) || {};
  let open = !!kept.open;
  let tab = kept.tab === 'graph' ? 'graph' : 'outline';
  let far = [1, 2, 3].includes(kept.far) ? kept.far : 1;
  let path = '';
  let data = null;
  let list = [];
  let here = -1;
  let run = 0;
  const graph = createGraph({ onOpen, onMenu, onSize: () => data && settle() });
  const remember = () => lsSet('docsSide', { open, tab, far });
  const drawn = () => open && el.isConnected;

  setHtml(el, html`<div class="ds-tabs" role="tablist">${['outline', 'graph'].map((k) => html`<button type="button" role="tab" class="ds-tab" data-ds="${k}"></button>`)}</div>
    <div class="ds-outline ag-v2-scroll" role="tabpanel"></div>
    <div class="ds-graph" role="tabpanel"><div class="dg-box"></div><p class="dg-hint" hidden></p>
      <div class="ds-foot"><span class="ds-far" role="group"></span><button type="button" class="ds-word" data-ds="map"></button></div></div>`);
  const box = $('.dg-box', el);

  function words() {
    for (const b of el.querySelectorAll('.ds-tab')) {
      b.textContent = t(`ds.${b.dataset.ds}`);
      b.setAttribute('aria-selected', String(b.dataset.ds === tab));
      b.tabIndex = b.dataset.ds === tab ? 0 : -1;
    }
    el.dataset.tab = tab;
    $('[data-ds="map"]', el).textContent = t('ds.map');
    $('.ds-far', el).setAttribute('aria-label', t('ds.farLabel'));
    setHtml($('.ds-far', el), html`${t('ds.far')}${[1, 2, 3].map((n) => html`<button type="button" class="ds-word" data-far="${n}" aria-pressed="${n === far}" title="${t('ds.farN', { n })}">${n}</button>`)}`);
    graph.canvas.setAttribute('aria-label', t('ds.label'));
    for (const name of ['docs-side-tabs', 'docs-near']) redraw(name);
  }
  onLang(() => {
    words();
    if (drawn()) show();
  });

  // ── Outline ──
  function outline() {
    list = headings();
    const least = Math.min(...list.map((h) => h.level));
    here = -1;
    setHtml($('.ds-outline', el), list.length
      ? html`<ul>${list.map((h, i) => html`<li><button type="button" class="ds-head" data-i="${i}" style="--in:${h.level - least}" title="${h.text}">${h.text || '—'}</button></li>`)}</ul>`
      : html`<p class="ds-none">${t('ds.noHeads')}</p>`);
    redraw('docs-outline');
    follow();
  }
  /** Marks the part that is being read. */
  function follow() {
    if (!drawn() || tab !== 'outline' || !list.length) return;
    const line = topLine();
    const now = list.findLastIndex((h) => h.line <= line);
    if (now === here) return;
    const rows = el.querySelectorAll('.ds-head');
    rows[here]?.removeAttribute('aria-current');
    here = now;
    rows[here]?.setAttribute('aria-current', 'true');
    rows[here]?.scrollIntoView({ block: 'nearest' });
    redraw('docs-outline');
  }
  let asked = 0;
  const scrolled = () => (asked ||= requestAnimationFrame(() => {
    asked = 0;
    follow();
  }));

  // ── The notes around ──
  function settle(stay = false) {
    const [w, h] = graph.size();
    if (!w || !h || !data) return;
    const near = around(data, path, far, w, h);
    graph.set(near, { stay });
    const hint = $('.dg-hint', el);
    const few = near.nodes.length < 2;
    hint.hidden = !few && !near.more;
    hint.textContent = few ? t('ds.alone') : t('ds.cut', { n: near.nodes.length });
  }
  async function graphAgain({ stay = false } = {}) {
    const mine = ++run;
    const next = await load().catch(() => null);
    if (mine !== run || !next) return;
    data = next;
    if (drawn() && tab === 'graph') settle(stay);
  }

  function show() {
    if (tab === 'outline') outline();
    else {
      graph.mount(box);
      graphAgain();
    }
  }

  const choose = (k) => {
    if (k === tab) return;
    tab = k;
    remember();
    words();
    show();
  };
  const reach = (n) => {
    far = n;
    remember();
    words();
    settle();
  };
  // (A theme's own row of the outline carries `data-i` as Prism's does.)
  describe('docs-side-tabs', () => ({ props: { value: tab, options: ['outline', 'graph'].map((k) => ({ value: k, label: t(`ds.${k}`) })) }, act: { choose } }));
  describe('docs-outline', () => {
    const least = Math.min(...list.map((h) => h.level));
    return { props: { none: list.length ? '' : t('ds.noHeads'), rows: list.map((h, i) => ({ i, text: h.text || '—', depth: h.level - least, current: i === here })) }, act: {} };
  });
  describe('docs-near', () => ({ props: { label: t('ds.far'), about: t('ds.farLabel'), value: far, map: t('ds.map') }, act: { far: reach, map: onMap } }));

  el.addEventListener('click', (e) => {
    const b = closestOf(e, 'button, [data-i]');
    if (!b) return;
    if (b.dataset.i) goTo(list[+b.dataset.i].line);
    else if (b.dataset.far) {
      reach(+b.dataset.far);
      $(`[data-far="${far}"]`, el).focus();
    } else if (b.dataset.ds === 'map') onMap();
    else if (b.dataset.ds) choose(b.dataset.ds);
  });
  el.addEventListener('keydown', (e) => {
    const tabs = [...el.querySelectorAll('.ds-tab')];
    const heads = partQuery(el, '.ds-head, [data-i]').filter((x) => x.offsetWidth);
    const row = closestOf(e, '.ds-head, [data-i]');
    if (e.target.closest('.ds-tab') && /^Arrow(Left|Right)$/.test(e.key)) {
      const other = tabs.find((b) => b !== e.target);
      other.click();
      other.focus();
    } else if (row && /^Arrow(Up|Down)$/.test(e.key)) heads[heads.indexOf(row) + (e.key === 'ArrowUp' ? -1 : 1)]?.focus();
    else return;
    e.preventDefault();
  });
  words();

  return {
    get open() {
      return open;
    },
    toggle() {
      open = !open;
      remember();
    },
    /** Puts it into `slot` beside the note `note`. */
    mount(slot, note) {
      const again = el.parentElement !== slot || note !== path;
      path = note;
      if (el.parentElement !== slot) slot.append(el);
      if (again) show();
    },
    /** The text changed. */
    typed: debounce(() => drawn() && tab === 'outline' && outline(), 250),
    scrolled,
    /** Notes or links may be others now. */
    refresh: () => drawn() && tab === 'graph' && graphAgain({ stay: true }),
    forget() {
      data = null;
    },
    graph,
  };
}
