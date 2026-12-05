// Conversation stream: user bubbles, streaming markdown, collapsible reasoning
// (with thought translation), tool cards, notices, checkpoint markers, plan dock.
// DOM structure and class names derived from Obsidian Prism workbench/app.js
// (https://github.com/RMvdesi/obsidian-prism, Copyright (C) 2026 RMvdesi, GPL-3.0);
// modified for the Prism desktop app, 2026-11-28 to 2026-12-05.

import { state, activeView, emit, on, addUserBlock } from './state.js';
import { transport } from './transport.js';
import { html, raw, setHtml, toNode, morph, morphElement, $, fmtDuration, fmtTime, modelBrand } from './util.js';
import { icon, modelGlyph, modelLogo } from './icons.js';
import { t, getLang, onLang } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { toolCardHtml, toolVerb, argsSummary } from './tools.js';
import { restoreCheckpoint } from './inspector.js';
import { modelLabel } from './picker.js';
import { parseFences } from './editor.js';

let scrollEl;
let streamEl;
let planDock;
let rendered = { viewId: null, els: new Map(), segs: new Map() };
let rafPending = false;
let stickToBottom = true;
let lastMdRender = new Map();

export function initChat(els) {
  scrollEl = els.scroll;
  streamEl = els.stream;
  planDock = els.planDock;

  scrollEl.addEventListener('scroll', () => {
    const gap = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    stickToBottom = gap < 80;
  }, { passive: true });

  streamEl.addEventListener('click', onStreamClick);
  initScrollPin();
  streamEl.addEventListener('keydown', (e) => {
    const ta = e.target.closest?.('.pr-edit-input');
    if (!ta) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      ta.closest('[data-block]')?.querySelector('[data-action="edit-cancel"]')?.click();
    } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      ta.closest('[data-block]')?.querySelector('[data-action="edit-save"]')?.click();
    }
  });
  streamEl.addEventListener('input', (e) => {
    const ta = e.target.closest?.('.pr-edit-input');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(320, ta.scrollHeight)}px`;
  });
  // Leaving the finished dock lets it sink back into the composer.
  planDock.addEventListener('pointerleave', () => planDock.dataset.state === 'done' && setTimeout(renderPlanDock, 600));
  planDock.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="toggle-plan"]')) {
      planDock.dataset.open = planDock.dataset.open === 'true' ? 'false' : 'true';
      planDock.querySelector('.pr-pd-head')?.setAttribute('aria-expanded', planDock.dataset.open);
    }
  });

  on('blocks', (id) => id === state.activeId && schedule());
  on('active', () => {
    rendered = { viewId: null, els: new Map(), segs: new Map() };
    stickToBottom = true;
    setJump(false);
    schedule();
    renderPlanDock();
  });
  on('plan', (id) => id === state.activeId && renderPlanDock());
  on('models', () => schedule());
  on('session', (id) => id === state.activeId && schedule());
  on('view', () => {
    rendered = { viewId: null, els: new Map(), segs: new Map() };
    schedule();
  });
  on('cwd', () => {
    if (!state.activeId) {
      rendered = { viewId: null, els: new Map(), segs: new Map() };
      schedule();
    }
  });
  on('running', (id) => {
    if (id !== state.activeId) return;
    schedule();
    renderPlanDock();
  });
  onLang(() => {
    rendered = { viewId: null, els: new Map(), segs: new Map() };
    schedule();
    renderPlanDock();
  });
  schedule();
  setInterval(() => {
    const v = activeView();
    if (v && v.running) updateRunStatus(v);
  }, 500);
}

export function schedule() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    render();
  });
}

function onStreamClick(e) {
  const v = activeView();
  const target = e.target;
  const act = target.closest('[data-action]');
  if (act?.dataset.action === 'pick-folder') return emit('pick-folder');
  if (act?.dataset.action === 'toggle-trace' && v) {
    const g = act.closest('[data-group]');
    const first = g && v.blocks.find((x) => `g${x.id}` === g.dataset.group);
    if (first) {
      first.traceOpen = g.dataset.open !== 'true';
      schedule();
    }
    return;
  }
  if (act?.dataset.action === 'suggest') return emit('suggest', act.textContent.trim());
  if (!act || !v) return;
  const blockEl = act.closest('[data-block]');
  const b = blockEl ? v.blocks.find((x) => x.id === +blockEl.dataset.block) : null;
  switch (act.dataset.action) {
    case 'toggle-thinking':
    case 'toggle-tool':
      if (b) {
        if (b.kind === 'reasoning') b.userToggled = true;
        b.open = !b.open;
        b.rev++;
        schedule();
      }
      break;
    case 'copy-code': {
      const pre = act.closest('.pr-code, .ag-v2-code-card')?.querySelector('pre');
      copyText(pre?.innerText || '', act);
      break;
    }
    case 'copy-text':
      if (b) copyText(b.text, act);
      break;
    case 'copy-turn': {
      const ids = (act.dataset.blocks || '').split(',').map(Number);
      const text = v.blocks.filter((x) => ids.includes(x.id)).map((x) => x.text.trim()).filter(Boolean).join('\n\n');
      copyText(text, act);
      break;
    }
    case 'edit-user':
      if (b && !v.running) {
        for (const x of v.blocks) if (x.editing && x !== b) { x.editing = false; x.rev++; }
        b.editing = true;
        b.rev++;
        schedule();
        requestAnimationFrame(() => {
          const ta = streamEl.querySelector(`[data-block="${b.id}"] .pr-edit-input`);
          if (!ta) return;
          ta.style.height = `${Math.min(320, ta.scrollHeight)}px`;
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        });
      }
      break;
    case 'edit-cancel':
      if (b) {
        b.editing = false;
        b.rev++;
        schedule();
      }
      break;
    case 'edit-save':
      if (b) {
        const ta = blockEl.querySelector('.pr-edit-input');
        resendEdited(v, b, ta?.value || '');
      }
      break;
    case 'translate':
      if (b) translateBlock(v, b);
      break;
    case 'show-original':
      if (b) {
        b.showTranslation = !b.showTranslation;
        b.rev++;
        schedule();
      }
      break;
    case 'restore-cp':
      if (b) restoreCheckpoint(v, b.checkpoint);
      break;
    default:
  }
}

/** Replace a past user prompt: drop it and everything after, rerun from there. */
async function resendEdited(view, b, value) {
  const text = value.trim();
  if (!text || view.running) return;
  if (text === b.text.trim()) {
    b.editing = false;
    b.rev++;
    schedule();
    return;
  }
  const users = view.blocks.filter((x) => x.kind === 'user');
  const fromEnd = users.length - 1 - users.indexOf(b);
  const idx = view.blocks.indexOf(b);
  const original = b.text;
  try {
    await transport.call('submit', { thread_id: view.id, op: { type: 'edit_user_message', from_end: fromEnd, original, text } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
    return;
  }
  view.blocks.splice(idx);
  addUserBlock(view, text);
  stickToBottom = true;
  emit('blocks', view.id);
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  btn.dataset.copied = 'true';
  const label = btn.querySelector('.ag-v2-copy-label');
  if (label) label.textContent = t('common.copied');
  if (btn.dataset.tip) btn.dataset.tip = t('msg.copied');
  emit('mascot', { event: 'code-copied' });
  setTimeout(() => {
    btn.dataset.copied = 'false';
    if (label) label.textContent = t('common.copy');
    if (btn.dataset.tip) btn.dataset.tip = t('msg.copy');
  }, 1400);
}

async function translateBlock(view, b) {
  if (b.translation) {
    b.showTranslation = !b.showTranslation;
    b.rev++;
    schedule();
    return;
  }
  b.translating = true;
  b.rev++;
  schedule();
  try {
    const lang = state.config?.translator?.target_language || getLang();
    b.translation = await transport.call('translate', { text: b.text, target_language: lang });
    b.showTranslation = true;
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  } finally {
    b.translating = false;
    b.rev++;
    schedule();
  }
}

// ── Smooth streaming ────────────────────────────────────────────────────────
// Network chunks arrive in bursts; revealing them as-is looks jittery. Each
// text block keeps a `shown` length that a rAF loop advances: at least 200
// chars/s, and any backlog drains within ~250ms (assistant-ui's useSmooth).
let drainRaf = 0;
let drainLast = 0;

function shownText(b) {
  if (b.shown == null) b.shown = b.done ? b.text.length : 0;
  return b.shown >= b.text.length ? b.text : b.text.slice(0, b.shown);
}

function isSettled(b) {
  return b.done && (b.shown == null || b.shown >= b.text.length);
}

function drainTick(now) {
  drainRaf = 0;
  const v = activeView();
  if (!v) return;
  const dt = Math.min(64, drainLast ? now - drainLast : 16);
  drainLast = now;
  let pending = false;
  for (const b of v.blocks) {
    if (b.kind !== 'text' || b.shown == null || b.shown >= b.text.length) continue;
    const remaining = b.text.length - b.shown;
    let step = Math.max(1, Math.round(Math.max(dt / 5, (remaining * dt) / 250)));
    let next = Math.min(b.text.length, b.shown + step);
    const code = b.text.charCodeAt(next - 1);
    if (code >= 0xd800 && code <= 0xdbff) next++; // don't split a surrogate pair
    b.shown = next;
    b.rev++;
    if (b.shown < b.text.length) pending = true;
  }
  schedule();
  if (pending) drainRaf = requestAnimationFrame(drainTick);
  else drainLast = 0;
}

function kickDrain() {
  if (!drainRaf) drainRaf = requestAnimationFrame(drainTick);
}

// ── Block templates ─────────────────────────────────────────────────────────

function reasoningSeconds(b) {
  if (!b.startedAt) return null;
  const end = b.endedAt || Date.now();
  return Math.max(1, Math.round((end - b.startedAt) / 1000));
}

// Thinking trace (beautifului "Thinking" pattern): a quiet header — glyph,
// shimmering "Thinking" that settles into "Thought for N s", a chevron that
// turns — over a trace whose rail grows with the content and whose paragraphs
// fade up as they arrive. Opens while streaming, folds itself ~1s after it
// settles unless the user has toggled it.
function thinkParas(text) {
  return String(text || '')
    .split(/\n\s*\n/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function reasoningHtml(b, view) {
  const streaming = !b.done;
  const secs = reasoningSeconds(b);
  const label = streaming ? t('think.streaming') : secs ? t('think.done', { s: t('think.secs', { n: secs }) }) : t('think.doneShort');
  const brand = modelBrand(view.session?.provider, view.session?.model);
  const showTr = b.translation && b.showTranslation;
  const paras = thinkParas(showTr ? b.translation : b.text);
  // One-line gist for the compact row form (inside a tool trace).
  const gist = (streaming ? paras[paras.length - 1] : paras[0]) || '';
  const preview = gist.replace(/\s+/g, ' ').slice(0, 140);
  const seen = b.seenRows || 0;
  b.seenRows = Math.max(seen, paras.length);
  return html`
    <div class="pr-think" data-block="${b.id}" data-open="${!!b.open}" data-status="${streaming ? 'streaming' : 'done'}">
      <button type="button" class="pr-think-head" data-action="toggle-thinking" aria-expanded="${!!b.open}">
        <span class="pr-think-slot">
          <span class="pr-think-glyph" data-brand="${brand}">${modelGlyph(brand, 14)}</span>
          ${icon('chevron-down', 12, 'pr-think-slot-chev')}
        </span>
        <span class="pr-think-label" role="status" data-key="${streaming ? 'live' : 'done'}">${label}</span>
        ${preview ? html`<span class="pr-think-chip">${preview}</span>` : ''}
        ${icon('chevron-down', 13, 'pr-think-chev')}
      </button>
      <div class="pr-think-body" ${b.open ? '' : raw('inert')}>
        <div class="pr-think-clip">
          <div class="pr-think-trace">
            <span class="pr-think-rail" aria-hidden="true" data-keep-style></span>
            <div class="pr-think-rows">
              ${paras.map((p, i) => html`<p class="pr-think-row" style="--i:${i < seen ? 0 : Math.min(i - seen, 4)}">${p}</p>`)}
            </div>
            ${b.done && paras.length
              ? html`<div class="pr-think-actions">
                  <button type="button" class="pr-mini-btn" data-action="${b.translation ? 'show-original' : 'translate'}" ${b.translating ? raw('disabled') : ''}>
                    ${icon('languages', 12)}<span>${b.translating ? t('think.translating') : showTr ? t('think.original') : b.translation ? t('think.translated') : t('think.translate')}</span>
                  </button>
                  ${showTr ? html`<span class="pr-pill">${t('think.translated')}</span>` : ''}
                </div>`
              : ''}
          </div>
        </div>
      </div>
    </div>`;
}

/** The rail follows the trace's height (animated in CSS). */
function syncRail(el) {
  const rail = el?.querySelector?.('.pr-think-rail');
  const trace = el?.querySelector?.('.pr-think-trace');
  if (!rail || !trace) return;
  rail.style.height = `${Math.max(0, trace.offsetHeight - 2)}px`;
}

/** Fold a settled trace ~1s after it finishes, unless the user took over. */
function scheduleFold(b) {
  if (b.kind !== 'reasoning' || !b.done || !b.open || b.userToggled || b.foldTimer || b.folded) return;
  b.foldTimer = setTimeout(() => {
    b.foldTimer = null;
    b.folded = true;
    if (b.userToggled) return;
    b.open = false;
    b.rev++;
    schedule();
  }, 1000);
}

// User text with fenced code blocks rendered as compact code cards (the
// composer serialises code blocks / long pastes as ``` fences).
function userBody(text) {
  if (!text.includes('```')) return html`<div class="pr-user-text">${text}</div>`;
  return html`${parseFences(text).map((p) => {
    if (p.kind === 'text') return p.text.trim() ? html`<div class="pr-user-text">${p.text.replace(/^\n+|\n+$/g, '')}</div>` : '';
    const lines = p.text.split('\n').length;
    const body = html`<pre class="pr-user-code"><code>${p.text}</code></pre>`;
    const label = p.lang === 'text' ? t('ed.pasted') : p.lang || 'code';
    return lines > 14
      ? html`<details class="pr-user-codeblk"><summary><span class="pr-mono">${label}</span><span>${t('ed.pastedMeta', { l: lines, c: p.text.length })}</span></summary>${body}</details>`
      : html`<div class="pr-user-codeblk is-open"><div class="pr-user-codehead pr-mono">${label}</div>${body}</div>`;
  })}`;
}

function userHtml(b) {
  if (b.editing) {
    return html`
      <div class="ag-v2-turn-user pr-user-editing" data-block="${b.id}">
        <div class="pr-edit-card">
          <textarea class="pr-edit-input" rows="1" spellcheck="false">${b.text}</textarea>
          <div class="pr-edit-foot">
            <span class="pr-edit-hint">${icon('info', 12)}<span>${t('msg.editHint')}</span></span>
            <span class="pr-edit-btns">
              <button type="button" class="pr-btn-ghost" data-action="edit-cancel">${t('msg.cancel')}</button>
              <button type="button" class="pr-btn-solid" data-action="edit-save">${t('msg.resend')}</button>
            </span>
          </div>
        </div>
      </div>`;
  }
  return html`
    <div class="ag-v2-turn-user" data-block="${b.id}">
      <div data-testid="user-message-bubble">${userBody(b.text)}</div>
      <div class="pr-msg-actions is-user">
        <button type="button" class="pr-msg-act" data-action="copy-text" data-tip="${t('msg.copy')}" aria-label="${t('msg.copy')}">${icon('copy', 14)}${icon('check', 14, 'pr-ok')}</button>
        <button type="button" class="pr-msg-act pr-edit-btn" data-action="edit-user" data-tip="${t('msg.edit')}" aria-label="${t('msg.edit')}">${icon('pencil', 14)}</button>
      </div>
    </div>`;
}

function noticeHtml(b) {
  const text = b.key ? t(b.key, b.vars) : b.text;
  const ico = b.level === 'error' ? 'x-circle' : b.level === 'warning' ? 'alert-triangle' : b.level === 'success' ? 'check-circle' : 'info';
  return html`<div class="pr-notice" data-level="${b.level}" data-block="${b.id}">${icon(ico, 13)}<span>${text}</span></div>`;
}

function checkpointHtml(b) {
  const cp = b.checkpoint;
  return html`
    <div class="pr-cp-chip" data-block="${b.id}">
      <span class="pr-cp-dot"></span>
      ${icon('git-branch', 12)}
      <span class="pr-cp-label">${t('notice.checkpoint')} · ${cp.label}</span>
      <span class="pr-cp-time">${fmtTime(cp.created_at, getLang())}</span>
      <button type="button" class="pr-mini-btn" data-action="restore-cp">${icon('undo', 12)}<span>${t('notice.restore')}</span></button>
    </div>`;
}

function blockNode(b, view) {
  switch (b.kind) {
    case 'user':
      return toNode(userHtml(b));
    case 'reasoning': {
      const node = toNode(reasoningHtml(b, view));
      requestAnimationFrame(() => syncRail(node));
      scheduleFold(b);
      return node;
    }
    case 'text': {
      const el = document.createElement('article');
      el.dataset.testid = 'planner-response-text';
      el.className = 'pr-md';
      el.dataset.block = b.id;
      renderMarkdown(el, shownText(b), { streaming: !isSettled(b) });
      if (b.shown < b.text.length) kickDrain();
      return el;
    }
    case 'tool':
      return toNode(toolCardHtml(b));
    case 'checkpoint':
      return toNode(checkpointHtml(b));
    default:
      return toNode(noticeHtml(b));
  }
}

function updateNode(el, b, view) {
  if (b.kind === 'text') {
    const now = performance.now();
    const last = lastMdRender.get(b.id) || 0;
    // Throttle markdown re-parse for long streaming texts.
    if (!isSettled(b) && b.text.length > 4000 && now - last < 120) {
      schedule();
      return el;
    }
    lastMdRender.set(b.id, now);
    const prevShown = b.shown;
    renderMarkdown(el, shownText(b), { streaming: !isSettled(b) });
    if (prevShown == null || b.shown < b.text.length) kickDrain();
    return el;
  }
  if (b.kind === 'reasoning') {
    // Patch in place so rows already shown don't re-animate and the rail can grow.
    morphElement(el, toNode(reasoningHtml(b, view)));
    requestAnimationFrame(() => syncRail(el));
    scheduleFold(b);
    return el;
  }
  const next = blockNode(b, view);
  el.replaceWith(next);
  return next;
}

// ── Home ────────────────────────────────────────────────────────────────────

function greeting() {
  const h = new Date().getHours();
  if (h < 5) return t('greet.night');
  if (h < 12) return t('greet.morning');
  if (h < 18) return t('greet.afternoon');
  if (h < 23) return t('greet.evening');
  return t('greet.night');
}

function homeHtml() {
  const sugg = ['home.suggest1', 'home.suggest2', 'home.suggest3', 'home.suggest4'];
  return html`
    <div class="pr-home" data-testid="home-view">
      <div class="pr-home-badge"><span class="pr-home-dots"><i></i><i></i><i></i><i></i></span>WORKSPACE READY</div>
      <h1 class="pr-home-greet" data-testid="home-greeting">${greeting()}</h1>
      <p class="pr-home-sub">${t('home.sub')}</p>
      <div class="pr-home-suggest">
        ${sugg.map((k) => html`<button type="button" class="pr-suggest" data-action="suggest">${icon('sparkle', 13)}<span>${t(k)}</span></button>`)}
      </div>
    </div>`;
}

// ── Render ──────────────────────────────────────────────────────────────────

function runStatusHtml(view) {
  const last = view.blocks[view.blocks.length - 1];
  let label = t('think.streaming');
  if (last?.kind === 'tool' && last.status === 'running') label = `${t('tool.running')} · ${last.name}`;
  else if (last?.kind === 'tool' && last.status === 'awaiting') label = t('tool.awaiting');
  else if (last?.kind === 'text' && !last.done) label = '…';
  const secs = Math.round((Date.now() - view.turnStartedAt) / 1000);
  return html`<span class="ag-v2-live-dot" data-tone="live"></span><span class="pr-run-label">${label}</span><span class="pr-run-time">${fmtDuration(secs * 1000)}</span>`;
}

function updateRunStatus(view) {
  const el = $('.pr-run-status', streamEl);
  if (el) setHtml(el, runStatusHtml(view));
}

// Blocks are laid out as segments: a user bubble, an assistant header, a plain
// block (text / notice), or an activity group that gathers consecutive
// reasoning / tool / checkpoint blocks into one card with a timeline rail.
const ACTIVITY = new Set(['reasoning', 'tool', 'checkpoint']);

function segmentsOf(view) {
  const segs = [];
  let needHead = true;
  let turnTexts = [];
  const closeTurn = (done) => {
    if (done && turnTexts.length) {
      const last = turnTexts[turnTexts.length - 1];
      segs.push({ key: `f${last.id}`, foot: true, blocks: turnTexts });
    }
    turnTexts = [];
  };
  for (const b of view.blocks) {
    if (b.kind === 'user') {
      closeTurn(true);
      segs.push({ key: `b${b.id}`, block: b });
      needHead = true;
      continue;
    }
    if (b.kind === 'text' && b.text?.trim()) turnTexts.push(b);
    if (needHead) {
      segs.push({ key: `h${b.id}`, head: true });
      needHead = false;
    }
    const last = segs[segs.length - 1];
    if (ACTIVITY.has(b.kind)) {
      if (last && last.group) last.blocks.push(b);
      else segs.push({ key: `g${b.id}`, group: true, blocks: [b] });
    } else {
      segs.push({ key: `b${b.id}`, block: b });
    }
  }
  closeTurn(!view.running);
  return segs;
}

function footHtml(seg) {
  return html`<div class="pr-msg-actions is-ai">
    <button type="button" class="pr-msg-act" data-action="copy-turn" data-blocks="${seg.blocks.map((b) => b.id).join(',')}" data-tip="${t('msg.copy')}" aria-label="${t('msg.copy')}">${icon('copy', 14)}${icon('check', 14, 'pr-ok')}</button>
  </div>`;
}

function headHtml(view) {
  const s = view.session || {};
  const brand = modelBrand(s.provider, s.model);
  const name = modelLabel(s.provider, s.model);
  return html`<div class="pr-turn-head">
    <span class="pr-turn-glyph" data-brand="${brand}">${modelGlyph(brand, 15)}</span>
    <span class="pr-turn-name">Prism</span>
    ${s.model ? html`<span class="pr-turn-model" title="${s.provider ? `${s.provider} / ${s.model}` : s.model}">${modelLogo(s.provider, s.model, 12)}${name}</span>` : ''}
  </div>`;
}

// An activity run (consecutive thinking / tool / checkpoint blocks) is a
// trace of flat rows (beautifului ToolChips) under one quiet, collapsible
// header line — no card. While the agent works the header names what it is
// doing right now (shimmering); once settled it fades to a short summary and
// folds itself after a beat, unless the user has toggled it. A run that is
// only thinking ("lite") shows the Thinking trace instead.
function groupShell(seg) {
  const el = document.createElement('section');
  el.className = 'pr-trace';
  el.dataset.group = seg.key;
  setHtml(
    el,
    html`<button type="button" class="pr-trace-head" data-action="toggle-trace"></button><div class="pr-trace-body"><div class="pr-trace-clip"><div class="pr-act-list"></div></div></div>`,
  );
  return el;
}

function groupState(seg, view, isLast) {
  const tools = seg.blocks.filter((b) => b.kind === 'tool');
  const first = seg.blocks[0];
  const live = isLast && view.running;
  const awaiting = tools.some((b) => b.status === 'awaiting');
  if (live) first.traceLive = true;
  let open;
  if (awaiting) open = true;
  else if (first.traceOpen != null) open = first.traceOpen;
  else open = live || (first.traceLive && !first.traceFolded);
  if (!live && first.traceLive && !first.traceFolded && !first.traceTimer) {
    first.traceTimer = setTimeout(() => {
      first.traceTimer = null;
      first.traceFolded = true;
      schedule();
    }, 1200);
  }
  return { tools, live, open, lite: tools.length === 0 };
}

function traceHeadHtml(seg, st) {
  const failed = st.tools.filter((b) => b.status === 'error').length;
  let title;
  if (st.live) {
    const last = seg.blocks[seg.blocks.length - 1];
    if (last.kind === 'tool') {
      const what = argsSummary(last.name, last.args).replace(/^\$ /, '');
      title = `${toolVerb(last.name)} ${what.length > 64 ? `${what.slice(0, 64)}…` : what}`.trim();
    } else if (last.kind === 'reasoning' && !last.done) title = t('think.streaming');
    else title = t('trace.working');
  } else {
    const thinks = seg.blocks.filter((b) => b.kind === 'reasoning').length;
    title = t('trace.tools', { n: st.tools.length }) + (thinks ? ` · ${t('trace.thoughts', { n: thinks })}` : '');
  }
  return html`
    ${icon('chevron-down', 12, 'pr-trace-chev')}
    <span class="pr-trace-title" data-key="${st.live ? 'live' : 'done'}" data-live="${st.live}">${title}</span>
    ${failed ? html`<span class="pr-trace-bad">· ${t('trace.failed', { n: failed })}</span>` : ''}`;
}

/** Enter animation for nodes created after the view's first paint. */
function enter(node, isUser) {
  if (!rendered.ready || !node?.classList) return node;
  node.classList.add(isUser ? 'pr-enter-user' : 'pr-enter-ai');
  node.addEventListener('animationend', () => node.classList.remove('pr-enter-user', 'pr-enter-ai'), { once: true });
  return node;
}

function ensureBlock(els, b, view) {
  let entry = els.get(b.id);
  if (!entry) {
    entry = { el: enter(blockNode(b, view), b.kind === 'user'), rev: b.rev };
    els.set(b.id, entry);
  } else if (entry.rev !== b.rev) {
    entry.el = updateNode(entry.el, b, view);
    entry.rev = b.rev;
  }
  return entry.el;
}

function placeAfter(parent, prev, node) {
  const want = prev ? prev.nextSibling : parent.firstChild;
  if (want !== node) {
    if (prev) prev.after(node);
    else parent.prepend(node);
  }
}

function render() {
  const view = activeView();
  const isHome = !view;
  streamEl.dataset.home = String(isHome);
  if (isHome) {
    if (rendered.viewId !== '__home') {
      setHtml(streamEl, homeHtml());
      rendered = { viewId: '__home', els: new Map(), segs: new Map() };
    }
    return;
  }
  if (rendered.viewId !== view.id || !rendered.segs) {
    streamEl.replaceChildren();
    rendered = { viewId: view.id, els: new Map(), segs: new Map(), ready: false };
    streamEl.classList.remove('pr-stream-swap');
    void streamEl.offsetWidth;
    streamEl.classList.add('pr-stream-swap');
  }
  const { els, segs } = rendered;
  const segments = segmentsOf(view);
  const seenBlocks = new Set();
  const seenSegs = new Set();
  let prev = null;
  segments.forEach((seg, i) => {
    seenSegs.add(seg.key);
    let node;
    if (seg.block) {
      seenBlocks.add(seg.block.id);
      node = ensureBlock(els, seg.block, view);
    } else if (seg.head) {
      const s = view.session || {};
      const k = `${s.provider}|${s.model}|${modelLabel(s.provider, s.model)}`;
      node = segs.get(seg.key);
      if (!node || node.dataset.k !== k) {
        const next = toNode(headHtml(view));
        next.dataset.k = k;
        if (node) node.replaceWith(next);
        else enter(next);
        node = next;
        segs.set(seg.key, node);
      }
    } else if (seg.foot) {
      const k = seg.blocks.map((b) => b.id).join(',');
      node = segs.get(seg.key);
      if (!node || node.dataset.k !== k) {
        const next = toNode(footHtml(seg));
        next.dataset.k = k;
        if (node) node.replaceWith(next);
        else enter(next);
        node = next;
        segs.set(seg.key, node);
      }
    } else {
      node = segs.get(seg.key);
      if (!node) {
        node = enter(groupShell(seg));
        segs.set(seg.key, node);
      }
      const st = groupState(seg, view, i === segments.length - 1);
      node.dataset.live = String(st.live);
      node.dataset.lite = String(st.lite);
      node.dataset.open = String(st.open || st.lite);
      const head = node.firstChild;
      const headTpl = traceHeadHtml(seg, st);
      if (!st.lite) {
        head.setAttribute('aria-expanded', String(st.open));
        morph(head, headTpl);
      }
      const list = node.querySelector('.pr-act-list');
      node.querySelector('.pr-trace-body').toggleAttribute('inert', !st.open && !st.lite);
      let p = null;
      for (const b of seg.blocks) {
        seenBlocks.add(b.id);
        const child = ensureBlock(els, b, view);
        placeAfter(list, p, child);
        p = child;
      }
    }
    placeAfter(streamEl, prev, node);
    prev = node;
  });
  for (const [id, entry] of els) {
    if (!seenBlocks.has(id)) {
      entry.el.remove();
      els.delete(id);
    }
  }
  for (const [key, node] of segs) {
    if (!seenSegs.has(key)) {
      node.remove();
      segs.delete(key);
    }
  }
  // Running status line.
  let status = $('.pr-run-status', streamEl);
  const lastBlock = view.blocks[view.blocks.length - 1];
  // A streaming thinking trace already says "Thinking"; don't repeat it below.
  const thinkingNow = lastBlock?.kind === 'reasoning' && !lastBlock.done;
  if (view.running && !thinkingNow) {
    if (!status) {
      status = document.createElement('div');
      status.className = 'pr-run-status';
    }
    streamEl.appendChild(status);
    setHtml(status, runStatusHtml(view));
  } else if (status) {
    status.remove();
  }
  if (stickToBottom) scrollEl.scrollTop = scrollEl.scrollHeight;
  else if (view.running) setJump(true, true);
  rendered.ready = true;
}

// ── Scroll pinning + jump-to-bottom pill ────────────────────────────────────
let jumpEl = null;
function setJump(show, fresh = false) {
  if (!jumpEl) return;
  jumpEl.dataset.show = String(show);
  if (!show) jumpEl.dataset.fresh = 'false';
  else if (fresh) jumpEl.dataset.fresh = 'true';
}

function initScrollPin() {
  const wrap = document.getElementById('composer-wrap');
  if (wrap) {
    jumpEl = document.createElement('button');
    jumpEl.type = 'button';
    jumpEl.className = 'pr-jump';
    jumpEl.dataset.show = 'false';
    setHtml(jumpEl, html`${icon('chevron-down', 13)}<span>${t('chat.jump')}</span>`);
    jumpEl.addEventListener('click', () => {
      stickToBottom = true;
      setJump(false);
      scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'smooth' });
    });
    wrap.appendChild(jumpEl);
    onLang(() => setHtml(jumpEl, html`${icon('chevron-down', 13)}<span>${t('chat.jump')}</span>`));
  }
  // Keep the bottom pinned when content grows for reasons other than a render
  // (images, expanding cards, fonts) — but only while the user is at the bottom.
  new ResizeObserver(() => {
    if (stickToBottom && activeView()) scrollEl.scrollTop = scrollEl.scrollHeight;
  }).observe(streamEl);
  scrollEl.addEventListener('scroll', () => {
    const gap = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    if (gap < 80) setJump(false);
    else if (gap > 180 && activeView()) setJump(true);
  }, { passive: true });
}

export function scrollToBottom() {
  stickToBottom = true;
  scrollEl.scrollTop = scrollEl.scrollHeight;
}

// ── Plan dock (above composer) ──────────────────────────────────────────────

function planIcon(s) {
  if (s === 'completed') return icon('check-circle', 13);
  if (s === 'in_progress') return raw('<span class="pr-plan-live"></span>');
  return icon('circle', 13);
}

export function planListHtml(items) {
  return html`<ol class="pr-plan-list">${items.map(
    (it) => html`<li class="pr-plan-item" data-status="${it.status}"><span class="pr-plan-ico">${planIcon(it.status)}</span><span class="pr-plan-step">${it.step}</span></li>`,
  )}</ol>`;
}

// The dock is a sheet tucked behind the composer's top edge: when the agent
// starts a plan it rises out of the input box (Claude Desktop style), the
// header follows the live step, and once every step is done it shows a short
// "all done" beat and sinks back in. Older plans live in the inspector.
const DONE_LINGER = 3200;
const planSeen = new Map(); // viewId -> { sig, done, doneAt }
let planTimer = 0;

function planVisible(view, items) {
  const sig = items.map((i) => i.step).join('\n');
  const allDone = items.every((i) => i.status === 'completed');
  let rec = planSeen.get(view.id);
  if (!rec || rec.sig !== sig) {
    // A plan that is already finished when we first see it (reloaded thread,
    // switching chats) stays tucked away; one finishing live gets its beat.
    rec = { sig, done: allDone, doneAt: allDone && !view.running ? -Infinity : allDone ? Date.now() : 0 };
    planSeen.set(view.id, rec);
  } else if (allDone && !rec.done) {
    rec.done = true;
    rec.doneAt = Date.now();
  } else if (!allDone) {
    rec.done = false;
    rec.doneAt = 0;
  }
  if (!allDone) return true;
  const left = DONE_LINGER - (Date.now() - rec.doneAt);
  if (left > 0) {
    clearTimeout(planTimer);
    planTimer = setTimeout(renderPlanDock, left + 20);
    return true;
  }
  return planDock.matches(':hover');
}

function showDock(on) {
  const shown = !planDock.hidden && planDock.dataset.leaving !== 'true';
  if (on && !shown) {
    planDock.hidden = false;
    delete planDock.dataset.leaving;
    planDock.dataset.anim = 'rise';
    planDock.addEventListener('animationend', () => delete planDock.dataset.anim, { once: true });
  } else if (!on && shown) {
    planDock.dataset.leaving = 'true';
    const done = () => {
      if (planDock.dataset.leaving === 'true') {
        planDock.hidden = true;
        delete planDock.dataset.leaving;
      }
    };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) done();
    else setTimeout(done, 300);
  }
}

function renderPlanDock() {
  const view = activeView();
  const items = view?.plan || [];
  if (!items.length || state.view !== 'chat') {
    planDock.hidden = true;
    delete planDock.dataset.leaving;
    return;
  }
  const visible = planVisible(view, items);
  if (!visible) return showDock(false);
  const done = items.filter((i) => i.status === 'completed').length;
  const allDone = done === items.length;
  // Auto-open while working, auto-collapse once when the turn finishes; user toggles win otherwise.
  const phase = view.running && !allDone ? 'live' : allDone ? 'done' : 'paused';
  if (planDock.dataset.phase !== `${view.id}:${phase}`) {
    planDock.dataset.phase = `${view.id}:${phase}`;
    planDock.dataset.open = String(phase === 'live' && items.length <= 6);
  }
  planDock.dataset.state = phase;
  const current = items.find((i) => i.status === 'in_progress') || (!allDone && items.find((i) => i.status !== 'completed'));
  const lead = allDone
    ? html`<span class="pr-pd-ico is-done">${icon('check', 12)}</span><span class="pr-pd-text">${t('plan.allDone', { n: items.length })}</span>`
    : html`<span class="pr-pd-ico">${view.running ? html`<span class="pr-pd-ring"></span>` : icon('history', 12)}</span>
        <span class="pr-pd-text ${view.running ? 'is-live' : ''}" data-key="cur-${current?.step || ''}">${current?.step || t('plan.title')}</span>`;
  morph(
    planDock,
    html`<div class="pr-pd-sheet">
      <button type="button" class="pr-pd-head" data-action="toggle-plan" aria-expanded="${planDock.dataset.open === 'true'}">
        ${lead}
        <span class="pr-pd-pips" aria-hidden="true">${items.map((it, i) => html`<i data-key="pip${i}" data-status="${it.status}"></i>`)}</span>
        <span class="pr-pd-count pr-mono">${done}/${items.length}</span>
        ${icon('chevron-up', 12, 'pr-plan-chev')}
      </button>
      <div class="pr-plan-body"><div>
        <ol class="pr-plan-list pr-pd-list">${items.map(
          (it, i) => html`<li class="pr-plan-item" data-key="step${i}-${it.step}" data-status="${it.status}"><span class="pr-plan-ico">${planIcon(it.status)}</span><span class="pr-plan-step">${it.step}</span></li>`,
        )}</ol>
      </div></div>
    </div>`,
  );
  showDock(true);
}

export { renderPlanDock };
