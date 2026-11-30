// Current model / effort / mode / approval policy: applies to the active
// thread (via Ops) or to the draft used for the next new thread.

import { state, activeView, emit } from './state.js';
import { transport } from './transport.js';
import { t } from './i18n.js';
import { levelsFor, nearest, rememberEffort, rememberedEffort } from './reasoning.js';

export function current() {
  const v = activeView();
  if (v && v.session) return v.session;
  return state.draft;
}

async function submit(op) {
  const v = activeView();
  if (!v) return;
  try {
    await transport.call('submit', { thread_id: v.id, op });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

function patch(fields) {
  const v = activeView();
  if (v && v.session) Object.assign(v.session, fields);
  Object.assign(state.draft, fields);
  emit('session', state.activeId);
}

export async function setModel(provider, model, info) {
  const prev = current();
  const changed = prev.provider !== provider || prev.model !== model;
  const prevEffort = prev.effort || 'medium';
  patch({ provider, model, context_window: info?.context_window ?? null });
  // Keep the user's intent across models: the level remembered for this model,
  // else the current one, snapped to what the new model supports.
  const levels = levelsFor(provider, model, info);
  if (changed && levels && levels.length) {
    const want = rememberedEffort(provider, model) || prevEffort;
    const next = nearest(want, levels);
    if (next && next !== prevEffort) {
      await setEffort(next, { remember: false });
      if (want === prevEffort) {
        emit('toast', { level: 'info', text: t('effort.adjusted', { m: info?.name || model, from: t(`effort.${prevEffort}`), to: t(`effort.${next}`) }) });
      }
    }
  }
  if (changed) {
    emit('mascot', { event: 'model-shift' });
    emit('model-sweep');
  }
  if (activeView()) await submit({ type: 'set_model', provider, model });
  await rememberDefaultModel(provider, model);
}

/** Snap the current level to the current model's levels (silently), e.g. a
 *  config default of "medium" on a model that only offers low / high. */
export function normalizeEffort() {
  const c = current();
  const levels = levelsFor(c.provider, c.model);
  if (!levels || !levels.length) return;
  const want = rememberedEffort(c.provider, c.model) || c.effort || 'medium';
  const next = nearest(want, levels);
  if (next && next !== c.effort) setEffort(next, { remember: false });
}

/** Persist the picked model as the config default so it survives restarts. */
async function rememberDefaultModel(provider, model) {
  const c = state.config;
  if (!c || (c.default_provider === provider && c.default_model === model)) return;
  const next = structuredClone(c);
  delete next.has_key;
  next.default_provider = provider;
  next.default_model = model;
  try {
    await transport.call('save_config', { config: next });
    c.default_provider = provider;
    c.default_model = model;
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

export async function setEffort(effort, { remember = true } = {}) {
  patch({ effort });
  if (remember) {
    const c = current();
    rememberEffort(c.provider, c.model, effort);
  }
  emit('mascot', { event: 'effort-tier', payload: { tier: effort } });
  if (activeView()) await submit({ type: 'set_effort', effort });
}

export async function setMode(mode) {
  patch({ mode });
  if (activeView()) await submit({ type: 'set_mode', mode });
}

export async function setPolicy(policy) {
  patch({ approval_policy: policy });
  if (activeView()) await submit({ type: 'set_approval_policy', policy });
}

/** Initialise the draft from config defaults. */
export function resetDraftFromConfig() {
  const c = state.config || {};
  const firstProvider = Object.keys(c.providers || {})[0] || null;
  const provider = c.default_provider && c.providers?.[c.default_provider] ? c.default_provider : firstProvider;
  const model = c.default_model || c.providers?.[provider]?.models?.[0] || null;
  Object.assign(state.draft, {
    provider,
    model,
    effort: c.effort || 'medium',
    mode: c.mode || 'build',
    approval_policy: c.approval_policy || 'always_ask',
    context_window: null,
  });
}
