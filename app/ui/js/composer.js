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
// A theme may draw the whole box (the `composer` part): composer-model.js then
// stands where the editor does, and composer-part.js says what the box shows.
// DOM structure and class names derived from Obsidian Prism workbench/app.js
// (https://github.com/RMvdesi/obsidian-prism, Copyright (C) 2026 RMvdesi, GPL-3.0);
// modified for the Prism desktop app, 2026-11-28 to 2026-12-26.

import { quoteBlock } from './quote.js';
import { state, activeView, emit, on } from './state.js';
import { html, setHtml, morph, $, fmtUsd, modelBrand, lsGet, lsSet, easeSize, reveal, stopReveal, still } from './util.js';
import { icon, modelGlyph, modelLogo } from './icons.js';
import { t, onLang } from './i18n.js';
import { current, setMode, setPolicy, setEffort } from './session.js';
import { togglePicker, closePicker, isPickerOpen, pickerFloats, modelLabel, loadModels, openFullPicker, chooseModel, openUsagePage, setPickerHost, hostedPickerAct } from './picker.js';
import { ctxTriggerHtml, toggleVial, closeVial, isVialOpen, refreshVial } from './vial.js';
import { loadJobs } from './background.js';
import { folderLabel, folderMenuHtml, folderChoices, projectFor, currentProject, projectPage, draftFolder, composerShown, isScratch } from './projects.js';
import { sweep } from './motion.js';
import { levelsFor, nearest, GENERIC_LEVELS, modelInfo } from './reasoning.js';
import { effortLabel } from './effort.js';
import { createEditor } from './editor.js';
import { createComposerModel } from './composer-model.js';
import { composerProps, keepData, loadConnectors, setServer } from './composer-part.js';
import { togglePlusMenu, closePlusMenu } from './plus-menu.js';
import { drawPart, updatePart, dropPart, hasPart, partQuery, closestOf } from './parts.js';
import { openMenuAt, menuButton } from './contextmenu.js';
import { transport } from './transport.js';
import { mentionables } from './groups.js';
import { noteMentions } from './docs/names.js';
import { pending, readFile, readPath, compose, parseMessage, openLightbox, clipIcon, imageIcon, MAX_FILES } from './attachments.js';
import { attachedIds, hostById, statusOf, toneOf, stateText, labelOf, toggleAttached, connectHost, disconnectHost, hostState } from './hosts.js';
import { isActive, kwAct } from './persist.js';
import { keepRowHtml, rowRunOf, reviewPending, kwEntries } from './persist-rows.js';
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
let editor = null; // Prism's own, or the model behind a theme's box
let prismEditor = null;
let model = null;
let ownEl = null; // the theme's box (the `composer` part), when it draws one
let holding = false; // one draw of it for a whole render()
let usageAsked = 0; // counts /usage, for its window to open
/** Opens the usage window of a theme's box (`showUsage` of the `composer` part). */
export function askUsage() {
  usageAsked++;
  drawOwn();
}
let dragging = false; // files are being dragged over the window
let folderAsked = 0; // the same, for the folder menu (/folder)
let keepAsked = 0; // and for Keep working's pop-over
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
  const changed = () => {
    renderRight();
    const v = editor.value();
    emit('typing', v);
    drafts[draftKey] = v;
    saveDrafts();
  };
  els.typed = $('#composer-editor', root);
  els.bar = $('.pr-composer__bar', root);
  els.attachRow = $('#attach-row', root);
  editor = prismEditor = createEditor({
    host: els.typed,
    attachRow: els.attachRow,
    first: els.input,
    onChange: () => editor === prismEditor && changed(),
    onSubmit: () => send(),
    commands: slashCommands,
    skills: skillList,
    mentions: (q) => [...mentionables().filter((m) => m.id.toLowerCase().includes(q)), ...noteMentions(q)],
    onFiles: (list) => addFiles(list),
    imageWarn: () => visionOf() !== true,
  });
  model = createComposerModel({
    onChange: () => editor === model && changed(),
    textarea: () => partQuery(els.box, 'textarea')[0],
  });
  const sent = () => {
    const v = activeView();
    const mine = v ? v.blocks.filter((b) => b.kind === 'user').map((b) => parseMessage(b.text).prompt).filter(Boolean) : [];
    return mine.length ? mine : sentLog;
  };
  prismEditor.setHistory(sent);
  model.setHistory(sent);
  on('notes', () => prismEditor.refreshNotes());
  if (drafts[draftKey]) editor.setValue(drafts[draftKey], { focus: false });
  // ⇧Tab toggles Build / Plan (inside a code block it dedents instead).
  els.typed.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && e.shiftKey && !e.target.closest('.pr-code-seg')) {
      e.preventDefault();
      toggleMode();
    }
  });

  // `vision`: how to treat images for a model that may not see them —
  // undefined (ask first), 'send' (send anyway), 'drop' (send without them).
  const send = async ({ vision } = {}) => {
    const typed = editor.value();
    const quoted = typed && quotes.get(draftKey);
    const prompt = quoted ? `${quoteBlock(quoted)}\n\n${typed}` : typed;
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
    if (typed) sentLog.push(typed);
    quotes.delete(draftKey);
    hideVisionNote({ fold: true });
    // A long draft empties: the box eases down to one line instead of jumping.
    const h0 = els.typed.offsetHeight;
    editor.clear();
    if (editor === prismEditor) easeSize(els.typed, h0);
    delete drafts[draftKey];
    fileDrafts.delete(draftKey);
    saveDrafts();
    const meta = { title: typed || ready.find((f) => f.cat !== 'image' || vision !== 'drop')?.name || '', images: msg.images, imageMeta: msg.imageMeta };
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
  setPickerHost((anchor) => (ownEl && anchor === els.wrap ? drawOwn : null));
  els.stop = onStop;
  els.answer = (vision) => send({ vision });

  // ── Attachments ──
  els.file.addEventListener('change', () => {
    const list = [...els.file.files];
    els.file.value = '';
    if (list.length) addFiles(list);
    focusComposer();
  });
  els.note.addEventListener('click', (e) => {
    const b = e.target.closest('[data-vision]');
    if (b) answerNote(b.dataset.vision);
  });
  initDrop();

  // Keep working: the chip (its popover, its ×), the row's buttons and its menu.
  root.addEventListener('click', (e) => {
    const g = closestOf(e, '[data-gp]');
    if (!g || !root.contains(e.target)) return;
    switch (g.dataset.gp) {
      case 'kw-chip':
        if (isKeepPopOpen('chat')) closeKeepPop({ refocus: true });
        else openDonePop();
        break;
      case 'kw-off':
        setKeep(false);
        break;
      case 'kw-pop': {
        const run = runOfView();
        const view = activeView();
        // The theme's own menu, where it has one.
        if (run && hasPart('menu')) {
          const items = kwEntries(run, { all: state.persist?.stopped ? 'resume' : 'pause', free: keepFree() }, (act) => kwAct(view.id, act, view.title || '').then(renderKeep));
          openMenuAt(g, items, { focus: true });
          break;
        }
        kwPop = kwPop === g.dataset.which ? null : g.dataset.which;
        renderKeep();
        $('.gp-kw-menu [role="menuitem"]', root)?.focus({ preventScroll: true });
        break;
      }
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
    if (kwPop && !closestOf(e, '.gp-kw-menu, [data-gp="kw-pop"]')) {
      kwPop = null;
      renderKeep();
    }
    if (!pickerFloats() && !t.closest?.('.pr-picker, [data-action="open-picker"]')) closePicker();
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
    if (e.isComposing || e.keyCode === 229) return;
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

  // Swap drafts when the box goes to another conversation, or on or off a project's page.
  const swapDraft = () => {
    const key = draftOf();
    if (key === draftKey) return false;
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
  on('hosts', drawOwn);
  for (const ev of ['cwd', 'projects', 'view']) on(ev, renderPlaceholder);
  on('turn-complete', refreshHead);
  on('skills-changed', () => {
    skillCache.at = 0;
  });
  const reload = () => ownEl && loadConnectors().then(drawOwn);
  on('mcp-changed', reload);
  addEventListener('focus', reload);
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
  on('parts', () => {
    closeMenu();
    unmountBox();
    render();
  });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => modeEl?.isConnected && updatePart(modeEl, modeProps(), { change: setMode })).observe(els.wrap);
  // Keep working: the run's state (the row, the toggle) and Pause all.
  on('persist', (id) => id === state.activeId && render());
  on('parts', renderKeep);
  on('persist-summary', renderKeep);
  on('config', () => {
    loadBoxModels();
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
    drawOwn();
    renderMeta();
    syncVision();
  });
  on('model-sweep', () => sweep($('#input-box', root)));
  on('vial-toggle', renderRight);
  onLang(render);
  render();
}

// ── The theme's box (the `composer` part) ───────────────────────────────────

const toggleMode = () => setMode((current().mode || 'build') === 'build' ? 'plan' : 'build');

/** Puts the theme's box in place of Prism's editor and bar, when it has one;
 *  what was typed and attached goes with it. */
function mountBox() {
  if (ownEl || !hasPart('composer')) return;
  const had = els.box.contains(document.activeElement);
  const text = editor.text();
  const files = editor.files();
  const pasted = editor.pasted();
  editor = model;
  model.setFiles(files);
  model.setValue(text, { focus: false });
  model.setPasted(pasted);
  ownEl = drawPart('composer', boxProps(), boxAct);
  if (!ownEl) {
    editor = prismEditor;
    return;
  }
  prismEditor.closeSlash();
  prismEditor.clear();
  for (const el of [els.typed, els.bar, els.attachRow]) el.remove();
  // Prism's box chrome goes: the theme's has its own.
  els.box.classList.remove('ag-prism-rim', 'pr-composer');
  els.box.classList.add('pr-composer-own');
  els.box.append(ownEl);
  ownEl.addEventListener('keydown', onBoxKey, true);
  ownEl.addEventListener('paste', onBoxPaste, true);
  ownEl.addEventListener('pointerenter', wantModels);
  ownEl.addEventListener('focusin', wantModels);
  if (had) model.focus();
  loadBoxModels();
  loadConnectors().then(drawOwn);
}

/** Prism's own box again. */
function unmountBox() {
  if (!ownEl) return;
  const had = els.box.contains(document.activeElement);
  const text = model.text();
  const files = model.files();
  const pasted = model.pasted();
  dropPart(ownEl);
  ownEl.remove();
  ownEl = null;
  els.box.classList.remove('pr-composer-own');
  els.box.classList.add('ag-prism-rim', 'pr-composer');
  els.note.after(els.attachRow, els.typed, els.bar);
  editor = prismEditor;
  editor.setFiles(files);
  editor.setValue(text, { focus: false });
  editor.setPasted(pasted);
  model.clear();
  if (had) editor.focus();
}

// The lists of all providers are asked for when the box's keys are first gone
// to, not when the app starts: a provider may be a computer that is off.
let modelsWanted = false;
function wantModels(e) {
  if (modelsWanted || (e.type === 'focusin' && e.composedPath()[0].matches?.('textarea'))) return;
  modelsWanted = true;
  loadBoxModels();
}

function loadBoxModels() {
  if (!ownEl || !modelsWanted) return;
  for (const pid of Object.keys(state.config?.providers || {})) loadModels(pid).then(drawOwn);
}

function boxProps() {
  const files = editor.files();
  const pasted = model.pasted();
  const running = !!activeView()?.running;
  return composerProps({
    value: model.text(),
    placeholder: placeholderText(),
    running,
    pauses: running && runGoing(),
    loading: files.some((f) => f.status === 'loading'),
    hasText: !!model.text().trim() || pasted.length > 0 || files.some((f) => f.status === 'ready'),
    files,
    pasted,
    imagesUnseen: visionOf() !== true,
    mode: current().mode || 'build',
    mentions: [...mentionables(), ...noteMentions((/(?:^|\s)@([^\s@]*)$/.exec(model.text())?.[1] ?? '').toLowerCase())],
    commands: boxCommands(),
    keepOffered: keepHere() && !runGoing() && !keepWanted(),
    dragging,
    keep: keepWanted() ? keepData({ done: keepDone.get(draftKey), lim: keepLimits(), def: chatLimitDefaults(state.config), free: keepFree(), asked: keepAsked }) : null,
    usageAsked,
    note: visionNoteData(),
    line: lineData(),
    modeSwitch: modeProps(),
    quote: quotes.get(draftKey) || '',
  });
}

function drawOwn() {
  if (!ownEl || holding) return;
  if (!updatePart(ownEl, boxProps(), boxAct)) {
    // It failed: Prism's own from now on.
    unmountBox();
    render();
  }
}

/** The line under the box: folder, branch and this conversation's hosts. */
function lineData() {
  const { view, here, none, cwd, scratch } = place();
  const head = here ? null : gitHead(cwd);
  const name = head?.branch || head?.commit;
  const ids = hostState.list ? attachedIds() : [];
  const folder = here ? null : {
    label: none ? t('folder.none') : folderLabel(cwd),
    title: none ? t('folder.noneSub') : cwd,
    icon: scratch ? 'scratch' : 'folder',
    asked: folderAsked,
    groups: view ? null : folderChoices(),
    locked: view ? { label: scratch ? t('folder.scratchLabel') : t('folder.locked'), path: cwd, hint: scratch ? t('folder.scratchHint') : t('folder.lockedHint'), copy: t('folder.copyPath'), copied: t('folder.copied') } : null,
  };
  return {
    folder,
    branch: name ? { name, title: t(head.branch ? 'git.branchTitle' : 'git.detachedTitle', { name }) } : null,
    hosts: ids.slice(0, MAX_HOST_CHIPS).map((id) => hostData(id, !view)),
    more: ids.length > MAX_HOST_CHIPS ? { n: ids.length - MAX_HOST_CHIPS, title: ids.slice(MAX_HOST_CHIPS).map(labelOf).join(', ') } : null,
  };
}

function hostData(id, draft) {
  const h = hostById(id);
  const st = statusOf(id);
  const connected = st.state === 'connected';
  const err = st.state === 'failed' && st.error ? st.error : null;
  return {
    id,
    label: labelOf(id),
    tone: toneOf(id),
    title: t('chip.state', { label: labelOf(id), state: stateText(id) }),
    badge: h?.production ? t('hosts.prodBadge') : '',
    target: h?.target || '',
    state: stateText(id) + (connected && st.latency_ms ? ` · ${t('chip.latency', { n: st.latency_ms })}` : ''),
    error: err ? (t(`hosts.errDesc.${err.code}`) !== `hosts.errDesc.${err.code}` ? t(`hosts.errDesc.${err.code}`) : err.message) : '',
    note: h ? (draft ? t('chip.draft') : t('chip.works')) : '',
    actions: [
      h && !connected && { id: 'connect', label: st.state === 'failed' ? t('hosts.reconnect') : t('hosts.connect'), disabled: st.state === 'connecting' },
      connected && { id: 'disconnect', label: t('hosts.disconnect') },
      h && { id: 'settings', label: t('chip.settings') },
      { id: 'detach', label: t('chip.detach') },
    ].filter(Boolean),
  };
}

/** The "/" list: Prism's commands, what its box has no other key for, the skills. */
function boxCommands() {
  const extra = [
    { id: 'skills', icon: 'sparkle', label: 'cmp.cmd.skills', run: () => togglePlusMenu(els.box, { onAttach: () => els.file.click() }) },
    { id: 'prompt', icon: 'message', label: 'cmp.cmd.prompt', run: () => togglePicker(els.wrap) },
    ...(activeView() ? [{ id: 'usage', icon: 'layers-stack', label: 'cmp.cmd.usage', run: askUsage }] : []),
  ];
  return slashCommands()
    .concat(extra)
    .map((c) => ({ id: c.id, label: `/${c.id}`, description: t(c.label), icon: icon(c.icon, 14).s, insertText: '', run: c.run }))
    .concat(skillList().map((s) => ({ id: `$${s.name}`, label: `$${s.name}`, description: s.description, icon: icon('sparkle', 14).s, insertText: `$${s.name} ` })));
}

const boxAct = {
  unquote() {
    quotes.delete(draftKey);
    drawOwn();
  },
  type: (v) => model.type(v),
  send: () => els.send(),
  stop: () => els.stop(),
  recall: () => model.recall(),
  focus: () => model.focus(),
  files: (list) => addFiles(list),
  remove(id) {
    if (model.pasted().some((a) => a.id === id)) model.removePasted(id);
    else model.removeFile(id);
    syncVision();
  },
  inline(id) {
    model.removePasted(id, { inline: true });
    requestAnimationFrame(model.focus);
  },
  open(id) {
    const f = model.files().find((x) => x.id === id);
    if (f?.data) openLightbox(`data:${f.mime};base64,${f.data}`, f.name);
  },
  command(id) {
    const c = boxCommands().find((x) => x.id === id);
    // Once the box has taken the "/word" away and given the focus back.
    if (c?.run) setTimeout(c.run, 0);
  },
  tool(id) {
    if (id === 'plan') toggleMode();
    // Its popover takes the focus: after the menu has closed and given it back.
    else if (id === 'keep') setTimeout(() => setKeep(true), 250);
  },
  async connector(id, on) {
    const name = id.slice(id.indexOf(':') + 1);
    if (id.startsWith('ssh:')) return toggleAttached(name, on);
    setServer(name, on);
    drawOwn();
    try {
      await transport.call('mcp_set_enabled', { name, enabled: on });
    } catch (e) {
      emit('toast', { level: 'error', text: t('err.generic', { e: e?.message || e }) });
    }
    emit('mcp-changed');
  },
  connect: () => emit('open-settings', 'mcp'),
  manage: () => emit('open-settings', 'mcp'),
  policy: (p) => setPolicy(p),
  model(id) {
    // After the list has closed and the focus is back.
    if (id === '__all') setTimeout(() => openFullPicker(els.wrap), 60);
    else if (id === '__prompt') setTimeout(() => togglePicker(els.wrap), 60);
    else if (id === '__plan') openUsagePage();
    else chooseModel(id);
  },
  effort: (e) => setEffort(e).then(drawOwn),
  compact: () => compact(),
  folder(id, path) {
    if (id === 'pick') {
      if (path !== state.cwd || state.noFolder) emit('set-folder', path);
    } else if (id === 'none') {
      if (!state.noFolder) emit('set-no-folder');
    } else if (id === 'open') emit('pick-folder');
    else emit('open-projects', projectFor(state.cwd) ? { mode: 'edit', pid: projectFor(state.cwd).id } : { mode: 'create', cwd: state.cwd });
    // After the menu has closed and let go of the focus.
    setTimeout(() => model.focus(), 0);
  },
  copyPath: (path) => navigator.clipboard?.writeText(path).catch(() => {}),
  host(what, id) {
    if (what === 'connect') connectHost(id);
    else if (what === 'disconnect') disconnectHost(id);
    else if (what === 'detach') toggleAttached(id, false);
    else emit('open-settings', 'hosts');
  },
  note: (what) => answerNote(what),
  keepDone(v) {
    keepDone.set(draftKey, v);
    drawOwn();
  },
  keepMoney(v) {
    const n = Math.round(parseFloat(String(v).replace(/[$,\s]/g, '')) * 100) / 100;
    // 0 is no limit; anything else that isn't an amount keeps what was there.
    if (v === 'none' || n === 0) setKeepLimit({ no_spend_limit: true });
    else if (n > 0 && n <= 10000) setKeepLimit({ max_cost_usd: n, no_spend_limit: false });
  },
  keepHours: (v) => setKeepLimit({ deadline_hours: +v }),
  keepOff: () => setKeep(false),
  pickerClose: () => closePicker(),
  get picker() {
    return hostedPickerAct();
  },
};

function setKeepLimit(next) {
  keepLim.set(draftKey, { ...keepLimits(), ...next });
  drawOwn();
}

function compact() {
  const v = activeView();
  if (v) transport.call('submit', { thread_id: v.id, op: { type: 'compact' } }).catch(() => {});
}

function onBoxKey(e) {
  const ta = e.composedPath()[0];
  if (e.isComposing || e.keyCode === 229 || !ta.matches?.('textarea')) return;
  if (e.key === 'Tab' && e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    toggleMode();
    return;
  }
  // Its "/" and "@" lists take their own keys.
  if (ta.hasAttribute('aria-controls')) return;
  if (model.keydown(e, ta)) {
    e.preventDefault();
    e.stopPropagation();
  }
}

function onBoxPaste(e) {
  const cd = e.clipboardData;
  const ta = e.composedPath()[0];
  if (!ta.matches?.('textarea') || cd?.files?.length || !model.paste(cd, ta)) return;
  e.preventDefault();
  e.stopPropagation();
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
    { id: 'model', icon: 'cpu', label: 'ed.cmd.model', run: () => { closeVial(); closeMenu(); (ownEl ? openFullPicker : togglePicker)(els.wrap); } },
    { id: 'new', icon: 'edit', label: 'ed.cmd.new', run: () => emit('new-chat') },
  ];
  if (view && !view.running) {
    cmds.splice(3, 0, { id: 'compact', icon: 'layers-stack', label: 'ed.cmd.compact', run: compact });
  }
  if (!view && !projectPage()) {
    cmds.push({ id: 'folder', icon: 'folder', label: 'ed.cmd.folder', run: () => { if (ownEl) folderAsked++; else folderOpen = true; renderMeta(); drawOwn(); } });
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
  // A theme with menus of its own gets this one too.
  if (hasPart('menu')) {
    const tone = { always_ask: 'success', dangerous_only: 'warning', full_auto: 'danger' };
    openMenuAt(anchor, POLICIES.map((p) => ({ id: p, label: t(`policy.${p}`), desc: t(`policy.${p}Desc`), icon: p === 'always_ask' ? 'shield-check' : p === 'dangerous_only' ? 'shield-alert' : 'bolt', tone: tone[p], checked: p === cur, run: () => setPolicy(p) })), { focus: true });
    return;
  }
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

// Build / Plan as data, for a theme that draws the switch (the `modeSwitch` part).
let modeEl = null;
function modeProps() {
  return {
    value: current().mode || 'build',
    label: t('composer.mode'),
    hint: '⇧Tab',
    // Where Prism's own switch drops its names (app.css, the composer's width).
    compact: els.wrap.clientWidth <= 640,
    options: ['build', 'plan'].map((m) => ({ value: m, label: t(`mode.${m}`), desc: t(`mode.${m}Desc`) })),
  };
}

function mountMode() {
  const slot = $('.pr-mode-slot', els.left);
  if (!slot) return;
  const act = { change: setMode };
  if (!modeEl || !updatePart(modeEl, modeProps(), act)) modeEl = drawPart('modeSwitch', modeProps(), act);
  if (!modeEl) {
    // It failed: Prism's own from now on.
    renderLeft();
    return;
  }
  if (modeEl.parentElement !== slot) slot.append(modeEl);
}

const keepChip = () => keepChipHtml(keepDone.get(draftKey), isKeepPopOpen('chat'), limitsChipText(keepLimits(), chatLimitDefaults(state.config), keepFree()));

function renderLeft() {
  if (ownEl) return drawOwn();
  const mode = current().mode || 'build';
  paint(() => morph(
    els.left,
    html`
      ${plusKeyHtml({ hook: 'data-action="plus"', testid: 'composer-plus', label: t('plus.label'), cls: 'pr-plus-btn' })}
      ${hasPart('modeSwitch')
        ? html`<div class="pr-mode-slot" data-key="mode-slot" data-morph="skip"></div>`
        : html`<div class="pr-seg pr-mode-seg" role="group" aria-label="${t('composer.mode')}" title="⇧Tab">
        <span class="pr-seg-thumb" aria-hidden="true" data-keep-style></span>
        <button type="button" data-action="mode" data-mode="build" data-active="${mode === 'build'}" title="${t('mode.buildDesc')}">${icon('hammer', 12)}<span>${t('mode.build')}</span></button>
        <button type="button" data-action="mode" data-mode="plan" data-active="${mode === 'plan'}" title="${t('mode.planDesc')}">${icon('compass', 12)}<span>${t('mode.plan')}</span></button>
      </div>`}
      ${keepWanted() ? keepChip() : ''}`,
  ));
  if (hasPart('modeSwitch')) mountMode();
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


function renderRight() {
  if (ownEl) return drawOwn();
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

/** Where the box's conversation (or the next one) works. */
function place() {
  const view = activeView();
  // On a project's page the folder is the project's, and the page says which.
  const here = !view && !!projectPage();
  const folder = draftFolder();
  const none = !view && folder.none;
  const cwd = none ? '' : (view ? view.session?.cwd : folder.cwd) || state.cwd || '';
  return { view, here, none, cwd, scratch: none || isScratch(cwd) };
}

function renderMeta() {
  if (!els.meta) return;
  els.meta.hidden = !!ownEl;
  if (ownEl) {
    morph(els.meta, html``);
    return drawOwn();
  }
  const { view, here, none, cwd, scratch } = place();
  const locked = !!view;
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
      <button type="button" class="pr-folder-chip pr-policy-chip" data-testid="permissions-selector-trigger" data-action="policy-menu" aria-haspopup="menu" aria-expanded="${!!menu || !!menuButton()?.matches('.pr-policy-chip')}" title="${t(`policy.${policy}Desc`)}">
        <span class="pr-perm-ico" data-policy="${policy}">${policyIcon(policy, 13)}</span>
        <span class="pr-fc-name">${t(`policy.${policy}`)}</span>
        ${icon('chevron-down', 12, 'pr-fc-chev')}
      </button>`,
  );
}

function renderPlaceholder() {
  els.input.placeholder = placeholderText();
  drawOwn();
}

function placeholderText() {
  const running = !!activeView()?.running;
  // After "拒絕，告訴 Prism 怎麼做": what to tell it, until the next message.
  const newIn = state.activeId ? null : projectPage() || currentProject();
  return approvalHint(state.activeId) || (running ? t('composer.placeholderRunning') : keepWanted() ? t('kw.chat.orderPh') : runGoing() ? t('kw.chat.replyPh') : activeView()?.group ? t('grp.placeholder') : newIn ? t('pp.startPh', { name: newIn.name }) : t('composer.placeholder'));
}

function render() {
  mountBox();
  holding = true;
  renderLeft();
  renderRight();
  renderMeta();
  renderKeep();
  syncVision();
  const running = !!activeView()?.running;
  renderPlaceholder();
  els.root.dataset.running = String(running);
  els.box.dataset.busy = String(running);
  holding = false;
  drawOwn();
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
  if (ownEl) {
    keepAsked++;
    return drawOwn();
  }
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

/** The notice's answers. */
function answerNote(what) {
  if (what === 'cancel') {
    hideVisionNote({ fold: true });
    focusComposer();
  } else if (what === 'model') {
    closeVial();
    closeMenu();
    (ownEl ? openFullPicker : togglePicker)(els.wrap);
  } else els.answer(what);
}

/** The notice as data (null: none up). */
function visionNoteData() {
  if (!visionNote) return null;
  const cur = current();
  const name = cur.model ? modelLabel(cur.provider, cur.model) : t('composer.noModel');
  const files = editor.files().filter((f) => f.status === 'ready');
  const onlyImages = !editor.value() && files.every((f) => f.cat === 'image');
  const unknown = visionNote.verdict == null;
  return {
    title: t(unknown ? 'att.visionUnknown' : 'att.visionNo', { model: name }),
    text: t(onlyImages ? 'att.visionOnly' : 'att.visionAsk', { n: files.filter((f) => f.cat === 'image').length }),
    actions: [
      { id: 'cancel', label: t('common.cancel') },
      { id: 'model', label: t('att.pickModel') },
      ...(onlyImages ? [] : [{ id: 'drop', label: t('att.sendWithout') }]),
      ...(unknown ? [{ id: 'send', label: t('att.sendAnyway'), primary: true }] : []),
    ],
  };
}

// The notice opens its room in the box and folds it when answered (`fold`:
// sent, cancelled, a model that can see); a swap of drafts drops it at once.
let noteOpen = false;
function hideVisionNote({ fold = false } = {}) {
  visionNote = null;
  drawOwn();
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
  if (ownEl) return drawOwn();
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
    if (dragging === !!on) return;
    dragging = !!on;
    drawOwn();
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
    // Dropped on the theme's box: it handed the files over itself.
    if (ownEl && e.composedPath().includes(ownEl)) return;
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

const quotes = new Map(); // draft → the words its message answers
/** Words of a reply, for the message being written. */
export function quoteInComposer(text) {
  if (!editor) return;
  if (ownEl) {
    quotes.set(draftKey, text);
    drawOwn();
  } else editor.setValue(`${quoteBlock(text)}\n\n${editor.value()}`);
  focusComposer();
}

export function setComposerText(text) {
  if (!editor) return;
  editor.setValue(text);
}

export function composerEls() {
  return els;
}
