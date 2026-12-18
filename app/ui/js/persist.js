// Keep working (持續工作) in the UI (GPL-3.0-only): a group keeps working
// toward a standing order, resting between checks. This module holds what the
// room, the groups list and Settings share: the words for a run's state, the
// person's presence (the engine queues approvals while they are away), Pause
// all, and "while you were away".
//
// Power: nothing here ticks. Presence is reported on focus/blur/visibility
// changes only; a resting run is drawn once with its wake time and left alone.

import { state, emit, on, getView } from './state.js';
import { transport } from './transport.js';
import { t, getLang } from './i18n.js';
import { fmtTime, fmtDate } from './util.js';
import { isFocused } from './power.js';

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
