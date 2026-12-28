// Composer: input (IME-safe Enter), send / interject / stop, model pill
// (periodic picker), effort tag, build/plan toggle, approval-policy menu,
// telemetry (tok/s, cost), the context ring and file attachments (paperclip,
// drag-drop — DOM files in the browser, paths on Tauri — and paste; see
// attachments.js). Images for a model that cannot see them stop at an inline
// notice before sending. Keep working: switched on from the + menu, it makes
// the message a standing order; while it is on, one quiet chip in the toolbar
// holds the optional done-when and the run's limits in its popover
// (keep-chip.js); while a run goes, a quiet row at the top of the box says
// where it stands and holds its controls.
// DOM structure and class names derived from Obsidian Prism workbench/app.js
// (https://github.com/RMvdesi/obsidian-prism, Copyright (C) 2026 RMvdesi, GPL-3.0);
// modified for the Prism desktop app, 2026-11-28 to 2026-12-28.

import { state, activeView, emit, on } from './state.js';
import { html, setHtml, morph, $, fmtUsd, modelBrand, lsGet, lsSet, easeSize, reveal, stopReveal, still } from './util.js';
import { icon, modelGlyph, modelLogo } from './icons.js';
import { t, onLang } from './i18n.js';
import { current, setMode, setPolicy } from './session.js';
import { togglePicker, closePicker, isPickerOpen, modelLabel, loadModels } from './picker.js';
import { ctxTriggerHtml, toggleVial, closeVial, isVialOpen, refreshVial } from './vial.js';
import { loadJobs } from './background.js';
import { folderLabel, folderMenuHtml, projectFor, currentProject, projectPage, draftFolder, composerShown, isScratch } from './projects.js';
import { sweep } from './motion.js';
import { levelsFor, nearest, GENERIC_LEVELS, modelInfo } from './reasoning.js';
import { effortLabel } from './effort.js';
import { createEditor } from './editor.js';
import { togglePlusMenu, closePlusMenu } from './plus-menu.js';
import { transport } from './transport.js';
import { mentionables } from './groups.js';
import { noteMentions } from './docs/names.js';
import { pending, readFile, readPath, compose, parseMessage, clipIcon, imageIcon, MAX_FILES } from './attachments.js';
import { attachedIds, hostById, statusOf, toneOf, stateText, labelOf, toggleAttached, connectHost, disconnectHost, hostState } from './hosts.js';
import { isActive, kwAct } from './persist.js';
import { keepRowHtml, rowRunOf, reviewPending } from './persist-rows.js';
import { initDictation, canDictate, dictating, startDictation, finishDictation, cancelDictation, settleDictation } from './dictation.js';
import { plusKeyHtml, sendKeyHtml } from './composer-parts.js';
import { approvalHint } from './approval.js';
import { keepChipHtml, openKeepPop, closeKeepPop, isKeepPopOpen, syncKeepPop, chatLimitDefaults, limitsChipText } from './keep-chip.js';

const POLICIES = ['always_ask', 'dangerous_only', 'full_auto'];
// Same icon language as the settings page's policy cards.
const policyIcon = (p, s = 14) => icon(p === 'always_ask' ? 'shield-check' : p === 'dangerous_only' ? 'shield-alert' : 'bolt', s);
let els = {};
let menu = null;
let folderOpen = false;
let hostOpen = null; // id of the host chip whose card is open
let editor = null;
// Per-conversation drafts ('new' = the home composer); kept across restarts.
const drafts = lsGet('drafts', {}) || {};
let draftKey = null;
const sentLog = [];
// Attached files per conversation draft (in memory only; file contents are
// not written to localStorage).
const fileDrafts = new Map();
let visionNote = null; // { verdict: false|null } while the "model can't see images" notice is up
// Keep working: on or off, the done-when and the limits chosen (else the
// defaults) per draft ('new' = the home composer), and which of the row's
// menus is open.
const keepOn = new Map();
const keepDone = new Map();
const keepLim = new Map();
let kwPop = null;
// When the box last changed hands (another conversation, or home): the row and
// the chip of the new one come in with it, still, for a moment (its run may
// load a beat later); after that they open and fold their room. Sending from
// home carries the box over to the new conversation: no swap.
let boxFor = null; // the draft the box last painted
let swappedAt = 0;
let carried = null; // the draft that was just sent
/** Which draft the box holds: a conversation's, a project page's, or the new chat's. */
const draftOf = () => state.activeId || (projectPage() ? `project:${state.projectPage}` : 'new');
function paint(fn) {
  const key = draftOf();
  if (key !== boxFor) {
    if (!(carried && boxFor === carried)) swappedAt = performance.now();
    carried = null;
    boxFor = key;
  }
  return performance.now() - swappedAt > 500 ? fn() : still(fn);
}
let draftTimer = 0;
function saveDrafts() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    for (const k of Object.keys(drafts)) if (!drafts[k]) delete drafts[k];
    lsSet('drafts', drafts);
  }, 400);
}

export function initComposer(root, { onSend, onStop }) {
  els.root = root;
  setHtml(
    root,
    html`
      <div class="ag-v2-composer-wrap" id="composer-wrap">
        <div class="pr-plan-dock" id="plan-dock" hidden></div>
        <div class="ag-v2-mascot-stage" data-mascot-stage="true" data-floating="true" id="mascot-stage"></div>
        <div class="ag-prism-rim pr-composer" data-prism-tier="1" data-testid="agent-input-box" id="input-box">
          <div class="pr-drop-veil" aria-hidden="true"><span>${clipIcon(15)}${t('att.drop')}</span></div>
          <div class="pr-kw-slot" id="kw-slot"></div>
          <div class="pr-attach-note" id="attach-note" role="alert" hidden></div>
          <div class="pr-attach-row" id="attach-row" hidden></div>
          <div class="pr-editor ag-v2-scroll" id="composer-editor">
            <textarea class="ag-v2-composer-input pr-input pr-seg-text pr-composer__input" id="composer-input" rows="1" spellcheck="false"></textarea>
          </div>
          <div class="pr-composer__bar" data-testid="input-box-bottom-toolbar">
            <div class="ag-v2-toolbar-left" id="tb-left"></div>
            <div class="ag-v2-toolbar-right" id="tb-right"></div>
          </div>
        </div>
        <div class="pr-composer-meta" id="composer-meta"></div>
        <input type="file" id="attach-input" multiple hidden tabindex="-1" aria-hidden="true" />
      </div>`,
  );
  els.wrap = $('#composer-wrap', root);
  els.input = $('#composer-input', root);
  els.left = $('#tb-left', root);
  els.right = $('#tb-right', root);
  els.planDock = $('#plan-dock', root);
  els.mascot = $('#mascot-stage', root);
  els.meta = $('#composer-meta', root);
  els.box = $('#input-box', root);
  els.note = $('#attach-note', root);
  els.file = $('#attach-input', root);
  els.kw = $('#kw-slot', root);
  on('active', () => loadJobs());
  on('turn-complete', () => loadJobs());

  draftKey = draftOf();
  editor = createEditor({
    host: $('#composer-editor', root),
    attachRow: $('#attach-row', root),
    first: els.input,
    onChange: () => {
      renderRight();
      const v = editor.value();
      emit('typing', v);
      drafts[draftKey] = v;
      saveDrafts();
    },
    onSubmit: () => send(),
    commands: slashCommands,
    skills: skillList,
    mentions: (q) => [...mentionables().filter((m) => m.id.toLowerCase().includes(q)), ...noteMentions(q)],
    onFiles: (list) => addFiles(list),
    imageWarn: () => visionOf() !== true,
  });
  editor.setHistory(() => {
    const v = activeView();
    const mine = v ? v.blocks.filter((b) => b.kind === 'user').map((b) => parseMessage(b.text).prompt).filter(Boolean) : [];
    return mine.length ? mine : sentLog;
  });
  on('notes', () => editor.refreshNotes());
  if (drafts[draftKey]) editor.setValue(drafts[draftKey], { focus: false });
  // ⇧Tab toggles Build / Plan (inside a code block it dedents instead).
  els.input.closest('#composer-editor').addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && e.shiftKey && !e.target.closest('.pr-code-seg')) {
      e.preventDefault();
      setMode((current().mode || 'build') === 'build' ? 'plan' : 'build');
    }
  });

  // `vision`: how to treat images for a model that may not see them —
  // undefined (ask first), 'send' (send anyway), 'drop' (send without them).
  const send = async ({ vision } = {}) => {
    const prompt = editor.value();
    const files = editor.files();
    if (files.some((f) => f.status === 'loading')) return;
    const ready = files.filter((f) => f.status === 'ready');
    if (!prompt && !ready.length) return;
    if (!vision && ready.some((f) => f.cat === 'image')) {
      const verdict = await visionVerdict();
      if (verdict !== true) {
        showVisionNote(verdict);
        return;
      }
    }
    const msg = compose(prompt, files, { withImages: vision !== 'drop' });
    if (!msg.text && !msg.images.length) return;
    if (prompt) sentLog.push(prompt);
    hideVisionNote({ fold: true });
    // A long draft empties: the box eases down to one line instead of jumping.
    const typed = $('#composer-editor', els.root);
    const h0 = typed.offsetHeight;
    editor.clear();
    easeSize(typed, h0);
    delete drafts[draftKey];
    fileDrafts.delete(draftKey);
    saveDrafts();
    const meta = { title: prompt || ready.find((f) => f.cat !== 'image' || vision !== 'drop')?.name || '', images: msg.images, imageMeta: msg.imageMeta };
    // Keep working: the message is the standing order (a run already going hears it as a message).
    if (keepWanted()) {
      // The run's own limits travel with it (the engine falls back to its
      // defaults). A self-hosted model is bounded by time only, as it was.
      const lim = keepLimits();
      if (keepFree()) delete lim.no_spend_limit;
      meta.persistent = { done_when: (keepDone.get(draftKey) || '').trim() || null, ...lim };
      keepOn.delete(draftKey);
      keepDone.delete(draftKey);
      keepLim.delete(draftKey);
      closeKeepPop();
    }
    renderRight();
    carried = state.activeId ? null : draftKey;
    onSend(msg.text, msg.images, meta);
    renderLeft();
    renderKeep();
  };
  els.send = send;

  // ── Attachments ──
  els.file.addEventListener('change', () => {
    const list = [...els.file.files];
    els.file.value = '';
    if (list.length) addFiles(list);
    focusComposer();
  });
  els.note.addEventListener('click', (e) => {
    const b = e.target.closest('[data-vision]');
    if (!b) return;
    const what = b.dataset.vision;
    if (what === 'cancel') {
      hideVisionNote({ fold: true });
      focusComposer();
    } else if (what === 'model') {
      closeVial();
      closeMenu();
      togglePicker(els.wrap, { see: true });
    } else send({ vision: what });
  });
  initDrop();

  // Keep working: the chip (its popover, its ×), the row's buttons and its menu.
  root.addEventListener('click', (e) => {
    const g = e.target.closest('[data-gp]');
    if (!g || !root.contains(g)) return;
    switch (g.dataset.gp) {
      case 'kw-chip':
        if (isKeepPopOpen('chat')) closeKeepPop({ refocus: true });
        else openDonePop();
        break;
      case 'kw-off':
        setKeep(false);
        break;
      case 'kw-pop':
        kwPop = kwPop === g.dataset.which ? null : g.dataset.which;
        renderKeep();
        $('.gp-kw-menu [role="menuitem"]', root)?.focus({ preventScroll: true });
        break;
      case 'kw-act': {
        kwPop = null;
        const v = activeView();
        kwAct(g.dataset.thread, g.dataset.act, v?.title || '').then(renderKeep);
        renderKeep();
        break;
      }
      case 'kw-review':
        reviewPending(document.getElementById('stream'));
        break;
      default:
    }
  });
  root.addEventListener('click', (e) => {
    const a = e.target.closest('[data-action]');
    if (!a) return;
    switch (a.dataset.action) {
      case 'send':
        send();
        break;
      case 'dictate':
        startDictation(editor.dictate());
        break;
      case 'dictate-done':
        finishDictation();
        break;
      case 'dictate-cancel':
        cancelDictation();
        break;
      case 'attach':
        els.file.click();
        break;
      case 'plus':
        closePicker();
        closeVial();
        closeMenu();
        togglePlusMenu(a, { onAttach: () => els.file.click(), keep: keepHere() && !runGoing() ? { on: keepWanted, set: setKeep, tip: t('kw.chat.toggleTip') } : null });
        break;
      case 'stop':
        onStop();
        break;
      case 'open-picker':
        closePlusMenu();
        closeVial();
        closeMenu();
        togglePicker(els.wrap);
        break;
      case 'toggle-vial':
        closePlusMenu();
        closePicker();
        closeMenu();
        toggleVial(els.wrap);
        break;
      case 'mode':
        setMode(a.dataset.mode);
        break;
      case 'policy-menu':
        togglePolicyMenu(a);
        break;
      case 'folder-chip':
        closePicker();
        closeVial();
        closeMenu();
        folderOpen = !folderOpen;
        renderMeta();
        break;
      case 'fm-pick':
        folderOpen = false;
        renderMeta();
        if (a.dataset.path !== state.cwd || state.noFolder) emit('set-folder', a.dataset.path);
        focusComposer();
        break;
      case 'fm-none':
        folderOpen = false;
        renderMeta();
        if (!state.noFolder) emit('set-no-folder');
        focusComposer();
        break;
      case 'fm-open':
        folderOpen = false;
        renderMeta();
        emit('pick-folder');
        break;
      case 'fm-project':
        folderOpen = false;
        renderMeta();
        emit('open-projects', projectFor(state.cwd) ? { mode: 'edit', pid: projectFor(state.cwd).id } : { mode: 'create', cwd: state.cwd });
        break;
      case 'host-chip':
        closePicker();
        closeVial();
        closeMenu();
        folderOpen = false;
        hostOpen = hostOpen === a.dataset.host ? null : a.dataset.host;
        renderMeta();
        break;
      case 'host-connect':
        connectHost(a.dataset.host);
        break;
      case 'host-disconnect':
        disconnectHost(a.dataset.host);
        break;
      case 'host-detach':
        hostOpen = null;
        toggleAttached(a.dataset.host, false);
        break;
      case 'host-settings':
        hostOpen = null;
        renderMeta();
        emit('open-settings', 'hosts');
        break;
      case 'fm-copy': {
        const path = a.dataset.path || '';
        navigator.clipboard?.writeText(path).catch(() => {});
        a.dataset.copied = 'true';
        const label = a.querySelector('span');
        if (label) label.textContent = t('folder.copied');
        setTimeout(() => {
          a.dataset.copied = 'false';
          if (label) label.textContent = t('folder.copyPath');
        }, 1300);
        break;
      }
      default:
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (folderOpen && !e.target.closest('.pr-fm, .pr-fm-card, .pr-folder-chip')) {
      folderOpen = false;
      renderMeta();
    }
    if (hostOpen && !e.target.closest('.pr-host-pop, .pr-host-chip')) {
      hostOpen = null;
      renderMeta();
    }
    // Each popover closes on a press anywhere outside itself and its own
    // trigger — also elsewhere in the composer (the text box, other chips).
    const t = e.target;
    if (kwPop && !t.closest?.('.gp-kw-menu, [data-gp="kw-pop"]')) {
      kwPop = null;
      renderKeep();
    }
    if (!t.closest?.('.pr-picker, [data-action="open-picker"]')) closePicker();
    if (!t.closest?.('.pr-vial-pop, [data-action="toggle-vial"]')) closeVial();
    if (!t.closest?.('.pr-menu, [data-action="policy-menu"]')) closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    // ⌘U attaches files (shown in the + menu).
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'u' || e.key === 'U') && els.wrap.getClientRects().length) {
      e.preventDefault();
      closePlusMenu();
      els.file.click();
      return;
    }
    if (e.key === 'Escape' && kwPop) {
      kwPop = null;
      renderKeep();
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      if (folderOpen || hostOpen) {
        folderOpen = false;
        hostOpen = null;
        renderMeta();
      }
      if (isPickerOpen() || isVialOpen() || menu) {
        closePicker();
        closeVial();
        closeMenu();
      } else if (activeView()?.running && !e.defaultPrevented && (els.wrap.contains(document.activeElement) || document.activeElement === document.body)) {
        // Esc interrupts the agent (Claude Code style).
        onStop();
      }
    }
  });

  // While dictating: Enter finishes, Esc drops it (before Esc means anything else).
  document.addEventListener(
    'keydown',
    (e) => {
      if (!dictating() || e.isComposing) return;
      const at = document.activeElement;
      const here = at === document.body || els.wrap.contains(at);
      if (e.key === 'Escape' && here) cancelDictation();
      else if (e.key === 'Enter' && here && !at.closest('[data-action="dictate-cancel"]')) finishDictation();
      else return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
  on('dictation', renderRight);
  on('dictation-level', paintHeard);
  on('view', () => composerShown() || settleDictation());
  initDictation();

  // Swap drafts when the box goes to another conversation, or on or off a project's page.
  const swapDraft = () => {
    const key = draftOf();
    if (key === draftKey) return false;
    settleDictation();
    drafts[draftKey] = editor.value();
    fileDrafts.set(draftKey, editor.files());
    // Read before the files go in: that reports a change, which saves the box as it is.
    const text = drafts[key] || '';
    draftKey = key;
    hideVisionNote();
    editor.setFiles(fileDrafts.get(key) || []);
    editor.setValue(text, { focus: false });
    saveDrafts();
    return true;
  };
  on('session', render);
  on('active', () => {
    folderOpen = false;
    hostOpen = null;
    if (isKeepPopOpen('chat')) closeKeepPop({ instant: true });
    swapDraft();
    editor.closeSlash();
    render();
  });
  for (const ev of ['cwd', 'projects', 'threads', 'hosts']) on(ev, renderMeta);
  for (const ev of ['cwd', 'projects', 'view']) on(ev, renderPlaceholder);
  on('turn-complete', refreshHead);
  on('skills-changed', () => {
    skillCache.at = 0;
  });
  addEventListener('focus', refreshHead);
  on('running', (id) => id === state.activeId && render());
  on('approval-hint', (id) => id === state.activeId && render());
  on('usage', (id) => {
    if (id !== state.activeId) return;
    renderRight();
    refreshVial();
    // The run's row ("Working · 4 min", what it spent) follows each step.
    renderKeep();
  });
  on('picker-toggle', renderMeta);
  // Keep working: the run's state (the row, the toggle) and Pause all.
  on('persist', (id) => id === state.activeId && render());
  on('persist-summary', renderKeep);
  on('config', () => {
    renderLeft();
    renderKeep();
  });
  for (const ev of ['view', 'project-page'])
    on(ev, () => {
      if (swapDraft()) {
        editor.closeSlash();
        render();
        return;
      }
      renderLeft();
      renderKeep();
    });
  on('models', () => {
    renderMeta();
    syncVision();
  });
  on('model-sweep', () => sweep($('#input-box', root)));
  on('vial-toggle', renderRight);
  onLang(render);
  render();
}

// Skills for "$name" (Settings › Skills), cached per folder for 30 s.
let skillCache = { key: null, at: 0, list: [] };
function skillList() {
  const v0 = activeView();
  const f = draftFolder();
  const cwd = (v0 ? v0.session?.cwd : f.none ? '' : f.cwd) || '';
  if (skillCache.key !== cwd || Date.now() - skillCache.at > 30000) {
    skillCache = { key: cwd, at: Date.now(), list: skillCache.key === cwd ? skillCache.list : [] };
    transport
      .call('list_skills', { cwd })
      .then((r) => {
        if (skillCache.key !== cwd) return;
        skillCache.list = (r?.skills || []).filter((s) => s.enabled);
        editor?.refreshSlash?.();
      })
      .catch(() => {});
  }
  return skillCache.list;
}

// Quick commands for "/" at the start of the box.
function slashCommands() {
  const view = activeView();
  const cmds = [
    { id: 'plan', icon: 'compass', label: 'ed.cmd.plan', run: () => setMode('plan') },
    { id: 'build', icon: 'hammer', label: 'ed.cmd.build', run: () => setMode('build') },
    { id: 'code', icon: 'code', label: 'ed.cmd.code', run: () => editor.newCode() },
    { id: 'attach', icon: 'file', label: 'ed.cmd.attach', run: () => els.file.click() },
    { id: 'model', icon: 'cpu', label: 'ed.cmd.model', run: () => { closeVial(); closeMenu(); togglePicker(els.wrap); } },
    { id: 'new', icon: 'edit', label: 'ed.cmd.new', run: () => emit('new-chat') },
  ];
  if (view && !view.running) {
    cmds.splice(3, 0, { id: 'compact', icon: 'layers-stack', label: 'ed.cmd.compact', run: () => transport.call('submit', { thread_id: view.id, op: { type: 'compact' } }).catch(() => {}) });
  }
  if (!view && !projectPage()) {
    cmds.push({ id: 'folder', icon: 'folder', label: 'ed.cmd.folder', run: () => { folderOpen = true; renderMeta(); } });
  }
  return cmds;
}

function togglePolicyMenu(anchor) {
  if (menu) return closeMenu();
  closePlusMenu();
  closePicker();
  closeVial();
  if (folderOpen) {
    folderOpen = false;
    renderMeta();
    anchor = els.meta.querySelector('.pr-policy-chip') || anchor;
  }
  const cur = current().approval_policy || 'always_ask';
  menu = document.createElement('div');
  menu.className = 'ag-v2-popover ag-v2-popover-docked is-right pr-menu';
  menu.style.right = '6px';
  menu.style.bottom = `${els.meta.offsetHeight + 6}px`;
  anchor.setAttribute('aria-expanded', 'true');
  setHtml(
    menu,
    html`<div class="ag-v2-popover-inner pr-menu-inner" data-glide-host>
      <div class="pr-menu-label">${t('composer.policy')}</div>
      ${POLICIES.map(
        (p) => html`<button type="button" class="pr-menu-item" data-glide-row data-policy="${p}" data-selected="${p === cur}">
          <span class="pr-perm-ico" data-policy="${p}">${policyIcon(p)}</span>
          <span class="pr-menu-copy"><span class="pr-menu-title">${t(`policy.${p}`)}</span><span class="pr-menu-desc">${t(`policy.${p}Desc`)}</span></span>
          ${p === cur ? icon('check', 13) : ''}
        </button>`,
      )}
    </div>`,
  );
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-policy]');
    if (b) {
      setPolicy(b.dataset.policy);
      closeMenu();
    }
  });
  els.wrap.appendChild(menu);
}

function closeMenu() {
  if (!menu) return;
  const m = menu;
  menu = null;
  els.meta?.querySelector('.pr-policy-chip')?.setAttribute('aria-expanded', 'false');
  m.classList.add('is-closing');
  setTimeout(() => m.remove(), 150);
}

// Model + effort chip, in the row under the input box (left of the
// permission chip, where Codex and Claude Desktop keep it).
function modelChipHtml() {
  const cur = current();
  const brand = modelBrand(cur.provider, cur.model);
  const levels = levelsFor(cur.provider, cur.model);
  const effort = levels && levels.length ? nearest(cur.effort || 'medium', levels) : cur.effort || 'medium';
  const noReasoning = Array.isArray(levels) && levels.length === 0;
  return html`<button type="button" class="pr-folder-chip pr-model-pill" data-testid="model-selector-trigger" data-action="open-picker" data-brand="${brand}" aria-haspopup="menu" aria-expanded="${isPickerOpen()}" title="${t('composer.model')}">
    <span class="pr-model-glyph" data-tier="${effort}">${modelLogo(cur.provider, cur.model, 14)}</span>
    <span class="ag-v2-model-trigger-name">${cur.model ? modelLabel(cur.provider, cur.model) : t('composer.noModel')}</span>
    ${noReasoning ? '' : html`<span class="ag-v2-effort-tag pr-effort-tag" data-tier="${effort}" data-high="${['high', 'xhigh', 'max'].includes(effort)}">${effortLabel(effort, levels || GENERIC_LEVELS)}</span>`}
    ${icon('chevron-down', 12, 'pr-fc-chev')}
  </button>`;
}

function renderLeft() {
  const mode = current().mode || 'build';
  paint(() => morph(
    els.left,
    html`
      ${plusKeyHtml({ hook: 'data-action="plus"', testid: 'composer-plus', label: t('plus.label'), cls: 'pr-plus-btn' })}
      <div class="pr-seg pr-mode-seg" role="group" aria-label="${t('composer.mode')}" title="⇧Tab">
        <span class="pr-seg-thumb" aria-hidden="true" data-keep-style></span>
        <button type="button" data-action="mode" data-mode="build" data-active="${mode === 'build'}" title="${t('mode.buildDesc')}">${icon('hammer', 12)}<span>${t('mode.build')}</span></button>
        <button type="button" data-action="mode" data-mode="plan" data-active="${mode === 'plan'}" title="${t('mode.planDesc')}">${icon('compass', 12)}<span>${t('mode.plan')}</span></button>
      </div>
      ${keepWanted() ? keepChipHtml(keepDone.get(draftKey), isKeepPopOpen('chat'), limitsChipText(keepLimits(), chatLimitDefaults(state.config), keepFree())) : ''}`,
  ));
  placeModeThumb();
  watchThumb();
  syncKeepPop('chat', $('.pr-kw-chip', els.left), { free: keepFree() });
}

// Sliding highlight behind the active Build / Plan button. The toolbar is
// morphed (not rebuilt), so the thumb element persists and a plain transform
// change animates it; the first placement is instant.
let thumbPlaced = false;
function placeModeThumb(animate = true) {
  const seg = els.left?.querySelector('.pr-mode-seg');
  const thumb = seg?.querySelector('.pr-seg-thumb');
  const active = seg?.querySelector('button[data-active="true"]');
  if (!thumb || !active || !active.offsetWidth) return;
  const instant = !animate || !thumbPlaced;
  if (instant) thumb.style.transition = 'none';
  thumb.style.transform = `translateX(${active.offsetLeft}px)`;
  thumb.style.width = `${active.offsetWidth}px`;
  if (instant) {
    thumb.getBoundingClientRect();
    thumb.style.transition = '';
  }
  thumbPlaced = true;
}
addEventListener('resize', () => placeModeThumb(false));
// Labels hide/show by container query when the composer narrows (workbench
// open), which no window resize reports: watch the buttons themselves.
const thumbRO = typeof ResizeObserver === 'function' ? new ResizeObserver(() => placeModeThumb(false)) : null;
let thumbWatched = null;
function watchThumb() {
  const seg = els.left?.querySelector('.pr-mode-seg');
  if (!thumbRO || !seg || seg === thumbWatched) return;
  thumbRO.disconnect();
  for (const b of seg.querySelectorAll('button')) thumbRO.observe(b);
  thumbWatched = seg;
}
document.fonts?.ready.then(() => placeModeThumb(false));


/** The loudness and the time, without a render of the bar. */
function paintHeard() {
  const d = dictating();
  const wave = $('.pr-hear-wave', els.right);
  if (!d || !wave) return;
  d.levels.forEach((v, i) => (wave.children[i].style.height = `${3 + Math.round(v * 17)}px`));
  $('.pr-hear-time', els.right).textContent = clock(d);
}
const clock = (d) => {
  const s = d.since ? Math.floor((performance.now() - d.since) / 1000) : 0;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The end of the bar while dictating: loudness, time, ✕ and ✓. */
function renderHeard(d) {
  morph(
    els.right,
    html`<div class="pr-hear" data-key="hear" data-testid="dictation" data-phase="${d.phase}">
        ${d.phase === 'download'
          ? html`<span class="pr-hear-note" data-key="note" role="status">${t('dict.download')}</span><span class="pr-hear-bar" data-key="bar"><b style="width:${Math.round(d.p * 100)}%"></b></span><span data-key="pct">${Math.round(d.p * 100)}%</span>`
          : html`<span class="pr-hear-wave" data-key="wave" aria-hidden="true">${d.levels.map((v) => html`<i style="height:${3 + Math.round(v * 17)}px"></i>`)}</span><span class="pr-hear-time" data-key="time">${clock(d)}</span>`}
        <button type="button" class="pr-icon-btn pr-mic" data-key="cancel" data-action="dictate-cancel" data-testid="dictate-cancel" aria-label="${t('dict.cancel')}" title="${t('dict.cancel')} · Esc">${icon('x', 16)}</button>
      </div>
      ${sendKeyHtml({ face: 'done', hook: 'data-action="dictate-done"', testid: 'dictate-done', label: t('dict.finish'), title: `${t('dict.finish')} · Enter`, disabled: d.phase !== 'listening' })}`,
  );
}

function renderRight() {
  const d = dictating();
  if (d) return renderHeard(d);
  const view = activeView();
  const running = !!view?.running;
  const files = editor ? editor.files() : [];
  const loading = files.some((f) => f.status === 'loading');
  const hasText = !!editor && (!editor.isEmpty() || files.some((f) => f.status === 'ready')) && !loading;
  const planMode = (current().mode || 'build') === 'plan';
  const rate = view?.rate;
  const cost = view?.usage?.cost_usd;
  // Send ⇄ stop: the round key keeps its node; the new glyph fades in.
  // A Keep-working run's wake: Stop pauses the run (the engine's "paused by
  // you"), so the key says so, as the row's pause does.
  const pauses = running && runGoing();
  const face = running ? (pauses ? 'pause' : 'stop') : 'send';
  morph(
    els.right,
    html`
      <div class="ag-v2-telemetry-stream" data-testid="composer-telemetry-stream">
        <span class="ag-v2-tele-item" data-tele="speed">${rate ? `${rate.toFixed(1)} tok/s` : running ? '…' : 'IDLE'}</span>
        <span class="ag-v2-tele-sep" aria-hidden="true">·</span>
        <span class="ag-v2-tele-item" data-tele="cost"><span class="ag-v2-tele-dim">${t('usage.cost')}</span> ${fmtUsd(cost)}</span>
        <span class="ag-v2-tele-sep" aria-hidden="true">·</span>
        ${ctxTriggerHtml(view)}
      </div>
      ${running && hasText
        ? html`<button type="button" class="pr-interject-btn" data-key="interject" data-reveal="x" data-action="send" title="${t('composer.interject')}">${icon('arrow-up-launch', 13)}<span>${t('composer.interject')}</span></button>`
        : ''}
      ${canDictate() ? html`<button type="button" class="pr-icon-btn pr-mic" data-key="mic" data-action="dictate" data-testid="dictate" aria-label="${t('dict.start')}" title="${t('dict.start')}">${icon('mic', 16)}</button>` : ''}
      ${sendKeyHtml({
        face,
        hook: `data-action="${running ? 'stop' : 'send'}" data-mode="${planMode ? 'plan' : 'build'}" data-pauses="${pauses}"`,
        testid: running ? 'composer-stop' : 'composer-send',
        label: running ? t(pauses ? 'kw.act.pause' : 'composer.stop') : planMode ? t('composer.sendPlan') : t('composer.send'),
        title: running ? t(pauses ? 'kw.foot.pauseHint' : 'composer.stopHint') : t('composer.sendHint'),
        disabled: !running && !hasText,
      })}`,
  );
}

// Working folder chip under the input box (Claude Desktop style). For a new
// chat it opens the folder menu; in an existing chat the folder is fixed and
// the chip only shows where the chat works, with a copy-path card.
// Git branch of the conversation's folder (read from .git, so it is cheap):
// asked when the folder changes, when the window regains focus and after
// each turn (the agent may have switched branches).
const heads = new Map(); // cwd → { head, at }
function gitHead(cwd, fresh = false) {
  if (!cwd) return null;
  const hit = heads.get(cwd);
  if (!hit || fresh) {
    if (!hit) heads.set(cwd, { head: null, at: 0 });
    transport
      .call('git_head', { cwd })
      .then((head) => {
        const old = heads.get(cwd);
        heads.set(cwd, { head: head || null, at: Date.now() });
        if (!old?.at || JSON.stringify(old.head) !== JSON.stringify(head || null)) renderMeta();
      })
      .catch(() => {});
  }
  return heads.get(cwd)?.head || null;
}
function refreshHead() {
  const view = activeView();
  gitHead((view ? view.session?.cwd : draftFolder().cwd) || state.cwd || '', true);
}

function branchChipHtml(cwd) {
  const head = gitHead(cwd);
  if (!head || (!head.branch && !head.commit)) return '';
  const name = head.branch || head.commit;
  const title = head.branch ? t('git.branchTitle', { name }) : t('git.detachedTitle', { name });
  return html`<span class="pr-folder-chip pr-branch-chip" data-testid="composer-branch" data-detached="${!head.branch}" title="${title}">
    ${icon('git-branch', 13)}<span class="pr-fc-name">${name}</span>
  </span>`;
}

// SSH hosts attached to the conversation (or the next new one): one chip
// each, with its connection state; its card connects, detaches or opens
// Settings › SSH Hosts.
const MAX_HOST_CHIPS = 3;

function hostCardHtml(id, draft) {
  const h = hostById(id);
  const st = statusOf(id);
  const tone = toneOf(id);
  const connected = st.state === 'connected';
  const err = st.state === 'failed' && st.error ? st.error : null;
  return html`<div class="pr-fm-card pr-host-pop" role="dialog" data-exit data-testid="host-card">
    <div class="pr-hp-head">
      <span class="pr-mcp-dot" data-tone="${tone === 'missing' ? 'bad' : tone}" aria-hidden="true">${tone === 'busy' ? html`<span class="pr-spin is-xs"></span>` : ''}</span>
      <span class="pr-hp-name">${labelOf(id)}</span>
      ${h?.production ? html`<span class="pr-host-prod">${t('hosts.prodBadge')}</span>` : ''}
    </div>
    ${h ? html`<div class="pr-hp-target pr-mono">${h.target}</div>` : ''}
    <div class="pr-hp-state" data-tone="${tone}">${stateText(id)}${connected && st.latency_ms ? html`<span class="pr-hp-dim"> · ${t('chip.latency', { n: st.latency_ms })}</span>` : ''}</div>
    ${err ? html`<p class="pr-hp-err">${t(`hosts.errDesc.${err.code}`) !== `hosts.errDesc.${err.code}` ? t(`hosts.errDesc.${err.code}`) : err.message}</p>` : ''}
    ${h ? html`<p class="pr-hp-note">${draft ? t('chip.draft') : t('chip.works')}</p>` : ''}
    <div class="pr-hp-actions">
      ${h && !connected ? html`<button type="button" class="pr-btn-ghost" data-action="host-connect" data-host="${id}" ${st.state === 'connecting' ? 'disabled' : ''}>${icon('plug', 12)}<span>${st.state === 'failed' ? t('hosts.reconnect') : t('hosts.connect')}</span></button>` : ''}
      ${connected ? html`<button type="button" class="pr-btn-ghost" data-action="host-disconnect" data-host="${id}">${icon('x-circle', 12)}<span>${t('hosts.disconnect')}</span></button>` : ''}
      <span class="pr-grow"></span>
      ${h ? html`<button type="button" class="pr-btn-ghost" data-action="host-settings" data-host="${id}" aria-label="${t('chip.settings')}" title="${t('chip.settings')}">${icon('sliders-tune', 12)}</button>` : ''}
      <button type="button" class="pr-btn-ghost" data-action="host-detach" data-host="${id}">${icon('x', 12)}<span>${t('chip.detach')}</span></button>
    </div>
  </div>`;
}

function hostChipsHtml() {
  const ids = attachedIds();
  if (!ids.length || !hostState.list) return '';
  const draft = !activeView();
  const shown = ids.slice(0, MAX_HOST_CHIPS);
  return html`${shown.map((id) => {
    const tone = toneOf(id);
    const h = hostById(id);
    return html`<button type="button" class="pr-folder-chip pr-host-chip" data-action="host-chip" data-host="${id}" data-tone="${tone}" data-prod="${!!h?.production}" data-testid="host-chip" aria-haspopup="dialog" aria-expanded="${hostOpen === id}" title="${t('chip.state', { label: labelOf(id), state: stateText(id) })}">
      ${icon('server', 13, 'pr-hc-ico')}<span class="pr-fc-name">${labelOf(id)}</span><span class="pr-hc-dot" data-tone="${tone}" aria-hidden="true"></span>
    </button>`;
  })}${ids.length > MAX_HOST_CHIPS ? html`<span class="pr-folder-chip pr-host-more" title="${ids.slice(MAX_HOST_CHIPS).map(labelOf).join(', ')}">+${ids.length - MAX_HOST_CHIPS}</span>` : ''}
  ${hostOpen && ids.includes(hostOpen) ? hostCardHtml(hostOpen, draft) : ''}`;
}

function renderMeta() {
  if (!els.meta) return;
  const view = activeView();
  const locked = !!view;
  // On a project's page the folder is the project's, and the page says which.
  const here = !view && !!projectPage();
  const folder = draftFolder();
  const none = !view && folder.none;
  const cwd = none ? '' : (view ? view.session?.cwd : folder.cwd) || state.cwd || '';
  const scratch = none || isScratch(cwd);
  const project = projectFor(cwd);
  const policy = current().approval_policy || 'always_ask';
  morph(
    els.meta,
    html`
      ${here ? '' : html`<button type="button" class="pr-folder-chip" data-key="folder" data-action="folder-chip" data-testid="composer-folder" data-locked="${locked}" data-project="${!!project}" data-scratch="${scratch}" aria-haspopup="${locked ? 'dialog' : 'menu'}" aria-expanded="${folderOpen}" title="${none ? t('folder.noneSub') : cwd}">
        <span class="pr-fc-ico">${icon(scratch ? 'message' : 'folder', 14)}</span>
        <span class="pr-fc-name">${none ? t('folder.none') : folderLabel(cwd)}</span>
        ${locked ? '' : icon('chevron-down', 12, 'pr-fc-chev')}
      </button>`}
      ${folderOpen && !locked ? folderMenuHtml() : ''}
      ${folderOpen && locked
        ? html`<div class="pr-fm-card" role="dialog" data-exit>
            <div class="pr-fm-card-label">${scratch ? t('folder.scratchLabel') : t('folder.locked')}</div>
            <div class="pr-fm-card-path pr-mono">${cwd}</div>
            <div class="pr-fm-card-foot">
              <span class="pr-fm-card-hint">${scratch ? t('folder.scratchHint') : t('folder.lockedHint')}</span>
              <button type="button" class="pr-btn-ghost pr-fm-copy" data-action="fm-copy" data-path="${cwd}">${icon('copy', 12)}<span>${t('folder.copyPath')}</span></button>
            </div>
          </div>`
        : ''}
      ${here ? '' : branchChipHtml(cwd)}
      ${hostChipsHtml()}
      ${modelChipHtml()}
      <button type="button" class="pr-folder-chip pr-policy-chip" data-testid="permissions-selector-trigger" data-action="policy-menu" aria-haspopup="menu" aria-expanded="${!!menu}" title="${t(`policy.${policy}Desc`)}">
        <span class="pr-perm-ico" data-policy="${policy}">${policyIcon(policy, 13)}</span>
        <span class="pr-fc-name">${t(`policy.${policy}`)}</span>
        ${icon('chevron-down', 12, 'pr-fc-chev')}
      </button>`,
  );
}

function renderPlaceholder() {
  const running = !!activeView()?.running;
  // After "拒絕，告訴 Prism 怎麼做": what to tell it, until the next message.
  const newIn = state.activeId ? null : projectPage() || currentProject();
  els.input.placeholder = approvalHint(state.activeId) || (running ? t('composer.placeholderRunning') : keepWanted() ? t('kw.chat.orderPh') : runGoing() ? t('kw.chat.replyPh') : activeView()?.group ? t('grp.placeholder') : newIn ? t('pp.startPh', { name: newIn.name }) : t('composer.placeholder'));
}

function render() {
  renderLeft();
  renderRight();
  renderMeta();
  renderKeep();
  syncVision();
  const running = !!activeView()?.running;
  renderPlaceholder();
  els.root.dataset.running = String(running);
  els.box.dataset.busy = String(running);
}

// ── Keep working ────────────────────────────────────────────────────────────

/** Keep working belongs to a chat here: a group's conversation has its room
 *  (and while another place is shown, this box is hidden: nothing to draw). */
function keepHere() {
  const v = activeView();
  return composerShown() && !v?.group && !(v && state.threads.find((x) => x.id === v.id)?.group_id);
}

/** The open conversation's run, while it goes or is paused (it can resume). */
function runOfView() {
  const run = keepHere() ? activeView()?.persistent : null;
  return run && (isActive(run) || run.status === 'paused') ? run : null;
}

const runGoing = () => !!runOfView();

/** Whether the next message starts Keep working (not while a run goes). */
function keepWanted() {
  return keepHere() && !runGoing() && !!keepOn.get(draftKey);
}

/** Keep working on or off for this draft (the + menu's switch, the chip's ×).
 *  On: the chip's popover opens with the done-when; off: back to the box. */
function setKeep(on) {
  keepOn.set(draftKey, on);
  if (!on) closeKeepPop();
  render();
  if (on) openDonePop();
  else focusComposer();
}

/** The chip's popover: done-when (optional), the run's limits, "Turn off". */
function openDonePop() {
  const chip = $('.pr-kw-chip', els.left);
  if (!chip) return;
  const key = draftKey;
  openKeepPop(chip, {
    owner: 'chat',
    value: keepDone.get(key) || '',
    limits: keepLimits(),
    defaults: chatLimitDefaults(state.config),
    free: keepFree(),
    onLimits: (lim) => keepLim.set(key, lim),
    onInput: (v) => keepDone.set(key, v),
    onOff: () => setKeep(false),
    onDone: () => focusComposer(),
  });
}

/** The limits the next run starts with: what was chosen in the popover, else
 *  the defaults (config.toml's `[persistent]` keys, else $10 / 24 h). */
function keepLimits() {
  return { ...chatLimitDefaults(state.config), ...(keepLim.get(draftKey) || {}) };
}

/** The model is self-hosted (this computer, the LAN or a tailnet; the bridge
 *  asks the engine): it costs nothing, so only the time bounds a run. */
function keepFree() {
  return !!state.config?.runs_locally?.[current().provider];
}

/** The top of the box: the run's row while it goes, and its ✓ for a moment
 *  once it finishes (Keep working's own chip sits in the toolbar, renderLeft). */
function renderKeep() {
  if (!els.kw) return;
  const view = activeView();
  const run = runOfView();
  if (!run && kwPop) kwPop = null;
  const shown = keepHere() ? rowRunOf(view?.persistent, renderKeep) : null;
  paint(() => morph(els.kw, shown && view ? keepRowHtml(view, shown, kwPop, { all: state.persist?.stopped ? 'resume' : 'pause', free: keepFree() }) : html``));
  els.box.dataset.kw = shown ? 'run' : keepWanted() ? 'order' : '';
}

// ── Attachments ─────────────────────────────────────────────────────────────

/** Attach DOM files (picker, drop, paste). */
function addFiles(list) {
  const room = MAX_FILES - editor.files().length;
  if (room <= 0) {
    emit('toast', { level: 'warning', text: t('att.tooMany', { n: MAX_FILES }) });
    return;
  }
  if (list.length > room) emit('toast', { level: 'warning', text: t('att.tooMany', { n: MAX_FILES }) });
  for (const file of list.slice(0, room)) attachWith(pending(file.name, file.size, file.type), () => readFile(file));
}

/** Attach files by path (Tauri drag-drop). */
function addPaths(paths) {
  const room = MAX_FILES - editor.files().length;
  if (paths.length > room) emit('toast', { level: 'warning', text: t('att.tooMany', { n: MAX_FILES }) });
  for (const p of paths.slice(0, Math.max(0, room))) {
    const name = String(p).split(/[\\/]/).pop();
    attachWith(pending(name, null), () => readPath(p));
  }
}

function attachWith(item, read) {
  // The same file again (name + size; a dropped path has no size yet) is
  // re-read in place instead of being added twice.
  const same = editor.files().find((f) => f.name === item.name && (item.size == null || f.size == null || f.size === item.size));
  if (same) {
    Object.assign(same, { status: 'loading', error: null, detail: '' });
    item = same;
    editor.refreshFiles();
  } else editor.addFile(item);
  renderRight();
  read()
    .then((res) => Object.assign(item, res, { status: 'ready' }))
    .catch((e) => Object.assign(item, { status: 'error', error: e?.code || 'read_failed', detail: e?.message || '' }))
    .finally(() => {
      // The item may sit in another conversation's draft by now; it is
      // updated in place either way.
      editor.refreshFiles();
      renderRight();
      syncVision();
    });
}

/** true / false / null (unknown) for the current model's image input. */
function visionOf() {
  const cur = current();
  const m = modelInfo(cur.provider, cur.model);
  return m ? (m.supports_images ?? null) : null;
}

/** Like visionOf, but loads the provider's catalog first when needed. */
async function visionVerdict() {
  const cur = current();
  if (cur.provider && !state.models.get(cur.provider)?.models) {
    await Promise.race([loadModels(cur.provider).catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
  }
  return visionOf();
}

function showVisionNote(verdict) {
  visionNote = { verdict };
  renderVisionNote();
}

// The notice opens its room in the box and folds it when answered (`fold`:
// sent, cancelled, a model that can see); a swap of drafts drops it at once.
let noteOpen = false;
function hideVisionNote({ fold = false } = {}) {
  visionNote = null;
  if (!els.note || !noteOpen) return;
  noteOpen = false;
  const gone = () => {
    els.note.hidden = true;
    els.note.replaceChildren();
  };
  if (fold) reveal(els.note, false, { done: gone });
  else {
    stopReveal(els.note);
    gone();
  }
}

function renderVisionNote() {
  if (!visionNote || !els.note) return;
  const cur = current();
  const name = cur.model ? modelLabel(cur.provider, cur.model) : t('composer.noModel');
  const files = editor.files().filter((f) => f.status === 'ready');
  const n = files.filter((f) => f.cat === 'image').length;
  const onlyImages = !editor.value() && files.every((f) => f.cat === 'image');
  const unknown = visionNote.verdict == null;
  const opening = !noteOpen;
  noteOpen = true;
  els.note.hidden = false;
  morph(
    els.note,
    html`<span class="pr-vn-ico">${imageIcon(16)}</span>
      <span class="pr-vn-text"><b>${t(unknown ? 'att.visionUnknown' : 'att.visionNo', { model: name })}</b><small>${t(onlyImages ? 'att.visionOnly' : 'att.visionAsk', { n })}</small></span>
      <span class="pr-vn-btns">
        <button type="button" class="pr-btn-ghost" data-vision="cancel">${t('common.cancel')}</button>
        <button type="button" class="pr-btn-ghost" data-vision="model">${t('att.pickModel')}</button>
        ${onlyImages ? '' : html`<button type="button" class="pr-btn-ghost" data-vision="drop">${t('att.sendWithout')}</button>`}
        ${unknown ? html`<button type="button" class="pr-btn-solid" data-vision="send">${t('att.sendAnyway')}</button>` : ''}
      </span>`,
  );
  if (opening) reveal(els.note, true);
}

/** Model / catalog changed: refresh warnings; drop the notice once it no longer applies. */
function syncVision() {
  if (!editor) return;
  editor.refreshFiles();
  if (!visionNote) return;
  const hasImages = editor.files().some((f) => f.cat === 'image' && f.status === 'ready');
  if (!hasImages || visionOf() === true) hideVisionNote({ fold: true });
  else {
    visionNote.verdict = visionOf();
    renderVisionNote();
  }
}

// Drag & drop: the browser gives DOM files; the Tauri window gives paths
// (its native drop handler takes file drops before the page sees them).
function initDrop() {
  let lastDrop = 0;
  const accepts = composerShown;
  const veil = (on) => {
    if (els.box) els.box.dataset.drop = String(!!on);
  };
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let depth = 0;
  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || !accepts()) return;
    e.preventDefault();
    depth++;
    veil(true);
  });
  document.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !accepts()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth || !e.relatedTarget) {
      depth = 0;
      veil(false);
    }
  });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    veil(false);
    if (!accepts() || Date.now() - lastDrop < 600) return;
    lastDrop = Date.now();
    addFiles([...e.dataTransfer.files]);
    focusComposer();
  });
  const ev = window.__TAURI__?.event;
  if (ev?.listen) {
    ev.listen('tauri://drag-enter', (e) => accepts() && (e.payload?.paths?.length ?? 1) && veil(true)).catch(() => {});
    ev.listen('tauri://drag-leave', () => veil(false)).catch(() => {});
    ev.listen('tauri://drag-drop', (e) => {
      veil(false);
      const paths = e.payload?.paths || [];
      if (!accepts() || !paths.length || Date.now() - lastDrop < 600) return;
      lastDrop = Date.now();
      addPaths(paths);
      focusComposer();
    }).catch(() => {});
  }
}

export function focusComposer() {
  if (editor) editor.focus();
  else els.input?.focus();
}

export function setComposerText(text) {
  if (!editor) return;
  editor.setValue(text);
}

export function composerEls() {
  return els;
}
