// 家園 HUD (GPL-3.0-only): floating name tags above the pets (name + three
// tiny stat rings) and a compact care dock for the selected pet. Game-like
// and quiet — no dashboard cards over the scene.

import { html, setHtml, raw } from '../util.js';
import { onLang } from '../i18n.js';
import { gs } from './strings.js';

const STATS = ['hunger', 'energy', 'happiness'];
const ACTIONS = ['feed', 'play', 'pet', 'rest'];
const COOLDOWN = 900;

const svg = (body, size = 16) => raw(`<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`);
export const GD_ICONS = {
  feed: '<path d="M3.5 11.5h17a8.5 8 0 0 1-17 0Z"/><path d="M8.5 8c0-1.2.9-2.2 2-2.4M13 7.4c.2-1.1 1-1.9 2.1-2"/>',
  play: '<circle cx="12" cy="12" r="8"/><path d="M4.6 9.6c4.8 1.6 10 1.6 14.8 0M4.6 14.4c4.8-1.6 10-1.6 14.8 0"/>',
  pet: '<path d="M12 19.2s-7-4.3-7-9.3A3.8 3.8 0 0 1 12 7.6a3.8 3.8 0 0 1 7 2.3c0 5-7 9.3-7 9.3Z"/>',
  rest: '<path d="M19.2 14.6A7.6 7.6 0 1 1 9.4 4.8a6 6 0 0 0 9.8 9.8Z"/>',
  sun: '<circle cx="12" cy="12" r="3.8"/><path d="M12 3.2v1.9M12 18.9v1.9M3.2 12h1.9M18.9 12h1.9M5.8 5.8l1.3 1.3M16.9 16.9l1.3 1.3M5.8 18.2l1.3-1.3M16.9 7.1l1.3-1.3"/>',
  moon: '<path d="M18.6 14.4A7 7 0 1 1 9.6 5.4a5.6 5.6 0 0 0 9 9Z"/>',
  cloud: '<path d="M7.2 18h9.6a4 4 0 0 0 .5-7.96A5.8 5.8 0 0 0 6.3 10.2 3.9 3.9 0 0 0 7.2 18Z"/>',
  rain: '<path d="M7.2 14.5h9.6a3.6 3.6 0 0 0 .4-7.2A5.3 5.3 0 0 0 6.6 7.5a3.5 3.5 0 0 0 .6 7Z"/><path d="M8.8 17.4 8 19.6M12.6 17.4l-.8 2.2M16.4 17.4l-.8 2.2"/>',
  snow: '<path d="M7.2 14.5h9.6a3.6 3.6 0 0 0 .4-7.2A5.3 5.3 0 0 0 6.6 7.5a3.5 3.5 0 0 0 .6 7Z"/><circle cx="8.6" cy="18.4" r=".7" fill="currentColor"/><circle cx="12.2" cy="19.6" r=".7" fill="currentColor"/><circle cx="15.8" cy="18.4" r=".7" fill="currentColor"/>',
  swap: '<path d="M7 7.5h11l-3-3M17 16.5H6l3 3"/>',
};
export const gdIcon = (name, size) => svg(GD_ICONS[name] || '', size);

const ring = (key) => raw(`<svg class="gd-ring" data-stat="${key}" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" class="gd-ring-bg"/><circle cx="8" cy="8" r="6" class="gd-ring-fg" pathLength="100" stroke-dasharray="100" stroke-dashoffset="100" transform="rotate(-90 8 8)"/></svg>`);

function avatar(kind) {
  const c = document.createElement('canvas');
  c.width = 40; c.height = 30;
  c.className = 'gd-avatar';
  const A = globalThis.__agPrismMascotArt;
  try { A?.drawMainActor(c.getContext('2d'), kind, 'idle', 0, 2, 3, 2, { noShadow: true }); } catch {}
  return c;
}

export function mountHud(root, { care, onAction, onSelect, getSelected, getDoing }) {
  const layer = document.createElement('div');
  layer.className = 'gd-tags';
  root.appendChild(layer);

  const tags = new Map();
  for (const pet of care.state.pets) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'gd-tag';
    el.dataset.pet = pet.id;
    setHtml(el, html`<span class="gd-tag-dot"></span><span class="gd-tag-name"></span><span class="gd-tag-z">z</span><span class="gd-tag-rings">${STATS.map(ring)}</span>`);
    el.addEventListener('click', (e) => { e.stopPropagation(); onSelect(pet.id); });
    layer.appendChild(el);
    tags.set(pet.id, { el, name: el.querySelector('.gd-tag-name'), rings: [...el.querySelectorAll('.gd-ring-fg')], x: -1e4, y: -1e4, vis: null });
  }

  const dock = document.createElement('div');
  dock.className = 'gd-dock';
  setHtml(dock, html`
    <div class="gd-dock-id">
      <span class="gd-dock-av"></span>
      <div class="gd-dock-who">
        <input class="gd-dock-name" type="text" maxlength="24" spellcheck="false" />
        <span class="gd-dock-mood"></span>
      </div>
    </div>
    <div class="gd-dock-stats">
      ${STATS.map((k) => html`<div class="gd-stat" data-stat="${k}"><span class="gd-stat-l"></span><span class="gd-stat-bar"><i></i></span></div>`)}
    </div>
    <div class="gd-dock-acts">
      ${ACTIONS.map((a) => html`<button type="button" class="gd-act" data-act="${a}">${gdIcon(a, 17)}<span></span></button>`)}
    </div>
    <button type="button" class="gd-dock-swap" data-gd-swap></button>`);
  root.appendChild(dock);
  const $ = (s) => dock.querySelector(s);
  const nameIn = $('.gd-dock-name');
  const avHost = $('.gd-dock-av');
  const swapBtn = $('[data-gd-swap]');
  const avatars = new Map(care.state.pets.map((p) => [p.id, avatar(p.id)]));
  const swapAvatars = new Map(care.state.pets.map((p) => [p.id, avatar(p.id)]));

  const cooldown = new Map();
  dock.addEventListener('click', (e) => {
    const b = e.target.closest('.gd-act');
    if (b) {
      const id = getSelected();
      const k = `${id}:${b.dataset.act}`;
      const now = performance.now();
      if (now - (cooldown.get(k) || 0) < COOLDOWN) return;
      cooldown.set(k, now);
      care[b.dataset.act]?.(id);
      onAction(id, b.dataset.act);
      b.dataset.flash = 'true';
      setTimeout(() => b.removeAttribute('data-flash'), 500);
      return;
    }
    if (e.target.closest('[data-gd-swap]')) {
      const ids = care.state.pets.map((p) => p.id);
      onSelect(ids[(ids.indexOf(getSelected()) + 1) % ids.length]);
    }
  });
  nameIn.addEventListener('change', () => {
    const p = care.rename(getSelected(), nameIn.value);
    nameIn.value = p ? p.name : care.state.pets.find((q) => q.id === getSelected())?.name || '';
  });
  nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') nameIn.blur(); });

  function refresh() {
    const sel = getSelected();
    for (const pet of care.state.pets) {
      const t = tags.get(pet.id);
      if (!t) continue;
      t.name.textContent = pet.name;
      t.el.dataset.selected = String(pet.id === sel);
      t.el.title = `${pet.name} · ${gs('mood.' + care.mood(pet.id))}`;
      STATS.forEach((k, i) => t.rings[i].setAttribute('stroke-dashoffset', String(100 - Math.round(pet[k]))));
      t.el.dataset.low = String(STATS.some((k) => pet[k] < 25));
    }
    const pet = care.state.pets.find((p) => p.id === sel) || care.state.pets[0];
    dock.dataset.pet = pet.id;
    if (document.activeElement !== nameIn) nameIn.value = pet.name;
    nameIn.title = gs('rename');
    nameIn.setAttribute('aria-label', gs('rename'));
    const doing = getDoing(pet.id);
    $('.gd-dock-mood').textContent = doing ? gs('doing.' + doing) : `${gs('mood.' + care.mood(pet.id))} · ${gs('trait.' + pet.id)}`;
    for (const s of dock.querySelectorAll('.gd-stat')) {
      const v = Math.round(pet[s.dataset.stat]);
      s.querySelector('.gd-stat-l').textContent = gs(s.dataset.stat);
      s.querySelector('i').style.transform = `scaleX(${v / 100})`;
      s.dataset.low = String(v < 25);
      s.title = `${gs(s.dataset.stat)} ${v}`;
    }
    for (const b of dock.querySelectorAll('.gd-act')) { b.querySelector('span').textContent = gs(b.dataset.act); b.title = gs(b.dataset.act); }
    const av = avatars.get(pet.id);
    if (av && avHost.firstChild !== av) avHost.replaceChildren(av);
    const o = care.state.pets.find((p) => p.id !== pet.id);
    if (o) {
      const sa = swapAvatars.get(o.id);
      if (swapBtn.firstChild !== sa) swapBtn.replaceChildren(sa);
      swapBtn.title = o.name;
      swapBtn.setAttribute('aria-label', o.name);
    }
  }

  /** Per-frame: place tags at projected screen positions. */
  function place(id, x, y, visible, sleeping) {
    const t = tags.get(id);
    if (!t) return;
    if (visible !== t.vis) { t.vis = visible; t.el.style.opacity = visible ? '' : '0'; }
    if (t.sleep !== sleeping) { t.sleep = sleeping; t.el.dataset.sleep = String(!!sleeping); }
    if (Math.abs(x - t.x) < 0.4 && Math.abs(y - t.y) < 0.4) return;
    t.x = x; t.y = y;
    t.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%)`;
  }

  const offChange = care.on('change', refresh);
  const offMood = care.on('mood', refresh);
  const offLang = onLang(refresh);
  refresh();

  return {
    refresh,
    place,
    destroy() { offChange(); offMood(); offLang(); layer.remove(); dock.remove(); },
  };
}
