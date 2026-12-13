// Subagents in the conversation: each `spawn_agent` call is a card with the
// task's title, its agent type, what it is doing right now and, unfolded, its
// task, its steps and its report. Several started together share one group
// with a summary line. The steps come from the subagent's own view (b.sub),
// built from Event::Subagent (live) or ThreadRecord.subagents (reopened).

import { html, raw, fmtDuration, fmtTokens } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { toolCardHtml, toolVerb, argsSummary } from './tools.js';
import { statHtml, totals } from './changes.js';
import { modelLabel } from './picker.js';
import { SPAWN_TOOL } from './state.js';

export const isSpawn = (b) => b?.kind === 'tool' && b.name === SPAWN_TOOL;

/** `t()` with a `.one` form for n = 1 where the language has one ("1 step"). */
const tn = (key, n) => {
  const one = `${key}.one`;
  return n === 1 && t(one) !== one ? t(one, { n }) : t(key, { n });
};
const secsSince = (t0) => (t0 ? Math.max(0, Math.round((Date.now() - t0) / 1000)) : 0);
/** First line of Markdown as plain text (no `code` ticks, **bold** marks, heading or quote markers). */
const plainLine = (md) => String(md || '').split('\n').map((l) => l.replace(/`|\*\*|^\s*(#+|>|[-*]|\d+\.)\s+/g, '').trim()).find(Boolean) || '';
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

/** What a running subagent is doing now, or the first line of a finished one's report. */
function nowLine(b) {
  const sub = b.sub;
  if (b.status === 'running' || b.status === 'awaiting') {
    const last = sub?.blocks[sub.blocks.length - 1];
    if (!last) return { text: t('agents.starting') };
    if (last.kind === 'tool') {
      const what = clip(argsSummary(last.name, last.args).replace(/^\$ /, ''), 70);
      if (last.status === 'awaiting') return { text: `${t('tool.awaiting')} · ${toolVerb(last.name)} ${what}`, warn: true };
      return { verb: toolVerb(last.name), text: what };
    }
    if (last.kind === 'reasoning' && !last.done) return { text: t('think.streaming') };
    if (last.kind === 'text' && !last.done) return { text: clip(last.text.slice(-160).replace(/`|\*\*/g, ''), 90) };
    return { text: t('trace.working') };
  }
  const rep = lastText(sub);
  if (rep) return { text: clip(plainLine(rep.text), 110), done: true };
  if (b.status === 'error') return { text: clip(b.output, 110), bad: true };
  return null;
}

function slotHtml(b) {
  if (b.status === 'running') return raw('<span class="pr-spin is-sm" aria-hidden="true"></span>');
  if (b.status === 'awaiting') return icon('shield-alert', 13);
  if (b.status === 'error') return icon('x-circle', 13);
  if (b.status === 'denied') return icon('ban', 13);
  return icon('check-circle', 13);
}

function metaHtml(b) {
  const n = stepCount(b.sub);
  const usage = b.sub?.usage?.total;
  const tokens = usage ? (usage.input_tokens || 0) + (usage.output_tokens || 0) : 0;
  const live = b.status === 'running' || b.status === 'awaiting';
  const secs = live ? secsSince(b.startedAt) : Math.round((b.duration_ms || 0) / 1000);
  const sum = totals(b.changes || []);
  return html`<span class="pr-agent-meta">
    ${b.status === 'awaiting' ? html`<span class="pr-tool-badge is-warn">${t('tool.awaiting')}</span>` : ''}
    ${b.status === 'error' ? html`<span class="pr-tool-badge is-bad">${b.subReason === 'interrupted' ? t('agents.stopped') : t('tool.error')}</span>` : ''}
    ${b.status === 'denied' ? html`<span class="pr-tool-badge is-muted">${t('agents.stopped')}</span>` : ''}
    ${statHtml(sum.added, sum.removed, 'pr-tool-stat')}
    ${n ? html`<span class="pr-agent-stat">${tn('agents.steps', n)}</span>` : ''}
    ${tokens ? html`<span class="pr-agent-stat is-dim">${t('agents.tokens', { n: fmtTokens(tokens) })}</span>` : ''}
    ${secs ? html`<span class="pr-agent-stat is-dim">${fmtDuration(secs * 1000)}</span>` : ''}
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

function agentHtml(b) {
  const a = argsOf(b);
  const now = nowLine(b);
  const live = b.status === 'running' || b.status === 'awaiting';
  // The report is the last text once the subagent has finished.
  const report = !live && b.subReason ? lastText(b.sub) : null;
  const s = b.sub?.session;
  const model = s?.model ? modelLabel(s.provider, s.model) : '';
  const readOnly = s ? s.mode === 'plan' : b.read_only;
  return html`
    <div class="pr-agent" data-key="${b.id}" data-block="${b.id}" data-status="${b.status}" data-open="${!!b.open}">
      <button type="button" class="pr-agent-head" data-action="toggle-agent" aria-expanded="${!!b.open}">
        <span class="pr-agent-slot"><span class="pr-agent-glyph">${slotHtml(b)}</span>${icon('chevron-down', 12, 'pr-agent-chev')}</span>
        <span class="pr-agent-type" data-agent="${a.agent}" title="${readOnly ? t('agents.readOnly') : ''}">${agentLabel(a.agent)}</span>
        <span class="pr-agent-title">${a.title}</span>
        ${metaHtml(b)}
      </button>
      ${now && !b.open
        ? html`<div class="pr-agent-now" data-done="${!!now.done}" data-warn="${!!now.warn}" data-bad="${!!now.bad}">${now.verb ? html`<b>${now.verb}</b>` : ''}<span>${now.text}</span></div>`
        : ''}
      <div class="pr-agent-body" ${b.open ? '' : raw('inert')}>
        <div class="pr-agent-clip">
          <div class="pr-agent-detail">
            <div class="pr-agent-sec">
              <div class="pr-tool-sec-label">${t('agents.task')}${readOnly ? html` · <span>${t('agents.readOnly')}</span>` : ''}${model ? html` · <span class="pr-mono">${model}</span>` : ''}</div>
              <div class="pr-agent-prompt">${a.prompt}</div>
            </div>
            <div class="pr-agent-sec">
              <div class="pr-tool-sec-label">${t('agents.process')}</div>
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
          </div>
        </div>
      </div>
    </div>`;
}

function groupHeadHtml(blocks) {
  if (blocks.length < 2) return '';
  const running = blocks.filter((b) => b.status === 'running' || b.status === 'awaiting').length;
  const failed = blocks.filter((b) => b.status === 'error').length;
  const state = running ? tn('agents.running', running) : failed ? t('agents.failed', { n: failed }) : t('agents.allDone');
  return html`<div class="pr-agents-head" data-live="${running > 0}">
    ${icon('agents', 13)}<span class="pr-agents-count">${t('agents.count', { n: blocks.length })}</span><span class="pr-agents-state">· ${state}</span>
  </div>`;
}

/** Inner markup of an agents segment (consecutive spawn_agent blocks). */
export function agentsHtml(seg) {
  return html`${groupHeadHtml(seg.blocks)}<div class="pr-agents-list">${seg.blocks.map(agentHtml)}</div>`;
}

/** Changes when anything shown in the segment changes (live ones tick every second). */
export function agentsKey(seg) {
  const live = seg.blocks.some((b) => b.status === 'running' || b.status === 'awaiting');
  const parts = seg.blocks.map((b) => `${b.id}.${b.rev}.${(b.sub?.blocks || []).map((x) => x.rev).join('')}`);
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
