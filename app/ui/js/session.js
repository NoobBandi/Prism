// Current model / effort / mode / approval policy: applies to the active
// thread (via Ops) or to the draft used for the next new thread.

import { state, activeView, emit } from './state.js';
import { transport } from './transport.js';
import { t } from './i18n.js';
import { levelsFor, modelInfo, nearest, rememberEffort, rememberedEffort } from './reasoning.js';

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

/** Persist the picked model as the config default so it survives restarts
 *  (set_default_model validates that the provider exists). */
async function rememberDefaultModel(provider, model) {
  const c = state.config;
  const d = c?.default || (c?.default_provider ? { provider: c.default_provider, model: c.default_model } : null);
  if (!c || (d?.provider === provider && d?.model === model)) return;
  try {
    await transport.call('set_default_model', { provider, model });
    c.default = { provider, model };
    c.default_provider = provider;
    c.default_model = model;
  } catch (e) {
    let msg = e?.message ?? String(e);
    try { msg = JSON.parse(msg).message || msg; } catch {}
    emit('toast', { level: 'error', text: t('err.generic', { e: msg }) });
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

/** The conversation's extra system prompt: null (its model's own), `{type:'off'}`
 *  (none) or `{type:'preset', id}`. A new conversation takes the draft's. */
export async function setExtraPrompt(choice) {
  patch({ extra_prompt: choice || null });
  if (activeView()) await submit({ type: 'set_extra_prompt', choice: choice || null });
}

export async function setMode(mode) {
  patch({ mode });
  if (activeView()) await submit({ type: 'set_mode', mode });
}

export async function setPolicy(policy) {
  patch({ approval_policy: policy });
  if (activeView()) await submit({ type: 'set_approval_policy', policy });
}

/** Not known to be for something other than conversations. */
const chats = (pid, id) => ['chat', undefined, null].includes(modelInfo(pid, id)?.kind);
const enabledOf = (p) => (Array.isArray(p?.enabled_models) ? p.enabled_models : Array.isArray(p?.models) ? p.models : []);

/** Default {provider, model} for a new thread: the config default when its
 *  provider still exists, else the first provider with an enabled model. */
function derivedDefault(c) {
  const providers = c.providers || {};
  const d = c.default?.provider ? c.default : c.default_provider ? { provider: c.default_provider, model: c.default_model } : null;
  if (d?.provider && providers[d.provider]) return { provider: d.provider, model: d.model || enabledOf(providers[d.provider]).find((id) => chats(d.provider, id)) || null };
  for (const [pid, p] of Object.entries(providers)) {
    const m = enabledOf(p).find((id) => chats(pid, id));
    if (m) return { provider: pid, model: m };
  }
  const first = Object.keys(providers)[0] || null;
  return { provider: first, model: null };
}

/** Initialise the draft from config defaults. */
export function resetDraftFromConfig() {
  const c = state.config || {};
  const { provider, model } = derivedDefault(c);
  Object.assign(state.draft, {
    provider,
    model,
    effort: c.effort || 'medium',
    mode: c.mode || 'build',
    approval_policy: c.approval_policy || 'always_ask',
    context_window: null,
  });
}

/** After a config change, or once a provider's list is in: keep the draft model
 *  while its provider still exists and it can chat, otherwise re-derive it from
 *  the (new) default. Returns true when the draft changed. */
export function rederiveDraft() {
  const c = state.config || {};
  const d = state.draft;
  const p = d.provider && c.providers?.[d.provider];
  if (p && d.model && chats(d.provider, d.model)) return false;
  const next = derivedDefault(c);
  if (next.provider === d.provider && next.model === d.model) return false;
  Object.assign(d, { provider: next.provider, model: next.model, context_window: null });
  return true;
}
