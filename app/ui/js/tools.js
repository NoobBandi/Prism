// Tool-call cards: name, argument summary, status, duration, collapsible
// arguments + output.

import { html, raw, fmtDuration } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { statHtml, totals } from './changes.js';
import { jobState } from './background.js';
import { hasPart, partSlot } from './parts.js';
import { emit } from './state.js';
import { labelOf, hostById } from './hosts.js';
import { exitOnly } from './state.js';
import { titleOf } from './docs/tree.js';

const TOOL_ICON = {
  read_file: 'file',
  write_file: 'file-edit',
  apply_patch: 'file-edit',
  edit_file: 'file-edit',
  list_dir: 'folder',
  grep: 'search',
  glob: 'search',
  repo_map: 'compass',
  shell: 'terminal',
  update_plan: 'list-checks',
  web_search: 'globe',
  web_fetch: 'link',
  group_plan: 'list-checks',
  set_checks: 'check-circle',
  finish: 'check-circle',
  ask: 'message',
  ssh_exec: 'terminal',
  ssh_read_file: 'file',
  ssh_write_file: 'file-edit',
  ssh_apply_patch: 'file-edit',
  notes_search: 'search',
  notes_read: 'book',
  notes_write: 'file-edit',
  notes_edit: 'file-edit',
  notes_move: 'folder',
};

/** Tools that act on an SSH host (their row carries the host). */
export const REMOTE_TOOLS = new Set(['ssh_exec', 'ssh_read_file', 'ssh_write_file', 'ssh_apply_patch']);

const TOOL_VERB = {
  read_file: 'READ',
  write_file: 'WRITE',
  apply_patch: 'PATCH',
  edit_file: 'EDIT',
  list_dir: 'LIST',
  grep: 'GREP',
  glob: 'GLOB',
  repo_map: 'MAP',
  shell: 'RUN',
  update_plan: 'PLAN',
  web_search: 'SEARCH',
  web_fetch: 'FETCH',
  group_plan: 'PLAN',
  ask: 'ASK',
};

export function toolIcon(name) {
  return TOOL_ICON[name] || 'bolt';
}

/** Localised short verb ("讀取", "Read"); falls back to the raw tool name. */
export function toolVerb(name) {
  const k = `verb.${name}`;
  const v = t(k);
  return v && v !== k ? v : TOOL_VERB[name] || name;
}

/** Path-like summary: dim directory, bright basename. */
function pathHtml(text) {
  const m = /^(.*[\\/])([^\\/]+)$/.exec(text);
  if (!m) return html`<span class="pr-tool-base">${text}</span>`;
  return html`<span class="pr-tool-dir">${m[1]}</span><span class="pr-tool-base">${m[2]}</span>`;
}

const PATHY = new Set(['read_file', 'write_file', 'edit_file', 'list_dir', 'apply_patch', 'ssh_read_file', 'ssh_write_file', 'ssh_apply_patch']);

/** A `shell` call that left a process running (attached by state.js). */
function jobHtml(b) {
  const j = b.job;
  const st = jobState(j);
  return html`<div class="pr-tool-job" data-status="${j.status}">
    <span class="pr-tool-job-dot" data-tone="${st.tone}" aria-hidden="true"></span>
    <span class="pr-tool-job-state">${st.text}</span>
    ${j.url ? html`<button type="button" class="pr-tool-open-btn" data-action="open-url" data-url="${j.url}">${icon('globe', 12)}<span>${j.url.replace(/^https?:\/\//, '')}</span></button>` : ''}
    <span class="pr-tool-job-gap"></span>
    <button type="button" class="pr-tool-open-btn" data-action="open-job" data-id="${j.id}">${icon('terminal', 12)}<span>${t('bg.output')}</span></button>
    ${j.status === 'running'
      ? html`<button type="button" class="pr-tool-open-btn is-stop" data-action="stop-job" data-id="${j.id}" ${j.stopping ? 'disabled' : ''}>${j.stopping ? html`<span class="pr-spin is-xs"></span>` : icon('stop', 11)}<span>${j.stopping ? t('bg.stopping') : t('bg.stop')}</span></button>`
      : ''}
  </div>`;
}

function str(v) {
  return typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);
}

/** `[[Folder/Title.md|x]]` as a person would write it. */
const noteName = (v) => str(v).replace(/^\[\[|\]\]$/g, '').split('|')[0].replace(/\.md$/i, '');

/** One-line human summary of the arguments. */
export function argsSummary(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (a._raw) return str(a._raw).slice(0, 120);
  switch (name) {
    case 'read_file': {
      const range = a.start_line || a.offset ? ` #L${a.start_line ?? a.offset}${a.end_line ? `-${a.end_line}` : a.limit ? `+${a.limit}` : ''}` : '';
      return `${str(a.path || a.file)}${range}`;
    }
    case 'write_file':
    case 'edit_file':
      return str(a.path || a.file);
    case 'list_dir':
      return str(a.path || '.');
    case 'grep':
      return `${str(a.pattern || a.query)}${a.path ? `  in ${str(a.path)}` : ''}`;
    case 'repo_map': {
      const focus = Array.isArray(a.focus) ? a.focus.join(', ') : str(a.focus);
      return [str(a.path), focus].filter(Boolean).join('  ·  ') || '.';
    }
    case 'shell':
      return `$ ${Array.isArray(a.command) ? a.command.join(' ') : str(a.command || a.cmd)}`;
    case 'apply_patch': {
      const patch = str(a.patch || a.input || '');
      const files = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1]);
      if (files.length) return files.join(', ');
      const diffFiles = [...patch.matchAll(/^\+\+\+ (?:b\/)?(.+)$/gm)].map((m) => m[1]);
      return diffFiles.join(', ') || 'patch';
    }
    case 'ssh_exec':
      return `$ ${str(a.command)}`;
    case 'ssh_read_file': {
      const range = a.start_line ? ` #L${a.start_line}${a.end_line ? `-${a.end_line}` : ''}` : '';
      return `${str(a.path)}${range}`;
    }
    case 'ssh_write_file':
      return str(a.path);
    case 'ssh_apply_patch':
      return argsSummary('apply_patch', a);
    case 'web_search':
      return str(a.query);
    case 'web_fetch':
      return str(a.url).replace(/^https?:\/\//i, '');
    case 'notes_search':
      return [str(a.query), a.tag ? `#${str(a.tag).replace(/^#/, '')}` : '', str(a.folder)].filter(Boolean).join('  ·  ');
    case 'notes_read':
    case 'notes_edit':
      return noteName(a.note);
    case 'notes_write':
      return noteName(a.path);
    case 'notes_move':
      return `${noteName(a.note)} → ${noteName(a.to)}`;
    case 'group_icon':
      return str(a.subject);
    case 'group_plan':
      return `${str(a.action || 'read')}${a.base_revision != null ? ` · r${a.base_revision}` : ''}`;
    case 'ask': {
      // A structured question: its lead-in, else the decisions' headers.
      const items = Array.isArray(a.items) ? a.items : Array.isArray(a.questions) ? a.questions : [];
      return str(a.question).trim() || items.map((it) => str(it?.header || it?.question)).filter(Boolean).join(' · ');
    }
    case 'update_plan': {
      const n = Array.isArray(a.plan) ? a.plan.length : Array.isArray(a.items) ? a.items.length : 0;
      return n ? `${n} steps` : '';
    }
    // Keep working: how completion is verified (the checks' names).
    case 'set_checks':
      return (Array.isArray(a.checks) ? a.checks : []).map((c) => str(c?.name)).filter(Boolean).join(' · ');
    case 'finish':
      return str(a.approach || a.summary).split('\n')[0];
    default: {
      const vals = Object.values(a)
        .filter((v) => typeof v === 'string' || typeof v === 'number')
        .map(String);
      return vals.join('  ').slice(0, 140);
    }
  }
}

function statusLabel(s) {
  return t(`tool.${s}`) || s;
}

function prettyArgs(args) {
  try {
    const a = { ...(args || {}) };
    // Long contents are noise in the args view; show size instead.
    for (const k of ['content', 'patch', 'input']) {
      if (typeof a[k] === 'string' && a[k].length > 600) a[k] = `${a[k].slice(0, 600)}… (${a[k].length} chars)`;
    }
    return JSON.stringify(a, null, 2);
  } catch {
    return String(args);
  }
}

/** Files a finished tool call can open in the workbench. */
function openTargets(b) {
  if (b.status !== 'ok') return [];
  if (REMOTE_TOOLS.has(b.name)) return [];
  if (b.name.startsWith('notes_')) return [];
  if (b.changes?.length) return b.changes.filter((c) => c.kind !== 'deleted').map((c) => c.path).slice(0, 6);
  if (b.name === 'read_file' || b.name === 'write_file' || b.name === 'edit_file') {
    const p = b.args?.path || b.args?.file;
    return typeof p === 'string' && p ? [p] : [];
  }
  return [];
}

/** The note a finished call read or changed. */
export function noteTarget(b) {
  if (b.status !== 'ok') return '';
  return b.changes?.find((c) => c.note)?.path || (b.name === 'notes_read' && /^(.+\.(?:md|markdown)) \(changed /i.exec(b.output || '')?.[1]) || '';
}

const hostOf = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return u; } };

/** Web pages a finished web_search / web_fetch row links to. */
export function webSources(b) {
  if (b.status !== 'ok') return [];
  if (b.name === 'web_fetch') {
    const u = /^URL: (https?:\S+)/m.exec(b.output || '')?.[1] || b.args?.url;
    return typeof u === 'string' && /^https?:/i.test(u) ? [{ title: '', url: u }] : [];
  }
  if (b.name !== 'web_search') return [];
  const out = [];
  for (const m of (b.output || '').matchAll(/^- \[(.*)\]\((https?:[^\s)]+)\)\s*$/gm)) out.push({ title: m[1], url: m[2] });
  return out;
}

function sourcesHtml(b, list) {
  if (hasPart('webSources') && (list.length || b.name === 'web_search')) {
    const fetched = b.name === 'web_fetch';
    const props = {
      single: fetched,
      label: fetched ? t('web.openTab', { host: hostOf(list[0].url) }) : list.length ? t('web.sources', { n: list.length }) : t('web.noSources'),
      icon: icon('globe', 12).s,
      // (No icons of the sites: Prism asks no service for them.)
      sources: list.map((s, i) => ({ id: String(i), name: s.title || s.url, href: s.url, domain: hostOf(s.url) })),
    };
    return partSlot('webSources', b.id, props, { open: (url) => emit('open-url', { url }) });
  }
  if (b.name === 'web_fetch') {
    return html`<div class="pr-tool-open"><button type="button" class="pr-tool-open-btn" data-action="open-url" data-url="${list[0].url}">${icon('globe', 12)}<span>${t('web.openTab', { host: hostOf(list[0].url) })}</span></button></div>`;
  }
  return html`<div class="pr-tool-sec">
    <div class="pr-tool-sec-label">${list.length ? t('web.sources', { n: list.length }) : t('web.noSources')}</div>
    ${list.length ? html`<ol class="pr-web-src">${list.map((s) => html`<li><button type="button" class="pr-web-src-row" data-action="open-url" data-url="${s.url}" title="${s.url}"><span class="pr-web-src-title">${s.title || s.url}</span><span class="pr-web-src-host">${hostOf(s.url)}</span></button></li>`)}</ol>` : ''}
  </div>`;
}

/** Leading glyph of a row: the tool's icon, or the state when it matters. */
function slotIcon(b, exit) {
  if (b.status === 'running') return raw('<span class="pr-spin is-sm" aria-hidden="true"></span>');
  if (b.status === 'awaiting') return icon('shield-alert', 13);
  if (b.status === 'error' && exit == null) return icon('x-circle', 13);
  if (b.status === 'denied') return icon('ban', 13);
  return icon(toolIcon(b.name), 13);
}

/** One tool call as data, for a theme that draws it (parts.js). `extra`: what
 *  Prism adds inside an open call (files to open, a background job, sources). */
export function toolProps(b) {
  const exit = b.status === 'error' ? exitOnly(b.name, b.output || '') : null;
  const ended = b.status !== 'running' && b.status !== 'awaiting';
  const web = b.name === 'web_search' || b.name === 'web_fetch';
  const sources = web ? webSources(b) : [];
  const files = openTargets(b);
  const sum = b.changes?.length ? totals(b.changes) : null;
  return {
    id: b.id,
    name: b.name,
    label: toolVerb(b.name),
    target: argsSummary(b.name, b.args),
    status: exit == null ? b.status : 'exit', // running | awaiting | ok | denied | error | exit
    statusText: exit == null ? statusLabel(b.status) : t('tool.exit', { n: exit }),
    icon: icon(toolIcon(b.name), 16).s,
    host: REMOTE_TOOLS.has(b.name) && b.args?.host ? labelOf(b.args.host) : '',
    added: sum?.added || 0,
    removed: sum?.removed || 0,
    sources: sources.length ? t('web.sources', { n: sources.length }) : '',
    job: b.job ? jobState(b.job).text : '',
    duration: b.duration_ms != null ? fmtDuration(b.duration_ms) : '',
    open: !!b.open,
    input: prettyArgs(b.args),
    output: ended ? b.output || t('tool.noOutput') : '',
    truncated: !!b.truncated,
    extra: html`${files.length ? html`<div class="pr-tool-open">${files.map((p) => html`<button type="button" class="pr-tool-open-btn" data-action="open-file" data-path="${p}">${icon('file-code', 12)}<span>${t('wb.openIn', { name: p.split('/').pop() })}</span></button>`)}</div>` : ''}${b.job ? jobHtml(b) : ''}${web && b.status === 'ok' && sources.length ? sourcesHtml(b, sources) : ''}`.s.trim(),
  };
}

/** One tool call as a compact row (beautifului ToolChips): glyph slot that
 *  turns into a chevron on hover, verb, the target as a chip; the arguments
 *  and output fold out underneath on a thin rail. No card around it. */
export function toolCardHtml(b) {
  const summary = argsSummary(b.name, b.args);
  const dur = b.duration_ms != null ? fmtDuration(b.duration_ms) : '';
  const out = b.output || '';
  const mono = b.name !== 'update_plan' && b.name !== 'web_search' && !b.name.startsWith('notes_');
  const sumHtml = PATHY.has(b.name) ? pathHtml(summary) : summary;
  const web = b.name === 'web_search' || b.name === 'web_fetch';
  const sources = web ? webSources(b) : [];
  const hostedSearch = b.name === 'web_search' && b.status === 'ok';
  // A command that ran and exited non-zero shows its code, not 「失敗」.
  const exit = b.status === 'error' ? exitOnly(b.name, out) : null;
  const status = exit == null ? b.status : 'exit';
  return html`
    <div class="pr-tool" data-tool="${b.name}" data-status="${status}" data-open="${!!b.open}" data-block="${b.id}">
      <button type="button" class="pr-tool-head" data-action="toggle-tool" aria-expanded="${!!b.open}" title="${exit == null ? statusLabel(b.status) : t('tool.exitTitle', { n: exit })}">
        <span class="pr-tool-slot">
          <span class="pr-tool-glyph">${slotIcon(b, exit)}</span>
          ${icon('chevron-down', 12, 'pr-tool-chev')}
        </span>
        <span class="pr-tool-label">${toolVerb(b.name)}</span>
        ${REMOTE_TOOLS.has(b.name) && b.args?.host ? html`<span class="pr-host-badge is-sm" data-prod="${!!hostById(b.args.host)?.production}" title="${hostById(b.args.host)?.target || b.args.host}">${icon('server', 11)}<span>${labelOf(b.args.host)}</span></span>` : ''}
        ${summary ? html`<span class="pr-tool-chip ${mono ? 'is-mono' : ''} ${b.name === 'shell' || b.name === 'ssh_exec' ? 'is-cmd' : ''}">${sumHtml}</span>` : ''}
        <span class="pr-tool-meta">
          ${b.job ? html`<span class="pr-tool-badge is-live" data-tone="${jobState(b.job).tone}">${jobState(b.job).text}</span>` : ''}
          ${hostedSearch && sources.length ? html`<span class="pr-tool-dur">${t('web.sources', { n: sources.length })}</span>` : ''}
          ${b.status === 'awaiting' ? html`<span class="pr-tool-badge is-warn">${t('tool.awaiting')}</span>` : ''}
          ${b.status === 'denied' ? html`<span class="pr-tool-badge is-muted">${t('tool.denied')}</span>` : ''}
          ${status === 'error' ? html`<span class="pr-tool-badge is-bad">${t('tool.error')}</span>` : ''}
          ${exit != null ? html`<span class="pr-tool-badge is-muted" data-testid="tool-exit">${t('tool.exit', { n: exit })}</span>` : ''}
          ${b.changes?.length ? statHtml(totals(b.changes).added, totals(b.changes).removed, 'pr-tool-stat') : ''}
          ${dur ? html`<span class="pr-tool-dur">${dur}</span>` : ''}
        </span>
      </button>
      <div class="pr-tool-body" ${b.open ? '' : raw('inert')}>
        <div class="pr-tool-clip">
          <div class="pr-tool-detail">
            ${openTargets(b).length
              ? html`<div class="pr-tool-open">${openTargets(b).map((p) => html`<button type="button" class="pr-tool-open-btn" data-action="open-file" data-path="${p}">${icon('file-code', 12)}<span>${t('wb.openIn', { name: p.split('/').pop() })}</span></button>`)}</div>`
              : ''}
            ${noteTarget(b) ? html`<div class="pr-tool-open"><button type="button" class="pr-tool-open-btn" data-action="open-note" data-path="${noteTarget(b)}">${icon('book', 12)}<span>${t('nt.openIn', { f: titleOf(noteTarget(b)) })}</span></button></div>` : ''}
            ${b.job ? jobHtml(b) : ''}
            ${web && b.status === 'ok' && (sources.length || hostedSearch) ? sourcesHtml(b, sources) : ''}
            ${hostedSearch ? '' : html`<div class="pr-tool-sec">
              <div class="pr-tool-sec-label">${t('tool.args')} · <span class="pr-mono">${b.name}</span></div>
              <pre class="pr-tool-pre is-args">${prettyArgs(b.args)}</pre>
            </div>`}
            ${b.status !== 'running' && b.status !== 'awaiting' && !hostedSearch
              ? html`<div class="pr-tool-sec">
                  <div class="pr-tool-sec-label">${t('tool.output')} ${b.truncated ? html`<span class="pr-tool-badge is-warn">${t('tool.truncated')}</span>` : ''}</div>
                  <pre class="pr-tool-pre ${status === 'error' ? 'is-error' : ''}">${out || t('tool.noOutput')}</pre>
                </div>`
              : ''}
          </div>
        </div>
      </div>
    </div>`;
}
