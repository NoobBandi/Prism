// Keep working (持續工作) in the UI (GPL-3.0-only): a group or a chat keeps
// working toward a standing order, resting between checks. This module holds
// what the room, the chat, the lists and Settings share: the words for a
// run's state, the controls, the person's presence (the engine queues
// approvals while they are away), Pause all, and "while you were away".
// The rows and the menus are in persist-rows.js.
//
// Power: nothing here ticks. Presence is reported on focus/blur/visibility
// changes only; a resting run is drawn once with its wake time and left alone.

import { state, emit, on, getView } from './state.js';
import { transport } from './transport.js';
import { t, getLang } from './i18n.js';
import { fmtTime, fmtDate } from './util.js';
import { isFocused } from './power.js';
import { confirmDialog } from './dialogs.js';

/** The run of a view, if it has one. */
export const runOf = (view) => view?.persistent || null;
export const isActive = (run) => !!run && ['working', 'resting', 'needs_you'].includes(run.status);
/** Shown in the room: active, paused (it can resume), or just ended. */
export const isShown = (run) => !!run && run.status !== 'stopped' && run.status !== 'expired';

const parse = (s) => (s ? Date.parse(s) || 0 : 0);
export const openPending = (run) => (run?.pending || []).filter((p) => !p.answer);

export function money(n) {
  const v = +n || 0;
  return `$${v < 10 ? v.toFixed(2) : v.toFixed(v % 1 ? 1 : 0)}`;
}

/** "14:05" today, "明天 09:00" / "12/20 09:00" otherwise. */
export function when(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const time = fmtTime(ms, getLang());
  if (d.toDateString() === now.toDateString()) return time;
  return `${fmtDate(d, getLang(), { month: 'numeric', day: 'numeric' })} ${time}`;
}

/** "4 分" / "1 小時 12 分" (minutes precision). */
export function span(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  const zh = getLang() !== 'en';
  if (m < 60) return zh ? `${m} 分` : `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h >= 48) return zh ? `${Math.round(h / 24)} 天` : `${Math.round(h / 24)} days`;
  return zh ? `${h} 小時${r ? ` ${r} 分` : ''}` : `${h} h${r ? ` ${r} min` : ''}`;
}

export const whyWord = (reason) => (reason ? t(`kw.why.${reason}`) : '');

/** The run's state for the pill and the list: {state, text, tone}. */
export function statusOf(run, now = Date.now()) {
  if (!run) return null;
  const pend = openPending(run).length;
  switch (run.status) {
    case 'working': {
      const since = parse(run.working_since);
      const d = since ? now - since : 0;
      return { state: 'working', text: d >= 60000 ? t('kw.st.workingFor', { d: span(d) }) : t('kw.st.working'), tone: 'live' };
    }
    case 'needs_you':
      return { state: 'needs_you', text: pend > 1 ? t('kw.st.needsYouN', { n: pend }) : t('kw.st.needsYou'), tone: 'warn' };
    case 'resting': {
      const until = parse(run.rest?.until);
      return { state: 'resting', text: until ? t('kw.st.restingUntil', { t: when(until) }) : t('kw.st.resting'), tone: 'calm' };
    }
    case 'paused':
      return { state: 'paused', text: run.paused?.reason ? t('kw.st.pausedWhy', { why: whyWord(run.paused.reason) }) : t('kw.st.paused'), tone: 'muted' };
    case 'done':
      return { state: 'done', text: t('kw.st.done'), tone: 'done' };
    case 'stopped':
      return { state: 'stopped', text: t('kw.st.stopped'), tone: 'muted' };
    case 'expired':
      return { state: 'expired', text: t('kw.st.expired'), tone: 'muted' };
  }
  return null;
}

/** The newest run of a group (its latest conversation's), and that conversation's id. */
export function groupRun(threads) {
  for (let i = threads.length - 1; i >= 0; i--) {
    const v = state.views.get(threads[i].id);
    if (v?.persistent) return { run: v.persistent, id: threads[i].id };
    const s = (state.persist?.runs || []).find((r) => r.thread_id === threads[i].id);
    if (s) return { run: { status: s.status, rest: s.next_due ? { until: s.next_due } : null, paused: s.status === 'paused' ? { reason: s.reason } : null, pending: [], summary: true }, id: threads[i].id };
  }
  return { run: null, id: null };
}

export async function control(threadId, action, extra = {}) {
  await transport.call('submit', { thread_id: threadId, op: { type: 'persistent', action: { action, ...extra } } });
}

/** A Keep-working control from a row, a pill or a menu (`all`: Pause all /
 *  Resume all). `name`: what the run goes by, for the end-it dialog. */
export async function kwAct(threadId, act, name = '') {
  if (!threadId) return;
  try {
    if (act === 'stop') {
      const ok = await confirmDialog({ title: t('kw.stopTitle'), body: t('kw.stopBody', { name }), confirm: t('kw.act.stop'), danger: true });
      if (!ok) return;
      await control(threadId, 'stop');
    } else if (act === 'all') await pauseAll(!state.persist?.stopped);
    else if (act === 'pause') await control(threadId, 'pause');
    else if (act === 'resume') await control(threadId, 'resume');
    else if (act === 'resume-cost') await control(threadId, 'resume', { cost_usd: 5 });
    else if (act === 'resume-time') await control(threadId, 'resume', { hours: 12 });
    else if (act === 'wake') await control(threadId, 'wake_now');
    else if (act === 'extend-time' || act === 'extend-cost') {
      await control(threadId, 'extend', act === 'extend-time' ? { hours: 12 } : { cost_usd: 5 });
      emit('toast', { level: 'success', text: t('kw.extended') });
    }
  } catch (err) {
    emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
  }
}

/** Answer a pending request (approve, deny, or a question's answer). The card
 *  goes at once; the run's next event confirms it. */
export async function answerReq(threadId, requestId, { approve = null, text = null, picks = null } = {}) {
  const v = threadId ? getView(threadId) : null;
  if (v?.persistent) {
    v.persistent = { ...v.persistent, pending: v.persistent.pending.map((p) => (p.id === requestId ? { ...p, answer: { approved: approve, text, at: new Date().toISOString() } } : p)) };
    emit('persist', threadId);
  }
  try {
    await control(threadId, 'answer', { request_id: requestId, ...(approve != null ? { approve } : {}), ...(text != null ? { text } : {}), ...(picks ? { picks } : {}) });
  } catch (err) {
    emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
  }
}

/** Where a conversation's run stands, for a list row: its view's run, else
 *  the engine's summary, else the saved list ('' when there is none). */
export function runStatusOf(threadId, saved = null) {
  const v = state.views.get(threadId);
  if (v?.persistent) return v.persistent.status || '';
  const s = (state.persist?.runs || []).find((r) => r.thread_id === threadId);
  if (s) return s.status || '';
  // The summary lists every run that is going: not there means none (once it has come).
  return state.persist ? '' : saved || '';
}

export async function pauseAll(pause) {
  const res = await transport.call(pause ? 'persistent_pause_all' : 'persistent_resume_all');
  emit('toast', { level: 'success', text: t(pause ? 'kw.allPaused' : 'kw.allResumed') });
  return res;
}

export const anyActive = () => !!state.persist && (state.persist.working || state.persist.resting || state.persist.needs_you) > 0;

// ── presence and "while you were away" ──────────────────────────────────────

/** When the person last left (ms), kept across reloads. */
let awaySince = +localStorage.getItem('prism.awaySince') || 0;
/** Minutes away before the card shows (`prism.awayMin` overrides it, for tests). */
export const awayMinutes = () => Math.max(0, +(localStorage.getItem('prism.awayMin') ?? 60));
/** Groups whose card was dismissed (group id → the away time it was for). */
const dismissed = new Map();

export function awayFrom() {
  return awaySince;
}

/** Test hook and the presence reporter: the person left at `ms` (0: is here). */
export function setAway(ms) {
  awaySince = ms;
  if (ms) localStorage.setItem('prism.awaySince', String(ms));
}

/** The card for a group, or null: wakes since the person left. */
export function awaySummary(groupId, run, view, now = Date.now()) {
  const since = lastAway;
  if (!run || !since || now - since < awayMinutes() * 60000 || dismissed.get(groupId) === since) return null;
  const wakes = (run.wakes || []).filter((w) => parse(w.at) >= since);
  if (!wakes.length) return null;
  const cps = (view?.checkpoints || []).filter((c) => parse(c.created_at) >= since);
  return {
    since,
    wakes: wakes.length,
    posts: wakes.reduce((n, w) => n + (w.posts || 0), 0),
    files: wakes.reduce((n, w) => n + (w.files || 0), 0),
    spent: wakes.reduce((n, w) => n + (w.cost_usd || 0), 0),
    pending: openPending(run).length,
    checkpoint: cps[0]?.id || null,
  };
}

export function dismissAway(groupId) {
  dismissed.set(groupId, lastAway);
  emit('persist-away');
}

/** The away stretch the card is about (set when the person comes back). */
let lastAway = +localStorage.getItem('prism.lastAway') || 0;

export function initPersist() {
  let present = null;
  const report = () => {
    const now = isFocused();
    if (now === present) return;
    present = now;
    if (!now) setAway(Date.now());
    else if (awaySince) {
      lastAway = awaySince;
      localStorage.setItem('prism.lastAway', String(lastAway));
      setAway(0);
      localStorage.removeItem('prism.awaySince');
      emit('persist-away');
    }
    transport.call('set_presence', { present: now }).catch(() => {});
  };
  addEventListener('focus', report);
  addEventListener('blur', report);
  document.addEventListener('visibilitychange', report);
  report();
  transport.call('persistent_list').then((s) => {
    state.persist = s || null;
    emit('persist-summary');
  }).catch(() => {});
  on('persist-summary', () => {});
}

/** Test hook: pretend the person was away from `ms` and just came back. */
export function cameBackFrom(ms) {
  lastAway = ms;
  localStorage.setItem('prism.lastAway', String(ms));
  for (const k of [...dismissed.keys()]) dismissed.delete(k);
  emit('persist-away');
}

/** The view of the conversation a summary run belongs to. */
export const viewOf = (id) => (id ? getView(id) : null);
