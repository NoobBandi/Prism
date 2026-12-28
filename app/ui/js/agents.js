// Subagents in the conversation: each `spawn_agent` call is a card with the
// task's title, its agent type, what it is doing right now and, unfolded, its
// task, its steps and its report. Several started together share one group
// with a summary line. The steps come from the subagent's own view (b.sub),
// built from Event::Subagent (live) or ThreadRecord.subagents (reopened).

import { html, raw, fmtDuration, fmtTokens } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { toolCardHtml, toolVerb, argsSummary } from './tools.js';
import { statHtml, totals } from './changes.js';
import { modelLabel } from './picker.js';
import { SPAWN_TOOL } from './state.js';
import { hasPart, partSlot } from './parts.js';
import { describe, redraw, pressOn } from './theme-hooks.js';

// What a theme's `agent-row` and `agent-group` are told, kept as each is drawn.
const rows = new Map(); // the call's block id (as the page says it) → data
const groups = new Map(); // the group's first block id → data
/** Keeps the latest few hundred: more than a page ever shows. */
export function keep(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > 500) map.delete(map.keys().next().value);
}
describe('agent-row', (el) => {
  const props = rows.get(el.dataset.block);
  return props && { props, act: { toggle: () => pressOn(el, { action: 'toggle-agent', block: el.dataset.block }) } };
});
describe('agent-group', (el) => {
  const block = el.querySelector('.pr-agent')?.dataset.block;
  const props = groups.get(block);
  // (Its own head says what it is now; a press without one only ever opens.)
  const toggle = () => {
    const head = el.querySelector(':scope > .pr-agents-head');
    if (head) head.click();
    else pressOn(el, { action: 'toggle-agents', block });
  };
  return props && { props, act: { toggle } };
});

export const isSpawn = (b) => b?.kind === 'tool' && b.name === SPAWN_TOOL;

/** `t()` with a `.one` form for n = 1 where the language has one ("1 step"). */
const tn = (key, n) => {
  const one = `${key}.one`;
  return n === 1 && t(one) !== one ? t(one, { n }) : t(key, { n });
};
const secsSince = (t0) => (t0 ? Math.max(0, Math.round((Date.now() - t0) / 1000)) : 0);
const clip = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

/** Agent type as shown: the built-ins are translated, custom agents keep their name. */
export function agentLabel(name) {
  const k = `agents.type.${name || 'general'}`;
  const v = t(k);
  return v && v !== k ? v : name;
}

function argsOf(b) {
  const a = b.args && typeof b.args === 'object' ? b.args : {};
  return {
    agent: a.agent || a.subagent_type || 'general',
    title: a.description || a.title || clip(a.prompt || a.task || '', 60) || t('agents.untitled'),
    prompt: a.prompt || a.task || a.instructions || '',
  };
}

/** The subagent's last text block (its report once it has finished). */
function lastText(sub) {
  for (let i = (sub?.blocks.length || 0) - 1; i >= 0; i--) {
    const x = sub.blocks[i];
    if (x.kind === 'text' && x.text?.trim()) return x;
  }
  return null;
}

function stepCount(sub) {
  return (sub?.blocks || []).filter((x) => x.kind === 'tool').length;
}

const isLive = (b) => b.status === 'running' || b.status === 'awaiting';

/** What a running subagent is doing now ("Read src/lib.rs"); why a failed one stopped. */
function nowLine(b) {
  const sub = b.sub;
  if (isLive(b)) {
    const last = sub?.blocks[sub.blocks.length - 1];
    if (!last) return { text: t('agents.starting') };
    if (last.kind === 'tool') {
      const what = clip(argsSummary(last.name, last.args).replace(/^\$ /, ''), 90);
      // "Waiting for approval" is the badge on the right; here, what it wants to do.
      if (last.status === 'awaiting') return { verb: toolVerb(last.name), text: what, warn: true };
      return { verb: toolVerb(last.name), text: what };
    }
    if (last.kind === 'reasoning' && !last.done) return { text: t('think.streaming') };
    if (last.kind === 'text' && !last.done) return { text: clip(last.text.slice(-160).replace(/`|\*\*/g, ''), 90) };
    return { text: t('trace.working') };
  }
  if (b.status === 'error' && !lastText(sub)) return { text: clip(b.output, 110), bad: true };
  return null;
}

/** Status mark. In a group only the group head spins; a lone subagent spins itself. */
function slotHtml(b, lone) {
  if (b.status === 'running') return lone ? raw('<span class="pr-spin is-sm" aria-hidden="true"></span>') : raw('<span class="pr-agent-ring" aria-hidden="true"></span>');
  if (b.status === 'awaiting') return icon('shield-alert', 13);
  if (b.status === 'error') return icon('x-circle', 13);
  if (b.status === 'denied') return icon('ban', 13);
  return icon('check', 13);
}

function secsOf(b) {
  return isLive(b) ? secsSince(b.startedAt) : Math.round((b.duration_ms || 0) / 1000);
}

/** Steps, tokens and model: the row's tooltip, not its text. */
function detailTitle(b) {
  const n = stepCount(b.sub);
  const usage = b.sub?.usage?.total;
  const tokens = usage ? (usage.input_tokens || 0) + (usage.output_tokens || 0) : 0;
  const s = b.sub?.session;
  return [n ? tn('agents.steps', n) : '', tokens ? t('agents.tokens', { n: fmtTokens(tokens) }) : '', s?.model ? modelLabel(s.provider, s.model) : '']
    .filter(Boolean)
    .join(' · ');
}

function metaHtml(b) {
  const secs = secsOf(b);
  const sum = totals(b.changes || []);
  return html`<span class="pr-agent-meta">
    ${b.status === 'awaiting' ? html`<span class="pr-tool-badge is-warn">${t('tool.awaiting')}</span>` : ''}
    ${b.status === 'error' ? html`<span class="pr-tool-badge is-bad">${b.subReason === 'interrupted' ? t('agents.stopped') : t('tool.error')}</span>` : ''}
    ${b.status === 'denied' ? html`<span class="pr-tool-badge is-muted">${t('agents.stopped')}</span>` : ''}
    ${statHtml(sum.added, sum.removed, 'pr-tool-stat')}
    ${secs ? html`<span class="pr-agent-time">${fmtDuration(secs * 1000)}</span>` : ''}
  </span>`;
}

/** One quiet row for a thought or an in-between message of the subagent. */
function noteHtml(x) {
  if (x.kind === 'reasoning') {
    return html`<div class="pr-agent-note is-thought">${icon('sparkle', 12)}<span>${clip(x.text, 220)}</span></div>`;
  }
  if (x.kind === 'text') return html`<div class="pr-agent-note">${icon('message', 12)}<span>${clip(x.text, 220)}</span></div>`;
  if (x.kind === 'notice') {
    const text = x.text || (x.key ? t(x.key, x.vars || {}) : '');
    return text ? html`<div class="pr-agent-note" data-level="${x.level}">${icon('info', 12)}<span>${clip(text, 220)}</span></div>` : '';
  }
  return '';
}

function stepsHtml(b, report) {
  const rows = (b.sub?.blocks || []).filter((x) => x !== report && x.kind !== 'user' && x.kind !== 'checkpoint');
  if (!rows.length) return html`<div class="pr-agent-empty">${b.status === 'running' ? t('agents.starting') : t('agents.noSteps')}</div>`;
  return rows.map((x) => (x.kind === 'tool' ? toolCardHtml(x) : noteHtml(x)));
}

function agentHtml(b, lone) {
  const a = argsOf(b);
  const now = b.open ? null : nowLine(b);
  const live = isLive(b);
  // The report is the last text once the subagent has finished.
  const report = !live && b.subReason ? lastText(b.sub) : null;
  const s = b.sub?.session;
  const model = s?.model ? modelLabel(s.provider, s.model) : '';
  const readOnly = s ? s.mode === 'plan' : b.read_only;
  const type = a.agent && a.agent !== 'general' ? agentLabel(a.agent) : '';
  // The detail (task, steps, report) is built when the card first opens; it
  // then stays, so folding animates. Folded, a card is just its head row.
  if (b.open) b.detailBuilt = true;
  const sum = totals(b.changes || []);
  const badge = b.status === 'awaiting' ? { text: t('tool.awaiting'), tone: 'warning' }
    : b.status === 'error' ? { text: b.subReason === 'interrupted' ? t('agents.stopped') : t('tool.error'), tone: 'error' }
      : b.status === 'denied' ? { text: t('agents.stopped'), tone: 'secondary' } : null;
  const status = b.status === 'running' ? 'running' : b.status === 'awaiting' ? 'awaiting' : b.status === 'error' ? 'failed' : b.status === 'denied' ? 'stopped' : 'done';
  const told = {
    status,
    title: a.title,
    tags: type ? [type] : [],
    now,
    badge,
    added: sum.added,
    removed: sum.removed,
    time: secsOf(b) ? fmtDuration(secsOf(b) * 1000) : '',
    tip: detailTitle(b),
    open: !!b.open,
  };
  keep(rows, String(b.id), {
    ...told,
    id: b.id,
    word: stateWord(told),
    type,
    now: now || null,
    prompt: a.prompt,
    model,
    readOnly: !!readOnly,
    report: !!report,
    labels: { task: t('agents.task'), process: t('agents.process'), report: t('agents.report'), readOnly: t('agents.readOnly') },
  });
  queueMicrotask(() => redraw('agent-row'));
  const head = hasPart('rowHead') && headSlot(`agent:${b.id}`, { ...told, data: { 'data-action': 'toggle-agent', 'data-block': b.id } });
  return html`
    <div class="pr-agent" data-key="${b.id}" data-block="${b.id}" data-status="${b.status}" data-open="${!!b.open}">
      ${head || html`<button type="button" class="pr-agent-head" data-action="toggle-agent" aria-expanded="${!!b.open}" title="${detailTitle(b)}">
        <span class="pr-agent-slot"><span class="pr-agent-glyph">${slotHtml(b, lone)}</span>${icon('chevron-down', 12, 'pr-agent-chev')}</span>
        <span class="pr-agent-title">${a.title}</span>
        ${type ? html`<span class="pr-agent-type">${type}</span>` : ''}
        ${now
          ? html`<span class="pr-agent-now" data-warn="${!!now.warn}" data-bad="${!!now.bad}">${now.verb ? html`<b>${now.verb}</b> ` : ''}${now.text}</span>`
          : html`<span class="pr-agent-gap"></span>`}
        ${metaHtml(b)}
      </button>`}
      <div class="pr-agent-body" ${b.open ? '' : raw('inert')}>
        <div class="pr-agent-clip">
          ${b.detailBuilt ? html`<div class="pr-agent-detail">
            <div class="pr-agent-sec">
              <div class="pr-tool-sec-label">${t('agents.task')}${readOnly ? html` · <span>${t('agents.readOnly')}</span>` : ''}${model ? html` · <span class="pr-mono">${model}</span>` : ''}</div>
              <div class="pr-agent-prompt">${a.prompt}</div>
            </div>
            <div class="pr-agent-sec">
              <div class="pr-tool-sec-label">${t('agents.process')}${detailTitle(b) ? html` · <span>${detailTitle(b)}</span>` : ''}</div>
              <div class="pr-agent-steps">${stepsHtml(b, report)}</div>
            </div>
            ${report
              ? html`<div class="pr-agent-sec">
                  <div class="pr-tool-sec-label">${t('agents.report')}</div>
                  <article class="pr-md pr-agent-report" data-report="${b.id}" data-morph="skip"></article>
                </div>`
              : b.status === 'error' && b.output
                ? html`<div class="pr-agent-sec"><pre class="pr-tool-pre is-error">${b.output}</pre></div>`
                : ''}
          </div>` : ''}
        </div>
      </div>
    </div>`;
}

/** Whether a group shows its rows: open while any runs, folded once all are done; a click wins. */
function groupOpen(blocks) {
  const first = blocks[0];
  if (first.groupOpen !== undefined) return first.groupOpen;
  return blocks.some(isLive);
}

/** A row's head as the theme draws it (parts.js): its button carries the
 *  `data-*` Prism's click handler reads. `who`: Prism's own markup in it. */
export const headSlot = (key, props) => partSlot('rowHead', `${key}:${getLang()}`, { ...props, word: stateWord(props) }, {});
const stateWord = (props) => props.badge?.text || t(HEAD_WORD[props.status]);
// The state in words, for a head that says it (a failed or stopped one shows its badge's).
const HEAD_WORD = { running: 'plan.state.active', done: 'plan.state.done', failed: 'tool.error', stopped: 'agents.stopped', queued: 'plan.state.pending', awaiting: 'tool.awaiting', asking: 'tool.awaiting' };

function groupHeadHtml(blocks, open) {
  const running = blocks.filter(isLive).length;
  const failed = blocks.filter((b) => b.status === 'error' || b.status === 'denied').length;
  const done = blocks.length - running - failed;
  const n = blocks.length;
  const glyph = running ? raw('<span class="pr-spin is-sm" aria-hidden="true"></span>') : failed ? icon('x-circle', 13) : icon('check', 13);
  const label = running ? t('agents.groupRunning', { n }) : t('agents.groupDone', { n });
  const state = running ? (done ? t('agents.doneOf', { n: done }) : '') : failed ? t('agents.failed', { n: failed }) : '';
  const t0 = Math.min(...blocks.map((b) => b.startedAt || Infinity));
  const secs = running && Number.isFinite(t0) ? secsSince(t0) : Math.max(...blocks.map(secsOf));
  const told = {
    status: running ? 'running' : failed ? 'failed' : 'done',
    title: label,
    tags: state ? [state] : [],
    time: secs ? fmtDuration(secs * 1000) : '',
    open,
  };
  keep(groups, String(blocks[0].id), { ...told, id: blocks[0].id, state, total: n, running, failed, done });
  queueMicrotask(() => redraw('agent-group'));
  if (hasPart('rowHead')) return headSlot(`agents:${blocks[0].id}`, { ...told, data: { 'data-action': 'toggle-agents', 'data-block': blocks[0].id } });
  return html`<button type="button" class="pr-agents-head" data-action="toggle-agents" data-block="${blocks[0].id}" data-live="${running > 0}" data-failed="${failed > 0 && !running}" aria-expanded="${open}">
    <span class="pr-agent-slot"><span class="pr-agent-glyph">${glyph}</span>${icon('chevron-down', 12, 'pr-agent-chev')}</span>
    <span class="pr-agents-label">${label}</span>
    ${state ? html`<span class="pr-agents-state">· ${state}</span>` : ''}
    ${secs ? html`<span class="pr-agent-time">${fmtDuration(secs * 1000)}</span>` : ''}
  </button>`;
}

/** Inner markup of an agents segment (consecutive spawn_agent blocks). */
export function agentsHtml(seg) {
  if (seg.blocks.length < 2) return html`<div class="pr-agents-list is-lone">${agentHtml(seg.blocks[0], true)}</div>`;
  const open = groupOpen(seg.blocks);
  return html`<div class="pr-agents-group" data-open="${open}">
    ${groupHeadHtml(seg.blocks, open)}
    <div class="pr-agents-body" ${open ? '' : raw('inert')}><div class="pr-agents-clip">
      <div class="pr-agents-list">${seg.blocks.map((b) => agentHtml(b, false))}</div>
    </div></div>
  </div>`;
}

/** Changes when anything shown in the segment changes (live ones tick every second). */
export function agentsKey(seg) {
  const live = seg.blocks.some((b) => b.status === 'running' || b.status === 'awaiting');
  const parts = seg.blocks.map((b) => `${b.id}.${b.rev}.${b.groupOpen}.${(b.sub?.blocks || []).map((x) => x.rev).join('')}`);
  return `${parts.join('|')}|${live ? Math.floor(Date.now() / 1000) : ''}`;
}

/** Fill the report articles (Markdown) after a morph; they are skipped by it. */
export function fillReports(node, seg) {
  for (const b of seg.blocks) {
    const el = node.querySelector(`[data-report="${b.id}"]`);
    if (!el) continue;
    const rep = lastText(b.sub);
    const src = rep?.text || '';
    if (el._src !== src) {
      renderMarkdown(el, src);
      el._src = src;
    }
  }
}

/** Status line under the conversation while subagents run ("2 subagents working"). */
export function runningLabel(view) {
  const n = view.blocks.filter((b) => isSpawn(b) && (b.status === 'running' || b.status === 'awaiting')).length;
  return n ? tn('agents.running', n) : '';
}
