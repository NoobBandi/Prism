// Answering again (「重新生成」) and the answers kept for a prompt.
//
// The engine keeps a conversation as one list of messages, so the answer
// being replaced is set aside, not lost: `ThreadRecord.replies` keeps every
// answer of a prompt (at most 10), and the ‹ 1/2 › switcher under a reply
// brings another one back. On the latest turn the switch is real — the
// engine swaps the answer into the history (`select_reply`), so the
// conversation continues from the one shown. On an earlier turn it is for
// reading only (what came after was said to the other answer), and says so.
// Files are never touched by a switch.
//
// In the view, the user block of a prompt holds `replies`:
//   { current: { n, adjust, created_at, checkpoint }, live: n,
//     others: [{ n, adjust, created_at, checkpoint, blocks }] }
// and `view.blocks` always holds the answer shown. After a regenerated turn
// ends, `replies` is read again from the record, so the numbering is the
// engine's.

import { emit, newView, loadRecord, guardEdit } from './state.js';
import { transport } from './transport.js';
import { t } from './i18n.js';
import { aggregate } from './changes.js';
import { confirmDialog, choiceDialog } from './dialogs.js';
import { openMenuAt } from './contextmenu.js';
import { isActive } from './persist.js';

/** The adjustments offered in the chevron menu, in order. */
export const ADJUSTS = ['concise', 'detailed', 'formal', 'casual', 'rephrase', 'english', 'traditional_chinese'];
const ADJUST_ICON = { concise: 'minimize', detailed: 'maximize', formal: 'shield', casual: 'message', rephrase: 'refresh', english: 'languages', traditional_chinese: 'languages' };
const MAX = 10;

const byN = (a, b) => a.n - b.n;

/** The blocks answering user block `u`: indexes [i + 1, j) of view.blocks. */
export function turnOf(view, u) {
  const i = view.blocks.indexOf(u);
  let j = i + 1;
  while (j < view.blocks.length && view.blocks[j].kind !== 'user') j++;
  return { i, j, blocks: i < 0 ? [] : view.blocks.slice(i + 1, j) };
}

/** Is `u` the prompt of the conversation's latest turn? */
export const isLatest = (view, u) => turnOf(view, u).j === view.blocks.length;

/** Can the latest turn of this view be answered again right now? */
export function canRegen(view, u) {
  if (!u || view.running || view.group || isActive(view.persistent)) return false;
  const { i, j, blocks } = turnOf(view, u);
  return i >= 0 && j === view.blocks.length && !blocks.some((b) => b.kind === 'wake' || b.kind === 'persist');
}

/** Position (1-based) of the answer shown, and how many there are; null without versions. */
export function versionInfo(u) {
  const r = u?.replies;
  if (!r || !r.others.length) return null;
  const ns = [r.current.n, ...r.others.map((o) => o.n)].sort((a, b) => a - b);
  return { i: ns.indexOf(r.current.n) + 1, n: ns.length, ns, live: ns.indexOf(r.live) + 1 };
}

/**
 * The ‹ 1/2 › switcher as data, for a theme that draws it (parts.js); null
 * without versions. `index` counts from 0; `disabled` while a turn runs.
 */
export function versionsProps(u, { disabled = false } = {}) {
  const v = versionInfo(u);
  return v && { index: v.i - 1, count: v.n, disabled, labels: { group: t('rg.version', { i: v.i, n: v.n }), previous: t('rg.prev'), next: t('rg.next') } };
}

/** The note on an answer made with an adjustment ('' otherwise). */
export function adjustNote(u) {
  const a = u?.replies?.current?.adjust;
  return a && ADJUSTS.includes(a) ? t('rg.note', { a: t(`rg.adj.${a}`) }) : '';
}

/** Something was said (an answer to keep), not only a stopped turn's notice. */
const said = (blocks) => blocks.some((b) => b.kind === 'text' || b.kind === 'reasoning' || b.kind === 'tool' || (b.kind === 'notice' && b.level === 'error' && !b.key));

/** The checkpoint taken before the turn's first file change (live, or from the record). */
function turnCheckpoint(view, blocks) {
  const live = blocks.find((b) => b.kind === 'checkpoint' && !/^before restore/.test(b.checkpoint?.label || ''));
  return live?.checkpoint?.id || view.turnCheckpoint || null;
}

/** The chevron's menu of adjustments (the contextmenu's look). */
export function openAdjustMenu(btn, view, u) {
  openMenuAt(
    btn,
    ADJUSTS.map((a) => ({ id: `rg-${a}`, label: t(`rg.adj.${a}`), icon: ADJUST_ICON[a], run: () => regenerate(view, u, a) })),
    { focus: btn.matches(':focus-visible') },
  );
}

/**
 * Answer the latest prompt again (with `adjust`, or plain). A turn that
 * changed files first offers to restore its checkpoint; without one it says
 * the files stay changed. Nothing happens when that is cancelled.
 */
export async function regenerate(view, u, adjust = null) {
  if (!canRegen(view, u)) return;
  const { i, blocks } = turnOf(view, u);
  const files = aggregate(blocks.filter((b) => b.kind === 'tool' && b.changes?.length));
  let restore = null;
  if (files.length) {
    const local = files.filter((f) => !f.host);
    const remote = files.length > local.length;
    const cp = local.length ? turnCheckpoint(view, blocks) : null;
    if (cp) {
      const pick = await choiceDialog({
        title: t('rg.filesTitle'),
        body: t('rg.filesBody', { n: files.length }),
        note: remote ? t('rg.filesRemote') : '',
        choices: [
          { id: 'keep', label: t('rg.keepRegen') },
          { id: 'restore', label: t('rg.restoreRegen'), primary: true },
        ],
      });
      if (!pick) return;
      if (pick === 'restore') restore = cp;
    } else {
      const ok = await confirmDialog({ title: t('rg.noCpTitle'), body: t('rg.noCpBody', { n: files.length }), confirm: t('rg.regenAnyway'), level: 'warning' });
      if (!ok) return;
    }
    // The person took a moment: the turn must still be the one to answer again.
    if (!canRegen(view, u)) return;
  }
  // Set the answer aside here as the engine does there, then ask.
  const before = u.replies ? structuredClone({ current: u.replies.current, live: u.replies.live, others: u.replies.others.map((o) => ({ ...o, blocks: null })) }) : null;
  const keptBlocks = u.replies ? u.replies.others.map((o) => o.blocks) : [];
  const r = (u.replies ||= { current: { n: 1, adjust: null, created_at: '', checkpoint: null }, live: 1, others: [] });
  const now = new Date().toISOString();
  if (said(blocks)) {
    const n = Math.max(r.current.n, ...r.others.map((o) => o.n)) + 1;
    r.others.push({ ...r.current, checkpoint: view.turnCheckpoint || r.current.checkpoint || null, blocks });
    r.others.sort(byN);
    while (r.others.length >= MAX) r.others.shift();
    r.current = { n, adjust, created_at: now, checkpoint: null };
  } else {
    r.current = { ...r.current, adjust, created_at: now, checkpoint: null };
  }
  r.live = r.current.n;
  view.blocks.splice(i + 1);
  const cpBefore = view.turnCheckpoint;
  view.turnCheckpoint = null;
  view.regenFor = u;
  emit('blocks', view.id);
  const op = { type: 'regenerate', original: u.text };
  const putBack = () => {
    view.blocks.splice(i + 1, view.blocks.length - i - 1, ...blocks);
    view.turnCheckpoint = cpBefore;
    view.regenFor = null;
    if (before) u.replies = { ...before, others: before.others.map((o, k) => ({ ...o, blocks: keptBlocks[k] })) };
    else delete u.replies;
  };
  guardEdit(view, putBack);
  if (adjust) op.adjust = adjust;
  if (restore) op.restore_checkpoint = restore;
  try {
    await transport.call('submit', { thread_id: view.id, op });
  } catch (e) {
    putBack();
    emit('blocks', view.id);
    emit('toast', { level: 'error', text: t('rg.failed', { e: e.message }) });
  }
}

/** Show answer `n` of prompt `u` (the switcher). Real on the latest turn, for reading on earlier ones. */
export async function showVersion(view, u, n) {
  const r = u?.replies;
  if (!r || view.running || n === r.current.n) return;
  const k = r.others.findIndex((o) => o.n === n);
  if (k < 0) return;
  const { i, j, blocks } = turnOf(view, u);
  const latest = j === view.blocks.length;
  const chosen = r.others[k];
  const old = { current: r.current, others: r.others.slice(), cp: view.turnCheckpoint };
  r.others[k] = { ...r.current, checkpoint: latest ? view.turnCheckpoint : r.current.checkpoint, blocks };
  r.others.sort(byN);
  r.current = { n: chosen.n, adjust: chosen.adjust, created_at: chosen.created_at, checkpoint: chosen.checkpoint || null };
  view.blocks.splice(i + 1, j - i - 1, ...chosen.blocks);
  if (latest) {
    r.live = r.current.n;
    view.turnCheckpoint = chosen.checkpoint || null;
  }
  emit('blocks', view.id);
  if (!latest) return;
  const putBack = () => {
    const now = view.blocks.slice(i + 1);
    view.blocks.splice(i + 1, now.length, ...blocks);
    r.current = old.current;
    r.others = old.others;
    r.live = r.current.n;
    view.turnCheckpoint = old.cp;
  };
  guardEdit(view, putBack);
  try {
    await transport.call('submit', { thread_id: view.id, op: { type: 'select_reply', original: u.text, version: n } });
  } catch (e) {
    putBack();
    emit('blocks', view.id);
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

/** Step the switcher by one (‹ / ›). */
export function stepVersion(view, u, dir) {
  const v = versionInfo(u);
  if (!v) return;
  const next = v.ns[v.i - 1 + dir];
  if (next != null) showVersion(view, u, next);
}

/** The answers kept for the record's prompts, as the view keeps them (state.js loadRecord). */
export function repliesFromRecord(rec, opts) {
  const out = new Map();
  for (const r of rec.replies || []) {
    out.set(r.at, {
      current: { n: r.current.n, adjust: r.current.adjust || null, created_at: r.current.created_at || '', checkpoint: null },
      live: r.current.n,
      others: (r.others || []).map((o) => ({ n: o.n, adjust: o.adjust || null, created_at: o.created_at || '', checkpoint: o.checkpoint || null, blocks: answerBlocks(rec, o, opts) })),
    });
  }
  return out;
}

/** After loadRecord: each prompt with kept answers gets them (its block's `mi` is its index in messages). */
export function attachReplies(view, rec, opts) {
  if (!rec.replies?.length) return;
  const map = repliesFromRecord(rec, opts);
  for (const b of view.blocks) if (b.kind === 'user' && b.mi != null && map.has(b.mi)) b.replies = map.get(b.mi);
}

/** Blocks of a kept answer, built like a reopened conversation's. */
function answerBlocks(rec, o, opts) {
  const v = newView(`${rec.id}#v${o.n}`);
  loadRecord(v, { title: '', provider: rec.provider, model: rec.model, cwd: rec.cwd, mode: rec.mode, messages: o.messages || [], file_changes: o.file_changes || {}, subagents: o.subagents || {}, notices: o.notices || [], total_usage: null, context_tokens: 0 }, opts);
  return v.blocks;
}

/**
 * A regenerated turn ended: read its prompt's answers again from the record
 * (the engine numbers them), keeping the blocks shown.
 */
export async function syncReplies(view, opts) {
  const u = view.regenFor;
  view.regenFor = null;
  if (!u || !view.blocks.includes(u)) return;
  try {
    const rec = await transport.call('get_thread', { thread_id: view.id });
    const at = lastPromptIndex(rec);
    const fresh = repliesFromRecord(rec, opts).get(at);
    if (!fresh || !view.blocks.includes(u) || view.running) return;
    u.replies = fresh;
    view.turnCheckpoint = rec.turn_checkpoint || null;
    emit('blocks', view.id);
  } catch {
    /* the view keeps what it had */
  }
}

/** Index of the record's latest user prompt (the person's words, not a summary or a wake). */
function lastPromptIndex(rec) {
  const ms = rec.messages || [];
  for (let k = ms.length - 1; k >= 0; k--) {
    const m = ms[k];
    if (m.role !== 'user') continue;
    const text = (m.parts || []).filter((p) => p.type === 'text').map((p) => p.text).join('');
    if (!(m.parts || []).some((p) => p.type === 'text') || text.startsWith('[Conversation summary]') || text.startsWith('[Wake ')) continue;
    return k;
  }
  return -1;
}
