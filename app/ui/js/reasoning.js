// Reasoning levels per model. The engine reads each model's controls from the
// model catalog (models.dev `reasoning_options`, preferring the entry for the
// exact endpoint) and exposes them as `reasoning.levels` on the model info:
// a list like ["off","low","high","xhigh"]. This module mirrors the engine's
// level snapping so the UI shows exactly what will be sent, and remembers the
// level chosen per model.

import { state } from './state.js';
import { lsGet, lsSet } from './util.js';

/** Every level, weakest first (the union across providers). */
export const ALL_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** Used when nothing is known about a model. */
export const GENERIC_LEVELS = ['off', 'low', 'medium', 'high'];

const rank = (l) => ALL_LEVELS.indexOf(l);

/** Catalog info of a configured model (from list_models), if loaded. */
export function modelInfo(provider, model) {
  return state.models.get(provider)?.models?.find((m) => m.id === model) || null;
}

/**
 * Levels the model accepts, weakest first.
 * - array with entries → those levels (["off", x] means a plain on/off toggle)
 * - [] → the model has no reasoning controls
 * - null → unknown (callers fall back to GENERIC_LEVELS)
 */
export function levelsFor(provider, model, info = null) {
  const m = info || modelInfo(provider, model);
  const caps = m?.reasoning;
  if (caps && Array.isArray(caps.levels)) return caps.levels.filter((l) => rank(l) >= 0).sort((a, b) => rank(a) - rank(b));
  if (m && m.supports_reasoning === false) return [];
  return null;
}

export function isToggle(levels) {
  return Array.isArray(levels) && levels.length === 2 && levels[0] === 'off';
}

/** Same rule as the engine's `Effort::nearest`: never switch thinking off implicitly. */
export function nearest(level, levels) {
  if (!levels || !levels.length) return null;
  if (levels.includes(level)) return level;
  const on = levels.filter((l) => l !== 'off');
  if (level === 'off') return on[0] || levels[0];
  const below = on.filter((l) => rank(l) < rank(level));
  if (below.length) return below[below.length - 1];
  const above = on.filter((l) => rank(l) > rank(level));
  return above[0] || levels[0];
}

const memKey = (provider, model) => `${provider}::${model}`;

export function rememberEffort(provider, model, level) {
  if (!provider || !model || !level) return;
  const m = lsGet('effortByModel', {}) || {};
  m[memKey(provider, model)] = level;
  lsSet('effortByModel', m);
}

export function rememberedEffort(provider, model) {
  const m = lsGet('effortByModel', {}) || {};
  return m[memKey(provider, model)] || null;
}
