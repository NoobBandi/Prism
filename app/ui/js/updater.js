// Self-update. The desktop shell checks GitHub's latest release (signed
// latest.json, see app/src-tauri/src/updater.rs) a little after start, then
// every six hours and when the window comes back after two; the sidebar shows
// a quiet card when a newer version is out. One click downloads it, checks
// its signature, installs it and restarts Prism.

import { emit, on } from './state.js';
import { transport } from './transport.js';
import { t } from './i18n.js';
import { confirmDialog } from './dialogs.js';

const FIRST_CHECK_MS = 6_000;
const EVERY_MS = 6 * 3600_000;
const ON_FOCUS_AFTER_MS = 2 * 3600_000;

/**
 * status: idle | checking | latest | available | downloading | installing |
 * restarting | error. `info` is the update ({version, current, notes, date});
 * `error` the last install error; `checkError` the last check error (shown
 * only when the user asked, in Settings › About).
 */
const st = { status: 'idle', info: null, got: 0, total: null, error: '', checkError: '', checkedAt: 0, hidden: false };

export function updateState() {
  return st;
}

function set(patch) {
  Object.assign(st, patch);
  emit('update');
}

/** Ask for a newer version. `manual`: the user pressed "Check for updates". */
export async function checkForUpdate({ manual = false } = {}) {
  if (['checking', 'downloading', 'installing', 'restarting'].includes(st.status)) return;
  const before = st.status;
  if (manual) set({ status: 'checking', checkError: '' });
  try {
    const info = await transport.call('app_update_check', {});
    st.checkedAt = Date.now();
    if (info?.version) set({ status: before === 'error' && st.info?.version === info.version ? 'error' : 'available', info, hidden: manual ? false : st.hidden });
    else set({ status: 'latest', info: null });
  } catch (e) {
    st.checkedAt = Date.now();
    // Offline, GitHub down, no release yet: quiet unless asked.
    set({ status: st.info ? before : 'idle', checkError: manual ? String(e?.message || e) : '' });
  }
}

export async function installUpdate() {
  if (!st.info || ['downloading', 'installing', 'restarting'].includes(st.status)) return;
  // A build made on this computer: the release replaces it, local changes and all.
  if (st.info.local) {
    const yes = await confirmDialog({ title: t('upd.localTitle', { v: st.info.version }), body: t('upd.localBody', { current: st.info.current || '', v: st.info.version }), confirm: t('upd.localGo'), level: 'warning' });
    if (!yes) return;
  }
  set({ status: 'downloading', got: 0, total: null, error: '' });
  try {
    await transport.call('app_update_install', {});
    // The desktop app restarts on its own; the dev server's page reloads.
    if (transport.kind !== 'tauri') setTimeout(() => location.reload(), 600);
  } catch (e) {
    const error = String(e?.message || e);
    set({ status: 'error', error });
    // Say why, not only that it failed (also kept in ~/.prism/logs/updater.log).
    emit('toast', { level: 'error', text: t('upd.failedWhy', { e: error }) });
  }
}

/** Hide the sidebar card until the next start (About still shows it). */
export function hideUpdateCard() {
  set({ hidden: true });
}

on('update-progress', (ev) => {
  // Only while installing: a late event must not hide an error.
  if (!st.info || !['downloading', 'installing'].includes(st.status)) return;
  // Keep working: the install waits until the groups rest.
  if (ev.phase === 'waiting') set({ status: 'downloading', got: 0, total: null, waiting: true });
  else if (ev.phase === 'download') set({ status: 'downloading', got: ev.downloaded || 0, total: ev.total ?? st.total, waiting: false });
  else if (ev.phase === 'install') set({ status: 'installing' });
  else if (ev.phase === 'restart') set({ status: 'restarting' });
});

export function initUpdater() {
  setTimeout(() => checkForUpdate(), FIRST_CHECK_MS);
  setInterval(() => checkForUpdate(), EVERY_MS);
  addEventListener('focus', () => {
    if (st.checkedAt && Date.now() - st.checkedAt > ON_FOCUS_AFTER_MS) checkForUpdate();
  });
}
