// Reasoning-effort slider: mounts Prism's vendored effort slider
// (vendor/prism/effort-slider.js, originally LLYSH-HANNARI, MIT, absorbed into
// Obsidian Prism) with a "seat" adapter wired to Op::SetEffort.
// Falls back to a segmented control if the slider module is unavailable.
// Modified for the Prism desktop app (changed from the Obsidian Prism original): 2026-11-28 to 2026-12-26.

import { html, setHtml } from './util.js';
import { t } from './i18n.js';
import { on } from './state.js';
import { surface } from './parts.js';
import { ALL_LEVELS, GENERIC_LEVELS, isToggle } from './reasoning.js';

/** Every level (settings' default-effort select). */
export const EFFORTS = ALL_LEVELS;

/** Label for a level; a plain toggle reads Off / On; a single fixed level
 *  (thinking that can't be tuned or switched off) reads 「固定開啟」. */
export function effortLabel(level, levels) {
  if (isToggle(levels) && level !== 'off') return t('effort.on');
  if (Array.isArray(levels) && levels.length === 1 && levels[0] !== 'off') return t('effort.fixedOn');
  return t(`effort.${level}`);
}

/**
 * How the effort UI should look for a model:
 *  'none'   no reasoning at all → hide the section
 *  'fixed'  always thinks, nothing to choose → the text 「固定開啟」
 *  'levels' a slider with exactly the levels the model supports
 */
export function reasoningMode(levels, info = null) {
  if (Array.isArray(levels) && levels.length === 0) return info?.supports_reasoning ? 'fixed' : 'none';
  if (Array.isArray(levels) && levels.length === 1 && levels[0] !== 'off') return 'fixed';
  return 'levels';
}

/**
 * @param {HTMLElement} container
 * @param {{ get: () => string, set: (e: string) => void, brand: () => string, name: () => string, levels?: () => string[] }} api
 */
export function mountEffortSlider(container, api) {
  // A theme may draw it (the `effort` part), with the setting's name and value
  // itself: Prism's own two are hidden then.
  let own = null;
  const others = () => [...(container.parentElement?.children || [])].filter((el) => el.matches('.pr-effort-label, .ces-ag-effort-value'));
  const levels = () => (api.levels && api.levels()) || GENERIC_LEVELS;
  const shown = surface(container, 'effort', {
    props: () => {
      const lv = levels();
      return {
        label: lv.includes('off') ? t('effort.title') : `${t('effort.title')} · ${t('effort.fixedOn')}`,
        steps: lv.map((e) => ({ value: e, label: effortLabel(e, lv) })),
        value: lv.includes(api.get()) ? api.get() : lv[0],
      };
    },
    act: {
      change: (e) => {
        api.set(e);
        shown.update();
      },
    },
    native: () => {
      own = mountNative(container, api);
    },
  });
  const hideOthers = () => others().forEach((el) => { el.style.display = shown.parted ? 'none' : ''; });
  hideOthers();
  const off = on('parts', () => {
    if (shown.parted) {
      own?.unmount();
      own = null;
    }
    hideOthers();
  });
  return {
    refresh() {
      if (!shown.update()) own?.refresh();
    },
    unmount() {
      off();
      if (!shown.parted) own?.unmount();
      shown.end();
    },
  };
}

function mountNative(container, api) {
  const LEVELS = (api.levels && api.levels()) || GENERIC_LEVELS;
  const mod = globalThis.AntigravityCodexEffortSlider;
  const listeners = new Set();
  const valueEl = container.parentElement?.querySelector('.ces-ag-effort-value') || null;
  if (mod && typeof mod.mountCodexEffortSlider === 'function') {
    const seat = {
      get effortLevels() {
        return LEVELS.map((e) => ({ effort: e, label: effortLabel(e, LEVELS) }));
      },
      get currentEffort() {
        return api.get();
      },
      get locked() {
        return false;
      },
      get baseName() {
        return api.name();
      },
      get isClaude() {
        return api.brand() === 'claude';
      },
      get theme() {
        return api.brand() === 'claude' ? 'claude' : 'codex';
      },
      selectEffort(item) {
        const key = (item && (item.effort || (item.raw && item.raw.effort))) || '';
        if (!LEVELS.includes(key) || key === api.get()) return;
        api.set(key);
        if (valueEl) valueEl.textContent = effortLabel(key, LEVELS);
        listeners.forEach((fn) => { try { fn(); } catch {} });
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    try {
      const inst = mod.mountCodexEffortSlider({ container, seat, row: container.parentElement, valueElement: valueEl, document, window });
      return {
        refresh() {
          listeners.forEach((fn) => { try { fn(); } catch {} });
          inst?.refresh?.();
          if (valueEl) valueEl.textContent = effortLabel(api.get(), LEVELS);
        },
        unmount() { inst?.unmount?.(); },
      };
    } catch (e) {
      console.warn('[prism] effort slider failed, using fallback', e);
    }
  }
  // Fallback segmented control.
  const draw = () => {
    const cur = api.get();
    setHtml(
      container,
      html`<div class="pr-seg pr-effort-seg">${LEVELS.map(
        (e) => html`<button type="button" data-effort="${e}" data-active="${e === cur}">${effortLabel(e, LEVELS)}</button>`,
      )}</div>`,
    );
  };
  container.addEventListener('click', (e) => {
    const b = e.target.closest('[data-effort]');
    if (b) {
      api.set(b.dataset.effort);
      draw();
    }
  });
  draw();
  return { refresh: draw, unmount() { container.replaceChildren(); } };
}
