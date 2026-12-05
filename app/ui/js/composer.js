// Composer: input (IME-safe Enter), send / interject / stop, model pill
// (periodic picker), effort tag, build/plan toggle, approval-policy menu,
// telemetry (tok/s, cost) and the context ring.
// DOM structure and class names derived from Obsidian Prism workbench/app.js
// (https://github.com/RMvdesi/obsidian-prism, Copyright (C) 2026 RMvdesi, GPL-3.0);
// modified for the Prism desktop app, 2026-11-28 to 2026-12-05.

import { state, activeView, emit, on } from './state.js';
import { html, setHtml, morph, $, fmtUsd, modelBrand, lsGet, lsSet } from './util.js';
import { icon, modelGlyph, modelLogo } from './icons.js';
import { t, onLang } from './i18n.js';
import { current, setMode, setPolicy } from './session.js';
import { togglePicker, closePicker, isPickerOpen, modelLabel } from './picker.js';
import { ctxTriggerHtml, toggleVial, closeVial, isVialOpen, refreshVial } from './vial.js';
import { folderLabel, folderMenuHtml, projectFor } from './projects.js';
import { sweep } from './motion.js';
import { levelsFor, nearest, GENERIC_LEVELS } from './reasoning.js';
import { effortLabel } from './effort.js';
import { createEditor } from './editor.js';
import { transport } from './transport.js';

const POLICIES = ['always_ask', 'dangerous_only', 'full_auto'];
// Same icon language as the settings page's policy cards.
const policyIcon = (p, s = 14) => icon(p === 'always_ask' ? 'shield-check' : p === 'dangerous_only' ? 'shield-alert' : 'bolt', s);
let els = {};
let menu = null;
let folderOpen = false;
let editor = null;
// Per-conversation drafts ('new' = the home composer); kept across restarts.
const drafts = lsGet('drafts', {}) || {};
let draftKey = null;
const sentLog = [];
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
        <div class="ag-prism-rim" data-prism-tier="1" data-testid="agent-input-box" id="input-box">
          <div class="pr-attach-row" id="attach-row" hidden></div>
          <div class="pr-editor ag-v2-scroll" id="composer-editor">
            <textarea class="ag-v2-composer-input pr-input pr-seg-text" id="composer-input" rows="1" spellcheck="false"></textarea>
          </div>
          <div data-testid="input-box-bottom-toolbar">
            <div class="ag-v2-toolbar-left" id="tb-left"></div>
            <div class="ag-v2-toolbar-right" id="tb-right"></div>
          </div>
        </div>
        <div class="pr-composer-meta" id="composer-meta"></div>
      </div>`,
  );
  els.wrap = $('#composer-wrap', root);
  els.input = $('#composer-input', root);
  els.left = $('#tb-left', root);
  els.right = $('#tb-right', root);
  els.planDock = $('#plan-dock', root);
  els.mascot = $('#mascot-stage', root);
  els.meta = $('#composer-meta', root);

  draftKey = state.activeId || 'new';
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
  });
  editor.setHistory(() => {
    const v = activeView();
    const mine = v ? v.blocks.filter((b) => b.kind === 'user').map((b) => b.text) : [];
    return mine.length ? mine : sentLog;
  });
  if (drafts[draftKey]) editor.setValue(drafts[draftKey], { focus: false });
  // ⇧Tab toggles Build / Plan (inside a code block it dedents instead).
  els.input.closest('#composer-editor').addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && e.shiftKey && !e.target.closest('.pr-code-seg')) {
      e.preventDefault();
      setMode((current().mode || 'build') === 'build' ? 'plan' : 'build');
    }
  });

  const send = () => {
    const text = editor.value();
    if (!text) return;
    sentLog.push(text);
    editor.clear();
    delete drafts[draftKey];
    saveDrafts();
    renderRight();
    onSend(text);
  };
  els.send = send;

  root.addEventListener('click', (e) => {
    const a = e.target.closest('[data-action]');
    if (!a) return;
    switch (a.dataset.action) {
      case 'send':
        send();
        break;
      case 'stop':
        onStop();
        break;
      case 'open-picker':
        closeVial();
        closeMenu();
        togglePicker(els.wrap);
        break;
      case 'toggle-vial':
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
        if (a.dataset.path !== state.cwd) emit('set-folder', a.dataset.path);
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
    if (!els.wrap.contains(e.target)) {
      closePicker();
      closeVial();
      closeMenu();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (folderOpen) {
        folderOpen = false;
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

  on('session', render);
  on('active', () => {
    folderOpen = false;
    // Swap drafts when the conversation changes.
    const key = state.activeId || 'new';
    if (key !== draftKey) {
      drafts[draftKey] = editor.value();
      draftKey = key;
      editor.setValue(drafts[key] || '', { focus: false });
      saveDrafts();
    }
    editor.closeSlash();
    render();
  });
  for (const ev of ['cwd', 'projects', 'threads']) on(ev, renderMeta);
  on('running', (id) => id === state.activeId && render());
  on('usage', (id) => {
    if (id !== state.activeId) return;
    renderRight();
    refreshVial();
  });
  on('picker-toggle', renderLeft);
  on('models', renderLeft);
  on('model-sweep', () => sweep($('#input-box', root)));
  on('vial-toggle', renderRight);
  onLang(render);
  render();
}

// Quick commands for "/" at the start of the box.
function slashCommands() {
  const view = activeView();
  const cmds = [
    { id: 'plan', icon: 'compass', label: 'ed.cmd.plan', run: () => setMode('plan') },
    { id: 'build', icon: 'hammer', label: 'ed.cmd.build', run: () => setMode('build') },
    { id: 'code', icon: 'code', label: 'ed.cmd.code', run: () => editor.newCode() },
    { id: 'model', icon: 'cpu', label: 'ed.cmd.model', run: () => { closeVial(); closeMenu(); togglePicker(els.wrap); } },
    { id: 'new', icon: 'edit', label: 'ed.cmd.new', run: () => emit('new-chat') },
  ];
  if (view && !view.running) {
    cmds.splice(3, 0, { id: 'compact', icon: 'layers-stack', label: 'ed.cmd.compact', run: () => transport.call('submit', { thread_id: view.id, op: { type: 'compact' } }).catch(() => {}) });
  }
  if (!view) {
    cmds.push({ id: 'folder', icon: 'folder', label: 'ed.cmd.folder', run: () => { folderOpen = true; renderMeta(); } });
  }
  return cmds;
}

function togglePolicyMenu(anchor) {
  if (menu) return closeMenu();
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

function renderLeft() {
  const cur = current();
  const brand = modelBrand(cur.provider, cur.model);
  const levels = levelsFor(cur.provider, cur.model);
  const effort = levels && levels.length ? nearest(cur.effort || 'medium', levels) : cur.effort || 'medium';
  const noReasoning = Array.isArray(levels) && levels.length === 0;
  const mode = cur.mode || 'build';
  morph(
    els.left,
    html`
      <button type="button" class="ag-v2-chip-btn ag-v2-model-trigger-pill pr-model-pill" data-testid="model-selector-trigger" data-action="open-picker" data-brand="${brand}" aria-expanded="${isPickerOpen()}" title="${t('composer.model')}">
        <span class="pr-model-glyph" data-tier="${effort}">${modelLogo(cur.provider, cur.model, 14)}</span>
        <span class="ag-v2-model-trigger-name">${cur.model ? modelLabel(cur.provider, cur.model) : t('composer.noModel')}</span>
        ${noReasoning ? '' : html`<span class="ag-v2-effort-tag pr-effort-tag" data-tier="${effort}" data-high="${['high', 'xhigh', 'max'].includes(effort)}">${effortLabel(effort, levels || GENERIC_LEVELS)}</span>`}
        ${icon('chevron-down', 11, 'pr-model-caret')}
      </button>
      <span class="pr-tb-sep" aria-hidden="true"></span>
      <div class="pr-seg pr-mode-seg" role="group" aria-label="${t('composer.mode')}" title="⇧Tab">
        <span class="pr-seg-thumb" aria-hidden="true" data-keep-style></span>
        <button type="button" data-action="mode" data-mode="build" data-active="${mode === 'build'}" title="${t('mode.buildDesc')}">${icon('hammer', 12)}<span>${t('mode.build')}</span></button>
        <button type="button" data-action="mode" data-mode="plan" data-active="${mode === 'plan'}" title="${t('mode.planDesc')}">${icon('compass', 12)}<span>${t('mode.plan')}</span></button>
      </div>`,
  );
  placeModeThumb();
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
document.fonts?.ready.then(() => placeModeThumb(false));

function renderRight() {
  const view = activeView();
  const running = !!view?.running;
  const hasText = !!editor && !editor.isEmpty();
  const planMode = (current().mode || 'build') === 'plan';
  const rate = view?.rate;
  const cost = view?.usage?.cost_usd;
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
        ? html`<button type="button" class="pr-interject-btn" data-action="send" title="${t('composer.interject')}">${icon('arrow-up-launch', 13)}<span>${t('composer.interject')}</span></button>`
        : ''}
      <button type="button" class="pr-sendpill ${running ? 'is-running' : ''}" data-key="send" data-mode="${planMode ? 'plan' : 'build'}" data-testid="${running ? 'composer-stop' : 'composer-send'}" data-action="${running ? 'stop' : 'send'}" aria-label="${running ? t('composer.stop') : t('composer.send')}" title="${running ? t('composer.stopHint') : t('composer.sendHint')}" ${running || hasText ? '' : 'disabled'}>
        ${running
          ? html`<span class="pr-sp-stop" aria-hidden="true"></span><span class="pr-sp-label">${t('composer.stop')}</span><kbd class="pr-sp-key">esc</kbd>`
          : html`<span class="pr-sp-label">${planMode ? t('composer.sendPlan') : t('composer.send')}</span><kbd class="pr-sp-key" aria-hidden="true">↵</kbd>`}
      </button>`,
  );
}

// Working folder chip under the input box (Claude Desktop style). For a new
// chat it opens the folder menu; in an existing chat the folder is fixed and
// the chip only shows where the chat works, with a copy-path card.
function renderMeta() {
  if (!els.meta) return;
  const view = activeView();
  const locked = !!view;
  const cwd = (view ? view.session?.cwd : state.cwd) || state.cwd || '';
  const project = projectFor(cwd);
  const policy = current().approval_policy || 'always_ask';
  morph(
    els.meta,
    html`
      <button type="button" class="pr-folder-chip" data-action="folder-chip" data-locked="${locked}" data-project="${!!project}" aria-haspopup="${locked ? 'dialog' : 'menu'}" aria-expanded="${folderOpen}" title="${cwd}">
        <span class="pr-fc-ico">${icon(project ? 'folder' : 'folder', 14)}</span>
        <span class="pr-fc-name">${folderLabel(cwd)}</span>
        ${locked ? '' : icon('chevron-down', 12, 'pr-fc-chev')}
      </button>
      ${folderOpen && !locked ? folderMenuHtml() : ''}
      ${folderOpen && locked
        ? html`<div class="pr-fm-card" role="dialog" data-exit>
            <div class="pr-fm-card-label">${t('folder.locked')}</div>
            <div class="pr-fm-card-path pr-mono">${cwd}</div>
            <div class="pr-fm-card-foot">
              <span class="pr-fm-card-hint">${t('folder.lockedHint')}</span>
              <button type="button" class="pr-btn-ghost pr-fm-copy" data-action="fm-copy" data-path="${cwd}">${icon('copy', 12)}<span>${t('folder.copyPath')}</span></button>
            </div>
          </div>`
        : ''}
      <button type="button" class="pr-folder-chip pr-policy-chip" data-testid="permissions-selector-trigger" data-action="policy-menu" aria-haspopup="menu" aria-expanded="${!!menu}" title="${t(`policy.${policy}Desc`)}">
        <span class="pr-perm-ico" data-policy="${policy}">${policyIcon(policy, 13)}</span>
        <span class="pr-fc-name">${t(`policy.${policy}`)}</span>
        ${icon('chevron-down', 12, 'pr-fc-chev')}
      </button>`,
  );
}

function render() {
  renderLeft();
  renderRight();
  renderMeta();
  const running = !!activeView()?.running;
  els.input.placeholder = running ? t('composer.placeholderRunning') : t('composer.placeholder');
  els.root.dataset.running = String(running);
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
