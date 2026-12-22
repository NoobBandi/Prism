// Word of finished work (GPL-3.0-only).
//
// Work keeps going while you look elsewhere; this tells you when it is done.
// A conversation's turn that ran a while finishes or fails, or it needs you
// (an approval, an answer), while you are not looking at it:
//
//   window in front, something else open   → a toast that opens it;
//   window behind or hidden (desktop app)  → a native notification; a click
//                                            brings Prism forward on that
//                                            conversation (notify.rs);
//   browser devserver                      → the toast, which waits for the
//                                            page to come back.
//
// "Looking at it" = it is the open conversation, Settings is shut and the
// window is in front. You stopping a turn yourself tells nothing. Settings ›
// General › "Notify me when work finishes" (on by default).

import { state, on, emit, getView } from './state.js';
import { transport } from './transport.js';
import { t } from './i18n.js';
import { isFocused } from './power.js';
import { lsGet, lsSet } from './util.js';
import { workToast, dropWorkToast } from './dialogs.js';

/** A turn shorter than this was a quick answer, not work to come back to. */
export const LONG_MS = 5000;

let openThread = () => {};
/** Conversations already told they need you, until you look at them. */
const told = new Set();

export const notifyOn = () => lsGet('notifyDone', true) !== false;

export function setNotify(next) {
  lsSet('notifyDone', !!next);
  if (next) askPermission();
}

function askPermission() {
  if (transport.kind === 'tauri') transport.call('app_notify_permission').catch(() => {});
}

export function initNotify(actions) {
  openThread = actions.openThread;
  on('turn-complete', ({ id, reason }) => {
    told.delete(id);
    // A Keep-working run says itself what is worth telling (persist-notify).
    if (inRun(getView(id))) return;
    if (reason === 'interrupted' || !worthTelling(getView(id))) return;
    tell(id, reason === 'completed' ? 'done' : 'failed');
  });
  // Keep working: needs you, a report, paused, done (rate-limited by the engine).
  // The desktop app shows these natively while the window is away (lib.rs).
  on('persist-notify', ({ id, kind, group, text }) => {
    if (!notifyOn() || looking(id)) return;
    if (transport.kind === 'tauri' && !isFocused()) return;
    const glyph = { needs_you: 'approve', report: 'answer', paused: 'failed', done: 'done' }[kind] || 'done';
    const line = t(`kw.n.${kind}`, { group: group || nameOf(id) });
    workToast({ key: id, kind: glyph, text: text && kind === 'report' ? t('kw.n.reportLine', { group: group || nameOf(id), text: text.slice(0, 90) }) : line, open: t('notify.open'), onOpen: () => openThread(id) });
  });
  // kind: 'approve' (an approval) | 'answer' (a question).
  on('attention', ({ id, kind }) => {
    if (told.has(id)) return;
    if (tell(id, kind)) told.add(id);
  });
  // Looking at a conversation answers for what it was told.
  const seen = () => {
    if (!state.activeId) return;
    told.delete(state.activeId);
    dropWorkToast(state.activeId);
  };
  on('active', seen);
  addEventListener('focus', seen);
  transport.on((p) => {
    if (p?.thread_id || p?.event?.type !== 'notification_click') return;
    if (p.event.thread_id) openThread(p.event.thread_id);
    else if (p.event.image_id) emit('open-image', p.event.image_id);
  });
  if (notifyOn()) askPermission();
}

/** The turn belonged to a Keep-working run (its own notifications cover it). */
function inRun(view) {
  const s = view?.persistent?.status;
  return !!s && s !== 'stopped' && s !== 'expired';
}

function looking(id) {
  return state.activeId === id && !state.settingsOpen && isFocused();
}

/** A group's run, or a turn long enough to have gone and done something else meanwhile. */
function worthTelling(view) {
  return !!view && (!!view.group || Date.now() - (view.turnStartedAt || 0) >= LONG_MS);
}

/** A group's conversation goes by the group's name. */
function nameOf(id) {
  const th = state.threads.find((x) => x.id === id);
  const v = state.views.get(id);
  return v?.group?.group?.name || th?.group || v?.title || th?.title || t('sidebar.untitled');
}

/** Word of a finished video: `session` is the image session it belongs to. */
export function tellFilm({ session, title, kind, text }) {
  if (!notifyOn()) return;
  if (transport.kind === 'tauri' && !isFocused()) transport.call('app_notify', { title, body: text, image_id: session }).catch(() => {});
  else workToast({ key: `film-${session}`, kind, text: t('ig.v.told', { p: title, s: text }), open: t('notify.open'), onOpen: () => emit('open-image', session) });
}

/** Tells about conversation `id`; false when there was no one to tell. */
function tell(id, kind) {
  if (!notifyOn() || looking(id)) return false;
  const name = nameOf(id);
  if (transport.kind === 'tauri' && !isFocused()) {
    transport.call('app_notify', { title: name, body: t(`notify.${kind}`), thread_id: id }).catch(() => {});
  } else {
    workToast({ key: id, kind, text: t(`notify.${kind}Line`, { name }), open: t('notify.open'), onOpen: () => openThread(id) });
  }
  return true;
}
