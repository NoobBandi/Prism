// Group conversations: the lead's hand-offs as rows ("Lead → Designer ·
// working · 12s") that unfold to the brief, the member's steps, pictures and
// report; questions for the person as cards at the end of the conversation;
// and the inspector's Group tab (members, budgets, the shared plan).
// Hand-offs come from GroupStatus (Event::GroupUpdate, view.assignments) and
// the members' own events (Event::GroupMember → b.members[member]).

import { html, raw, fmtDuration, fmtUsd } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { toolCardHtml, toolVerb, argsSummary } from './tools.js';
import { modelLabel } from './picker.js';
import { faceHtml, memberColor } from './faces.js';
import { transport } from './transport.js';
import { state, emit, activeView, getView, ASSIGN_TOOL } from './state.js';
import { isStructured, askSummary, askCardBody, bindAskCards, askRevision } from './ask-card.js';
import { hasPart, partSlot } from './parts.js';
import { headSlot, keep } from './agents.js';
import { describe, redraw, pressOn } from './theme-hooks.js';

export const isAssign = (b) => b?.kind === 'tool' && b.name === ASSIGN_TOOL;

const clip = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};
const num = (id) => +String(id || '').replace(/\D/g, '') || 0;

/** The group's member by id or name (as the lead wrote it). */
export function memberOf(view, key) {
  const k = String(key || '').replace(/^@/, '').toLowerCase();
  return (view?.group?.group?.members || []).find((m) => m.id.toLowerCase() === k || m.name.toLowerCase() === k) || null;
}

// No id: a chat's own agent (asking while it keeps working).
const nameOf = (view, id) => (id === 'user' ? t('grp.you') : !id ? 'Prism' : memberOf(view, id)?.name || id);

/** Why a target was not handed the work ("## Name — not assigned\n…" in the tool result). */
function refusal(b, name) {
  const out = String(b.output || '');
  const i = out.indexOf(`## ${name} — not assigned`);
  if (i < 0) return '';
  return out.slice(i).split('\n').slice(1).join('\n').split('\n## ')[0].trim();
}

/** The hand-off call is still going: running, or a member in it waits for your approval. */
const going = (b) => b.status === 'running' || b.status === 'awaiting';

/** One row per member handed this call's work (the assignment once the engine has admitted it). */
export function rowsOf(b, view) {
  const list = [...view.assignments.values()].filter((a) => a.call_id === b.call_id).sort((x, y) => num(x.id) - num(y.id));
  const rows = list.map((a) => ({ key: a.member, a, m: memberOf(view, a.member), sub: b.members?.[a.member] }));
  const to = Array.isArray(b.args?.to) ? b.args.to : typeof b.args?.to === 'string' ? [b.args.to] : [];
  for (const k of to) {
    const m = memberOf(view, k);
    const id = m?.id || k;
    if (rows.some((r) => r.key === id)) continue;
    const why = going(b) ? '' : refusal(b, m?.name || k);
    rows.push({ key: id, a: null, m, sub: b.members?.[id], refused: why || (!going(b) ? t('grp.notAssigned') : '') });
  }
  return rows;
}

/** Row state: queued | working | waiting | asking | done | failed | stopped | refused. */
export function stateOf(r, b) {
  const a = r.a;
  if (!a) return going(b) ? 'queued' : 'refused';
  if (a.status === 'running' && a.question && a.question.answer == null) return 'waiting';
  return {
    queued: 'queued',
    running: going(b) ? 'working' : 'stopped',
    completed: 'done',
    needs_input: 'asking',
    failed: 'failed',
    cancelled: 'stopped',
    refused: 'refused',
  }[a.status] || 'working';
}

const LIVE = new Set(['queued', 'working', 'waiting']);
/** Work done in a member's own copy of the folder: said only when it isn't simply merged. */
const MERGE = new Set(['redo', 'kept']);

function secsOf(r, st) {
  const a = r.a;
  if (!a) return 0;
  if (LIVE.has(st) && st !== 'queued') {
    const t0 = Date.parse(a.started_at || '') || r.sub?.startedAt || 0;
    return t0 ? Math.max(0, Math.round((Date.now() - t0) / 1000)) : 0;
  }
  return Math.round((a.duration_ms || 0) / 1000);
}

export function lastText(sub) {
  for (let i = (sub?.blocks.length || 0) - 1; i >= 0; i--) {
    const x = sub.blocks[i];
    if (x.kind === 'text' && x.text?.trim()) return x;
  }
  return null;
}

/** What a working member is doing now ("Read src/App.tsx"). */
function nowLine(r, st) {
  if (st === 'waiting') return { text: clip(askSummary(r.a.question), 90) };
  if (st === 'refused') return { text: clip(r.refused, 110), bad: true };
  if (st === 'failed') return { text: clip(r.a?.error || '', 110), bad: true };
  if (st === 'asking') return { text: clip(askSummary(r.a.question), 90) };
  if (st !== 'working') return null;
  if (r.m?.kind === 'image') return { text: t('grp.drawing') };
  const last = r.sub?.blocks[r.sub.blocks.length - 1];
  if (!last) return { text: t('agents.starting') };
  if (last.kind === 'tool') return { verb: toolVerb(last.name), text: clip(argsSummary(last.name, last.args).replace(/^\$ /, ''), 90), warn: last.status === 'awaiting' };
  if (last.kind === 'reasoning' && !last.done) return { text: t('think.streaming') };
  if (last.kind === 'text' && !last.done) return { text: clip(last.text.slice(-160).replace(/`|\*\*/g, ''), 90) };
  return { text: t('trace.working') };
}

function glyph(st) {
  if (st === 'working') return raw('<span class="pr-spin is-sm" aria-hidden="true"></span>');
  if (st === 'queued') return raw('<span class="pr-agent-ring" aria-hidden="true"></span>');
  if (st === 'waiting' || st === 'asking') return icon('message', 13);
  if (st === 'failed') return icon('x-circle', 13);
  if (st === 'refused' || st === 'stopped') return icon('ban', 13);
  return icon('check', 13);
}

/** "Image", "Reviewer · read-only", "Consult" … beside the names. */
function roleTag(r) {
  const m = r.m;
  if (!m) return '';
  if (m.kind === 'image') return t('grp.kind.image');
  if (r.a?.mode === 'consult') return t('grp.consult');
  if (m.permission !== 'writer') return t(`grp.perm.${m.permission}`);
  return '';
}

function thumbsHtml(a) {
  if (!a?.images?.length) return '';
  return html`<div class="pr-gh-thumbs">${a.images.map(
    (p) => html`<span class="pr-gh-thumb" data-thumb="${p}" data-morph="skip" title="${p}"><span class="pr-spin is-xs" aria-hidden="true"></span></span>`,
  )}</div>`;
}

function stepsHtml(r, report) {
  const rows = (r.sub?.blocks || []).filter((x) => x !== report && x.kind !== 'user' && x.kind !== 'checkpoint');
  if (!rows.length) return '';
  return html`<div class="pr-agent-sec">
    <div class="pr-tool-sec-label">${t('agents.process')}</div>
    <div class="pr-agent-steps">${rows.map((x) => {
      if (x.kind === 'tool') return toolCardHtml(x);
      if (x.kind === 'reasoning') return html`<div class="pr-agent-note is-thought">${icon('sparkle', 12)}<span>${clip(x.text, 220)}</span></div>`;
      if (x.kind === 'text') return html`<div class="pr-agent-note">${icon('message', 12)}<span>${clip(x.text, 220)}</span></div>`;
      return '';
    })}</div>
  </div>`;
}

// What a theme's `handoff-row` is told, kept as each is drawn.
const rows = new Map(); // block id and member → data
describe('handoff-row', (el) => {
  const { block, member } = el.dataset;
  const props = rows.get(`${block}\n${member}`);
  return props && { props, act: { toggle: () => pressOn(el, { action: 'toggle-handoff', member, block }) } };
});

function rowHtml(b, r, view) {
  const st = stateOf(r, b);
  const open = !!b.ghOpen?.[r.key];
  const a = r.a;
  const fromId = a?.requester || view.group?.group?.lead;
  const from = nameOf(view, fromId);
  const fromM = fromId === 'user' ? null : memberOf(view, fromId);
  const to = r.m?.name || r.key;
  const now = open ? null : nowLine(r, st);
  const secs = secsOf(r, st);
  const report = a && st !== 'working' ? lastText(r.sub) : null;
  const reportSrc = a?.result && r.m?.kind !== 'image' ? a.result : report?.text || '';
  const tag = roleTag(r);
  const model = r.m ? modelLabel(r.m.provider, r.m.model) : '';
  b.ghBuilt ||= {};
  if (open) b.ghBuilt[r.key] = true;
  const merged = MERGE.has(a?.merge) ? [t(`grp.merge.${a.merge}`)] : [];
  const told = {
    status: st === 'working' ? 'running' : st === 'waiting' || st === 'asking' ? 'asking' : st === 'failed' ? 'failed' : st === 'refused' || st === 'stopped' ? 'stopped' : st === 'queued' ? 'queued' : 'done',
    // Who handed what to whom: as data, and with their faces as Prism draws them.
    who: { from: { seed: fromM ? String(fromId) : '', name: from, color: fromM ? memberColor(fromM) : '' }, to: { seed: r.m ? String(r.m.id) : '', name: to, color: r.m ? memberColor(r.m) : '', working: st === 'working' } },
    tags: [t(`grp.st.${st}`), tag, ...merged].filter(Boolean),
    now,
    time: secs ? fmtDuration(secs * 1000) : '',
    tip: model,
    open,
  };
  keep(rows, `${b.id}\n${r.key}`, {
    ...told,
    id: b.id,
    member: r.key,
    word: t(`grp.st.${st}`),
    brief: a?.brief || b.args?.brief || '',
    images: a?.images?.length || 0,
    labels: { brief: t('grp.brief'), doneWhen: t('grp.doneWhen'), report: t('agents.report') },
  });
  queueMicrotask(() => redraw('handoff-row'));
  const head = hasPart('rowHead') && headSlot(`gh:${b.id}:${r.key}`, {
    ...told,
    body: html`<span class="pr-gh-who">${fromM ? faceHtml(fromM, { size: 18 }) : ''}<span class="pr-gh-from">${from}</span><span class="pr-gh-arrow" aria-hidden="true">→</span>${r.m ? faceHtml(r.m, { size: 18, state: st === 'working' ? 'working' : '' }) : ''}<span class="pr-gh-to">${to}</span></span>`.s,
    title: '',
    testid: 'handoff-row',
    data: { 'data-action': 'toggle-handoff', 'data-member': r.key, 'data-block': b.id },
  });
  return html`
    <div class="pr-agent pr-gh" data-key="${b.id}-${r.key}" data-block="${b.id}" data-member="${r.key}" data-state="${st}" data-open="${open}" data-testid="handoff-row">
      ${head || html`<button type="button" class="pr-agent-head" data-action="toggle-handoff" data-member="${r.key}" aria-expanded="${open}" title="${model}">
        <span class="pr-agent-slot"><span class="pr-agent-glyph">${glyph(st)}</span>${icon('chevron-down', 12, 'pr-agent-chev')}</span>
        <span class="pr-gh-who">${fromM ? faceHtml(fromM, { size: 18 }) : ''}<span class="pr-gh-from">${from}</span><span class="pr-gh-arrow" aria-hidden="true">→</span>${r.m ? faceHtml(r.m, { size: 18, state: st === 'working' ? 'working' : '' }) : ''}<span class="pr-gh-to">${to}</span></span>
        <span class="pr-gh-state">· ${t(`grp.st.${st}`)}</span>
        ${tag ? html`<span class="pr-agent-type">${tag}</span>` : ''}
        ${MERGE.has(a?.merge) ? html`<span class="pr-agent-type" data-merge="${a.merge}" title="${t(`grp.merge.${a.merge}Tip`)}">${t(`grp.merge.${a.merge}`)}</span>` : ''}
        ${now
          ? html`<span class="pr-agent-now" data-warn="${!!now.warn}" data-bad="${!!now.bad}">${now.verb ? html`<b>${now.verb}</b> ` : ''}${now.text}</span>`
          : html`<span class="pr-agent-gap"></span>`}
        <span class="pr-agent-meta">${secs ? html`<span class="pr-agent-time">${fmtDuration(secs * 1000)}</span>` : ''}</span>
      </button>`}
      ${!open && a?.images?.length ? html`<div class="pr-gh-peek">${thumbsHtml(a)}</div>` : ''}
      <div class="pr-agent-body" ${open ? '' : raw('inert')}>
        <div class="pr-agent-clip">
          ${b.ghBuilt[r.key] ? html`<div class="pr-agent-detail">
            <div class="pr-agent-sec">
              <div class="pr-tool-sec-label">${t('grp.brief')}${a ? html` · <span class="pr-mono">${a.id}</span>` : ''}${model ? html` · <span class="pr-mono">${model}</span>` : ''}</div>
              <div class="pr-agent-prompt">${a?.brief || b.args?.brief || ''}</div>
              ${a?.done_when ? html`<div class="pr-gh-line"><span>${t('grp.doneWhen')}</span>${a.done_when}</div>` : ''}
              ${a?.files?.length ? html`<div class="pr-gh-files">${a.files.map((f) => html`<button type="button" class="pr-gh-file pr-mono" data-action="open-file" data-path="${f}">${f}</button>`)}</div>` : ''}
            </div>
            ${a?.question ? html`<div class="pr-agent-sec">
              <div class="pr-tool-sec-label">${t('grp.question')}</div>
              <div class="pr-gh-qa">${a.question.question?.trim() ? html`<p>${a.question.question}</p>` : ''}${isStructured(a.question) ? html`<ol class="pr-gh-items">${a.question.items.map((it) => html`<li><span class="pr-ask-chip">${it.header}</span><span>${it.question}</span><span class="pr-gh-opts">${it.options.map((o) => o.label).join(' · ')}</span></li>`)}</ol>` : ''}${a.question.answer != null ? html`<p class="pr-gh-answer">${icon('check', 12)}<span>${a.question.answer}</span></p>` : ''}</div>
            </div>` : ''}
            ${stepsHtml(r, report)}
            ${a?.images?.length ? html`<div class="pr-agent-sec"><div class="pr-tool-sec-label">${t('grp.images')}</div>${thumbsHtml(a)}</div>` : ''}
            ${reportSrc
              ? html`<div class="pr-agent-sec">
                  <div class="pr-tool-sec-label">${t('agents.report')}</div>
                  <article class="pr-md pr-agent-report" data-gh-report="${b.id}-${r.key}" data-morph="skip"></article>
                </div>`
              : ''}
            ${st === 'refused' && r.refused ? html`<div class="pr-agent-sec"><div class="pr-gh-why">${icon('info', 12)}<span title="${r.refused}">${whyNot(r.refused, view)}</span></div></div>` : ''}
            ${a?.error ? html`<div class="pr-agent-sec"><pre class="pr-tool-pre is-error">${a.error}</pre></div>` : ''}
          </div>` : ''}
        </div>
      </div>
    </div>`;
}

/** Inner markup of a hand-off segment (consecutive assign blocks). */
export function handoffHtml(seg, view) {
  return html`<div class="pr-agents-list pr-gh-list">${seg.blocks.map((b) => rowsOf(b, view).map((r) => rowHtml(b, r, view)))}</div>`;
}

export function handoffKey(seg, view) {
  let live = false;
  const parts = seg.blocks.map((b) => {
    const rows = rowsOf(b, view);
    if (rows.some((r) => LIVE.has(stateOf(r, b)))) live = true;
    const as = rows.map((r) => `${r.key}:${r.a?.status}:${r.a?.images?.length || 0}:${r.a?.question?.answer ?? ''}`).join(',');
    const subs = Object.values(b.members || {}).map((m) => m.blocks.map((x) => x.rev).join('')).join('/');
    return `${b.id}.${b.rev}.${JSON.stringify(b.ghOpen || {})}.${as}.${subs}`;
  });
  return `${parts.join('|')}|${live ? Math.floor(Date.now() / 1000) : ''}`;
}

const thumbData = new Map();

/** Image data for a path in the work folder (cached). */
function thumbOf(path, cwd) {
  const key = `${cwd}|${path}`;
  if (!thumbData.has(key)) {
    thumbData.set(key, transport.call('file_read', { path, root: cwd }).then((r) => r?.data_url || null).catch(() => null));
  }
  return thumbData.get(key);
}

/** After a morph: Markdown reports and picture thumbnails (both skipped by it). */
export function fillHandoff(node, seg, view) {
  for (const b of seg.blocks) {
    for (const r of rowsOf(b, view)) {
      const el = node.querySelector(`[data-gh-report="${b.id}-${r.key}"]`);
      if (el) {
        const src = (r.a?.result && r.m?.kind !== 'image' ? r.a.result : lastText(r.sub)?.text) || '';
        if (el._src !== src) {
          renderMarkdown(el, src);
          el._src = src;
        }
      }
    }
  }
  fillThumbs(node, view);
}

/** Picture thumbnails (`[data-thumb]`) from the conversation's work folder. */
export function fillThumbs(node, view) {
  const cwd = view.session?.cwd || '';
  for (const el of node.querySelectorAll('[data-thumb]')) {
    if (el._filled) continue;
    el._filled = true;
    const path = el.dataset.thumb;
    thumbOf(path, cwd).then((url) => {
      if (!url) {
        el.replaceChildren();
        el.dataset.missing = 'true';
        el.textContent = path.split('/').pop();
        return;
      }
      const img = document.createElement('img');
      img.src = url;
      img.alt = path;
      img.draggable = false;
      img.dataset.att = 'view';
      el.replaceChildren(img);
    });
  }
}

/** Live hand-offs ("2 members working") for the status line under the conversation. */
export function handoffRunning(view) {
  let n = 0;
  for (const b of view.blocks) if (isAssign(b)) for (const r of rowsOf(b, view)) if (stateOf(r, b) === 'working') n++;
  return n;
}

// ── Questions for the person ────────────────────────────────────────────────

/** The questions for the person; `scope`: where they show (chat | room). */
export function questionsHtml(view, scope = 'chat') {
  return html`${view.questions.map((q) => {
    const who = nameOf(view, q.from);
    const head = html`<div class="pr-ask-head">${icon('message', 15)}<span>${t('grp.asks', { who })}</span>${isStructured(q) ? html`<span class="pr-ask-n">${t('ask.count', { n: q.items.length })}</span>` : ''}<span class="pr-ask-cat">${t(`grp.cat.${q.category}`)}</span></div>`;
    // Decisions to pick from: one row per option, the default picked.
    if (isStructured(q)) {
      return html`<section class="pr-ask is-items" data-request="${q.request_id}" data-key="q-${q.request_id}" data-testid="group-question">
        ${head}
        ${q.question?.trim() ? html`<p class="pr-ask-q">${q.question}</p>` : ''}
        ${askCardBody(q.request_id, q, { kind: 'live', request: q.request_id, thread: view.id, scope })}
      </section>`;
    }
    if (hasPart('request')) {
      return partSlot('request', `${scope}:${q.request_id}:${getLang()}`, {
        icon: icon('message', 15).s,
        title: t('grp.asks', { who }),
        tag: t(`grp.cat.${q.category}`),
        text: q.question,
        choicesLabel: t('approval.choices'),
        choices: q.default ? [{ id: 'default', label: q.default, note: t('ask.def') }] : [],
        input: { placeholder: t('grp.answerPh'), send: t('grp.answer') },
        testid: 'group-question',
      }, { choose: () => answer(q.request_id, null, null, view.id), answer: (text) => answer(q.request_id, text || null, null, view.id) });
    }
    return html`<section class="pr-ask" data-request="${q.request_id}" data-key="q-${q.request_id}" data-testid="group-question">
      ${head}
      <p class="pr-ask-q">${q.question}</p>
      <form class="pr-ask-form" data-ask-form="${q.request_id}">
        ${q.default ? html`<button type="button" class="pr-ap-opt" data-ask-default="${q.request_id}"><span class="pr-ap-n" aria-hidden="true">1</span><span class="pr-ap-lb">${q.default}<span class="pr-ap-od">${t('ask.def')}</span></span></button>` : ''}
        <div class="pr-ask-own">${q.default ? html`<span class="pr-ap-n" aria-hidden="true">2</span>` : ''}
          <input class="pr-ask-input" name="answer" type="text" autocomplete="off" spellcheck="false" placeholder="${t('grp.answerPh')}" />
          <button type="submit" class="pp-ink is-sm pr-ask-send">${t('grp.answer')}</button>
        </div>
      </form>
    </section>`;
  })}`;
}

export const questionsKey = (view) => `${view.questions.map((q) => q.request_id).join(',')}#${askRevision()}`;

/** Send an answer: `text` (None: the default), or for a structured question its `picks` with `text` as the note. */
async function answer(requestId, text, picks = null, threadId = null) {
  const v = (threadId && getView(threadId)) || activeView();
  if (!v) return;
  v.questions = v.questions.filter((q) => q.request_id !== requestId);
  emit('blocks', v.id);
  emit('group', v.id);
  try {
    await transport.call('submit', { thread_id: v.id, op: { type: 'answer', request_id: requestId, answer: text ?? null, ...(picks ? { picks } : {}) } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

/**
 * Question cards: answer (Enter or the button) or take the asker's default.
 * Structured cards pick and send through ask-card.js; Keep working's
 * request cards (kind kw) go to `kwSend(card, answer)`.
 */
export function bindQuestions(stream, kwSend = null) {
  stream.addEventListener('submit', (e) => {
    const f = e.target.closest('[data-ask-form]');
    if (!f) return;
    e.preventDefault();
    const text = f.querySelector('input').value.trim();
    answer(f.dataset.askForm, text || null);
  });
  stream.addEventListener('click', (e) => {
    const d = e.target.closest('[data-ask-default]');
    if (d) answer(d.dataset.askDefault, null);
  });
  // The numbers on a card's answers pick them, as in the approval box (Enter
  // picks only the answer that has the focus).
  stream.addEventListener('keydown', (e) => {
    const card = /^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey && !e.target.matches('input, textarea') && e.target.closest('.pr-ask');
    const btn = card && card.querySelectorAll('.pr-ap-opt')[+e.key - 1];
    if (!btn) return;
    e.preventDefault();
    btn.click();
  });
  const itemsOf = (card) => {
    const v = getView(card.dataset.thread) || activeView();
    if (card.dataset.kind === 'kw') return (v?.persistent?.pending || []).find((p) => p.id === card.dataset.request)?.items || null;
    return (v?.questions || []).find((q) => q.request_id === card.dataset.request)?.items || null;
  };
  bindAskCards(stream, itemsOf, (card, a) => {
    if (card.dataset.kind === 'kw') kwSend?.(card, a);
    else answer(card.dataset.request, a?.note ?? null, a?.picks || null, card.dataset.thread);
  });
}

// ── Inspector: Group tab ────────────────────────────────────────────────────

const planCache = new Map(); // thread id -> { revision, text, loading }

function planOf(view) {
  const rev = view.group?.plan_revision || 0;
  const c = planCache.get(view.id);
  if (c && (c.revision === rev || c.loading)) return c;
  const next = { revision: rev, text: c?.text || '', loading: true };
  planCache.set(view.id, next);
  transport
    .call('group_plan', { thread_id: view.id })
    .then((r) => {
      planCache.set(view.id, { revision: r?.revision ?? rev, text: r?.text || '', loading: false });
      emit('group', view.id);
    })
    .catch(() => planCache.set(view.id, { revision: rev, text: '', loading: false }));
  return next;
}

function meter(label, used, max, fmt = (x) => x) {
  const pct = max > 0 ? Math.min(100, (used / max) * 100) : 0;
  return html`<div class="pr-gt-meter" data-warn="${pct >= 80}">
    <div class="pr-gt-meter-top"><span>${label}</span><span class="pr-mono">${fmt(used)} / ${fmt(max)}</span></div>
    <span class="pr-gt-bar"><i style="width:${pct.toFixed(1)}%"></i></span>
  </div>`;
}

/** Why a target was not handed the work: the paused run in the UI's language, else the engine's words. */
export function whyNot(text, view) {
  const p = view.group?.run?.paused;
  return p && /paused/i.test(text) ? pausedText(p) : text;
}

/** Why the run paused, in the UI's language (the engine's message is for the lead model). */
function pausedText(p) {
  const k = `grp.paused.${p.reason}`;
  return t(k) !== k ? t(k) : p.message;
}

export function groupTabHtml(view) {
  const st = view?.group;
  if (!st) return html`<div class="pr-insp-empty">${icon('agents', 20)}<span>${t('grp.notGroup')}</span></div>`;
  const g = st.group;
  const run = st.run || {};
  const b = g.budgets || {};
  const states = new Map((st.members || []).map((m) => [m.id, m]));
  const minutes = run.started_at && run.index ? (view.running ? (Date.now() - Date.parse(run.started_at)) / 60000 : 0) : 0;
  const plan = planOf(view);
  return html`
    <div class="pr-insp-sec pr-gt-head">
      <div class="pr-gt-name">${icon('agents', 14)}<b>${g.name}</b></div>
      ${g.description ? html`<p class="pr-gt-desc">${g.description}</p>` : ''}
      ${run.paused ? html`<div class="pr-gt-paused" title="${run.paused.message}">${icon('info', 13)}<span>${pausedText(run.paused)}</span></div>` : ''}
    </div>
    <div class="pr-insp-sec pr-gt-list">
      <div class="pr-insp-sec-head"><span>${t('grp.members')}</span><span class="pr-mono">${g.members.length}</span></div>
      <ul class="pr-gt-members">
        ${g.members.map((m) => {
          const s = states.get(m.id)?.state || 'idle';
          return html`<li class="pr-gt-member" data-member="${m.id}" data-state="${s}" data-testid="group-member">
            ${faceHtml(m, { size: 26, lead: m.id === g.lead, state: s === 'working' ? 'working' : '' })}
            <span class="pr-gt-mname">${m.name}${m.id === g.lead ? html`<em>${t('grp.lead')}</em>` : ''}</span>
            <span class="pr-gt-mmodel pr-mono" title="${m.provider} · ${m.model}">${m.kind === 'image' ? t('grp.kind.image') : t(`grp.perm.${m.permission}`)} · ${modelLabel(m.provider, m.model)}</span>
            <span class="pr-gt-mstate">${t(`grp.ms.${s}`)}</span>
          </li>`;
        })}
      </ul>
    </div>
    <div class="pr-insp-sec">
      <div class="pr-insp-sec-head"><span>${t('grp.budget')}</span><span class="pr-mono">${run.index ? t('grp.run', { n: run.index }) : ''}</span></div>
      ${meter(t('grp.b.assignments'), run.assignments || 0, b.max_assignments || 0)}
      ${meter(t('grp.b.steps'), run.steps || 0, b.max_steps || 0)}
      ${meter(t('grp.b.cost'), run.cost_usd || 0, b.max_cost_usd || 0, (x) => fmtUsd(x))}
      ${meter(t('grp.b.minutes'), Math.round(minutes), b.max_minutes || 0)}
    </div>
    <div class="pr-insp-sec">
      <div class="pr-insp-sec-head"><span>${t('grp.plan')}</span><span class="pr-mono">${plan.revision ? t('grp.rev', { n: plan.revision }) : ''}</span></div>
      ${plan.text
        ? html`<article class="pr-md pr-gt-plan" data-gt-plan="${view.id}" data-morph="skip"></article>`
        : html`<p class="pr-gt-empty">${plan.loading ? '…' : t('grp.noPlan')}</p>`}
    </div>`;
}

/** After the inspector renders: the plan's Markdown. */
export function fillGroupTab(root, view) {
  const el = root.querySelector('[data-gt-plan]');
  if (!el || !view) return;
  const src = planCache.get(view.id)?.text || '';
  if (el._src !== src) {
    renderMarkdown(el, src);
    el._src = src;
  }
}

/** Members to offer after "@" in a group conversation's composer (not the lead). */
export function mentionables() {
  const v = activeView();
  const g = v?.group?.group;
  if (!g) return [];
  return g.members
    .filter((m) => m.id !== g.lead)
    .map((m) => ({ id: m.name, desc: `${m.kind === 'image' ? t('grp.kind.image') : t(`grp.perm.${m.permission}`)} · ${modelLabel(m.provider, m.model)}` }));
}

export function isGroupThread(id) {
  return !!state.views.get(id)?.group;
}
