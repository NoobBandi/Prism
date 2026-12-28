// Approvals (Event::ApprovalRequest -> Op::Approval) as an inline choice box
// that slides open just above the composer (the chat's, or a group room's),
// in the ask card's family and the way Claude Code, Codex and Zed ask inline:
// one plain question, what it is about in a calm inset (a command and its
// folder, a file's diff that folds, a site, an MCP tool and its arguments),
// then the answers as a numbered list — 1 允許 · 2 本次對話都允許 (only
// where it is offered today: not for production hosts, sudo, sensitive reads
// or a command that reaches another computer) · 3 拒絕，告訴 Prism 怎麼做.
// The third, in an ordinary chat, denies and stops the turn there (decision
// `abort`: the engine closes the rest of the step and makes no further model
// request, as Stop does), so Prism waits: the composer takes the focus with
// 「已拒絕並停下，告訴 Prism 要改成怎麼做…」 and the next message starts a new
// turn. In a group's room or a Keep working run it only denies this step (the
// work goes on) and the hint is 「告訴 Prism 要改成怎麼做…」: what is typed
// reaches the agent before its next step.
//
// No modal, no backdrop: the conversation stays readable and scrollable.
// Answered, the box folds away; the next request in the queue takes its place
// without the box jumping (its height eases to the new one).
//
// Focus and keys. The box takes the focus when it opens unless you are
// typing somewhere (a composer with words in it, any other field): then it
// shows and waits. With the focus in the box: ↑/↓ move, Enter or Space picks,
// 1–3 pick, Esc denies (and tells), ⌘/Ctrl+Enter allows for the chat, ↓ past
// the last answer goes down to the composer. From an empty composer ↑ goes up
// into the box and Esc denies; Enter and digits there stay text, so an Enter
// meant to send never allows anything. With nothing focused, Esc denies. A
// click on an answer always works.
//
// One element, #approval-layer, moves to the place being shown; data-persist
// keeps the group room's morph off it.

import { state, activeView, emit, on, getView } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, showHidden, $, reveal, stopReveal, easeSize, settleIn, deepActive, curve } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { diffHtml, parseUnifiedDiff, filesOf } from './diff.js';
import { moreBelow } from './more-below.js';
import { titleOf as noteTitle } from './docs/tree.js';
import { hostById } from './hosts.js';
import { isActive } from './persist.js';
import { hasPart, drawPart, updatePart, dropPart, partQuery } from './parts.js';

let root;
let shownId = null;
let seenAt = ''; // the place and conversation at the last sync (a change shows or hides it at once)
let sel = 0; // the highlighted answer
let leaving = false;
let pinUntil = 0; // the room's conversation stays at its bottom until then
let diffOpen = true; // a diff folded once stays folded for the next ones
/** "Tell Prism": thread id -> { users: its count of the person's messages
 *  then, stop: whether the turn was stopped }; the composer's hint lasts until
 *  the next message is sent (or another request is allowed). */
const hints = new Map();

// An even curve (no sharp middle), its length from the height: the box opens
// without a large step between two frames. Folding is quicker.
const easeOpen = () => curve('--motion-open-ease', 'cubic-bezier(0.3, 0.1, 0.3, 1)');
const openMs = (h) => Math.round(Math.min(520, Math.max(280, h * 1.8)));
const foldMs = (h) => Math.round(Math.min(260, Math.max(170, h * 0.7)));

export function initApproval() {
  root = document.createElement('div');
  root.id = 'approval-layer';
  root.className = 'pr-ap-dock';
  root.hidden = true;
  root.setAttribute('data-persist', '');
  root.addEventListener('click', onClick);
  // Before a theme's box sees the key: one answer to one key (it skips what was handled).
  root.addEventListener('keydown', onKey, true);
  document.addEventListener('keydown', onOuterKey, true);
  // In a room the box sits outside the composer, so the composer's "jump to
  // latest" pill rises with it (the chat's pill already sits above it).
  new ResizeObserver(lift).observe(root);
  on('active', () => syncApproval());
  on('parts', redraw);
  on('blocks', (id) => {
    if (hints.has(id) && userCount(getView(id)) !== hints.get(id).users) {
      hints.delete(id);
      emit('approval-hint', id);
    }
  });
  dock();
}

function current() {
  const v = activeView();
  return v && v.approvals.length ? { view: v, req: v.approvals[0] } : null;
}

const userCount = (v) => (v?.blocks || []).reduce((n, b) => n + (b.kind === 'user'), 0);

/** The composer's hint after "拒絕，告訴 Prism 怎麼做" in thread `id` ('' when none). */
export function approvalHint(id) {
  const h = id && hints.get(id);
  return h ? t(h.stop ? 'approval.stopPh' : 'approval.tellPh') : '';
}

/** "拒絕，告訴 Prism 怎麼做" also stops the turn: an ordinary chat's (a
 *  group's room and a Keep working run go on; the engine decides the same). */
const stops = (view) => !view.group && !isActive(view.persistent);

// ── Where it docks ───────────────────────────────────────────────────────────

/** The place being shown: the chat (in its composer's column, above the box)
 *  or a group's room (between its conversation and its composer). */
function hostOf() {
  if (state.view === 'groups') {
    const main = $('#view-groups .gp-room-main');
    return main ? { place: 'room', parent: main, before: $(':scope > .gp-composer', main) } : null;
  }
  if (state.view !== 'chat') return null;
  const wrap = $('#composer-wrap');
  return wrap ? { place: 'chat', parent: wrap, before: $('#plan-dock', wrap) || wrap.firstElementChild } : null;
}

function dock() {
  const h = hostOf();
  if (!h) return null;
  if (root.parentNode !== h.parent || (h.before && h.before !== root && root.nextElementSibling !== h.before)) {
    if (root.parentElement !== h.parent) root.parentElement?.style.removeProperty('--ap-lift');
    stopReveal(root);
    h.parent.insertBefore(root, h.before && h.before !== root ? h.before : null);
  }
  root.dataset.place = h.place;
  return h.place;
}

function lift() {
  const main = root.parentElement;
  if (!main?.classList.contains('gp-room-main')) return;
  const h = root.offsetHeight;
  main.style.setProperty('--ap-lift', `${h ? h + (parseFloat(getComputedStyle(root).marginBottom) || 0) : 0}px`);
  // A reader at the bottom of the room stays there while the box takes its room
  // (the chat's conversation keeps itself pinned).
  const feed = $(':scope > .gp-feed', main);
  if (feed && performance.now() < pinUntil) feed.scrollTop = feed.scrollHeight;
}

/** Keep the room's conversation at its bottom for `ms`, if it is there now. */
function pinRoom(ms) {
  const feed = root.parentElement?.classList.contains('gp-room-main') && $(':scope > .gp-feed', root.parentElement);
  pinUntil = feed && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90 ? performance.now() + ms : 0;
}

const composerOf = (place) => (place === 'room' ? $('#view-groups .gp-composer') : $('#input-box'));
const isEmpty = (box) => !!box && partQuery(box, 'textarea').every((x) => !x.value.trim());

function focusComposer(place) {
  const box = composerOf(place);
  const ta = box && partQuery(box, 'textarea').at(-1);
  if (!ta) return;
  ta.focus({ preventScroll: true });
  const n = ta.value.length;
  try { ta.setSelectionRange(n, n); } catch {}
}

/** Someone is typing (a composer with words in it, or any other field): the box doesn't take the focus. */
function typing() {
  if (root.contains(document.activeElement)) return false;
  const a = deepActive();
  if (!a || a === document.body) return false;
  if (!a.matches?.('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), select, [contenteditable="true"]')) return false;
  // (A theme's box is a shadow root: from its host.)
  const box = (a.getRootNode().host || a).closest('.pr-composer, .gp-composer, #input-box');
  return !(box && isEmpty(box));
}

/** A menu, a popover or a dialog is open elsewhere: its Esc is its own. */
function popupOpen() {
  for (const el of document.querySelectorAll('[role="menu"], [role="dialog"], [role="listbox"], .pr-modal-layer:not([hidden])')) {
    if (root.contains(el) || el.closest('[data-leaving]') || el.closest('[hidden]')) continue;
    if (el.getClientRects().length) return true;
  }
  // (A theme's menu lives outside the page's tree, a list of its box inside it.)
  const own = document.getElementById('input-box');
  if (own && partQuery(own, '[role="listbox"], [role="menu"]').length) return true;
  return !!document.querySelector('.pr-ctx-part');
}

// ── Answering ────────────────────────────────────────────────────────────────

async function decide(decision, { tell = false, stop = false } = {}) {
  const cur = current();
  if (!cur) return;
  const { view, req } = cur;
  const place = root.dataset.place;
  const hadFocus = root.contains(document.activeElement) || document.activeElement === document.body;
  view.approvals.shift();
  // Stopped: the turn ends there, as with Stop; nothing else in it waits.
  if (stop) view.approvals.length = 0;
  const tool = view.blocks.find((b) => b.kind === 'tool' && b.call_id === req.call_id);
  if (tool) {
    if (req.subagent) {
      // A subagent asked: its own row takes the answer; the subagent goes on either way.
      tool.status = 'running';
      const own = tool.sub?.blocks.find((b) => b.kind === 'tool' && b.call_id === req.subagent.call_id);
      if (own) {
        own.status = decision === 'deny' ? 'denied' : 'running';
        own.rev++;
      }
    } else {
      tool.status = decision === 'deny' ? 'denied' : 'running';
    }
    tool.rev++;
  }
  // The hint lasts until the next message, or until another request is allowed (you moved on).
  if (tell || hints.has(view.id)) {
    if (tell) hints.set(view.id, { users: userCount(view), stop });
    else if (decision !== 'deny') hints.delete(view.id);
    emit('approval-hint', view.id);
  }
  emit('blocks', view.id);
  // "Tell Prism": the composer, with its hint (a next request still shows, and waits).
  sync({ focus: tell ? false : hadFocus });
  if (tell) focusComposer(place);
  else if (hadFocus && !view.approvals.length) focusComposer(place);
  try {
    await transport.call('submit', { thread_id: view.id, op: { type: 'approval', request_id: req.request_id, decision: stop ? 'abort' : decision } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

// The answers: Prism's buttons, or those of a theme's box (parts.js).
const opts = () => partQuery(root, '[data-decision], .pr-ap-opt');
// The element an event began at, also inside a part's shadow root.
const origin = (e) => e.composedPath()[0];
const optOf = (e) => origin(e).closest?.('[data-decision], .pr-ap-opt');

function pick(btn) {
  if (!btn?.dataset.decision || leaving) return;
  decide(btn.dataset.decision, { tell: btn.hasAttribute('data-tell'), stop: btn.hasAttribute('data-stop') });
}

function select(i, { focus = true } = {}) {
  const list = opts();
  if (!list.length) return;
  sel = Math.max(0, Math.min(list.length - 1, i));
  const part = root.firstElementChild;
  if (part?.dataset.part) updatePart(part, partProps());
  list.forEach((b, j) => {
    b.dataset.selected = String(j === sel);
    b.tabIndex = j === sel ? 0 : -1;
  });
  if (focus) list[sel].focus({ preventScroll: true });
}

function onClick(e) {
  const tog = origin(e).closest('[data-ap-toggle]');
  if (tog) return toggle(tog);
  const btn = optOf(e);
  if (btn) pick(btn);
}

/** Fold or open a diff (remembered), or show all of an MCP tool's arguments. */
function toggle(btn) {
  const box = btn.closest('[data-open]');
  if (!box) return;
  const open = box.dataset.open !== 'true';
  box.dataset.open = String(open);
  btn.setAttribute('aria-expanded', String(open));
  if (btn.dataset.apToggle === 'diff') {
    diffOpen = open;
    btn.title = t(open ? 'approval.hideDiff' : 'approval.showDiff');
  } else {
    const label = btn.querySelector('span');
    if (label) label.textContent = open ? t('approval.lessArgs') : t('approval.moreArgs', { n: btn.dataset.lines });
  }
}

const composing = (e) => e.isComposing || e.keyCode === 229;

function onKey(e) {
  if (composing(e) || leaving) return;
  const list = opts();
  if (!list.length) return;
  const at = Math.max(0, list.indexOf(optOf(e)));
  const onOpt = !!optOf(e);
  const k = e.key;
  if (k === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    pick(list.at(-1));
  } else if (k === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    pick(list.find((b) => b.dataset.decision === 'approve_for_session') || list[0]);
  } else if (/^[1-9]$/.test(k) && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const b = list[+k - 1];
    if (b) {
      e.preventDefault();
      select(+k - 1);
      pick(b);
    }
  } else if (k === 'ArrowDown') {
    e.preventDefault();
    if (onOpt && at === list.length - 1) focusComposer(root.dataset.place);
    else select(onOpt ? at + 1 : sel);
  } else if (k === 'ArrowUp') {
    e.preventDefault();
    select(onOpt ? at - 1 : sel);
  } else if (k === 'Home' || k === 'End') {
    e.preventDefault();
    select(k === 'Home' ? 0 : list.length - 1);
  } else if ((k === 'Enter' || k === ' ') && onOpt) {
    e.preventDefault();
    pick(list[at]);
  }
}

/** Keys from outside the box: ↑ from an empty composer goes up into it, Esc
 *  there or with nothing focused denies (before the composer's Esc, which
 *  would stop the turn). */
function onOuterKey(e) {
  if (root.hidden || leaving || composing(e) || root.contains(e.target)) return;
  if (e.key !== 'Escape' && e.key !== 'ArrowUp') return;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  const box = e.target.closest?.('.pr-composer, .gp-composer, #input-box');
  const here = box && box === composerOf(root.dataset.place);
  const body = e.target === document.body || e.target === document.documentElement;
  if (!(here && isEmpty(box) && origin(e).matches('textarea')) && !(body && e.key === 'Escape')) return;
  if (popupOpen()) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'ArrowUp') select(sel);
  else pick(opts().at(-1));
}

/** Keep working's 查看: the live request, when one waits here (false: none). */
export function focusApproval() {
  if (!root || root.hidden || leaving || !root.getClientRects().length) return false;
  select(sel);
  return true;
}

// ── What it shows ────────────────────────────────────────────────────────────

const tilde = (p) => String(p || '').replace(/^\/(Users|home)\/[^/]+/, '~');

const REMOTE = new Set(['remote_command', 'remote_file_change', 'remote_file_read']);

/** "Allow for this chat" is offered (not for production hosts, sudo,
 *  sensitive reads, or local commands that reach another computer). */
function sessionOk(req) {
  const a = req.approval || {};
  if (a.kind === 'remote_file_read') return false;
  if (REMOTE.has(a.kind)) return a.session_ok !== false;
  if (a.kind === 'command' && a.ssh) return false;
  return true;
}

/** Which host a remote call is on: its label, tinted for production hosts. */
function hostBadge(a) {
  return html`<span class="pr-host-badge" data-host="${a.host}" data-prod="${!!hostById(a.host)?.production}">${icon('server', 12)}<span>${a.host_label || a.host}</span></span>`;
}

/** "{host} is production." before another note (no space after 。 in Chinese). */
function prodPrefix(a) {
  if (!hostById(a.host)?.production) return '';
  return `${t('approval.prodNote', { host: a.host_label || a.host })}${getLang() === 'en' ? ' ' : ''}`;
}

const folderRow = (cwd) => html`<div class="pr-approve-where">${icon('folder', 12)}<span class="pr-mono" title="${cwd}">${tilde(cwd)}</span></div>`;

/** A command in mono, where it runs under it. */
const cmdInset = (cmd, where) => html`<div class="pr-ap-inset pr-ap-cmd"><pre class="pr-approve-cmd pr-selectable">${cmd}</pre>${moreBelow()}${where}</div>`;

/** A file: its name and counts on a row that folds its diff. */
function fileInset(path, diff, lead = '', folds = true) {
  const { html: dh, stats } = diffHtml(diff);
  const open = diffOpen || !folds;
  return html`<div class="pr-ap-inset pr-approve-file" data-open="${open}">
    <button type="button" class="pr-approve-file-head" data-ap-toggle="diff" aria-expanded="${open}" title="${t(open ? 'approval.hideDiff' : 'approval.showDiff')}" ${folds ? '' : 'disabled'}>
      ${lead}<span class="pr-mono">${path}</span>
      <span class="pr-diff-stats"><b class="is-add">+${stats.add}</b><b class="is-del">−${stats.del}</b></span>
      ${folds ? icon('chevron-down', 12, 'pr-ap-chev') : ''}
    </button>
    <div class="pr-ap-fold"><div class="pr-ap-fold-in"><div class="pr-approve-diff">${diff ? dh : html`<div class="pr-dim pr-pad">${t('approval.emptyDiff')}</div>`}</div>${moreBelow()}</div></div>
  </div>`;
}

/** An MCP tool: its server and name, its arguments (long ones folded to a few lines). */
function mcpInset(a, folds = true) {
  const args = String(a.arguments || '').trim();
  const has = args && args !== '{}';
  const lines = has ? args.split('\n').length : 0;
  const long = folds && lines > 7;
  return html`<div class="pr-ap-inset pr-ap-mcp" data-long="${long}" data-open="${!long}">
    <div class="pr-ap-mcp-head">${icon('plug', 12)}<span class="pr-mono">${a.server}</span><span class="pr-approve-sep">·</span><span class="pr-mono pr-ap-mcp-tool">${a.tool}</span></div>
    ${has ? html`<pre class="pr-approve-cmd is-json pr-selectable">${args}</pre>${moreBelow()}` : html`<div class="pr-approve-other">${t('approval.noArgs')}</div>`}
    ${long ? html`<button type="button" class="pr-ap-more" data-ap-toggle="args" data-lines="${lines}" aria-expanded="false"><span>${t('approval.moreArgs', { n: lines })}</span>${icon('chevron-down', 12, 'pr-ap-chev')}</button>` : ''}
  </div>`;
}

/** A change to a note: the text's, or where the note goes. */
function noteBody(a, folds = true) {
  if (!a.to) return html`${fileInset(a.path, a.diff, '', folds)}
    ${a.links ? html`<p class="pr-approve-note is-remote">${icon('link', 12)}<span>${t(a.links === 1 ? 'nt.headLinks1' : 'nt.headLinks', { n: a.links })}</span></p>` : ''}
    <p class="pr-approve-note is-remote">${icon('undo', 12)}<span>${t(a.created ? 'nt.newNote' : 'nt.editNote')}</span></p>`;
  return html`<div class="pr-ap-inset pr-ap-cmd">
      <div class="pr-approve-remote-read">${icon('file', 13)}<span class="pr-mono">${a.path}</span></div>
      <div class="pr-approve-remote-read">${icon('arrow-right', 13)}<span class="pr-mono">${a.to}</span></div>
    </div>
    ${a.links ? html`<p class="pr-approve-note is-remote">${icon('link', 12)}<span>${t(a.links === 1 ? 'nt.links1' : 'nt.links', { n: a.links })}</span></p>` : ''}`;
}

function webOf(a) {
  const url = String(a.description || '').replace(/^fetch /, '');
  let host = '';
  try { host = new URL(url).host; } catch {}
  return { url, host };
}

function bodyHtml(req, folds = true) {
  const a = req.approval || {};
  if (a.kind === 'command' && a.sandbox_denied) {
    // The sandbox stopped it: what it said, then the command to run outside.
    return html`
      <div class="pr-approve-denied">
        <div class="pr-approve-denied-head">${icon('shield-alert', 13)}<span>${t('sandbox.blocked')}</span></div>
        <pre class="pr-approve-denied-out">${a.sandbox_denied}</pre>
      </div>
      ${cmdInset(a.command, folderRow(a.cwd))}
      <p class="pr-approve-note">${t('sandbox.rerunHint')}</p>`;
  }
  if (a.kind === 'command') {
    return html`${cmdInset(a.command, folderRow(a.cwd))}
      ${a.ssh ? html`<p class="pr-approve-note is-warn">${icon('shield-alert', 12)}<span>${t('approval.sshLocal')}</span></p>` : ''}`;
  }
  if (a.kind === 'remote_command') {
    return html`${cmdInset(a.command, html`<div class="pr-approve-where">${hostBadge(a)}<span class="pr-mono pr-approve-target">${a.target}</span><span class="pr-approve-sep">·</span>${icon('folder', 12)}<span class="pr-mono" title="${a.cwd}">${a.cwd}</span></div>`)}
      <p class="pr-approve-note is-remote">${icon('shield-alert', 12)}<span>${prodPrefix(a)}${t('approval.remoteNote')}</span></p>`;
  }
  if (a.kind === 'remote_file_read') {
    return html`<div class="pr-ap-inset pr-ap-cmd">
        <div class="pr-approve-remote-read">${icon('file', 13)}<span class="pr-mono">${a.path}</span></div>
        <div class="pr-approve-where">${hostBadge(a)}<span class="pr-mono pr-approve-target">${a.target}</span></div>
      </div>
      <p class="pr-approve-note is-warn">${icon('shield-alert', 12)}<span>${t('approval.sensitiveNote')}</span></p>`;
  }
  if (a.kind === 'remote_file_change') {
    return html`${fileInset(a.path, a.diff, hostBadge(a), folds)}
      <p class="pr-approve-note is-remote">${icon('undo', 12)}<span>${prodPrefix(a)}${t('approval.remoteFileNote')}</span></p>`;
  }
  if (a.kind === 'mcp_tool') return mcpInset(a, folds);
  if (a.kind === 'file_change') return fileInset(a.path, a.diff, '', folds);
  if (a.kind === 'note_change') return noteBody(a, folds);
  if (req.tool === 'web_fetch') {
    const { url, host } = webOf(a);
    return html`<div class="pr-ap-inset pr-approve-web"><div class="pr-approve-web-host">${host || url}</div><div class="pr-approve-web-url pr-mono">${url}</div></div>`;
  }
  return html`<div class="pr-ap-inset pr-approve-other">${a.description || JSON.stringify(a)}</div>`;
}

/** What `bodyHtml` shows, as data, for a theme that draws it: `code` is what is
 *  asked about, whole and exact. */
function detailOf(req) {
  const a = req.approval || {};
  const notes = [];
  const note = (text, warn = false) => notes.push({ text, warn });
  const host = a.host ? { label: a.host_label || a.host, prod: !!hostById(a.host)?.production } : null;
  const below = { more: t('approval.belowMore'), end: t('approval.belowEnd') };
  const out = { code: '', below, file: null, denied: null, host, target: a.target || '', cwd: '', site: '', notes };
  const file = (path, diff) => {
    const { rows, stats } = parseUnifiedDiff(diff);
    const files = filesOf(rows);
    // Several files: a row with the name comes before each one's changes.
    const named = new Map(files.length > 1 ? files.map((f) => [f.row, { type: 'file', text: f.name, note: f.note ? t(f.note) : '', add: f.add, del: f.del, lines: t('approval.diffLines', { n: f.lines }) }]) : []);
    out.file = { path, add: stats.add, del: stats.del, rows: rows.filter((r) => r.type !== 'file' || named.has(r)).map((r) => named.get(r) || r), empty: t('approval.emptyDiff'), hide: t('approval.hideDiff'), show: t('approval.showDiff'),
      labels: { lineCount: t('approval.diffLines', { n: rows.length }), scrollRegion: path, scrollHorizontally: '', addedLine: t('approval.added'), removedLine: t('approval.removed') },
    };
  };
  if (a.kind === 'command') {
    out.code = a.command;
    out.cwd = tilde(a.cwd);
    if (a.sandbox_denied) {
      out.denied = { title: t('sandbox.blocked'), text: a.sandbox_denied };
      note(t('sandbox.rerunHint'));
    } else if (a.ssh) note(t('approval.sshLocal'), true);
  } else if (a.kind === 'remote_command') {
    out.code = a.command;
    out.cwd = a.cwd;
    note(t('approval.remoteNote'));
  } else if (a.kind === 'remote_file_read') {
    out.code = a.path;
    note(t('approval.sensitiveNote'), true);
  } else if (a.kind === 'remote_file_change') {
    file(a.path, a.diff);
    note(t('approval.remoteFileNote'));
  } else if (a.kind === 'file_change') file(a.path, a.diff);
  else if (a.kind === 'mcp_tool') {
    const args = String(a.arguments || '').trim();
    out.site = `${a.server} · ${a.tool}`;
    out.code = args && args !== '{}' ? args : '';
    if (!out.code) note(t('approval.noArgs'));
  } else if (req.tool === 'web_fetch') {
    const { url, host: site } = webOf(a);
    out.site = site;
    out.code = url;
  } else out.code = a.description || JSON.stringify(a);
  return out;
}

/** One plain question, like Claude Desktop and Codex ask it. */
function titleOf(req) {
  const a = req.approval || {};
  const kind = a.kind;
  const base = String(a.path || '').split(/[\\/]/).pop();
  // Several files come as `a, b`: how many, as the names are right below.
  const files = String(a.path || '').split(', ');
  const changed = files.length > 1 ? t('approval.nFiles', { n: files.length }) : base || a.path;
  const host = a.host_label || a.host;
  if (kind === 'command' && a.sandbox_denied) return t('sandbox.qRerun');
  if (kind === 'remote_command') return t('approval.qRemote', { host });
  if (kind === 'remote_file_change') return t('approval.qRemoteFile', { f: changed, host });
  if (kind === 'remote_file_read') return t('approval.qRemoteRead', { f: base || a.path, host });
  if (kind === 'command') return t('approval.qCommand');
  if (kind === 'file_change') return t('approval.qFile', { f: changed });
  if (kind === 'note_change') return t(a.to ? 'nt.qMove' : a.created ? 'nt.qNew' : 'nt.qEdit', { f: noteTitle(a.path) });
  if (kind === 'mcp_tool') return t('approval.qMcp', { tool: a.tool, server: a.server });
  if (req.tool === 'web_fetch') return t('approval.qWeb', { host: webOf(a).host || t('approval.thisSite') });
  return t('approval.qOther', { tool: req.tool });
}

/** A request as it is shown: nothing in it can hide or change its order. */
function readable(v) {
  if (typeof v === 'string') return showHidden(v);
  if (Array.isArray(v)) return v.map(readable);
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, readable(x)])) : v;
}

/** What a request that waits as a card asks about, unfolded (persist-rows.js). */
export function askedHtml(approval, tool) {
  return html`<div class="pr-approve is-inline is-card">${bodyHtml({ tool, approval: readable(approval) }, false)}</div>`;
}

/** The same as data, for a theme that draws such a card itself. */
export const askedDetail = (approval, tool) => detailOf({ tool, approval: readable(approval) });

/** What the box of this request shows besides its body. */
function factsOf(view, req) {
  const a = req.approval || {};
  const kind = a.kind;
  const web = req.tool === 'web_fetch';
  const glyph = REMOTE.has(kind) ? 'server' : kind === 'command' ? 'terminal' : kind === 'file_change' ? 'file-edit' : kind === 'note_change' ? 'book' : kind === 'mcp_tool' ? 'plug' : web ? 'globe' : 'shield-alert';
  const prod = REMOTE.has(kind) && !!hostById(a.host)?.production;
  const choices = [{ d: 'approve', label: t('approval.allow') }];
  if (sessionOk(req)) choices.push({ d: 'approve_for_session', label: REMOTE.has(kind) ? t('approval.allowSessionHost', { host: a.host_label || a.host }) : t('approval.allowSession') });
  choices.push({ d: 'deny', label: t('approval.denyTell'), tell: true, stop: stops(view) });
  const more = view.approvals.length - 1;
  const from = !req.subagent ? '' : view.group ? req.subagent.label.split(' · ')[0] : t('agents.askedBy', { label: req.subagent.label });
  return { choices, glyph, prod, from, more };
}

function boxHtml(view, asked) {
  const req = { ...readable(asked), request_id: asked.request_id };
  const kind = req.approval?.kind;
  const { choices, glyph, prod, from, more } = factsOf(view, req);
  return html`<section class="pr-approve is-inline" role="group" aria-labelledby="pr-approve-title" data-kind="${kind}" data-prod="${prod}" data-request="${req.request_id}" data-testid="approval-box">
    <div class="pr-ap-head">
      <span class="pr-approve-glyph" aria-hidden="true">${icon(glyph, 15)}</span>
      <div class="pr-approve-title" id="pr-approve-title">
        ${from ? html`<span class="pr-approve-from">${icon('agents', 12)}${from}</span>` : ''}
        ${titleOf(req)}
      </div>
      ${queueHtml(more)}
    </div>
    <div class="pr-ap-body">${bodyHtml(req)}</div>${moreBelow(false)}
    <div class="pr-ap-opts" role="group" aria-label="${t('approval.choices')}">
      ${choices.map(
        (o, i) => html`<button type="button" class="pr-ap-opt" data-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}" data-decision="${o.d}"${o.tell ? html` data-tell=""` : ''}${o.stop ? html` data-stop=""` : ''} data-n="${i + 1}" data-testid="approval-option">
          <span class="pr-ap-n" aria-hidden="true">${i + 1}</span><span class="pr-ap-lb">${o.label}${o.stop ? html`<span class="pr-ap-od">${t('approval.stopNote')}</span>` : ''}</span><kbd class="pr-ap-key" aria-hidden="true">${o.tell ? 'esc' : '↵'}</kbd>
        </button>`,
      )}
    </div>
  </section>`;
}

/** The box as data, for a theme that draws it. `body`: Prism's own markup of what is asked. */
function partProps() {
  const cur = current();
  if (!cur) return null;
  const { view } = cur;
  // What a theme is told is as readable as what Prism shows.
  const req = { ...readable(cur.req), request_id: cur.req.request_id };
  const a = req.approval || {};
  const { choices, glyph, prod, from, more } = factsOf(view, req);
  return {
    title: titleOf(req),
    glyph: icon(glyph, 15).s,
    from,
    prod: prod ? a.host_label || a.host : '',
    prodTitle: prod ? t('approval.prodTag', { host: a.host_label || a.host }) : '',
    prodNote: prod ? t('approval.prodNote', { host: a.host_label || a.host }) : '',
    tool: a.kind === 'mcp_tool' ? a.tool : req.tool,
    waiting: t('tool.awaiting'),
    queue: more > 0 ? t('approval.queue', { n: more }) : '',
    more,
    detail: detailOf(req),
    body: html`<div class="pr-approve is-inline is-slot" data-kind="${a.kind}" data-prod="${prod}"><div class="pr-ap-body">${bodyHtml(req)}</div>${moreBelow(false)}</div>`.s,
    choicesLabel: t('approval.choices'),
    choices: choices.map((o) => ({ decision: o.d, label: o.label, note: o.stop ? t('approval.stopNote') : '', key: o.tell ? 'esc' : '↵', tell: !!o.tell, stop: !!o.stop })),
    selected: sel,
  };
}

/** Puts the box for this request into the layer: the theme's, else Prism's own. */
function draw(view, req) {
  const el = hasPart('approval') && drawPart('approval', partProps());
  if (el) {
    el.dataset.testid = 'approval-box';
    el.dataset.request = req.request_id;
    el.className = 'pr-ap-part';
    root.replaceChildren(el);
    // It came up without its answers (it failed while drawing): Prism's own.
    if (partQuery(root, '[data-decision]').length === factsOf(view, req).choices.length) return;
    dropPart(el);
  }
  setHtml(root, boxHtml(view, req));
}

/** The theme changed: the open box again, with what was chosen and focused. */
function redraw() {
  const cur = current();
  if (!cur || root.hidden || leaving || shownId !== cur.req.request_id) return;
  const had = root.contains(document.activeElement);
  draw(cur.view, cur.req);
  if (had) select(sel);
  else select(sel, { focus: false });
  lift();
}

const queueHtml = (more) => (more > 0 ? html`<span class="pr-approve-queue" data-testid="approval-queue">${t('approval.queue', { n: more })}</span>` : '');

/** The same request, more (or fewer) waiting behind it: only its quiet count changes. */
function syncQueue(view) {
  const part = root.firstElementChild;
  if (part?.dataset.part) return void updatePart(part, partProps());
  const head = $('.pr-ap-head', root);
  if (!head) return;
  const more = view.approvals.length - 1;
  const el = $('.pr-approve-queue', head);
  if (more > 0 && el) el.textContent = t('approval.queue', { n: more });
  else if (more > 0) {
    head.insertAdjacentHTML('beforeend', queueHtml(more).s);
    settleIn(head.lastElementChild, { y: 0, ms: 180 });
  } else el?.remove();
}

// ── Showing and folding ──────────────────────────────────────────────────────

export function syncApproval() {
  sync();
}

function sync({ focus = null } = {}) {
  if (!root) return;
  const cur = current();
  const place = cur ? dock() : hostOf()?.place || null;
  // Opened in place: the next one in the queue, or one that comes while you
  // look. Another place or conversation shows (or drops) it as part of itself.
  const at = `${place}:${state.activeId || ''}`;
  const swap = at !== seenAt;
  seenAt = at;
  if (!cur || !place) return fold(swap);
  const { view, req } = cur;
  if (shownId === req.request_id && !root.hidden && !leaving) {
    syncQueue(view);
    return;
  }
  const wasOpen = !root.hidden && !leaving && !swap;
  const from = wasOpen ? root.offsetHeight : 0;
  const take = focus ?? (wasOpen ? root.contains(document.activeElement) || !typing() : !typing());
  shownId = req.request_id;
  sel = 0;
  // Whether the room's reader is at the bottom, before the box takes its room.
  pinRoom(wasOpen ? 320 : swap ? 200 : 640);
  leaving = false;
  delete root.dataset.leaving;
  root.hidden = false;
  draw(view, req);
  if (wasOpen) {
    easeSize(root, from, { ms: 220 });
    settleIn(root.firstElementChild, { y: 0, ms: 160 });
  } else if (swap) {
    stopReveal(root);
  } else {
    reveal(root, true, { ms: [openMs(root.offsetHeight), 180], ease: easeOpen() });
  }
  lift();
  if (take) select(0);
}

function fold(instant = false) {
  shownId = null;
  if (instant && leaving) {
    stopReveal(root);
    leaving = false;
    delete root.dataset.leaving;
    root.replaceChildren();
    return;
  }
  if (root.hidden || leaving) return;
  const done = () => {
    if (!leaving) return;
    leaving = false;
    delete root.dataset.leaving;
    root.replaceChildren();
  };
  // Answered: nothing in it offers a choice any more, and it is hidden for
  // the e2e's `:not([hidden])` at once (CSS keeps it drawn while it folds).
  for (const b of partQuery(root, '[data-decision]')) b.removeAttribute('data-decision');
  leaving = true;
  root.dataset.leaving = 'true';
  root.hidden = true;
  // At once for another conversation or place (and when its place isn't drawn).
  if (instant) {
    stopReveal(root);
    done();
    return;
  }
  reveal(root, false, { ms: [320, foldMs(root.offsetHeight)], ease: easeOpen(), done });
}
