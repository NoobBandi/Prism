// SSH hosts: the saved hosts (Settings › SSH Hosts), their connection state
// (`ssh_status` events), and which hosts the open conversation — or the
// next new one — has attached. Login prompts are in ssh-prompt.js, sudo's in ask-sudo.js.
//
// Attaching is per conversation: before the first message the choice sits
// in the draft (default: the folder's project's hosts); afterwards it is an
// `Op::SetHosts` on the conversation.

import { state, activeView, emit, on } from './state.js';
import { transport } from './transport.js';
import { projectFor, draftFolder } from './projects.js';
import { t } from './i18n.js';
import { showPrompt, closePrompt, diffConfirm } from './ssh-prompt.js';
import { onSudoPrompt, onSudoClosed } from './ask-sudo.js';

/** `list`: rows of `ssh_hosts` (null until loaded). `status`: id → last `ssh_status`. */
export const hostState = { list: null, error: '', status: new Map() };

let loading = null;

export async function loadHosts() {
  if (loading) return loading;
  loading = (async () => {
    try {
      const list = await transport.call('ssh_hosts', {});
      hostState.list = Array.isArray(list) ? list : [];
      for (const h of hostState.list) if (h.status && !hostState.status.has(h.id)) hostState.status.set(h.id, h.status);
      hostState.error = '';
    } catch (e) {
      hostState.error = String(e?.message || e);
      hostState.list = hostState.list || [];
    } finally {
      loading = null;
    }
    emit('hosts');
  })();
  return loading;
}

export function hostById(id) {
  return hostState.list?.find((h) => h.id === id) || null;
}

export function statusOf(id) {
  return hostState.status.get(id) || hostById(id)?.status || { host: id, state: 'idle' };
}

/** Dot tone of a state, shared with the MCP dots. */
export const STATE_TONE = { connected: 'ok', connecting: 'busy', failed: 'bad', idle: 'off' };

export function toneOf(id) {
  if (!hostById(id) && hostState.list) return 'missing';
  return STATE_TONE[statusOf(id).state] || 'off';
}

export function stateText(id) {
  if (!hostById(id) && hostState.list) return t('chip.missing');
  const st = statusOf(id);
  if (st.state === 'failed' && st.error?.code) return t(`hosts.err.${st.error.code}`);
  return t(`hosts.state.${st.state || 'idle'}`);
}

export function labelOf(id) {
  return hostById(id)?.label || id;
}

/** Hosts of the next new conversation: picked in the + menu, else the project's. */
export function draftHosts() {
  if (Array.isArray(state.draft.ssh_hosts)) return state.draft.ssh_hosts;
  const f = draftFolder();
  const p = f.none ? null : projectFor(f.cwd);
  return Array.isArray(p?.ssh_hosts) ? p.ssh_hosts : [];
}

/** Hosts attached to the open conversation (or the draft). */
export function attachedIds() {
  const v = activeView();
  if (v) return v.session?.ssh_hosts || [];
  return draftHosts();
}

export async function setAttached(ids) {
  const v = activeView();
  const next = [...new Set(ids)];
  if (!v) {
    state.draft.ssh_hosts = next;
    emit('hosts');
    return;
  }
  if (v.session) v.session.ssh_hosts = next;
  emit('hosts');
  try {
    await transport.call('submit', { thread_id: v.id, op: { type: 'set_hosts', hosts: next } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e?.message || e }) });
  }
}

export function toggleAttached(id, on) {
  const cur = attachedIds();
  return setAttached(on ? [...cur, id] : cur.filter((x) => x !== id));
}

export async function connectHost(id) {
  hostState.status.set(id, { host: id, state: 'connecting' });
  emit('hosts');
  try {
    const st = await transport.call('ssh_connect', { id });
    if (st?.host) hostState.status.set(id, st);
  } catch (e) {
    hostState.status.set(id, { host: id, state: 'failed', error: { code: 'other', message: String(e?.message || e) } });
  }
  emit('hosts');
  return statusOf(id);
}

export async function disconnectHost(id) {
  try {
    const st = await transport.call('ssh_disconnect', { id });
    if (st?.host) hostState.status.set(id, st);
  } catch {}
  emit('hosts');
}

/** An `ssh_*` event from the bridge (`thread_id: null`). */
export function onSshEvent(ev) {
  if (ev.type === 'ssh_status') {
    hostState.status.set(ev.host, ev);
    emit('hosts');
  } else if (ev.type === 'ssh_prompt') {
    if (ev.kind === 'sudo') onSudoPrompt(ev);
    else showPrompt(ev);
  } else if (ev.type === 'ssh_prompt_closed') {
    if (!onSudoClosed(ev.request_id)) closePrompt(ev.request_id);
  }
}

// A new folder starts from its project's hosts again.
on('cwd', () => {
  state.draft.ssh_hosts = null;
  emit('hosts');
});
// Hosts live in the config: a saved change reloads the list.
on('config', () => {
  if (hostState.list) loadHosts();
});
on('projects', () => emit('hosts'));

/** Put a remote file back from its backup: the diff first, then the restore.
 *  True when it was restored. */
export async function restoreRemote(threadId, backup) {
  let p;
  try {
    p = await transport.call('ssh_restore_preview', { thread_id: threadId, backup });
  } catch (e) {
    emit('toast', { level: 'error', text: t('chg.restoreFailed', { e: e?.message || e }) });
    return false;
  }
  const name = String(p.path || '').split('/').pop();
  const ok = await diffConfirm({ title: t('chg.restoreTitle', { f: name, host: p.host_label || p.host }), path: p.path, diff: p.diff, note: t('chg.restoreBody'), confirm: t('chg.restore') });
  if (!ok) return false;
  try {
    await transport.call('ssh_restore', { thread_id: threadId, backup, expect: p.expect });
    emit('toast', { level: 'success', text: t('chg.restored', { f: name }) });
    return true;
  } catch (e) {
    emit('toast', { level: 'error', text: t('chg.restoreFailed', { e: e?.message || e }) });
    return false;
  }
}
