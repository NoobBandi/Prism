// Plan history: every `update_plan` call in a conversation, grouped into
// distinct plans. A thread only persists its *current* plan, but the full list
// is replayed from the tool calls in the transcript, so older plans (and their
// final state) can be shown in the inspector, sorted and categorised.
//
// Grouping: an update continues the previous plan when it happens in the same
// turn, or when its steps mostly match (≥ 50% of step texts shared) — the model
// often re-sends the plan in a later turn ("continue"). Anything else starts a
// new plan. Times come from live block timestamps; for reloaded threads they
// fall back to the checkpoint of that turn.

import { t } from './i18n.js';

function parseItems(args) {
  let a = args;
  if (typeof a === 'string') {
    try {
      a = JSON.parse(a);
    } catch {
      return null;
    }
  }
  const raw = a?.items || a?.plan;
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((x) => x && typeof x.step === 'string')
    .map((x) => {
      const s = String(x.status || 'pending').toLowerCase().replace(/[- ]/g, '_');
      const status = ['completed', 'complete', 'done'].includes(s) ? 'completed' : ['in_progress', 'inprogress', 'active', 'doing'].includes(s) ? 'in_progress' : 'pending';
      return { step: x.step, status };
    });
}

const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
function overlap(a, b) {
  if (!a.length || !b.length) return 0;
  const A = new Set(a.map((i) => norm(i.step)));
  const shared = b.filter((i) => A.has(norm(i.step))).length;
  return shared / Math.max(a.length, b.length);
}

/**
 * @returns {Array<{id:string, turn:number, prompt:string, userBlock:number|null,
 *   items:{step:string,status:string}[], updates:number, startedAt:number|null,
 *   endedAt:number|null, state:'active'|'paused'|'done'|'stopped'}>}  oldest first
 */
export function planHistory(view) {
  if (!view) return [];
  const cpTime = new Map();
  for (const cp of view.checkpoints || []) {
    const ms = Date.parse(cp.created_at);
    if (!Number.isNaN(ms) && !cpTime.has(cp.turn)) cpTime.set(cp.turn, ms);
  }
  const groups = [];
  let turn = 0;
  let prompt = '';
  let userBlock = null;
  let turnAt = null;
  for (const b of view.blocks || []) {
    if (b.kind === 'user') {
      turn += 1;
      prompt = b.text || '';
      userBlock = b.id;
      turnAt = b.at || cpTime.get(turn) || null;
      continue;
    }
    if (b.kind !== 'tool' || b.name !== 'update_plan' || b.status === 'error') continue;
    const items = parseItems(b.args);
    if (!items || !items.length) continue;
    const at = b.startedAt || null;
    const g = groups[groups.length - 1];
    const ov = g ? overlap(g.items, items) : 0;
    const prevFinished = g && g.items.every((i) => i.status === 'completed');
    const continues = g && (ov >= 0.5 || (g.turn === turn && !(prevFinished && ov < 0.2)));
    if (continues) {
      g.items = items;
      g.updates += 1;
      if (at) g.endedAt = at;
    } else {
      groups.push({ id: `p${b.id}`, turn, prompt, userBlock, items, updates: 1, startedAt: at || turnAt, endedAt: at || null });
    }
  }
  // Threads whose transcript was compacted may only have the persisted plan.
  if (!groups.length && view.plan?.length) {
    groups.push({ id: 'p-current', turn, prompt, userBlock, items: view.plan, updates: 1, startedAt: turnAt, endedAt: null });
  }
  // The live plan state is authoritative for the latest group.
  const last = groups[groups.length - 1];
  if (last && view.plan?.length && overlap(last.items, view.plan) >= 0.5) last.items = view.plan;
  for (const g of groups) {
    const done = g.items.every((i) => i.status === 'completed');
    g.state = done ? 'done' : g === last ? (view.running ? 'active' : 'paused') : 'stopped';
    if (g.state === 'done' && g === last && view.running) g.endedAt = g.endedAt || Date.now();
  }
  return groups;
}

/** The steps as data, for a theme that draws them (parts.js). `state`: the plan's. */
export function planRows(items, state) {
  const going = state === 'live' || state === 'active';
  return items.map((i) => {
    if (i.status === 'completed') return { label: i.step, status: 'done', note: '' };
    if (i.status !== 'in_progress') return { label: i.step, status: 'pending', note: '' };
    const status = going ? 'running' : state === 'paused' ? 'paused' : 'stopped';
    return { label: i.step, status, note: going ? '' : t(`plan.state.${status}`) };
  });
}

export function planLabels(items, state) {
  const done = items.filter((i) => i.status === 'completed').length;
  return {
    title: t('plan.title'),
    count: `${done}/${items.length}`,
    pending: t('plan.state.pending'),
    running: t('plan.state.active'),
    done: t('plan.state.done'),
    steps: t('plan.steps', { n: items.length }),
    stoppedAfter: t(state === 'paused' ? 'plan.pausedAfter' : 'plan.stoppedAfter', { done, total: items.length }),
    // (`{d}`: the time, as the component counts it.)
    finishedIn: t('plan.finishedIn'),
  };
}

export const planDone = (g) => g.items.filter((i) => i.status === 'completed').length;
