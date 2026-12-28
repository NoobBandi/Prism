// Conversation stream: user bubbles, streaming markdown, collapsible reasoning
// (with thought translation), tool cards, notices, checkpoint markers, plan dock.
// DOM structure and class names derived from Obsidian Prism workbench/app.js
// (https://github.com/RMvdesi/obsidian-prism, Copyright (C) 2026 RMvdesi, GPL-3.0);
// modified for the Prism desktop app, 2026-11-28 to 2026-12-26.

import { splitQuote, initQuoteBar } from './quote.js';
import { quoteInComposer } from './composer.js';
import { state, activeView, emit, on, addUserBlock, guardEdit, findBlock, attachJobs, exitOnly } from './state.js';
import { transport } from './transport.js';
import { html, raw, setHtml, toNode, morph, morphElement, $, fmtDuration, fmtTime, modelBrand, reveal, stopReveal, deepActive } from './util.js';
import { icon, modelGlyph, modelLogo } from './icons.js';
import { t, getLang, onLang } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { exportMessage } from './export.js';
import { featureOn } from './features.js';
import { convTitle } from './save.js';
import { noteText } from './docs/names.js';
import { tagBox } from './docs/chips.js';
import { openNote, undoNote, saveNote } from './docs/chat.js';
import { toolCardHtml, toolProps, toolVerb, argsSummary, webSources } from './tools.js';
import { drawPart, updatePart, hasPart, closestOf, partsGen } from './parts.js';
import { planHistory, planRows, planLabels } from './plans.js';
import { aggregate, changesCardHtml, statHtml, totals, restoredBackups, noteKey } from './changes.js';
import { restoreRemote, labelOf as hostLabel } from './hosts.js';
import { restoreCheckpoint } from './inspector.js';
import { modelLabel } from './picker.js';
import { parseFences } from './editor.js';
import { parseMessage, withPrompt, fileChipHtml, imageChipHtml, openLightbox, attachmentData } from './attachments.js';
import { homeSlotHtml, firstRunModel, firstRunActs } from './providers/onboard.js';
import { describe } from './theme-hooks.js';
import { isFocused } from './power.js';
import { isSpawn, agentsHtml, agentsKey, fillReports, runningLabel } from './agents.js';
import { faceHtml } from './faces.js';
import { isAssign, handoffHtml, handoffKey, fillHandoff, questionsHtml, questionsKey, bindQuestions, handoffRunning } from './groups.js';
import { openJob, stopJob } from './background.js';
import { isActive, openPending, awaySummary, dismissAway, answerReq } from './persist.js';
import { openWakes, openQuiet, toggleOpen, restUntil, wakeHtml, restHtml, quietHtml, persistMarkHtml, pendingHtml, awayHtml, verificationFor, verificationHtml } from './persist-rows.js';
import { parseAnswer, answerRows, answeredHtml, askRevision } from './ask-card.js';
import { confirmDialog } from './dialogs.js';
import { canRegen, regenerate, openAdjustMenu, versionInfo, versionsProps, stepVersion, adjustNote } from './regen.js';
import { zhOn, zhReady, loadZh, blockSimplified, zhMarkdown, zhProse } from './zh.js';
import { statsLine, statsTip, replyStatsProps, liveRate } from './reply-stats.js';

let scrollEl;
let streamEl;
let planDock;
let rendered = { viewId: null, els: new Map(), segs: new Map() };
let rafPending = false;
let lastMdRender = new Map();

export function initChat(els) {
  scrollEl = els.scroll;
  streamEl = els.stream;
  planDock = els.planDock;

  streamEl.addEventListener('click', onStreamClick);
  // Questions for you; a Keep-working request card (kind kw) answers the run.
  bindQuestions(streamEl, (card, a) => answerReq(card.dataset.thread, card.dataset.request, a ? { text: a.note, picks: a.picks } : {}));
  // A question that waits as a pending request: answered in the conversation.
  streamEl.addEventListener('submit', (e) => {
    const f = e.target.closest('[data-kw-answer]');
    if (!f) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const text = f.querySelector('input')?.value.trim();
    answerReq(f.dataset.thread, f.dataset.kwAnswer, { text: text || null });
  }, true);
  on('group', (id) => id === state.activeId && schedule());
  // Keep working: the run's rows and cards, and the person coming back.
  on('persist', (id) => id === state.activeId && schedule());
  on('persist-away', () => schedule());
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

  // Background processes: their `shell` rows show the state.
  on('background', () => {
    const v = activeView();
    if (!v) return;
    attachJobs(v);
    schedule();
  });
  // A group's room may hold the active conversation; it paints its own.
  on('blocks', (id) => id === state.activeId && state.view === 'chat' && schedule());
  on('active', () => {
    rendered = { viewId: null, els: new Map(), segs: new Map() };
    catchUp();
    setFollow(true);
    schedule();
    renderPlanDock();
  });
  on('plan', (id) => id === state.activeId && renderPlanDock());
  // From the inspector's plan: show the step's block, opening its run if folded.
  on('reveal-block', (id) => {
    const v = activeView();
    const b = v?.blocks.find((x) => x.id === id);
    if (!b) return;
    const seg = segmentsOf(v).find((s) => s.group && s.blocks.includes(b));
    if (seg && seg.blocks[0].traceOpen !== true) seg.blocks[0].traceOpen = true;
    showBlock(v, id);
    schedule();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = blockElement(id);
      if (!el) return;
      stopFollowing();
      el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
      el.animate([{ outline: '2px solid color-mix(in srgb, var(--primary) 55%, transparent)', outlineOffset: '4px' }, { outline: '2px solid transparent', outlineOffset: '4px' }], { duration: 1400, easing: 'ease-out' });
    }));
  });
  // From the inspector's Background tab: show that subagent (its group unfolded).
  on('jump-agent', (id) => {
    const v = activeView();
    const b = v?.blocks.find((x) => x.id === id);
    if (!b) return;
    const seg = segmentsOf(v).find((s) => s.agents && s.blocks.includes(b));
    if (seg && seg.blocks.length > 1 && seg.blocks[0].groupOpen !== true) {
      seg.blocks[0].groupOpen = true;
      seg.blocks[0].rev++;
    }
    showBlock(v, id);
    schedule();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = document.querySelector(`#stream .pr-agent[data-block="${id}"]`);
      if (!el) return;
      stopFollowing();
      el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
      el.animate([{ background: 'var(--active-wash)' }, { background: 'transparent' }], { duration: 1400, easing: 'ease-out' });
    }));
  });
  on('models', () => schedule());
  on('session', (id) => id === state.activeId && schedule());
  // Back to the chat from another place: draw it now, before the first frame,
  // keeping the page and the scroll position as they were (the hidden view
  // lost its scroll offset), so it doesn't flash at the top and jump.
  on('view', (place) => {
    if (place !== 'chat' && place !== 'home') return;
    const same = rendered.viewId === (activeView()?.id ?? '__home');
    const top = lastTop;
    render();
    if (same && !follow) {
      scrollEl.scrollTop = top;
      lastTop = scrollEl.scrollTop;
    }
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
  // The theme draws other parts itself now (parts.js): all of the conversation again.
  on('parts', () => {
    rendered = { viewId: null, els: new Map(), segs: new Map() };
    schedule();
    // (A hidden one isn't drawn again.)
    if (planDock.firstElementChild?.dataset.part) planDock.replaceChildren();
    renderPlanDock();
  });
  // 台灣繁體 display: the setting changed or the converter arrived — answers and thinking draw again.
  const zhRedraw = () => {
    const v = activeView();
    if (!v) return;
    for (const b of v.blocks) if (b.kind === 'text' || b.kind === 'reasoning') b.rev++;
    schedule();
  };
  // Other notes are there now: what names one becomes a link, or no longer is.
  on('notes', () => {
    for (const v of state.views.values()) for (const b of v.blocks) if ((b.kind === 'text' || b.kind === 'user') && b.text?.includes('[[')) b.rev++;
    schedule();
  });
  on('features', () => schedule());
  on('zh', zhRedraw);
  on('zh-ready', zhRedraw);
  schedule();
  // Elapsed-time ticker for the run status line: only while a turn runs.
  on('running', syncRunTimer);
  on('active', syncRunTimer);
  document.addEventListener('visibilitychange', syncRunTimer);
  document.addEventListener('visibilitychange', () => !document.hidden && catchUp() && schedule());
  addEventListener('blur', syncRunTimer);
  addEventListener('focus', () => {
    syncRunTimer();
    if (activeView()?.running) schedule();
  });
  syncRunTimer();
}

// Once-a-second tick for the live labels ("思考中 · 12 秒", the running tool's
// seconds, the run status line). Runs only while the open thread has a turn
// running and the window is in front (power.js); nothing ticks while idle or
// in the background, and the labels catch up on the next render.
let runTimer = 0;
function syncRunTimer() {
  const v = activeView();
  const need = !!v?.running && isFocused();
  if (need && !runTimer) {
    runTimer = setInterval(() => {
      const cur = activeView();
      if (!cur?.running || !isFocused()) {
        clearInterval(runTimer);
        runTimer = 0;
        return;
      }
      const last = cur.blocks[cur.blocks.length - 1];
      if (last?.kind === 'reasoning' && !last.done) last.rev++;
      schedule();
    }, 1000);
  } else if (!need && runTimer) {
    clearInterval(runTimer);
    runTimer = 0;
  }
}

export function schedule() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    // Another place is shown (Projects, Images, Groups): nothing to paint.
    // The 'view' handler draws the conversation on the way back.
    if (state.view !== 'chat' && state.view !== 'home') return;
    render();
  });
}

// Unfolding or folding something keeps it where it is: the view stops
// following the end, so the row under the pointer doesn't slide away as the
// content grows or shrinks — except the live end of a running turn, which the
// user is watching.
const TOGGLES = new Set(['toggle-trace', 'toggle-changes', 'toggle-agents', 'toggle-agent', 'toggle-thinking', 'toggle-tool', 'toggle-handoff']);
function holdPosition(el, view) {
  if (!follow) return;
  const seg = (el.getRootNode().host || el).closest('#stream > *');
  // A whole reply is one element: only a toggle near its end is at the live end.
  if (seg?.dataset.part === 'reply' && el.getBoundingClientRect().bottom < seg.getBoundingClientRect().bottom - 200) return setFollow(false);
  const kids = [...streamEl.children].filter((k) => !k.classList.contains('pr-run-status'));
  if (view?.running && seg && kids.indexOf(seg) >= kids.length - 2) return;
  setFollow(false);
}

/** Keep working's rows and cards in the conversation (`data-gp="kw-…"`). */
async function onKeepClick(el, v) {
  switch (el.dataset.gp) {
    case 'kw-wake':
    case 'kw-quiet':
      holdPosition(el, v);
      toggleOpen(el.dataset.gp === 'kw-quiet' ? 'quiet' : 'wake', el.dataset.k);
      schedule();
      break;
    case 'kw-approve':
    case 'kw-deny':
      answerReq(el.dataset.thread, el.dataset.req, { approve: el.dataset.gp === 'kw-approve' });
      break;
    case 'kw-default':
      answerReq(el.dataset.thread, el.dataset.req, { text: el.dataset.default || null });
      break;
    case 'kw-away-ok':
      dismissAway(v.id);
      break;
    case 'kw-undo': {
      const ok = await confirmDialog({ title: t('kw.away.undoTitle'), body: t('kw.away.undoBody'), confirm: t('kw.away.undo') });
      if (!ok) break;
      try {
        await transport.call('submit', { thread_id: el.dataset.thread, op: { type: 'restore_checkpoint', checkpoint_id: el.dataset.cp } });
        emit('toast', { level: 'success', text: t('kw.away.undone') });
        dismissAway(v.id);
      } catch (err) {
        emit('toast', { level: 'error', text: t('err.generic', { e: err.message }) });
      }
      break;
    }
    default:
  }
}

/** A click in a turn's files card: `data` is what its button carries, `key`
 *  the turn's foot. (A theme's card calls it too: changes.js.) */
function onChanges(data, key, button = {}) {
  const v = activeView();
  if (data.action === 'toggle-changes' && key) {
    if (openChanges.has(key)) openChanges.delete(key);
    else openChanges.add(key);
    schedule();
  }
  if (data.action === 'open-file') emit('open-file', { path: data.path, cwd: v?.session?.cwd || '' });
  if (data.action === 'restore-remote' && v) {
    const b = data.backup;
    button.disabled = true;
    restoreRemote(v.id, b).then((ok) => {
      if (ok) restoredBackups.add(b);
      button.disabled = false;
      schedule();
    });
  }
  if (data.action === 'open-note') return openNote(data.path);
  if (data.action === 'undo-note' && v) {
    const f = segmentsOf(v).find((s) => s.key === key)?.files?.find((x) => x.note && x.path === data.path);
    if (!f) return;
    button.disabled = true;
    undoNote(f).then(() => {
      button.disabled = false;
      schedule();
    });
    return;
  }
  if (data.action === 'open-diff' && v) {
    const host = data.host || '';
    const f = segmentsOf(v).find((s) => s.key === key)?.files?.find((x) => x.path === data.path && !x.note && (x.host || '') === host);
    // A file on a host opens as its diff only, named by host and path.
    if (f?.host) return emit('open-diff', { ...f, path: `${hostLabel(f.host)}:${f.path}`, cwd: '' });
    if (f) return emit('open-diff', { ...f, cwd: v.session?.cwd || '' });
    return emit('open-file', { path: data.path, cwd: v.session?.cwd || '' });
  }
}

function onStreamClick(e) {
  const v = activeView();
  const target = e.target;
  const kw = closestOf(e, '[data-gp^="kw-"]');
  if (kw && v) return void onKeepClick(kw, v);
  const act = closestOf(e, '[data-action]');
  if (act && TOGGLES.has(act.dataset.action)) holdPosition(act, v);
  if (act?.dataset.action === 'pick-folder') return emit('pick-folder');
  if (act?.dataset.action === 'load-earlier') return loadEarlier();
  if (act?.dataset.action === 'toggle-trace' && v) {
    const g = act.closest('[data-group]');
    const first = g && v.blocks.find((x) => `g${x.id}` === g.dataset.group);
    if (first) {
      first.traceOpen = g.dataset.open !== 'true';
      schedule();
    }
    return;
  }
  if (['toggle-changes', 'restore-remote', 'undo-note', 'open-diff'].includes(act?.dataset.action)) return onChanges(act.dataset, act.closest('[data-foot]')?.dataset.foot, act);
  if (act?.dataset.action === 'open-url') return emit('open-url', { url: act.dataset.url });
  if (act?.dataset.action === 'open-file') return emit('open-file', { path: act.dataset.path, cwd: v?.session?.cwd || '' });
  if (act?.dataset.action === 'open-job') return openJob(act.dataset.id);
  if (act?.dataset.action === 'stop-job') return stopJob(act.dataset.id);
  if (act?.dataset.action === 'open-note') return openNote(act.dataset.path);
  const img = target.closest('[data-att="view"]');
  if (img) return openLightbox(img.getAttribute('src'), img.getAttribute('alt') || '');
  if (!act || !v) return;
  const blockEl = act.closest('[data-block]');
  // Rows inside a subagent card belong to the subagent's view.
  const found = blockEl ? findBlock(v, +blockEl.dataset.block) : { b: null, parent: null };
  const b = found.b;
  switch (act.dataset.action) {
    case 'toggle-handoff':
      // A group hand-off row: open state per member on the assign block.
      if (b) {
        b.ghOpen = { ...(b.ghOpen || {}), [act.dataset.member]: !b.ghOpen?.[act.dataset.member] };
        b.rev++;
        schedule();
      }
      break;
    case 'toggle-agents':
      // A group of subagents: `groupOpen` on its first block (unset = automatic).
      if (b) {
        b.groupOpen = act.getAttribute('aria-expanded') !== 'true';
        b.rev++;
        schedule();
      }
      break;
    case 'toggle-thinking':
    case 'toggle-tool':
    case 'toggle-agent':
      if (b) {
        toggleBlock(b, found.parent);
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
    case 'copy-notice':
      if (b) copyText(`${b.text}\n\n${b.more || ''}`.trim(), act);
      break;
    case 'copy-turn': {
      // What is shown: the 台灣繁體 text when the answer is shown converted.
      const text = turnText(v, act);
      copyText(turnShowsZh(v, act) ? zhMarkdown(text) : text, act);
      break;
    }
    case 'regen': {
      const u = footUser(v, act);
      if (u) regenerate(v, u);
      break;
    }
    case 'regen-menu': {
      const u = footUser(v, act);
      if (u) openAdjustMenu(act, v, u);
      break;
    }
    case 'ver-prev':
    case 'ver-next': {
      const u = footUser(v, act);
      if (u) {
        holdPosition(act, v);
        stepVersion(v, u, act.dataset.action === 'ver-next' ? 1 : -1);
      }
      break;
    }
    case 'zh-orig':
    case 'zh-conv': {
      setZh(turnBlocksOf(v, act), act.dataset.action === 'zh-orig');
      // The foot's key follows the blocks: draw it again.
      const foot = act.closest('[data-foot]');
      if (foot) foot.dataset.k = '';
      break;
    }
    case 'zh-think':
      if (b) {
        b.zhOrig = !b.zhOrig;
        b.rev++;
        schedule();
      }
      break;
    case 'note-turn':
      saveNote(convTitle(v.id), turnText(v, act));
      break;
    case 'export-turn':
      exportMessage(turnText(v, act), v.id);
      break;
    case 'edit-user':
      if (b && !v.running) {
        startEdit(v, b);
        requestAnimationFrame(() => {
          const ta = streamEl.querySelector(`[data-block="${b.id}"] .pr-edit-input`);
          if (!ta) return;
          ta.style.height = `${Math.min(320, ta.scrollHeight)}px`;
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
          tagBox(ta, ta.nextElementSibling);
        });
      }
      break;
    case 'rewind-user':
      if (b && !v.running) rewindTo(v, b);
      break;
    case 'edit-cancel':
      if (b) stopEdit(b);
      break;
    case 'edit-save':
      if (b) {
        const ta = blockEl.querySelector('.pr-edit-input');
        resendEdited(v, b, ta?.value || '');
      }
      break;
    case 'edit-save-only':
      if (b) {
        const ta = blockEl.querySelector('.pr-edit-input');
        saveEdited(v, b, ta?.value || '');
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

/** "Rewind to here": take a past prompt and everything after it out of the
 *  conversation; its text goes back into the composer. */
export async function rewindTo(view, b) {
  if (!b || view.running || view.rewinding) return;
  const users = view.blocks.filter((x) => x.kind === 'user');
  const fromEnd = users.length - 1 - users.indexOf(b);
  const idx = view.blocks.indexOf(b);
  if (idx < 0 || fromEnd < 0) return;
  const refused = guardEdit(view);
  view.rewinding = true; // a second click must not ask again
  try {
    await transport.call('submit', { thread_id: view.id, op: { type: 'rewind_to_user_message', from_end: fromEnd, original: b.text } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('msg.rewindFail', { e: e.message }) });
    view.rewinding = false;
    return;
  }
  const no = await refused(150);
  view.rewinding = false;
  if (no) return;
  view.blocks.splice(idx);
  // Plan / checkpoints from the removed turns stay as they were: files are not reverted.
  emit('blocks', view.id);
  const prompt = parseMessage(b.text);
  emit('suggest', prompt.prompt ?? b.text);
  emit('toast', { level: 'info', text: t('msg.rewound') });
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
  // The attachment blocks are kept exactly as they were; only the typed prompt changes.
  const kept = parseMessage(original);
  const full = kept.blocks.length ? withPrompt(kept.blocks, text) : text;
  const refused = guardEdit(view);
  try {
    await transport.call('submit', { thread_id: view.id, op: { type: 'edit_user_message', from_end: fromEnd, original, text: full } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
    return;
  }
  if (await refused()) return;
  view.blocks.splice(idx);
  addUserBlock(view, full, { images: b.images, imageMeta: b.imageMeta });
  setFollow(true);
  emit('blocks', view.id);
}

/** 「只儲存」: the prompt's words change in place; the answer after it stays. */
async function saveEdited(view, b, value) {
  const text = value.trim();
  if (!text || view.running) return;
  if (text === parseMessage(b.text).prompt.trim()) {
    b.editing = false;
    b.rev++;
    schedule();
    return;
  }
  const users = view.blocks.filter((x) => x.kind === 'user');
  const fromEnd = users.length - 1 - users.indexOf(b);
  const kept = parseMessage(b.text);
  const full = kept.blocks.length ? withPrompt(kept.blocks, text) : text;
  const old = b.text;
  const refused = guardEdit(view, () => {
    b.text = old;
    b.editing = false;
    b.rev++;
  });
  try {
    await transport.call('submit', { thread_id: view.id, op: { type: 'save_user_message', from_end: fromEnd, original: b.text, text: full } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
    return;
  }
  if (await refused()) return;
  b.text = full;
  b.editing = false;
  b.rev++;
  schedule();
  emit('toast', { level: 'success', text: t('msg.saved') });
}

/** The turn's answers, shown as written or in 台灣繁體. */
function setZh(blocks, orig) {
  for (const x of blocks) {
    if (!!x.zhOrig !== orig) {
      x.zhOrig = orig;
      x.rev++;
    }
  }
  schedule();
}

const textOf = (blocks) => blocks.map((x) => x.text.trim()).filter(Boolean).join('\n\n');

/** The answer a turn's foot stands under: its text blocks' Markdown. */
function turnText(v, act) {
  return textOf(turnBlocksOf(v, act));
}

/** The prompt a turn's foot answers (its user block). */
function footUser(v, act) {
  const id = +act.closest('[data-user]')?.dataset.user;
  return Number.isFinite(id) ? v.blocks.find((x) => x.id === id && x.kind === 'user') || null : null;
}

/** The text blocks a turn's foot stands under. */
function turnBlocksOf(v, act) {
  const ids = (act.closest('[data-blocks]')?.dataset.blocks || act.dataset.blocks || '').split(',').map(Number);
  return v.blocks.filter((x) => ids.includes(x.id));
}

/** Is a block's text shown in 台灣繁體 (the setting on, written in Simplified, not toggled back)? */
export function showsZh(b) {
  if (b.zhOrig || !zhOn() || !blockSimplified(b)) return false;
  if (!zhReady()) {
    loadZh();
    return false;
  }
  return true;
}

/** Does the foot's answer show converted text? */
function turnShowsZh(v, act) {
  return turnBlocksOf(v, act).some(showsZh);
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
  emit('mascot', { event: 'code-copied' });
  // (A theme's button shows that it copied itself.)
  if (!btn) return;
  btn.dataset.copied = 'true';
  const label = btn.querySelector('.ag-v2-copy-label');
  if (label) label.textContent = t('common.copied');
  if (btn.dataset.tip) btn.dataset.tip = t('msg.copied');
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

// Text that streamed in while nobody could see it (another conversation or
// place was open, or the window was hidden and got no frames) is not typed
// out again on return — a long backlog would re-render for a while; it is all
// there in the first paint. Returns whether anything was behind.
function catchUp(v = activeView()) {
  let behind = false;
  for (const b of v?.blocks || []) {
    if (b.kind !== 'text' || b.shown == null || b.shown >= b.text.length) continue;
    b.shown = b.text.length;
    b.rev++;
    behind = true;
  }
  return behind;
}

// ── Block templates ─────────────────────────────────────────────────────────

function reasoningSeconds(b) {
  if (!b.startedAt) return null;
  const end = b.endedAt || Date.now();
  return Math.max(1, Math.round((end - b.startedAt) / 1000));
}

// Thinking trace (beautifului "Thinking" pattern): a quiet header — glyph,
// shimmering "Thinking · 12 s" (ticks while it streams) that settles into
// "Thought for N s", a chevron that turns — over a trace whose rail grows with
// the content and whose paragraphs fade up as they arrive. Collapsed by
// default (plan §3.8); `b.open` is only ever changed by the user, so it
// survives re-renders and thread switches.
function thinkParas(text) {
  return String(text || '')
    .split(/\n\s*\n/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** The translate / 原文 buttons under finished thinking. */
function thinkActionsHtml(b, showTr, simp) {
  return html`<div class="pr-think-actions">
                  <button type="button" class="pr-mini-btn" data-action="${b.translation ? 'show-original' : 'translate'}" ${b.translating ? raw('disabled') : ''}>
                    ${icon('languages', 12)}<span>${b.translating ? t('think.translating') : showTr ? t('think.original') : b.translation ? t('think.translated') : t('think.translate')}</span>
                  </button>
                  ${showTr ? html`<span class="pr-pill">${t('think.translated')}</span>` : ''}
                  ${simp ? html`<button type="button" class="pr-mini-btn pr-zh-think" data-action="zh-think" aria-pressed="${!b.zhOrig}" data-tip="${t('zh.toggleTip')}">${icon('languages', 12)}<span>${b.zhOrig ? t('zh.converted') : t('zh.original')}</span></button>` : ''}
                </div>`;
}

function thinkLabel(b) {
  const secs = reasoningSeconds(b);
  return b.done ? (secs ? t('think.done', { s: t('think.secs', { n: secs }) }) : t('think.doneShort')) : secs ? t('think.live', { n: secs }) : t('think.streaming');
}

/** Thinking as data, for a theme that draws it (parts.js). */
function reasoningProps(b) {
  const showTr = !!(b.translation && b.showTranslation);
  const simp = !showTr && zhOn() && blockSimplified(b);
  const text = showTr ? b.translation : simp && showsZh(b) ? zhMarkdown(b.text) : b.text;
  return { id: b.id, streaming: !b.done, label: thinkLabel(b), text, open: !!b.open, extra: b.done && text.trim() ? thinkActionsHtml(b, showTr, simp).s : '' };
}

/** The blocks a theme can draw: the part's name, its data and its actions. */
const BLOCK_PARTS = {
  reasoning: ['reasoning', reasoningProps, (b) => blockActs(b)],
  tool: ['tool', toolProps, (b) => blockActs(b)],
  checkpoint: ['checkpoint', checkpointProps, (b) => blockActs(b)],
  user: ['message', messageProps, (b) => messageActs(b)],
};

/** The person's message as data, for a theme that draws it (parts.js). */
function messageProps(b) {
  const parsed = parseMessage(b.text);
  const { quote, rest } = splitQuote(parsed.prompt);
  return {
    quote,
    id: b.id,
    editing: !!b.editing,
    locked: isActive(activeView()?.persistent),
    prompt: parsed.prompt,
    body: html`${promptBody(rest)}`.s,
    attachments: attachmentData(b, parsed),
    labels: {
      quote: t('chat.quoted'),
      more: t('chat.more'),
      less: t('chat.less'),
      attachments: t('msg.attachments'),
      open: t('att.preview'),
      rewind: t('msg.rewind'),
      edit: t('msg.edit'),
      copy: t('msg.copy'),
      copied: t('msg.copied'),
      editor: { field: t('msg.edit'), save: t('msg.saveRerun'), saveOnly: t('msg.saveOnly'), cancel: t('msg.cancel') },
      hint: t('msg.editHint2'),
    },
  };
}

function messageActs(b) {
  const v = () => activeView();
  return {
    rewind: () => !v().running && rewindTo(v(), b),
    edit: () => startEdit(v(), b),
    cancel: () => stopEdit(b),
    resend: (text) => resendEdited(v(), b, text),
    saveOnly: (text) => saveEdited(v(), b, text),
    copy: () => copyText(b.text),
    open: (i) => {
      const a = attachmentData(b, parseMessage(b.text))[i];
      if (a?.src) openLightbox(a.src, a.name);
    },
  };
}

function startEdit(v, b) {
  if (!v || v.running) return;
  for (const x of v.blocks) if (x.editing && x !== b) { x.editing = false; x.rev++; }
  b.editing = true;
  b.rev++;
  schedule();
}

function stopEdit(b) {
  b.editing = false;
  b.rev++;
  schedule();
}

function toggleBlock(b, parent) {
  if (b.kind === 'reasoning') b.userToggled = true;
  b.open = !b.open;
  b.rev++;
  if (parent) parent.rev++;
  schedule();
}

function reasoningHtml(b, view) {
  const streaming = !b.done;
  const label = thinkLabel(b);
  const brand = modelBrand(view.session?.provider, view.session?.model);
  const showTr = b.translation && b.showTranslation;
  // Thinking in Simplified Chinese: shown in 台灣繁體 too (its own toggle below).
  const simp = !showTr && zhOn() && blockSimplified(b);
  const zh = simp && showsZh(b);
  const paras = thinkParas(showTr ? b.translation : zh ? zhMarkdown(b.text) : b.text);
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
              ? thinkActionsHtml(b, showTr, simp)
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

/** Chips for what came with the message, then the typed prompt.
   `b.images` / `b.imageMeta` name the images (a live send, or the saved
   `Part::Image` parts of a reopened thread); the `<attachment …>` blocks in the
   text become file cards, so a whole PDF never spills into the conversation. */
function attachmentChips(b, parsed) {
  // Image names come from the live send, else from the `<attachment … type="image" />`
  // markers in the saved text (a reopened thread only has the image bytes).
  const marks = parsed.files.filter((f) => f.type === 'image');
  return [
    ...(b.images || []).map((im, i) =>
      imageChipHtml({ name: b.imageMeta?.[i]?.name || marks[i]?.name || '', size: b.imageMeta?.[i]?.size ?? marks[i]?.size ?? null, mime: im.mime, data: im.data, status: 'ready' }),
    ),
    ...parsed.files.filter((f) => f.type !== 'image').map((f) => fileChipHtml(f)),
  ];
}

function userBody(b) {
  const parsed = parseMessage(b.text);
  const chips = attachmentChips(b, parsed);
  return html`${chips.length ? html`<div class="pr-att-row">${chips}</div>` : ''}${promptBody(parsed.prompt)}`;
}

/** The typed prompt, with fenced code blocks as compact code cards (the composer
   serialises code blocks / long pastes as ``` fences). */
function promptBody(text) {
  if (!text.includes('```')) return text ? html`<div class="pr-user-text">${noteText(text)}</div>` : '';
  return html`${parseFences(text).map((p) => {
    if (p.kind === 'text') return p.text.trim() ? html`<div class="pr-user-text">${noteText(p.text.replace(/^\n+|\n+$/g, ''))}</div>` : '';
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
    const parsed = parseMessage(b.text);
    const chips = attachmentChips(b, parsed);
    return html`
      <div class="ag-v2-turn-user pr-user-editing" data-block="${b.id}">
        <div class="pr-edit-card">
          ${chips.length ? html`<div class="pr-att-row">${chips}</div>` : ''}
          <div class="pr-edit-box"><textarea class="pr-edit-input" rows="1" spellcheck="false">${parsed.prompt}</textarea><div class="pr-note-mirror" data-morph="skip" aria-hidden="true"></div></div>
          <div class="pr-edit-foot">
            <span class="pr-edit-hint">${icon('info', 12)}<span>${t('msg.editHint2')}</span></span>
            <span class="pr-edit-btns">
              <button type="button" class="pr-btn-ghost" data-action="edit-cancel">${t('msg.cancel')}</button>
              <button type="button" class="pr-btn-ghost" data-action="edit-save-only" data-testid="edit-save-only">${t('msg.saveOnly')}</button>
              <button type="button" class="pr-btn-solid" data-action="edit-save">${t('msg.saveRerun')}</button>
            </span>
          </div>
        </div>
      </div>`;
  }
  return html`
    <div class="ag-v2-turn-user" data-block="${b.id}">
      <div data-testid="user-message-bubble">${userBody(b)}</div>
      <div class="pr-msg-actions is-user">
        <button type="button" class="pr-msg-act pr-rewind-btn" data-action="rewind-user" data-tip="${t('msg.rewind')}" data-tip-desc="${t('msg.rewindTip')}" aria-label="${t('msg.rewind')}">${icon('undo', 14)}</button>
        <button type="button" class="pr-msg-act pr-edit-btn" data-action="edit-user" data-tip="${t('msg.edit')}" data-tip-desc="${t('msg.editTip')}" aria-label="${t('msg.edit')}">${icon('pencil', 14)}</button>
        <button type="button" class="pr-msg-act" data-action="copy-text" data-tip="${t('msg.copy')}" data-tip-keep aria-label="${t('msg.copy')}">${icon('copy', 14)}${icon('check', 14, 'pr-ok')}</button>
      </div>
    </div>`;
}

function noticeHtml(b) {
  const text = b.key ? t(b.key, b.vars) : b.text;
  const ico = b.level === 'error' ? 'x-circle' : b.level === 'warning' ? 'alert-triangle' : b.level === 'success' ? 'check-circle' : 'info';
  if (b.more) {
    // Error with a raw body: the summary line opens a dropdown with the details.
    return html`<details class="pr-notice is-more" data-level="${b.level}" data-block="${b.id}">
      <summary>${icon(ico, 13)}<span>${text}</span><span class="pr-notice-more">${t('perr.details')}${icon('chevron-down', 12)}</span></summary>
      <div class="pr-notice-body">
        <pre class="pr-notice-pre">${b.more}</pre>
        <button type="button" class="pr-msg-act pr-notice-copy" data-action="copy-notice" data-tip="${t('msg.copy')}" data-tip-keep aria-label="${t('msg.copy')}">${icon('copy', 13)}${icon('check', 13, 'pr-ok')}</button>
      </div>
    </details>`;
  }
  return html`<div class="pr-notice" data-level="${b.level}" data-block="${b.id}">${icon(ico, 13)}<span>${text}</span></div>`;
}

/** A checkpoint's chip as data, for a theme that draws it (parts.js). */
function checkpointProps(b) {
  const cp = b.checkpoint;
  return { label: `${t('notice.checkpoint')} · ${cp.label}`, time: fmtTime(cp.created_at, getLang()), icon: icon('git-branch', 12).s, restoreIcon: icon('undo', 12).s, restoreLabel: t('notice.restore') };
}

/** What a block's part can do. */
const blockActs = (b) => ({
  toggle: () => toggleBlock(b),
  restore: () => restoreCheckpoint(activeView(), b.checkpoint),
});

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
  const [name, props, acts] = BLOCK_PARTS[b.kind] || [];
  if (name && hasPart(name)) {
    const el = drawPart(name, props(b), acts(b));
    if (el) {
      el.dataset.block = b.id;
      if (b.kind === 'user') el.dataset.testid = 'user-message';
      return el;
    }
  }
  switch (b.kind) {
    case 'user':
      return toNode(userHtml(b));
    case 'reasoning': {
      const node = toNode(reasoningHtml(b, view));
      requestAnimationFrame(() => syncRail(node));
      return node;
    }
    case 'text': {
      const el = document.createElement('article');
      el.dataset.testid = 'planner-response-text';
      el.className = 'pr-md';
      el.dataset.block = b.id;
      el.dataset.zh = String(showsZh(b));
      renderMarkdown(el, shownText(b), { streaming: !isSettled(b), zh: showsZh(b) });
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
  if (el.dataset.part) {
    const [, props, acts] = BLOCK_PARTS[b.kind];
    if (updatePart(el, props(b), acts(b))) return el;
    const next = blockNode(b, view);
    el.replaceWith(next);
    return next;
  }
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
    const zh = showsZh(b);
    el.dataset.zh = String(zh);
    renderMarkdown(el, shownText(b), { streaming: !isSettled(b), zh });
    if (prevShown == null || b.shown < b.text.length) kickDrain();
    return el;
  }
  if (b.kind === 'reasoning') {
    // Patch in place so rows already shown don't re-animate and the rail can grow.
    // An expanded trace that is read at its end keeps following its own tail.
    const rows = el.querySelector('.pr-think-rows');
    const atEnd = rows && rows.scrollHeight - rows.scrollTop - rows.clientHeight < 24;
    morphElement(el, toNode(reasoningHtml(b, view)));
    if (atEnd && !b.done) {
      const r = el.querySelector('.pr-think-rows');
      if (r) r.scrollTop = r.scrollHeight;
    }
    requestAnimationFrame(() => syncRail(el));
    return el;
  }
  if (b.kind === 'tool') {
    // Patch in place: a replaced row replays its entrance in the trace and its
    // running shimmer on every output chunk, and its body could not animate
    // open or shut.
    morphElement(el, toNode(toolCardHtml(b)));
    return el;
  }
  const next = blockNode(b, view);
  el.replaceWith(next);
  return next;
}

// ── Parts beside a reply ────────────────────────────────────────────────────

/** A theme's element (parts.js) takes over the attributes of the native one it stands for. */
function dress(el, native) {
  for (const { name } of [...el.attributes]) if (name !== 'data-part' && name !== 'data-morph' && !native.hasAttribute(name)) el.removeAttribute(name);
  for (const { name, value } of native.attributes) el.setAttribute(name, value);
}

/** The stats line under a reply: the theme's (drawn again in `old`), else Prism's own. */
function statsNode(old, line, stats, live) {
  const native = line ? toNode(line.tpl) : document.createElement('div');
  if (!line) native.className = 'pr-rstats is-empty';
  const props = line && hasPart('replyStats') ? replyStatsProps(stats, { live }) : null;
  if (!props) return native;
  const el = old?.dataset.part && updatePart(old, props) ? old : drawPart('replyStats', props);
  if (!el) return native;
  dress(el, native);
  return el;
}

/**
 * The version switcher of a foot, when the theme draws it. The element is the
 * prompt's, not the foot's: switching makes a new foot, and it moves there.
 * Returns what had the focus inside it, to give it back.
 */
function mountVersions(foot, seg, view) {
  const slot = foot.querySelector('.pr-ver');
  if (!slot || !hasPart('versions')) return null;
  const u = seg.user;
  const props = versionsProps(u, { disabled: view.running });
  let el = rendered.vers.get(u.id);
  const focus = el?.contains(document.activeElement) ? deepActive() : null;
  const act = {
    change: (i) => {
      holdPosition(el, view);
      stepVersion(view, u, i - versionsProps(u).index);
    },
  };
  if (!el || !updatePart(el, props, act)) el = drawPart('versions', props, act);
  if (!el) return null;
  rendered.vers.set(u.id, el);
  dress(el, slot);
  // The component is a group of its own.
  el.removeAttribute('role');
  el.removeAttribute('aria-label');
  slot.replaceWith(el);
  return focus;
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

// A theme's home (part `home`). The logo, or the first-run card, is the `mark` piece.
describe('home', (el) => ({
  props: {
    greeting: el.querySelector('.pr-home-greet')?.textContent || '',
    sub: t('home.sub'),
    mark: 'assets/logo.webp',
    firstRun: firstRunModel(),
  },
  act: firstRunActs,
}));

function homeHtml() {
  return html`
    <div class="pr-home" data-testid="home-view">
      ${homeSlotHtml()}
      <h1 class="pr-home-greet" data-testid="home-greeting">${greeting()}</h1>
      <p class="pr-home-sub">${t('home.sub')}</p>
    </div>`;
}

// ── Render ──────────────────────────────────────────────────────────────────

function runStatus(view) {
  const last = view.blocks[view.blocks.length - 1];
  let label = t('think.streaming');
  if (isSpawn(last) && runningLabel(view)) label = runningLabel(view);
  else if (view.questions?.length) label = t('grp.waitingYou');
  else if (isAssign(last) && handoffRunning(view)) label = t('grp.working', { n: handoffRunning(view) });
  else if (last?.kind === 'tool' && last.status === 'running') label = `${t('tool.running')} · ${last.name}`;
  else if (last?.kind === 'tool' && last.status === 'awaiting') label = t('tool.awaiting');
  else if (last?.kind === 'text' && !last.done) label = '…';
  const secs = Math.round((Date.now() - view.turnStartedAt) / 1000);
  const waits = view.questions?.length || (last?.kind === 'tool' && last.status === 'awaiting');
  const phase = waits ? 'waiting' : last?.kind === 'tool' && last.status === 'running' ? 'acting' : last?.kind === 'text' && !last.done ? 'responding' : 'thinking';
  return { label, phase, elapsed: fmtDuration(secs * 1000) };
}

/** Draws the status line `status`: by the theme (parts.js), else Prism's own. */
function drawRunStatus(status, view) {
  const p = runStatus(view);
  let el = status.firstElementChild?.dataset.part ? status.firstElementChild : null;
  if (hasPart('runStatus')) {
    if (el && updatePart(el, p)) return;
    el = drawPart('runStatus', p);
    if (el) return status.replaceChildren(el);
  }
  if (status.firstElementChild?.dataset.part) status.replaceChildren();
  morph(status, html`<span class="ag-v2-live-dot" data-tone="live"></span><span class="pr-run-label">${p.label}</span><span class="pr-run-time">${p.elapsed}</span>`);
}

// Blocks are laid out as segments: a user bubble, an assistant header, a plain
// block (text / notice), or an activity group that gathers consecutive
// reasoning / tool / checkpoint blocks into one card with a timeline rail.
const ACTIVITY = new Set(['reasoning', 'tool', 'checkpoint']);

/** An `ask` call that offered decisions to pick from. */
const askedItems = (b) => ['items', 'questions'].some((k) => Array.isArray(b.args?.[k]) && b.args[k].length > 0);

/** The answer to a structured question: in its result, or (asked while you
 *  were away) in the Keep-working request it waited as. */
function answeredOf(b, view) {
  const direct = parseAnswer(b.output);
  if (direct) return direct;
  const req = /waits as request (r\d+)/.exec(b.output || '')?.[1];
  const p = req && (view.persistent?.pending || []).find((x) => x.id === req);
  return p?.answer?.text && !p.answer.expired ? answerRows(p.answer.text) : null;
}

/** A wake that found nothing new: no posts, no files, no progress (and folded). */
const quietWake = (sg) => sg.kw === 'wake' && !sg.open && !!sg.log && !sg.log.posts && !sg.log.files && sg.log.outcome !== 'progress';

/** After a night, consecutive quiet checks (a folded wake + its timed rest) fold into one row. */
function collapseQuiet(segs) {
  const out = [];
  let i = 0;
  while (i < segs.length) {
    let j = i;
    const pairs = [];
    while (j + 1 < segs.length && quietWake(segs[j]) && segs[j + 1].kw === 'rest' && segs[j + 1].until) {
      pairs.push(segs[j], segs[j + 1]);
      j += 2;
    }
    if (pairs.length >= 4) {
      const key = `q:${pairs[0].key}`;
      const open = openQuiet.has(key);
      out.push({ key, kw: 'quiet', quietN: pairs.length / 2, items: pairs, t: pairs[0].t, until: pairs[pairs.length - 2].t, open });
      // Opened: its checks show one by one below the row.
      if (open) out.push(...pairs);
      i = j;
    } else {
      out.push(segs[i]);
      i++;
    }
  }
  return out;
}

function segmentsOf(view) {
  const segs = [];
  let needHead = true;
  // The newest reply with numbers shows its stats line; the others on hover.
  let latestStats = null;
  for (let i = view.blocks.length - 1; i >= 0 && !latestStats; i--) {
    if (view.blocks[i].kind === 'text' && view.blocks[i].stats) latestStats = view.blocks[i].id;
  }
  let turnTexts = [];
  let turnTools = [];
  // The prompt the turn answers, and the turn's last block of any kind.
  let turnUser = null;
  let turnLast = null;
  // Keep working: the wake whose blocks follow ({ open }), and the run's wake log.
  let wake = null;
  const logs = new Map((view.persistent?.wakes || []).map((w) => [w.id, w]));
  const closeTurn = (done, latest = false) => {
    const files = done ? aggregate(turnTools) : [];
    // The latest turn always gets its foot (to answer it again), even one
    // that ended in an error before a word.
    const again = latest && turnUser && turnLast && canRegen(view, turnUser);
    if (done && (turnTexts.length || files.length || again || versionInfo(turnUser))) {
      const anchor = turnTexts[turnTexts.length - 1] || turnTools[turnTools.length - 1] || turnLast;
      if (anchor) segs.push({ key: `f${anchor.id}`, foot: true, blocks: turnTexts, files, user: turnUser, again: !!again });
    }
    turnTexts = [];
    turnTools = [];
    turnLast = null;
  };
  for (const b of view.blocks) {
    if (b.kind === 'user') {
      closeTurn(true);
      wake = null;
      turnUser = b;
      segs.push({ key: `b${b.id}`, block: b });
      needHead = true;
      continue;
    }
    turnLast = b;
    // ── Keep working: marks, wakes (their work folds away), posts, the finish, rests ──
    if (b.kind === 'persist') {
      // A blocker post carries what Prism said (the run's, while it is this one).
      segs.push({ key: `k${b.id}`, kw: 'mark', persist: b.code, blocker: b.code === 'blocker' ? view.persistent?.blocker?.text || '' : '' });
      continue;
    }
    if (b.kind === 'wake') {
      closeTurn(true);
      // Prism woke itself: what follows answers no prompt of the person's.
      turnUser = null;
      const key = `w${b.id}`;
      const log = logs.get(b.wake) || null;
      wake = { open: openWakes.has(key) };
      segs.push({ key, kw: 'wake', wake: true, log, notes: [], t: Date.parse(log?.at || '') || b.at || 0, open: wake.open });
      needHead = false;
      continue;
    }
    if (b.kind === 'tool' && b.name === 'post' && b.args?.text) {
      segs.push({ key: `p${b.id}`, kw: 'post', b });
      continue;
    }
    if (b.kind === 'tool' && b.name === 'finish' && b.args?.summary && b.status !== 'error') {
      if (b.status === 'running') continue;
      segs.push({ key: `f${b.id}`, kw: 'finish', b, verification: verificationFor(view.persistent, b.args.summary) });
      continue;
    }
    if (b.kind === 'tool' && b.name === 'rest' && b.status !== 'error') {
      if (b.status === 'running') continue;
      // What the wake (or the turn) changed sits above its rest.
      closeTurn(true);
      turnUser = null;
      segs.push({ key: `r${b.id}`, kw: 'rest', rest: true, reason: b.args?.reason || '', until: restUntil(b) });
      wake = null;
      continue;
    }
    if (b.kind === 'tool' && b.name === 'ask' && askedItems(b)) {
      const ans = answeredOf(b, view);
      if (ans) {
        segs.push({ key: `q${b.id}`, kw: 'answered', ...ans });
        continue;
      }
    }
    if (wake && !wake.open) {
      // A folded wake: its work stays behind its row (the files it changed still count).
      if (b.kind === 'tool' && b.changes?.length) turnTools.push(b);
      continue;
    }
    if (b.kind === 'text' && b.text?.trim() && !wake) turnTexts.push(b);
    if (b.kind === 'tool' && b.changes?.length) turnTools.push(b);
    if (needHead) {
      segs.push({ key: `h${b.id}`, head: true });
      needHead = false;
    }
    const last = segs[segs.length - 1];
    if (isAssign(b)) {
      // A group's hand-offs: one row per member, consecutive calls together.
      if (last && last.handoff) last.blocks.push(b);
      else segs.push({ key: `o${b.id}`, handoff: true, blocks: [b] });
    } else if (isSpawn(b)) {
      // Subagents get cards of their own; ones started together share a group.
      if (last && last.agents) last.blocks.push(b);
      else segs.push({ key: `a${b.id}`, agents: true, blocks: [b] });
    } else if (ACTIVITY.has(b.kind)) {
      if (last && last.group) last.blocks.push(b);
      else segs.push({ key: `g${b.id}`, group: true, blocks: [b] });
    } else {
      segs.push({ key: `b${b.id}`, block: b });
      // Under a reply: its stats (or, while it streams, a live speed).
      if (b.kind === 'text' && (b.stats || !b.done)) segs.push({ key: `s${b.id}`, rstats: true, b, latest: b.id === latestStats });
    }
    // An opened wake's work: marked so it reads as the wake's, not a reply
    // (a text's stats line goes with it).
    if (wake) {
      segs[segs.length - 1].inWake = true;
      if (segs[segs.length - 1].rstats) segs[segs.length - 2].inWake = true;
    }
  }
  closeTurn(!view.running, true);
  const out = view.persistent ? collapseQuiet(segs) : segs;
  // Questions for the person wait at the end, where the run stopped for them.
  if (view.questions?.length) out.push({ key: 'q', questions: true });
  if (view.persistent) {
    const away = awaySummary(view.id, view.persistent, view);
    if (away) out.push({ key: 'kw-away', kw: 'away', away });
    if (openPending(view.persistent).length) out.push({ key: 'kw-req', kw: 'pending' });
  }
  return out;
}

// ── Keep working segments ───────────────────────────────────────────────────

const clipLine = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

/** A post or the finish: the agent's message to the person (a bell when it notified). */
function kwPostHtml(seg, view) {
  const b = seg.b;
  const finish = seg.kw === 'finish';
  const s = view.session || {};
  const brand = modelBrand(s.provider, s.model);
  const at = b.startedAt || 0;
  return html`<section class="pr-kw-post" data-testid="kw-post" data-finish="${finish}" data-notified="${!finish && !!b.args?.notify}">
    <div class="pr-turn-head pr-kw-post-head">
      <span class="pr-turn-glyph" data-brand="${brand}">${modelGlyph(brand, 15)}</span>
      <span class="pr-turn-name">${leadName(view) || 'Prism'}</span>
      <span class="pr-kw-post-kind">${icon(finish ? 'check-circle' : 'infinity', 11)}<span>${t(finish ? 'kw.post.finish' : 'kw.post.update')}</span></span>
      ${!finish && b.args?.notify ? html`<span class="gp-kw-bell" title="${t('kw.notified')}" aria-label="${t('kw.notified')}">${icon('bell', 11)}</span>` : ''}
      ${at ? html`<time class="pr-kw-post-time">${fmtTime(at, getLang())}</time>` : ''}
    </div>
    <article class="pr-md pr-kw-post-body pr-selectable" data-md="${seg.key}" data-morph="skip"></article>
    ${finish && b.args?.evidence ? html`<p class="gp-kw-evidence">${icon('check-circle', 12)}<span>${t('kw.evidence', { text: clipLine(b.args.evidence, 220) })}</span></p>` : ''}
    ${finish ? verificationHtml(seg.verification) : ''}
  </section>`;
}

/** A Keep-working segment's markup and what it depends on (its node is patched only when that changes). */
function kwSeg(seg, view, quiet) {
  const lang = getLang();
  const it = { ...seg, quiet };
  switch (seg.kw) {
    case 'mark':
      return { tpl: persistMarkHtml(it), k: `${seg.persist}|${seg.blocker?.length || 0}|${lang}` };
    case 'wake': {
      const live = !seg.log && view.persistent?.status === 'working';
      return { tpl: wakeHtml(it, view, { notes: false }), k: `${seg.open}|${seg.log ? `${seg.log.steps}:${seg.log.cost_usd}:${seg.log.why?.kind}` : `live:${live}:${view.persistent?.waking?.kind || ''}`}|${seg.t}|${lang}` };
    }
    case 'rest':
      return { tpl: restHtml(it), k: `${seg.reason}|${seg.until}|${lang}` };
    case 'quiet':
      return { tpl: quietHtml(it, view, { notes: false }), k: `${seg.open}|${seg.quietN}|${seg.t}|${seg.until}|${lang}` };
    case 'post':
    case 'finish':
      return { tpl: kwPostHtml(seg, view), k: `${seg.b.rev}|${leadName(view)}|${view.session?.model || ''}|${seg.verification ? JSON.stringify(seg.verification).length : 0}|${lang}` };
    case 'answered':
      return { tpl: answeredHtml({ key: seg.key, who: leadName(view) || 'Prism', rows: seg.rows, note: seg.note }), k: `${JSON.stringify(seg.rows)}|${seg.note || ''}|${lang}` };
    case 'away':
      return { tpl: awayHtml(seg.away, view, view.id), k: `${JSON.stringify(seg.away)}|${lang}` };
    case 'pending': {
      const pend = openPending(view.persistent);
      return { tpl: html`<div class="pr-asks pr-kw-asks" data-testid="kw-requests">${pendingHtml(view, () => leadName(view) || 'Prism')}</div>`, k: `${pend.map((p) => `${p.id}:${p.expires_at}`).join(',')}#${askRevision()}|${lang}` };
    }
    default:
      return { tpl: html`<div></div>`, k: '' };
  }
}

// Turns whose file card shows every file (keyed by the foot segment).
const openChanges = new Set();

function footHtml(seg, view) {
  const ids = seg.blocks.map((b) => b.id).join(',');
  const ver = versionInfo(seg.user);
  const note = ver || seg.again ? adjustNote(seg.user) : '';
  // Written in Simplified Chinese with the 台灣繁體 display on: 原文 / 繁體.
  const simp = zhOn() && seg.blocks.some(blockSimplified);
  const orig = simp && seg.blocks.every((b) => b.zhOrig || !blockSimplified(b));
  const busy = view.running;
  // An earlier turn's other answer is for reading: the conversation went on from another.
  const viewOnly = ver && !seg.again && ver.live && ver.i !== ver.live && !isLatestFoot(seg, view);
  return html`<div class="pr-turn-foot" data-foot="${seg.key}">
    ${changesCardHtml(seg.files || [], openChanges.has(seg.key), seg.key, (data) => onChanges(data, seg.key))}
    ${seg.blocks.length || seg.again || ver
      ? html`<div class="pr-msg-actions is-ai" data-user="${seg.user?.id ?? ''}" data-blocks="${ids}">
          ${seg.blocks.length
            ? html`<button type="button" class="pr-msg-act" data-action="copy-turn" data-blocks="${ids}" data-tip="${t('msg.copy')}" data-tip-keep aria-label="${t('msg.copy')}">${icon('copy', 14)}${icon('check', 14, 'pr-ok')}</button>
              <button type="button" class="pr-msg-act" data-action="export-turn" data-blocks="${ids}" data-tip="${t('exp.message')}" data-tip-desc="${t('exp.messageTip')}" aria-label="${t('exp.message')}" data-testid="export-message">${icon('download', 14)}</button>
              ${featureOn('docs') ? html`<button type="button" class="pr-msg-act" data-action="note-turn" data-blocks="${ids}" data-tip="${t('nt.save')}" data-tip-desc="${t('nt.saveTip')}" aria-label="${t('nt.save')}" data-testid="note-message">${icon('book', 14)}</button>` : ''}`
            : ''}
          ${seg.again
            ? html`<span class="pr-regen" data-testid="regen">
                <button type="button" class="pr-msg-act" data-action="regen" data-tip="${t('rg.regen')}" data-tip-desc="${t('rg.regenTip')}" aria-label="${t('rg.regen')}" data-testid="regen-button">${icon('refresh', 14)}</button>
                <button type="button" class="pr-msg-act pr-regen-more" data-action="regen-menu" data-tip="${t('rg.more')}" aria-label="${t('rg.more')}" aria-haspopup="menu" aria-expanded="false" data-testid="regen-menu">${icon('chevron-down', 12)}</button>
              </span>`
            : ''}
          ${ver
            ? html`<span class="pr-ver" role="group" aria-label="${t('rg.version', { i: ver.i, n: ver.n })}" data-tip="${t('rg.version', { i: ver.i, n: ver.n })}" data-tip-desc="${t('rg.switchTip')}" data-testid="version-switcher">
                <button type="button" class="pr-msg-act" data-action="ver-prev" aria-label="${t('rg.prev')}" ${ver.i <= 1 || busy ? 'disabled' : ''}>${icon('chevron-left', 13)}</button>
                <span class="pr-ver-n pr-mono" data-testid="version-label">${ver.i}/${ver.n}</span>
                <button type="button" class="pr-msg-act" data-action="ver-next" aria-label="${t('rg.next')}" ${ver.i >= ver.n || busy ? 'disabled' : ''}>${icon('chevron-right', 13)}</button>
              </span>`
            : ''}
          ${simp
            ? html`<span class="pr-zh-seg" role="group" data-tip="${t('zh.toggleTip')}" data-testid="zh-toggle">
                <button type="button" data-action="zh-orig" aria-pressed="${orig}">${t('zh.original')}</button>
                <button type="button" data-action="zh-conv" aria-pressed="${!orig}">${t('zh.converted')}</button>
              </span>`
            : ''}
          ${note ? html`<span class="pr-regen-note" data-testid="regen-note">${icon('refresh', 11)}<span>${note}</span></span>` : ''}
          ${viewOnly ? html`<span class="pr-regen-note is-view" data-testid="version-view-only">${t('rg.viewOnly', { n: ver.live })}</span>` : ''}
        </div>`
      : ''}
  </div>`;
}

/** Is this foot under the conversation's latest turn? */
function isLatestFoot(seg, view) {
  const u = seg.user;
  if (!u) return false;
  const i = view.blocks.indexOf(u);
  return i >= 0 && !view.blocks.slice(i + 1).some((b) => b.kind === 'user');
}

/** What a foot shows depends on (its node is drawn again when this changes). */
function footKey(seg, view) {
  const ver = versionInfo(seg.user);
  const zh = zhOn() ? seg.blocks.map((b) => (blockSimplified(b) ? (b.zhOrig ? 'o' : 'c') : '-')).join('') : '';
  return `${seg.again}|${view.running}|${ver ? `${ver.i}/${ver.n}/${ver.live}` : ''}|${seg.user?.replies?.current?.adjust || ''}|${zh}|${isLatestFoot(seg, view)}`;
}

/** In a group conversation the lead answers: its name instead of "Prism". */
function leadName(view) {
  const g = view.group?.group;
  return g ? g.members.find((m) => m.id === g.lead)?.name || '' : '';
}

function headHtml(view) {
  const s = view.session || {};
  const brand = modelBrand(s.provider, s.model);
  const name = modelLabel(s.provider, s.model);
  // A group's lead answers with its face, name and position.
  const g = view.group?.group;
  const lead = g ? g.members.find((m) => m.id === g.lead) : null;
  return html`<div class="pr-turn-head">
    ${lead ? faceHtml(lead, { size: 22 }) : html`<span class="pr-turn-glyph" data-brand="${brand}">${modelGlyph(brand, 15)}</span>`}
    <span class="pr-turn-name">${leadName(view) || 'Prism'}</span>${lead?.title ? html`<span class="pr-turn-title">${lead.title}</span>` : ''}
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
  // A tool waiting for approval is never folded away; otherwise the run stays
  // collapsed until the user opens it (remembered on the run's first block).
  const awaiting = tools.some((b) => b.status === 'awaiting');
  const open = awaiting || first.traceOpen === true;
  return { tools, live, open, awaiting, lite: tools.length === 0 };
}

const secsSince = (t0) => (t0 ? Math.max(0, Math.round((Date.now() - t0) / 1000)) : 0);

/** What a run's head says: its title, how many steps failed, lines changed. */
function traceFacts(seg, st) {
  // A command that ran and exited non-zero isn't a failure here either (its row shows the code).
  const failed = st.tools.filter((b) => b.status === 'error' && exitOnly(b.name, b.output) == null).length;
  let title;
  if (st.live) {
    // Collapsed, the header still says what is happening right now.
    const last = seg.blocks[seg.blocks.length - 1];
    if (last.kind === 'tool') {
      const what = argsSummary(last.name, last.args).replace(/^\$ /, '');
      const s = last.status === 'running' ? secsSince(last.startedAt) : 0;
      const verb = last.status === 'awaiting' ? t('tool.awaiting') : toolVerb(last.name);
      title = `${verb} ${what.length > 64 ? `${what.slice(0, 64)}…` : what}`.trim() + (s >= 2 ? ` · ${t('think.secs', { n: s })}` : '');
    } else if (last.kind === 'reasoning' && !last.done) {
      const s = secsSince(last.startedAt);
      title = s ? t('think.live', { n: s }) : t('think.streaming');
    } else title = t('trace.working');
  } else {
    const thinks = seg.blocks.filter((b) => b.kind === 'reasoning').length;
    title = t('trace.tools', { n: st.tools.length }) + (thinks ? ` · ${t('trace.thoughts', { n: thinks })}` : '');
  }
  const { added, removed } = st.live ? { added: 0, removed: 0 } : totals(st.tools.flatMap((b) => b.changes || []));
  return { title, failed, added, removed };
}

function traceHeadHtml(seg, st) {
  const { title, failed, added, removed } = traceFacts(seg, st);
  return html`
    ${icon('chevron-down', 12, 'pr-trace-chev')}
    <span class="pr-trace-title" data-key="${st.live ? 'live' : 'done'}" data-live="${st.live}">${title}</span>
    ${failed ? html`<span class="pr-trace-bad">· ${t('trace.failed', { n: failed })}</span>` : ''}
    ${statHtml(added, removed, 'pr-trace-stat')}`;
}

/** A run's head and folding as the theme draws them (parts.js), Prism's rows
 *  inside; false: Prism's own. */
function drawSteps(node, seg, st, view) {
  const list = node.querySelector('.pr-act-list');
  const el = node.firstChild.dataset.part ? node.firstChild : null;
  let props = null;
  if (!st.lite && hasPart('steps')) {
    const { title, failed, added, removed } = traceFacts(seg, st);
    props = { label: title, open: st.open, live: st.live, awaiting: st.awaiting, failed: failed ? t('trace.failed', { n: failed }) : '', added, removed };
  }
  const act = {
    toggle: () => {
      holdPosition(node, view);
      seg.blocks[0].traceOpen = node.dataset.open !== 'true';
      schedule();
    },
  };
  if (props && el && updatePart(el, props, act)) return true;
  const next = props && drawPart('steps', props, act);
  if (next) {
    list.slot = 'body';
    next.partBody.append(list);
    node.replaceChildren(next);
    return true;
  }
  if (el) {
    const shell = groupShell(seg);
    list.removeAttribute('slot');
    shell.querySelector('.pr-act-list').replaceWith(list);
    node.replaceChildren(...shell.childNodes);
  }
  return false;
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
  // A theme's message also follows the run: no editing while Keep working goes.
  const rev = b.kind === 'user' && hasPart('message') ? `${b.rev}|${isActive(view.persistent)}` : b.rev;
  if (!entry) {
    entry = { el: enter(blockNode(b, view), b.kind === 'user'), rev };
    els.set(b.id, entry);
  } else if (entry.rev !== rev) {
    entry.el = updateNode(entry.el, b, view);
    entry.rev = rev;
  }
  return entry.el;
}

function placeAfter(parent, prev, node) {
  let want = prev ? prev.nextSibling : parent.firstChild;
  // What a theme draws of the one before stands between (theme-hooks.js): taken for a stranger, it would have every
  // element after it moved, on every frame.
  while (want && want !== node && want.dataset?.persist !== undefined) [prev, want] = [want, want.nextSibling];
  if (want !== node) {
    if (prev) prev.after(node);
    else parent.prepend(node);
  }
}

// A long conversation opens with only its latest part on the page; earlier
// segments are added in batches as the view scrolls up (the scroll position
// is kept by hand: WebKit has no scroll anchoring). Opening and every resize
// then cost the same however long the conversation is.
const WINDOW = 40;
let earlierEl = null;
let earlierIO = null;

/** Index where a window ending at the conversation's end may start: a user message at or before `i`. */
function windowStart(segments, i) {
  if (i <= 0) return 0;
  for (let k = i; k > 0; k--) if (segments[k].block?.kind === 'user') return k;
  return 0;
}

/** Index of the first segment on the page (recomputed when the view changes). */
function windowFrom(segments) {
  const at = rendered.startKey == null ? -1 : segments.findIndex((s) => s.key === rendered.startKey);
  const from = at >= 0 ? at : windowStart(segments, segments.length - WINDOW);
  rendered.startKey = segments[from]?.key ?? null;
  return from;
}

/** Make sure the segment holding block `id` is on the page. */
function showBlock(view, id) {
  const segments = segmentsOf(view);
  const at = segments.findIndex((s) => s.block?.id === id || s.blocks?.some((b) => b.id === id));
  if (at >= 0 && at < windowFrom(segments)) rendered.startKey = segments[windowStart(segments, at)].key;
}

function loadEarlier() {
  const view = activeView();
  if (!view || !rendered.segs) return;
  const segments = segmentsOf(view);
  const at = windowFrom(segments);
  if (at <= 0) return;
  rendered.startKey = segments[windowStart(segments, at - WINDOW)].key;
  const before = scrollEl.scrollHeight;
  const top = scrollEl.scrollTop;
  rendered.ready = false; // no enter animation for history
  render();
  scrollEl.scrollTop = top + (scrollEl.scrollHeight - before);
  lastTop = scrollEl.scrollTop;
  // Still near the top (short segments): keep going next frame.
  requestAnimationFrame(() => {
    if (earlierEl?.isConnected && earlierEl.getBoundingClientRect().bottom > scrollEl.getBoundingClientRect().top - 800) loadEarlier();
  });
}

function syncEarlier(on) {
  if (!on) {
    earlierEl?.remove();
    return null;
  }
  if (!earlierEl) {
    earlierEl = document.createElement('button');
    earlierEl.type = 'button';
    earlierEl.className = 'pr-earlier';
    earlierEl.dataset.action = 'load-earlier';
    earlierIO = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && requestAnimationFrame(loadEarlier), { root: scrollEl, rootMargin: '800px 0px 0px 0px' });
    earlierIO.observe(earlierEl);
  }
  if (earlierEl.textContent !== t('chat.earlier')) earlierEl.textContent = t('chat.earlier');
  if (streamEl.firstChild !== earlierEl) streamEl.prepend(earlierEl);
  return earlierEl;
}

/** The element of one segment, made or brought up to date. */
function segNode(seg, { view, els, segs, seenBlocks, seenSegs }, isLast) {
  seenSegs.add(seg.key);
  let node;
  if (seg.block) {
    seenBlocks.add(seg.block.id);
    node = ensureBlock(els, seg.block, view);
  } else if (seg.head) {
    const s = view.session || {};
    const k = `${s.provider}|${s.model}|${modelLabel(s.provider, s.model)}|${leadName(view)}`;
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
    const files = seg.files || [];
    const k = `${seg.blocks.map((b) => b.id).join(',')}|${files.map((f) => `${f.host || ''}:${f.path}:${f.added}:${f.removed}:${(f.backup && restoredBackups.has(f.backup)) || (f.note && restoredBackups.has(noteKey(f))) ? 'r' : ''}`).join(',')}|${openChanges.has(seg.key)}|${featureOn('docs')}|${getLang()}|${footKey(seg, view)}`;
    node = segs.get(seg.key);
    if (!node || node.dataset.k !== k) {
      const next = toNode(footHtml(seg, view));
      next.dataset.k = k;
      rendered.refocus = mountVersions(next, seg, view) || rendered.refocus;
      if (node) node.replaceWith(next);
      else enter(next);
      node = next;
      segs.set(seg.key, node);
    }
  } else if (seg.kw) {
    node = segs.get(seg.key);
    // History comes in still; a row keeps how it came in (a re-patch never replays it).
    const quiet = node ? node.dataset.quiet === 'true' : !rendered.ready;
    const { tpl, k } = kwSeg(seg, view, quiet);
    if (!node || node.dataset.k !== k) {
      const next = toNode(tpl);
      if (node && node.tagName === next.tagName && node.className === next.className) morphElement(node, next);
      else {
        if (node) node.replaceWith(next);
        else if (seg.kw === 'post' || seg.kw === 'finish' || seg.kw === 'answered' || seg.kw === 'pending' || seg.kw === 'away') enter(next);
        node = next;
      }
      node.dataset.k = k;
      node.dataset.quiet = String(quiet);
      segs.set(seg.key, node);
    }
    // The post's Markdown (its body is skipped by the patch).
    const md = (seg.kw === 'post' || seg.kw === 'finish') && node.querySelector('[data-md]');
    if (md) {
      const text = String(seg.kw === 'finish' ? seg.b.args.summary : seg.b.args.text);
      if (md._text !== text) {
        renderMarkdown(md, text, { streaming: false });
        md._text = text;
      }
    }
  } else if (seg.rstats) {
    node = segs.get(seg.key);
    const live = !seg.b.stats ? liveRate(view) : null;
    const line = seg.b.stats ? statsLine(seg.b.stats, { latest: seg.latest }) : live != null ? statsLine(null, { live }) : null;
    const k = line ? line.k : 'none';
    if (!node || node.dataset.k !== k) {
      const next = statsNode(node, line, seg.b.stats, live);
      next.dataset.k = k;
      if (node && node !== next) node.replaceWith(next);
      node = next;
      segs.set(seg.key, node);
    }
  } else if (seg.handoff || seg.questions) {
    node = segs.get(seg.key);
    if (!node) {
      node = document.createElement('section');
      node.className = seg.handoff ? 'pr-agents pr-handoffs' : 'pr-asks';
      enter(node);
      segs.set(seg.key, node);
    }
    const k = `${seg.handoff ? handoffKey(seg, view) : questionsKey(view)}|${getLang()}`;
    if (node.dataset.k !== k) {
      morph(node, seg.handoff ? handoffHtml(seg, view) : questionsHtml(view));
      node.dataset.k = k;
    }
    if (seg.handoff) {
      fillHandoff(node, seg, view);
      for (const b of seg.blocks) seenBlocks.add(b.id);
    }
  } else if (seg.agents) {
    node = segs.get(seg.key);
    if (!node) {
      node = document.createElement('section');
      node.className = 'pr-agents';
      node.dataset.agents = seg.key;
      enter(node);
      segs.set(seg.key, node);
    }
    const k = `${agentsKey(seg)}|${getLang()}`;
    if (node.dataset.k !== k) {
      morph(node, agentsHtml(seg));
      node.dataset.k = k;
      fillReports(node, seg);
    }
    for (const b of seg.blocks) seenBlocks.add(b.id);
  } else {
    node = segs.get(seg.key);
    if (!node) {
      node = enter(groupShell(seg));
      segs.set(seg.key, node);
    }
    const st = groupState(seg, view, isLast);
    node.dataset.live = String(st.live);
    node.dataset.lite = String(st.lite);
    node.dataset.open = String(st.open || st.lite);
    const parted = drawSteps(node, seg, st, view);
    if (!parted && !st.lite) {
      node.firstChild.setAttribute('aria-expanded', String(st.open));
      morph(node.firstChild, traceHeadHtml(seg, st));
    }
    const list = node.querySelector('.pr-act-list');
    const shown = st.open || st.lite || st.live;
    if (!parted) node.querySelector('.pr-trace-body').toggleAttribute('inert', !st.open && !st.lite);
    // A folded run's rows are built when it first opens: in a long
    // conversation they are most of the page, and every resize (sidebar,
    // inspector, workbench) would lay them out again. Rows already built
    // stay, so folding animates and reopening is instant.
    if (shown || list.firstChild) {
      let p = null;
      for (const b of seg.blocks) {
        seenBlocks.add(b.id);
        if (!shown && !els.has(b.id)) continue;
        const child = ensureBlock(els, b, view);
        placeAfter(list, p, child);
        p = child;
      }
    } else {
      for (const b of seg.blocks) seenBlocks.add(b.id);
    }
  }
  node?.classList?.toggle('pr-kw-in', !!seg.inWake);
  return node;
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
  rendered.vers ||= new Map();
  rendered.refocus = null;
  // A Keep-working run builds on the history: no editing or rewinding while it goes.
  streamEl.dataset.kw = isActive(view.persistent) ? 'active' : '';
  const all = segmentsOf(view);
  const from = windowFrom(all);
  const segments = from > 0 ? all.slice(from) : all;
  const seenBlocks = new Set();
  const seenSegs = new Set();
  let prev = syncEarlier(from > 0);
  // The live end of the turn: before the cards that wait for the person.
  let lastWork = segments.length - 1;
  while (lastWork > 0 && (segments[lastWork].questions || segments[lastWork].kw === 'pending' || segments[lastWork].kw === 'away')) lastWork--;
  const ctx = { view, els, segs, seenBlocks, seenSegs, tail: segments[lastWork] };
  const put = (node) => {
    placeAfter(streamEl, prev, node);
    prev = node;
  };
  const turns = hasPart('reply') ? turnsOf(segments, view) : null;
  streamEl.toggleAttribute('data-turns', !!turns);
  if (turns) {
    for (const [n, turn] of turns.entries()) {
      if (turn.user) {
        seenSegs.add(turn.user.key);
        seenBlocks.add(turn.user.block.id);
        put(ensureBlock(els, turn.user.block, view));
        continue;
      }
      const node = replyNode(turn, ctx, view.running && n === turns.length - 1);
      // The part failed: all of it again, Prism's own.
      if (!node) return emit('parts');
      put(node);
    }
  } else {
    segments.forEach((seg, i) => put(segNode(seg, ctx, i === lastWork)));
  }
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
  rendered.refocus?.focus({ preventScroll: true });
  // Running status line.
  let status = $('.pr-run-status', streamEl);
  const lastBlock = view.blocks[view.blocks.length - 1];
  // A streaming thinking trace already says "Thinking"; don't repeat it below.
  const thinkingNow = lastBlock?.kind === 'reasoning' && !lastBlock.done;
  // A theme's reply says it beside its name.
  if (view.running && !thinkingNow && !turns) {
    if (!status) {
      status = document.createElement('div');
      status.className = 'pr-run-status';
    }
    // Patched in place, never re-inserted: a moved or re-created node restarts
    // its CSS animations (the label's shimmer, the live dot) on every frame.
    if (streamEl.lastChild !== status) streamEl.appendChild(status);
    drawRunStatus(status, view);
  } else if (status) {
    status.remove();
  }
  rendered.ready = true;
  if (!follow && missedFrom == null) missedFrom = view.blocks.length;
  pin();
  syncJump(view);
}

// ── A whole reply (the theme's `reply` part) ────────────────────────────────
// Everything the agent did for one prompt is one element. What Prism renders
// itself (Markdown, subagent cards, questions …) stays in the page, in that
// element's `partBody`, at the slot the part names.

/** The segments as turns: each prompt, then everything that answered it. */
function turnsOf(segments, view) {
  const turns = [];
  let reply = null;
  let user = 'top';
  for (const seg of segments) {
    if (seg.block?.kind === 'user') {
      turns.push({ user: seg });
      reply = null;
      user = seg.block.id;
      continue;
    }
    if (!reply) turns.push((reply = { key: `R${user}`, segs: [] }));
    reply.segs.push(seg);
  }
  // Just sent: the reply is there, with its status, before its first block.
  if (view.running && !reply && turns.length) turns.push({ key: `R${user}`, segs: [] });
  return turns;
}

/** The element showing block `id`: in the page, or inside a theme's reply. */
function blockElement(id) {
  const own = streamEl.querySelector(`[data-block="${id}"]`);
  if (own) return own;
  for (const el of streamEl.querySelectorAll(':scope > [data-part="reply"]')) {
    const found = el.partFind?.(id);
    if (found) return found;
  }
  return null;
}

/** A turn's element, drawn again only when what the part shows changed. */
function replyNode(turn, ctx, live) {
  const { segs, seenSegs } = ctx;
  seenSegs.add(turn.key);
  const { props, kids } = replyModel(turn, ctx, live);
  // (A row or a thought stands for itself in the key by what changed in it.)
  const k = JSON.stringify(props, (_, v) => v?.ck ?? v);
  let node = segs.get(turn.key);
  if (!node) {
    node = drawPart('reply', props, replyActs(turn.key));
    if (!node) return null;
    enter(node);
    segs.set(turn.key, node);
  } else if (node._k !== k && !updatePart(node, props, replyActs(turn.key))) return null;
  node._k = k;
  node._segs = turn.segs;
  const host = node.partBody;
  let prev = null;
  for (const [name, el] of kids) {
    if (el.slot !== name) el.slot = name;
    placeAfter(host, prev, el);
    prev = el;
  }
  while (prev ? prev.nextSibling : host.firstChild) (prev ? prev.nextSibling : host.firstChild).remove();
  return node;
}

/** What the part's buttons do; the turn is looked up when one is pressed. */
function replyActs(key) {
  const view = () => activeView();
  const segs = () => rendered.segs.get(key)?._segs || [];
  const foot = (k) => segs().find((s) => s.key === k);
  const block = (id) => view()?.blocks.find((x) => x.id === id);
  const toggled = (el) => el && holdPosition(el, view());
  return {
    toggle: (id, el) => {
      const b = block(id);
      if (!b) return;
      toggled(el);
      toggleBlock(b);
    },
    run: (id, open, el) => {
      const b = block(id);
      if (!b) return;
      toggled(el);
      b.traceOpen = open;
      schedule();
    },
    translate: (id) => block(id) && translateBlock(view(), block(id)),
    original: (id) => {
      const b = block(id);
      if (!b) return;
      b.zhOrig = !b.zhOrig;
      b.rev++;
      schedule();
    },
    restore: (id) => block(id) && restoreCheckpoint(view(), block(id).checkpoint),
    copyNotice: (id) => {
      const b = block(id);
      return b && copyText(`${b.text}\n\n${b.more || ''}`.trim());
    },
    url: (url) => emit('open-url', { url }),
    copy: (k) => {
      const blocks = foot(k)?.blocks || [];
      const text = textOf(blocks);
      return copyText(blocks.some(showsZh) ? zhMarkdown(text) : text);
    },
    export: (k) => exportMessage(textOf(foot(k)?.blocks || []), view().id),
    regen: (k) => foot(k)?.user && regenerate(view(), foot(k).user),
    regenMenu: (k, btn) => foot(k)?.user && openAdjustMenu(btn, view(), foot(k).user),
    version: (k, i, el) => {
      const u = foot(k)?.user;
      if (!u) return;
      toggled(el);
      stepVersion(view(), u, i - versionsProps(u).index);
    },
    zh: (k, orig) => setZh(foot(k)?.blocks || [], orig),
  };
}

/** The actions under a turn (or under a wake inside it), as data. */
function footActions(seg, view) {
  const u = seg.user;
  const ver = versionInfo(u);
  const versions = ver ? versionsProps(u, { disabled: view.running }) : null;
  if (!seg.blocks.length && !seg.again && !versions) return null;
  const simp = zhOn() && seg.blocks.some(blockSimplified);
  return {
    key: seg.key,
    copy: seg.blocks.length > 0,
    regen: !!seg.again,
    versions,
    zh: !simp ? '' : seg.blocks.every((b) => b.zhOrig || !blockSimplified(b)) ? 'orig' : 'conv',
    note: ver || seg.again ? adjustNote(u) : '',
    viewOnly: ver && !seg.again && ver.live && ver.i !== ver.live && !isLatestFoot(seg, view) ? t('rg.viewOnly', { n: ver.live }) : '',
  };
}

// Rows and thoughts are made once for each change of their block: a finished
// one costs nothing while the rest streams, and keeps its identity.
const made = new WeakMap();
function once(b, k, make) {
  // (Made again for another theme's parts and another language.)
  const ck = `${k}.${partsGen}.${getLang()}`;
  let rec = made.get(b);
  if (!rec || rec.ck !== ck) made.set(b, (rec = { ...make(), ck }));
  return rec;
}

function thoughtRow(b) {
  return once(b, `r${b.rev}.${thinkLabel(b)}`, () => {
    const p = reasoningProps(b);
    const showTr = !!(b.translation && b.showTranslation);
    const done = b.done && !!p.text.trim();
    const actions = [];
    if (done) actions.push({ id: b.translation ? 'show' : 'translate', label: b.translating ? t('think.translating') : showTr ? t('think.original') : b.translation ? t('think.translated') : t('think.translate'), disabled: !!b.translating });
    if (done && !showTr && zhOn() && blockSimplified(b)) actions.push({ id: 'zh', label: b.zhOrig ? t('zh.converted') : t('zh.original') });
    return { kind: 'reasoning', id: b.id, label: p.label, content: p.text, active: !b.done, open: !!b.open, actions, translated: done && showTr ? t('think.translated') : '' };
  });
}

const DIFF_LINES = 400;

/** A change's diff as lines with a tone. */
function diffLines(diff) {
  if (!diff) return [];
  return diff.replace(/\n$/, '').split('\n').filter((l) => !/^(\+\+\+|---) /.test(l)).slice(0, DIFF_LINES).map((text, i) => ({ id: String(i), text, tone: text[0] === '+' ? 'add' : text[0] === '-' ? 'del' : 'context' }));
}

function toolRow(b) {
  // What is folded in a row is made when it first opens.
  if (b.open) b.detailBuilt = true;
  return once(b, `t${b.rev}.${b.status}.${!!b.open}.${b.job?.status || ''}.${b.job?.url || ''}.${!!b.job?.stopping}`, () => {
    const p = toolProps(b);
    const built = !!b.detailBuilt;
    const shell = b.name === 'shell' || b.name === 'ssh_exec';
    // A search that answered shows its pages, not its raw arguments and text.
    const hosted = b.name === 'web_search' && b.status === 'ok';
    const summary = p.target.replace(/^\$ /, '');
    const command = shell ? summary : '';
    const files = (b.changes || []).map((c, i) => ({ id: `${b.id}.${i}`, file: c.path, additions: c.added || 0, deletions: c.removed || 0, lines: diffLines(c.diff) }));
    // The arguments, unless the row already says all of them.
    const bare = shell && Object.keys(b.args || {}).every((k) => k === 'command' || k === 'host');
    return {
      kind: 'tool',
      id: b.id,
      verb: p.label,
      summary: [p.host, summary, p.sources, p.job].filter(Boolean).join(' · '),
      icon: p.icon,
      status: p.status,
      statusText: p.statusText,
      duration: p.duration,
      built,
      command: built ? command : '',
      output: built && !hosted ? p.output : '',
      args: built && !hosted && !bare ? `${t('tool.args')} · ${b.name}\n${p.input}` : '',
      truncated: built && p.truncated ? t('tool.truncated') : '',
      files: built ? files : files.map((f) => ({ ...f, lines: [] })),
      extra: built ? p.extra : '',
      outputLabel: t('tool.output'),
      open: !!b.open,
    };
  });
}

function checkpointRow(b) {
  return once(b, `c${b.rev}`, () => {
    const cp = b.checkpoint;
    return { kind: 'checkpoint', id: b.id, verb: t('notice.checkpoint'), summary: `${cp.label} · ${fmtTime(cp.created_at, getLang())}`, icon: icon('git-branch', 14).s, restore: t('notice.restore') };
  });
}

const noticeRow = (b) => once(b, `n${b.rev}`, () => ({ id: b.id, level: b.level, text: b.key ? t(b.key, b.vars) : b.text, more: b.more || '' }));

const rowOf = (b) => (b.kind === 'tool' ? toolRow(b) : b.kind === 'checkpoint' ? checkpointRow(b) : thoughtRow(b));

/** A run of thinking and tools: one timeline; a lone thought stands by itself. */
function runItems(seg, view, isLast) {
  const st = groupState(seg, view, isLast);
  if (st.lite) {
    return seg.blocks.map((b) => (b.kind === 'checkpoint' ? { type: 'run', id: `g${b.id}`, key: b.id, rows: [rowOf(b)], single: true } : { type: 'reasoning', id: `r${b.id}`, row: rowOf(b) }));
  }
  const first = seg.blocks[0];
  // Open while it runs in front of the person, and it stays so: nothing folds under the eyes.
  if (st.live) first.seenLive = true;
  const open = st.awaiting || (first.traceOpen ?? !!first.seenLive);
  const single = seg.blocks.length === 1;
  if (open) first.built = true;
  // A folded run's rows are made when it first opens.
  const rows = single || first.built ? seg.blocks.map(rowOf) : [{ kind: 'stub', id: first.id, ck: 'stub' }];
  const { title, failed, added, removed } = traceFacts(seg, { ...st, live: st.live && !open });
  const summary = [title, failed ? t('trace.failed', { n: failed }) : '', added || removed ? `+${added} −${removed}` : ''].filter(Boolean).join(' · ');
  return [{ type: 'run', id: seg.key, key: first.id, rows, single, open, live: st.live, summary }];
}

function replyModel(turn, ctx, live) {
  const { view, els, seenBlocks, seenSegs } = ctx;
  const items = [];
  const kids = [];
  const sources = new Map();
  let head = false;
  let stats = null;
  let foot = null;
  rendered.own ||= new Map();
  const slot = (name, el, extra) => {
    kids.push([name, el]);
    if (extra) items.push({ id: name, ...extra });
  };
  /** An element of this turn's own, patched when its markup changes. */
  const own = (name, tpl) => {
    let el = rendered.own.get(name);
    if (!el) rendered.own.set(name, (el = document.createElement('div')));
    if (el._tpl !== tpl.s) morph(el, tpl);
    el._tpl = tpl.s;
    return el;
  };
  // The turn's last foot goes under the whole reply.
  const last = turn.segs.filter((s) => s.foot).pop();
  const main = last && turn.segs.slice(turn.segs.indexOf(last) + 1).every((s) => s.questions || s.kw === 'pending' || s.kw === 'away') ? last : null;
  turn.segs.forEach((seg) => {
    const isLast = seg === ctx.tail;
    const wake = !!seg.inWake;
    if (seg.head) head = true;
    else if (seg.rstats) stats = seg;
    else if (seg.block) {
      const b = seg.block;
      seenSegs.add(seg.key);
      seenBlocks.add(b.id);
      if (b.kind === 'notice') items.push({ type: 'notice', id: `b${b.id}`, row: noticeRow(b), wake });
      else slot(`b${b.id}`, ensureBlock(els, b, view), { type: b.kind === 'text' ? 'text' : 'node', wake });
    } else if (seg.group) {
      for (const b of seg.blocks) {
        seenBlocks.add(b.id);
        if (b.kind !== 'tool') continue;
        for (const s of webSources(b)) sources.set(s.url, s);
      }
      for (const it of runItems(seg, view, isLast)) {
        items.push({ ...it, wake });
        // What Prism adds inside an open call: files to open, a background job, a search's pages.
        for (const r of it.rows || []) if (r.extra) slot(`x${r.id}`, own(`x${r.id}`, html`${raw(r.extra)}`));
      }
    } else if (seg.foot) {
      const files = seg.files || [];
      if (files.length) {
        const name = `c${seg.key}`;
        const el = own(name, html`${changesCardHtml(files, openChanges.has(seg.key), seg.key, (data) => onChanges(data, seg.key))}`);
        el.dataset.foot = seg.key;
        slot(name, el, { type: 'node', wake });
      }
      const actions = footActions(seg, view);
      if (seg === main) foot = actions;
      else if (actions) items.push({ type: 'actions', id: `a${seg.key}`, actions, wake });
    } else {
      slot(`s${seg.key}`, segNode(seg, ctx, isLast), { type: 'node', wake });
    }
  });
  const s = view.session || {};
  const g = view.group?.group;
  const lead = g ? g.members.find((m) => m.id === g.lead) : null;
  if (lead) kids.push(['face', own(`face:${turn.key}`, html`${faceHtml(lead, { size: 28 })}`)]);
  let status = null;
  if (live) {
    const p = runStatus(view);
    if (p.label === '…') p.label = t('run.responding');
    const busy = items.some((it) => (it.type === 'reasoning' && it.row.active) || (it.type === 'run' && it.live && (it.open || !it.single)) || it.rows?.some((r) => r.active)) || (isSpawn(view.blocks[view.blocks.length - 1]) && !!runningLabel(view));
    status = { ...p, active: p.phase !== 'waiting', quiet: busy && p.phase !== 'waiting' };
  }
  let numbers = null;
  if (stats) {
    const rate = !stats.b.stats ? liveRate(view) : null;
    const p = stats.b.stats ? replyStatsProps(stats.b.stats) : rate != null ? replyStatsProps(null, { live: rate }) : null;
    if (p) numbers = { ...p, latest: !p.live && !stats.latest ? false : true, details: stats.b.stats ? statsTip(stats.b.stats).split('\n').map((r) => r.split('\t')) : [], tip: t('rs.tipTitle') };
  }
  const props = {
    id: turn.key,
    bare: !head && !live,
    face: !!lead,
    name: leadName(view) || 'Prism',
    title: lead?.title || '',
    model: s.model ? { name: modelLabel(s.provider, s.model), icon: modelLogo(s.provider, s.model, 12).s, tip: s.provider ? `${s.provider} / ${s.model}` : s.model } : null,
    status,
    items,
    foot,
    stats: numbers,
    sources: [...sources.values()].map((x, i) => ({ id: String(i), name: x.title || x.url, href: x.url, domain: hostName(x.url) })),
    labels: replyLabels(),
  };
  return { props, kids };
}

const hostName = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return u; } };

function replyLabels() {
  return {
    running: t('tool.running'),
    completed: t('tool.ok'),
    failed: t('tool.error'),
    denied: t('tool.denied'),
    awaiting: t('tool.awaiting'),
    nonzero: t('tool.nonzero'),
    addedLine: t('approval.added'),
    removedLine: t('approval.removed'),
    thinking: t('think.streaming'),
    copy: t('msg.copy'),
    copied: t('msg.copied'),
    export: t('exp.message'),
    regen: t('rg.regen'),
    regenMore: t('rg.more'),
    original: t('zh.original'),
    converted: t('zh.converted'),
    zhTip: t('zh.toggleTip'),
    sources: (n) => t('web.sources', { n }),
    showDiff: (file) => t('chg.openDiff', { p: file }),
    details: t('perr.details'),
    copyNotice: t('notice.copy'),
  };
}

// ── Auto-follow + jump-to-latest pill ───────────────────────────────────────
// One mechanism: `follow` says whether the view sticks to the bottom; pin()
// is the only place that scrolls for it (after a render, and from a
// ResizeObserver when content grows on its own — an expanded thinking block,
// images, fonts). Only a user gesture (wheel / keys / touch / scrollbar drag)
// that moves the view up turns following off, so programmatic scrolls and
// content that shrinks never do. Scrolling back down to the bottom, sending,
// or the pill turn it back on.
const AT_BOTTOM = 32;
let follow = true;
let lastTop = 0;
let intentAt = 0;
let dragging = false;
let missedFrom = null; // view.blocks.length when following stopped
let jumpEl = null;

const gapOf = () => scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
const reducedMotion = () =>
  matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';

function pin() {
  if (!follow || !activeView()) return;
  const top = scrollEl.scrollHeight - scrollEl.clientHeight;
  if (top > scrollEl.scrollTop) scrollEl.scrollTop = top;
  lastTop = scrollEl.scrollTop;
}

function setFollow(on) {
  follow = on;
  missedFrom = on ? null : activeView()?.blocks.length ?? 0;
  syncJump(activeView());
}

/** Does the wheel land in an inner scroller that can still move up itself? */
function innerCanScrollUp(target) {
  for (let el = target; el && el !== scrollEl; el = el.parentElement) {
    if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight) {
      const oy = getComputedStyle(el).overflowY;
      if (oy === 'auto' || oy === 'scroll') return true;
    }
  }
  return false;
}

function syncJump(view) {
  if (!jumpEl) return;
  const show = !follow && !!view && gapOf() > AT_BOTTOM;
  // What arrived since following stopped (new answer / thinking / tool blocks).
  const n = show && missedFrom != null ? view.blocks.slice(missedFrom).filter((b) => b.kind !== 'user').length : 0;
  const label = n ? t('chat.jumpNew', { n }) : t('chat.jump');
  if (jumpEl.dataset.label !== label) {
    jumpEl.dataset.label = label;
    setHtml(jumpEl, html`${icon('chevron-down', 13)}<span>${t('chat.jump')}</span>${n ? html`<span class="pr-jump-n">${n}</span>` : ''}`);
    jumpEl.setAttribute('aria-label', label);
  }
  jumpEl.dataset.show = String(show);
  jumpEl.dataset.fresh = String(n > 0);
}

/** To the person's own message before (-1) or after (1) the one in view. */
export function stepTurn(by) {
  if (!scrollEl || !activeView()) return;
  const top = scrollEl.getBoundingClientRect().top;
  const rows = [...streamEl.querySelectorAll('[data-part="message"], .ag-v2-turn-user')].filter((e) => e.getClientRects().length);
  const at = rows.map((e) => e.getBoundingClientRect().top - top - 16);
  const i = by < 0 ? at.findLastIndex((y) => y < -4) : at.findIndex((y) => y > 4);
  if (i < 0) return by > 0 ? jumpEl?.click() : undefined;
  setFollow(false);
  scrollEl.scrollTo({ top: scrollEl.scrollTop + at[i], behavior: reducedMotion() ? 'auto' : 'smooth' });
}

function initScrollPin() {
  initQuoteBar(scrollEl, quoteInComposer);
  const wrap = document.getElementById('composer-wrap');
  if (wrap) {
    jumpEl = document.createElement('button');
    jumpEl.type = 'button';
    jumpEl.className = 'pr-jump';
    jumpEl.dataset.show = 'false';
    jumpEl.dataset.testid = 'jump-latest';
    jumpEl.addEventListener('click', () => {
      setFollow(true);
      const top = scrollEl.scrollHeight - scrollEl.clientHeight;
      if (reducedMotion()) scrollEl.scrollTop = top;
      else scrollEl.scrollTo({ top, behavior: 'smooth' });
    });
    wrap.appendChild(jumpEl);
    // (A theme's arrows beside it.)
    wrap.addEventListener('click', (e) => {
      const step = closestOf(e, '[data-turn-step]');
      if (step) stepTurn(+step.dataset.turnStep);
    });
    syncJump(null);
    onLang(() => {
      delete jumpEl.dataset.label;
      syncJump(activeView());
    });
  }
  const ro = new ResizeObserver(() => {
    pin();
    syncJump(activeView());
  });
  ro.observe(streamEl);
  ro.observe(scrollEl);
  const intent = () => (intentAt = performance.now());
  scrollEl.addEventListener(
    'wheel',
    (e) => {
      intent();
      if (e.deltaY < 0 && follow && scrollEl.scrollTop > 0 && !innerCanScrollUp(e.target)) setFollow(false);
    },
    { passive: true },
  );
  scrollEl.addEventListener('touchmove', intent, { passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.target.closest?.('textarea, input, select, [contenteditable="true"]')) return;
    if (['ArrowUp', 'PageUp', 'Home', 'ArrowDown', 'PageDown', 'End', ' '].includes(e.key)) intent();
  });
  // A press on the scroll container itself is its scrollbar.
  scrollEl.addEventListener('pointerdown', (e) => {
    if (e.target === scrollEl) dragging = true;
  });
  addEventListener('pointerup', () => (dragging = false));
  scrollEl.addEventListener(
    'scroll',
    () => {
      const top = scrollEl.scrollTop;
      const up = top < lastTop;
      lastTop = top;
      const gap = gapOf();
      const byUser = dragging || performance.now() - intentAt < 300;
      if (follow) {
        if (up && byUser && gap > AT_BOTTOM) setFollow(false);
      } else if (!up && gap <= AT_BOTTOM) {
        setFollow(true);
      } else syncJump(activeView());
    },
    { passive: true },
  );
}

// ── A message search result (⌘K) ────────────────────────────────────────────

/**
 * Show the message a search found: the block of record message `mi` (a
 * reopened conversation), else the `nth` block whose text holds `q` (one
 * whose blocks came live). It is scrolled to, flashed, and the words marked.
 */
export function revealFind(view, { mi, nth = 0, q = '', role = '' }) {
  const kinds = role === 'user' ? ['user'] : role === 'assistant' ? ['text'] : ['user', 'text'];
  const needle = String(q).toLowerCase();
  const has = (x) => !needle || String(x.text || '').toLowerCase().includes(needle);
  let b = view.blocks.find((x) => x.mi === mi && kinds.includes(x.kind) && has(x)) || view.blocks.find((x) => x.mi === mi && kinds.includes(x.kind));
  if (!b && needle) {
    const hits = view.blocks.filter((x) => kinds.includes(x.kind) && has(x));
    b = hits[nth] || hits[0];
  }
  if (!b) return null;
  emit('reveal-block', b.id);
  markFind(b.id, q);
  return b.id;
}

let findT = 0;
/** Mark `q` in block `id` for a few seconds (CSS Custom Highlight; nothing where it is missing). */
function markFind(id, q) {
  if (!q || !globalThis.CSS?.highlights || typeof Highlight === 'undefined') return;
  setTimeout(() => {
    const el = document.querySelector(`#stream [data-block="${id}"]`);
    if (!el) return;
    // A converted answer shows the words in 台灣繁體.
    const needles = [...new Set([q, el.dataset.zh === 'true' ? zhProse(q) : q].map((x) => x.toLowerCase()))];
    const ranges = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const hay = n.nodeValue.toLowerCase();
      for (const needle of needles) {
        for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
          const r = new Range();
          r.setStart(n, at);
          r.setEnd(n, Math.min(n.nodeValue.length, at + needle.length));
          ranges.push(r);
        }
      }
    }
    if (!ranges.length) return;
    CSS.highlights.set('pr-find', new Highlight(...ranges));
    clearTimeout(findT);
    findT = setTimeout(() => CSS.highlights.delete('pr-find'), 5000);
  }, 160);
}

/** Something else moved the view on purpose (e.g. the inspector jumped to a step). */
export function stopFollowing() {
  setFollow(false);
}

export function scrollToBottom() {
  setFollow(true);
  scrollEl.scrollTop = scrollEl.scrollHeight;
  lastTop = scrollEl.scrollTop;
}

// ── Plan dock (above composer) ──────────────────────────────────────────────

/** In progress: a half-filled ring in the text color (not a coloured dot), so
 *  several steps running at once (subagents) stay quiet. */
export const HALF_RING = '<svg class="pr-plan-half" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5.6" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M7 3.6a3.4 3.4 0 0 1 0 6.8z" fill="currentColor"/></svg>';

export function planIcon(s) {
  if (s === 'completed') return icon('check-circle', 13);
  if (s === 'in_progress') return raw(HALF_RING);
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

// The sheet rises out of the box by opening its own room above it (height and
// the 20 px it tucks behind the box), so the conversation above moves up with
// it instead of jumping; it sinks back the same way.
function showDock(on) {
  const shown = !planDock.hidden && planDock.dataset.leaving !== 'true';
  if (on && !shown) {
    planDock.hidden = false;
    delete planDock.dataset.leaving;
    reveal(planDock, true, { fade: false, ms: [320, 200] });
  } else if (!on && shown) {
    planDock.dataset.leaving = 'true';
    reveal(planDock, false, {
      fade: false,
      ms: [320, 200],
      done: () => {
        if (planDock.dataset.leaving === 'true') {
          planDock.hidden = true;
          delete planDock.dataset.leaving;
        }
      },
    });
  }
}

function renderPlanDock() {
  const view = activeView();
  const items = view?.plan || [];
  if (!items.length || state.view !== 'chat') {
    stopReveal(planDock);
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
  const alsoLive = Math.max(0, items.filter((i) => i.status === 'in_progress').length - 1);
  if (drawDock({ items, done, phase, current, alsoLive })) return showDock(true);
  const lead = allDone
    ? html`<span class="pr-pd-ico is-done">${icon('check', 12)}</span><span class="pr-pd-text">${t('plan.allDone', { n: items.length })}</span>`
    : html`<span class="pr-pd-ico">${view.running ? html`<span class="pr-pd-ring"></span>` : icon('history', 12)}</span>
        <span class="pr-pd-text ${view.running ? 'is-live' : ''}" data-key="cur-${current?.step || ''}">${current?.step || t('plan.title')}</span>
        ${alsoLive ? html`<span class="pr-pd-more" title="${t('plan.alsoLive', { n: alsoLive })}">+${alsoLive}</span>` : ''}`;
  if (planDock.firstElementChild?.dataset.part) planDock.replaceChildren();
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

/** The dock as the theme draws it; false: Prism's own. */
function drawDock({ items, done, phase, current, alsoLive }) {
  if (!hasPart('plan')) return false;
  const open = planDock.dataset.open === 'true';
  // A finished plan's line says how long it took, when that is known.
  const g = phase === 'done' ? planHistory(activeView()).at(-1) : null;
  const props = {
    state: phase,
    open,
    current: phase === 'done' ? '' : `${current?.step || t('plan.title')}${alsoLive ? ` +${alsoLive}` : ''}`,
    elapsedMs: g?.startedAt && g.endedAt > g.startedAt ? g.endedAt - g.startedAt : null,
    done,
    total: items.length,
    items: planRows(items, phase),
    labels: planLabels(items, phase),
  };
  const act = {
    toggle: () => {
      planDock.dataset.open = planDock.dataset.open === 'true' ? 'false' : 'true';
      renderPlanDock();
    },
  };
  const el = planDock.firstElementChild;
  if (el?.dataset.part === 'plan' && updatePart(el, props, act)) return true;
  const next = drawPart('plan', props, act);
  if (next) planDock.replaceChildren(next);
  return !!next;
}

export { renderPlanDock };
