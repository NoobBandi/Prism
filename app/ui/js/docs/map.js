// The whole graph, in a tab of its own: every note of the folder and the links
// between them, a search, and the folders with their colours. It is one piece
// of page that is kept and put back when its tab comes to the front.

import { html, setHtml, $ } from '../util.js';
import { icon } from '../icons.js';
import { t, onLang, getLang } from '../i18n.js';
import { createGraph, groupColour } from './graph.js';
import { describe, redraw } from '../theme-hooks.js';

/**
 * `load({ again })`: the shaped graph (graph-data.js) with places.
 * `onOpen(node, event)`, `onMenu(node, x, y)`: a note was clicked.
 */
export function createMap({ load, onOpen, onMenu }) {
  const el = document.createElement('div');
  el.className = 'dg-map';
  let data = null;
  let current = ''; // the note that was in front the last time
  let hits = [];
  let at = -1; // the hit that is in the middle
  let run = 0;
  const hidden = new Set();
  const graph = createGraph({ whole: true, onOpen, onMenu });

  setHtml(el, html`<div class="dg-box"></div>
    <div class="dg-search dv-search">${icon('search', 14)}<input type="text" spellcheck="false" /><small></small></div>
    <p class="dg-hint" hidden></p>
    <div class="dg-foot"><div class="dg-legend"></div><span class="dg-count"></span>
      <button type="button" class="pr-icon-btn" data-dg="out">${icon('minus', 16)}</button><button type="button" class="pr-icon-btn" data-dg="in">${icon('plus', 16)}</button><button type="button" class="pr-icon-btn" data-dg="fit">${icon('fit', 16)}</button></div>`);
  const box = $('.dg-box', el);
  const field = $('input', el);
  // The line above the folders is where the pets walk (docs.css).
  const foot = $('.dg-foot', el);
  new ResizeObserver(() => foot.offsetHeight && document.getElementById('stage')?.style.setProperty('--dg-foot', `${foot.offsetHeight}px`)).observe(foot);

  const toggle = (id) => {
    if (!hidden.delete(id)) hidden.add(id);
    graph.point(hidden.has(id) ? null : id);
    graph.hide(hidden);
    if (field.value) find();
    redraw('docs-map-foot');
  };
  const zoom = (k) => (k === 'fit' ? graph.fit() : graph.zoomBy(k === 'in' ? 1.4 : 1 / 1.4));
  describe('docs-map-foot', () => (data ? { props: {
    count: t(data.notes === 1 ? 'dv.count1' : 'dv.count', { n: data.notes.toLocaleString(getLang()) }),
    hint: t('dg.toggle'),
    groups: data.groups.map((g) => ({ id: g.id, label: nameOf(g), count: g.n, colour: groupColour(el, g.hue), ring: g.id === 'missing', on: !hidden.has(g.id) })),
    zooms: [['out', 'minus'], ['in', 'plus'], ['fit', 'fit']].map(([id, ico]) => ({ id, label: t(`dg.${id}`), icon: icon(ico, 16).s })),
  }, act: { toggle, zoom, point: (id) => graph.point(id && !hidden.has(id) ? id : null) } } : null));

  const nameOf = (g) => (g.id === 'lone' ? t('dg.lone') : g.id === 'missing' ? t('dg.missing') : g.id === 'rest' ? t('dg.rest') : g.folder || t('dv.top'));
  function words() {
    field.placeholder = t('dg.find');
    field.setAttribute('aria-label', t('dg.find'));
    for (const [k, b] of [['out', 'dg.out'], ['in', 'dg.in'], ['fit', 'dg.fit']]) {
      const btn = $(`[data-dg="${k}"]`, el);
      btn.title = t(b);
      btn.setAttribute('aria-label', t(b));
    }
    if (!data) return;
    const n = data.notes;
    graph.canvas.setAttribute('aria-label', t('dg.label', { n, l: data.links.length }));
    $('.dg-count', el).textContent = t(n === 1 ? 'dv.count1' : 'dv.count', { n: n.toLocaleString(getLang()) });
    const hint = $('.dg-hint', el);
    hint.hidden = data.links.length > 0;
    hint.textContent = t(n ? 'dg.noLinks' : 'dg.noNotes');
    if (el.isConnected) setHtml($('.dg-legend', el), html`${data.groups.map((g) => html`<button type="button" class="dg-group" data-group="${g.id}" aria-pressed="${!hidden.has(g.id)}" title="${t('dg.toggle')}"><i class="${g.id === 'missing' ? 'is-ring' : ''}" style="--c:${groupColour(el, g.hue)}"></i>${nameOf(g)}<small>${g.n.toLocaleString(getLang())}</small></button>`)}`);
    redraw('docs-map-foot');
  }
  onLang(words);

  function count() {
    $('.dg-search small', el).textContent = !field.value.trim() ? '' : at < 0 ? t('dg.hits', { n: hits.length }) : `${at + 1} / ${hits.length}`;
    redraw('docs-search');
  }
  function find() {
    const q = field.value.normalize('NFC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const has = (n) => q.every((w) => n.title.normalize('NFC').toLocaleLowerCase().includes(w));
    hits = q.length && data ? data.nodes.map((n, i) => [n, i]).filter(([n]) => !hidden.has(n.group) && has(n)).sort((a, b) => b[0].degree - a[0].degree).map(([, i]) => i) : [];
    at = -1;
    graph.find(q.length ? new Set(hits) : null);
    count();
  }

  let composed = 0;
  field.addEventListener('compositionend', () => {
    composed = performance.now();
    find();
  });
  field.addEventListener('input', (e) => e.isComposing || find());
  field.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || performance.now() - composed < 100) return;
    if (e.key === 'Enter' && hits.length) {
      if ((e.metaKey || e.ctrlKey) && at >= 0) onOpen(data.nodes[hits[at]], e);
      else {
        at = (at + (e.shiftKey ? -1 : 1) + hits.length) % hits.length;
        graph.select(hits[at]);
        graph.show(hits[at]);
        count();
      }
    } else if (e.key === 'Escape' && field.value) {
      field.value = '';
      find();
      pick();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });
  el.addEventListener('click', (e) => {
    const g = e.target.closest('.dg-group');
    const b = e.target.closest('[data-dg]');
    if (g) {
      toggle(g.dataset.group);
      g.setAttribute('aria-pressed', String(!hidden.has(g.dataset.group)));
    } else if (b) zoom(b.dataset.dg);
  });
  const legend = $('.dg-legend', el);
  legend.addEventListener('pointerover', (e) => {
    const id = e.target.closest('.dg-group')?.dataset.group;
    graph.point(id && !hidden.has(id) ? id : null);
  });
  legend.addEventListener('pointerleave', () => graph.point(null));

  const pick = () => graph.select(data ? data.nodes.findIndex((n) => n.path === current) : -1);

  return {
    el,
    /** Its search field, for a theme that draws it (`docs-search`). */
    search: () => ({ props: { query: field.value, placeholder: t('dg.find'), clear: t('dv.clear'), note: $('.dg-search small', el).textContent }, act: {
      type(text) {
        field.value = text;
        find();
      },
      key(e) {
        const again = new KeyboardEvent('keydown', { key: e.key, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, cancelable: true });
        field.dispatchEvent(again);
        return again.defaultPrevented;
      },
    } }),
    /** Puts it into `slot`, with the note `path` in the light. */
    mount(slot, path) {
      current = path;
      if (el.parentElement !== slot) slot.append(el);
      graph.mount(box);
      words();
      pick();
    },
    /** Asks for the notes and links again. */
    async refresh({ again = false } = {}) {
      const mine = ++run;
      // Thousands of notes take a few seconds the first time.
      const hint = $('.dg-hint', el);
      const slow = setTimeout(() => {
        if (mine !== run || (data && !again)) return;
        hint.hidden = false;
        hint.textContent = t('dg.wait');
      }, 400);
      const next = await load({ again }).finally(() => clearTimeout(slow));
      if (mine !== run) return;
      const first = !data;
      data = next;
      graph.set({ ...data, sel: data.nodes.findIndex((n) => n.path === current) }, { stay: !first && !again });
      if (field.value) find();
      words();
    },
    /** Another folder: nothing of the old one stays. */
    forget() {
      run++;
      data = null;
      hidden.clear();
      field.value = '';
      graph.hide(hidden);
      graph.find(null);
      graph.set({ nodes: [], links: [] });
      count();
    },
    graph,
  };
}
