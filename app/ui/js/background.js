// Background processes (dev servers, watchers, long builds) and subagents in
// the UI, after Claude Code's background tasks pane and Codex's /ps: the
// inspector's Background tab lists them (the inspector button counts what
// runs), a process's output opens in the workbench, following it until it
// ends, and the conversation's `shell` row shows its state.

import { state, emit, attachJobs } from './state.js';
import { transport } from './transport.js';
import { html, timeAgo, fmtDuration } from './util.js';
import { icon } from './icons.js';
import { getLang, t } from './i18n.js';
import { isSpawn, agentLabel } from './agents.js';
import { labelOf } from './hosts.js';
import { hasPart, partSlot } from './parts.js';

/** The open conversation's processes, oldest first. */
export function conversationJobs() {
  const v = state.activeId ? state.views.get(state.activeId) : null;
  if (!v) return [];
  return [...v.jobs.values()];
}

/** Processes that ended badly: something worth a look.
 *  (A stopped one was stopped on purpose.) */
const needsLook = (j) => j.status === 'exited' && j.exit_code !== 0 || j.status === 'failed';

export function jobSummary() {
  const jobs = conversationJobs();
  return { jobs, running: jobs.filter((j) => j.status === 'running').length, look: jobs.filter(needsLook).length };
}

/** `npm run dev`, without the noise of a long command line. */
export function jobLabel(j) {
  const c = String(j.command || '').trim().replace(/\s+/g, ' ');
  return c.length > 46 ? `${c.slice(0, 46)}…` : c;
}

export function jobState(j) {
  switch (j.status) {
    case 'running':
      return { tone: 'live', text: t('bg.running', { time: timeAgo(j.started_at) }) };
    case 'exited':
      return { tone: j.exit_code === 0 ? 'ok' : 'bad', text: j.exit_code == null ? t('bg.signal') : t('bg.exit', { code: j.exit_code }) };
    case 'stopped':
      return { tone: 'idle', text: t('bg.stopped') };
    default:
      return { tone: 'bad', text: t('bg.lost') };
  }
}

// ── Data ────────────────────────────────────────────────────────────────────

/** Ask the bridge for a conversation's processes (on open, resume, reconnect). */
export async function loadJobs(threadId = state.activeId) {
  if (!threadId) return;
  const view = state.views.get(threadId);
  if (!view) return;
  try {
    const list = await transport.call('background_list', { thread_id: threadId });
    for (const job of list || []) {
      // A live event may be newer than this answer.
      const known = view.jobs.get(job.id);
      if (!known || known.status === 'running') view.jobs.set(job.id, job);
      if (!state.jobs.has(job.id) || job.status !== 'running') state.jobs.set(job.id, job);
    }
    attachJobs(view);
    emit('background', threadId);
  } catch {}
}

/** Running processes of the app (other conversations too): the chip must not
 *  say "none" while a server of another conversation runs. */
export async function loadAllJobs() {
  try {
    const list = await transport.call('background_list', {});
    for (const job of list || []) state.jobs.set(job.id, job);
    emit('background');
  } catch {}
}

export async function stopJob(id) {
  const job = state.jobs.get(id);
  if (job) {
    job.stopping = true;
    emit('background');
  }
  try {
    const after = await transport.call('background_stop', { id });
    if (after) {
      state.jobs.set(id, after);
      const v = state.views.get(state.activeId);
      if (v?.jobs.has(id)) v.jobs.set(id, after);
      attachJobs(v);
    }
    emit('toast', { level: 'info', text: t('bg.stoppedToast', { cmd: jobLabel(after || job || {}) }) });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e?.message || e }) });
  }
  emit('background');
  emit('blocks', state.activeId);
}

/** A process's output tab in the workbench (see workbench.js). */
export function openJob(id) {
  const job = state.jobs.get(id) || conversationJobs().find((j) => j.id === id);
  if (!job) return;
  emit('open-job', job);
}

// ── The inspector's Background tab ──────────────────────────────────────────
// Like Claude Code's background tasks pane: the conversation's subagents, then
// its processes; running ones first. One line each (a status mark, the task or
// command, the time), an address under a server, Stop on hover. A subagent
// row jumps to it in the conversation; a process row opens its output.

/** The open conversation's subagents (spawn_agent rows), running first. */
function conversationAgents(view) {
  const live = (b) => b.status === 'running' || b.status === 'awaiting';
  const all = (view?.blocks || []).filter(isSpawn);
  return [...all.filter(live), ...all.filter((b) => !live(b)).reverse()];
}

/** Work going on in the open conversation (the inspector button's count). */
export function backgroundCount(view = state.activeId ? state.views.get(state.activeId) : null) {
  if (!view) return 0;
  const agents = (view.blocks || []).filter((b) => isSpawn(b) && (b.status === 'running' || b.status === 'awaiting')).length;
  const jobs = [...(view.jobs?.values() || [])].filter((j) => j.status === 'running').length;
  return agents + jobs;
}

const secs = (ms) => (ms > 0 ? fmtDuration(ms) : '');

function agentRowHtml(b) {
  const a = b.args && typeof b.args === 'object' ? b.args : {};
  const title = a.description || a.title || String(a.prompt || a.task || '').slice(0, 60) || t('agents.untitled');
  const type = a.agent || a.subagent_type || 'general';
  const live = b.status === 'running' || b.status === 'awaiting';
  const ms = live ? Date.now() - (b.startedAt || Date.now()) : b.duration_ms || 0;
  const glyph = b.status === 'running' ? html`<span class="pr-spin is-xs"></span>` : b.status === 'awaiting' ? icon('shield-alert', 12) : b.status === 'error' || b.status === 'denied' ? icon('x-circle', 12) : icon('check', 12);
  return html`<button type="button" class="pr-bgp-row" data-bgact="agent" data-id="${b.id}" data-status="${b.status}" title="${t('bg.jumpAgent')}">
    <span class="pr-bgp-ico">${glyph}</span>
    <span class="pr-bgp-name">${title}</span>
    ${type !== 'general' ? html`<span class="pr-bgp-kind">${agentLabel(type)}</span>` : ''}
    <span class="pr-bgp-time">${b.status === 'awaiting' ? t('tool.awaiting') : secs(ms)}</span>
  </button>`;
}

function jobRowHtml(j) {
  const st = jobState(j);
  const live = j.status === 'running';
  const ms = live ? Date.now() - Date.parse(j.started_at || '') : Date.parse(j.ended_at || '') - Date.parse(j.started_at || '');
  const glyph = live ? html`<span class="pr-bgp-dot"></span>` : st.tone === 'bad' ? icon('x-circle', 12) : st.tone === 'ok' ? icon('check', 12) : icon('stop', 11);
  return html`<div class="pr-bgp-job" data-status="${j.status}" data-tone="${st.tone}">
    <button type="button" class="pr-bgp-row" data-bgact="open" data-id="${j.id}" title="${t('bg.openOutput')}">
      <span class="pr-bgp-ico">${glyph}</span>
      <span class="pr-bgp-name is-cmd">${String(j.command || '').trim().replace(/\s+/g, ' ')}</span>
      ${j.host ? html`<span class="pr-host-badge is-sm" title="${t('bg.onHost', { host: labelOf(j.host) })}">${icon('server', 10)}<span>${labelOf(j.host)}</span></span>` : ''}
      <span class="pr-bgp-time">${live ? secs(ms) : st.text}</span>
    </button>
    ${live
      ? html`<button type="button" class="pr-bgp-stop" data-bgact="stop" data-id="${j.id}" ${j.stopping ? 'disabled' : ''} title="${t('bg.stop')}">${j.stopping ? html`<span class="pr-spin is-xs"></span>` : icon('stop', 10)}<span>${t('bg.stop')}</span></button>`
      : ''}
    ${j.url && live ? html`<button type="button" class="pr-bgp-url" data-bgact="url" data-id="${j.id}" data-url="${j.url}">${j.url.replace(/^https?:\/\//, '')}${icon('external', 10)}</button>` : ''}
    ${!j.url && j.tail?.length && (live || st.tone === 'bad') ? html`<span class="pr-bgp-tail">${j.tail[j.tail.length - 1]}</span>` : ''}
  </div>`;
}

// Asked to stop from a theme's row and not yet answered (an event may have
// replaced the job's record, and its `stopping` with it).
const stoppingNow = new Set();

/** A process as data, for a theme that draws the tab (parts.js). */
function jobProps(j) {
  const st = jobState(j);
  const live = j.status === 'running';
  const ms = live ? Date.now() - Date.parse(j.started_at || '') : Date.parse(j.ended_at || '') - Date.parse(j.started_at || '');
  return {
    kind: 'job',
    id: j.id,
    name: String(j.command || '').trim().replace(/\s+/g, ' '),
    tip: t('bg.openOutput'),
    status: live ? 'running' : st.tone === 'ok' ? 'done' : st.tone === 'bad' ? 'failed' : 'cancelled',
    text: live ? secs(ms) : st.text,
    stoppable: live && !j.stopping && !stoppingNow.has(j.id),
    stopping: live && (!!j.stopping || stoppingNow.has(j.id)),
    stopLabel: t('bg.stop'),
    stoppingText: t('bg.stopping'),
    host: j.host ? labelOf(j.host) : '',
    hostTip: j.host ? t('bg.onHost', { host: labelOf(j.host) }) : '',
    url: live ? j.url || '' : '',
    urlLabel: live && j.url ? j.url.replace(/^https?:\/\//, '') : '',
    tail: !j.url && j.tail?.length && (live || st.tone === 'bad') ? j.tail[j.tail.length - 1] : '',
  };
}

function agentProps(b) {
  const a = b.args && typeof b.args === 'object' ? b.args : {};
  const type = a.agent || a.subagent_type || 'general';
  const live = b.status === 'running' || b.status === 'awaiting';
  const ms = live ? Date.now() - (b.startedAt || Date.now()) : b.duration_ms || 0;
  return {
    kind: 'agent',
    id: b.id,
    name: a.description || a.title || String(a.prompt || a.task || '').slice(0, 60) || t('agents.untitled'),
    tip: t('bg.jumpAgent'),
    status: b.status === 'awaiting' ? 'waiting' : live ? 'running' : b.status === 'error' ? 'failed' : b.status === 'denied' ? 'cancelled' : 'done',
    text: b.status === 'awaiting' ? t('tool.awaiting') : secs(ms),
    kindLabel: type !== 'general' ? agentLabel(type) : '',
  };
}

const partActions = {
  open: (j) => (j.kind === 'agent' ? emit('jump-agent', +j.id) : openJob(j.id)),
  stop: (id) => {
    stoppingNow.add(id);
    stopJob(id).finally(() => stoppingNow.delete(id));
  },
  url: (id) => {
    const url = state.jobs.get(id)?.url || conversationJobs().find((j) => j.id === id)?.url;
    if (url) emit('open-url', { url });
  },
};

/** The Background tab's content for `view`. */
export function backgroundTabHtml(view) {
  const agents = conversationAgents(view);
  const jobs = [...(view?.jobs?.values() || [])].sort((a, b) => (a.status === 'running') - (b.status === 'running') || String(b.started_at).localeCompare(String(a.started_at))).reverse();
  if (!agents.length && !jobs.length) {
    if (hasPart('emptyState')) return partSlot('emptyState', `background:${getLang()}`, { icon: icon('terminal', 16).s, title: t('bg.empty'), hint: t('bg.hint') }, {});
    return html`<div class="pr-insp-empty">${icon('terminal', 20)}<span>${t('bg.empty')}</span><small>${t('bg.hint')}</small></div>`;
  }
  const head = (label, list, live) => html`<div class="pr-bgp-head"><span>${label}</span><em>${live ? t('bg.nRunning', { n: live }) : list.length}</em></div>`;
  const liveAgents = agents.filter((b) => b.status === 'running' || b.status === 'awaiting').length;
  const liveJobs = jobs.filter((j) => j.status === 'running').length;
  if (hasPart('backgroundJobs')) {
    const section = (label, list, live, props) => ({ label, count: live ? t('bg.nRunning', { n: live }) : list.length, rows: list.map(props) });
    const sections = [];
    if (agents.length) sections.push(section(t('bg.agents'), agents, liveAgents, agentProps));
    if (jobs.length) sections.push(section(t('bg.processes'), jobs, liveJobs, jobProps));
    return partSlot('backgroundJobs', view.id, { sections }, partActions);
  }
  return html`<div class="pr-bgp" data-testid="background-panel">
    ${agents.length ? html`<section class="pr-bgp-sec">${head(t('bg.agents'), agents, liveAgents)}${agents.map(agentRowHtml)}</section>` : ''}
    ${jobs.length ? html`<section class="pr-bgp-sec">${head(t('bg.processes'), jobs, liveJobs)}${jobs.map(jobRowHtml)}</section>` : ''}
  </div>`;
}

/** Clicks inside the Background tab; true when handled. */
export function backgroundClick(e) {
  const a = e.target.closest('[data-bgact]');
  if (!a) return false;
  const id = a.dataset.id;
  const act = a.dataset.bgact;
  if (act === 'open') openJob(id);
  else if (act === 'stop') stopJob(id);
  else if (act === 'url') {
    const url = state.jobs.get(id)?.url || a.dataset.url;
    if (url) emit('open-url', { url });
  } else if (act === 'agent') emit('jump-agent', +id);
  return true;
}

/** Kept for callers that refresh after a change (the tab re-renders on `background`). */
export function refreshBackground() {
  emit('background-ui');
}

export { needsLook };
