// Background processes (dev servers, watchers, long builds) in the UI, after
// Claude's desktop app and Codex's /ps: a chip under the input box ("2 running,
// 1 needs a look") opens a list of the conversation's processes — address with
// Open, last lines, Stop — and a process's output opens in the workbench,
// following it until it ends. The conversation's `shell` row shows its state.

import { state, emit, on, attachJobs } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, $, timeAgo } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';

let chip = null;
let listEl = null;

const open = () => [...state.jobs.values()];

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

// ── The chip and its list ───────────────────────────────────────────────────

/** Called by the composer with the element the list mounts in. */
export function initBackground(el) {
  chip = el;
  chip.addEventListener('click', (e) => {
    const a = e.target.closest('[data-bgact]');
    if (!a) return;
    const act = a.dataset.bgact;
    const id = a.dataset.id;
    if (act === 'toggle') toggleList();
    else if (act === 'open') openJob(id);
    else if (act === 'stop') stopJob(id);
    else if (act === 'url') {
      const url = state.jobs.get(id)?.url || a.dataset.url;
      if (url) emit('open-url', { url });
    }
    else if (act === 'close') toggleList(false);
  });
  document.addEventListener('pointerdown', (e) => {
    if (listEl && !e.target.closest?.('.pr-bg-list, [data-bgact="toggle"]')) toggleList(false);
  });
  document.addEventListener('keydown', (e) => {
    if (listEl && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      toggleList(false);
    }
  }, true);
  on('active', () => toggleList(false));
  on('background', refreshBackground);
  on('blocks', (id) => id === state.activeId && listEl && renderList());
  renderChip();
}

function toggleList(force) {
  const want = force ?? !listEl;
  if (!want) {
    listEl?.remove();
    listEl = null;
    renderChip();
    return;
  }
  if (listEl) return;
  listEl = document.createElement('div');
  listEl.className = 'pr-bg-list';
  listEl.setAttribute('role', 'dialog');
  listEl.dataset.testid = 'background-list';
  chip.appendChild(listEl);
  renderList();
  renderChip();
  loadJobs().then(() => renderList());
}

function rowHtml(j) {
  const st = jobState(j);
  return html`<div class="pr-bg-row" data-status="${j.status}" data-id="${j.id}">
    ${j.url ? html`<button type="button" class="pr-bg-go" data-bgact="url" data-id="${j.id}" data-url="${j.url}" title="${j.url}">${icon('external', 11)}<span>${t('bg.open')}</span></button>` : ''}
    <button type="button" class="pr-bg-main" data-bgact="open" data-id="${j.id}" title="${t('bg.openOutput')}">
      <span class="pr-bg-dot" data-tone="${st.tone}" aria-hidden="true"></span>
      <span class="pr-bg-copy">
        <span class="pr-bg-cmd">${jobLabel(j)}</span>
        <span class="pr-bg-state">${st.text}${j.by_subagent ? html` · ${t('bg.bySubagent')}` : ''}</span>
        ${j.tail?.length ? html`<span class="pr-bg-tail">${j.tail[j.tail.length - 1]}</span>` : ''}
      </span>
    </button>
    ${j.status === 'running'
      ? html`<button type="button" class="pr-bg-stop" data-bgact="stop" data-id="${j.id}" ${j.stopping ? 'disabled' : ''}>${j.stopping ? html`<span class="pr-spin is-xs"></span>` : icon('stop', 11)}<span>${j.stopping ? t('bg.stopping') : t('bg.stop')}</span></button>`
      : html`<button type="button" class="pr-bg-stop is-ghost" data-bgact="open" data-id="${j.id}">${t('bg.output')}</button>`}
  </div>`;
}

function renderList() {
  if (!listEl) return;
  const jobs = conversationJobs().slice().sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)));
  const scroll = listEl.querySelector('.pr-bg-rows')?.scrollTop || 0;
  setHtml(
    listEl,
    html`<div class="pr-bg-head">
        <span class="pr-bg-title">${t('bg.title')}</span>
        <button type="button" class="pr-bg-x" data-bgact="close" aria-label="${t('common.close')}">${icon('x', 12)}</button>
      </div>
      ${jobs.length
        ? html`<div class="pr-bg-rows">${jobs.map(rowHtml)}</div>`
        : html`<div class="pr-bg-empty">${t('bg.empty')}</div>`}
      <div class="pr-bg-foot">${t('bg.hint')}</div>`,
  );
  const rows = listEl.querySelector('.pr-bg-rows');
  if (rows) rows.scrollTop = scroll;
}

function renderChip() {
  if (!chip) return;
  const v = state.activeId ? state.views.get(state.activeId) : null;
  const { jobs, running, look } = jobSummary();
  const show = !!v && (jobs.length > 0 || listEl);
  chip.hidden = !show;
  if (!show) {
    listEl?.remove();
    listEl = null;
    return;
  }
  if (listEl) return; // the list holds the chip's content
  setHtml(
    chip,
    html`<button type="button" class="pr-bg-chip" data-bgact="toggle" data-testid="background-chip" aria-expanded="false" data-look="${look > 0}">
      ${running ? html`<span class="pr-bg-pulse" aria-hidden="true"></span>` : icon(look ? 'x-circle' : 'terminal', 12)}
      <span class="pr-bg-chip-text">${running ? t('bg.chipRunning', { n: running }) : t('bg.chipCount', { n: jobs.length })}</span>
      ${look ? html`<span class="pr-bg-chip-look">${t('bg.chipLook', { n: look })}</span>` : ''}
    </button>`,
  );
  chip.querySelector('.pr-bg-chip')?.setAttribute('aria-expanded', 'false');
  chip.dataset.open = 'false';
}

/** Re-render the list's rows (a job changed) without losing the chip. */
export function refreshBackground() {
  if (listEl) {
    // The list is open: its head says how many run, and its rows are fresh.
    listEl.querySelector('.pr-bg-title')?.replaceChildren(document.createTextNode(`${t('bg.title')} · ${t('bg.chipRunning', { n: jobSummary().running || 0 })}`));
    chip.dataset.open = 'true';
    renderList();
    return;
  }
  renderChip();
}

export { needsLook };
