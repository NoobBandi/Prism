// Approval dialog for Event::ApprovalRequest -> Op::Approval.

import { state, activeView, emit } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, $ } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { diffHtml } from './diff.js';
import { hostById } from './hosts.js';

let root;
let shownId = null;

export function initApproval(stageEl) {
  root = document.createElement('div');
  root.className = 'pr-modal-layer';
  root.id = 'approval-layer';
  root.hidden = true;
  stageEl.appendChild(root);

  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-decision]');
    if (btn) decide(btn.dataset.decision);
  });
  document.addEventListener('keydown', (e) => {
    if (root.hidden || e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      decide('deny');
    } else if (e.key === 'Enter' && !e.shiftKey && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      const cur = current();
      decide((e.metaKey || e.ctrlKey) && cur && sessionOk(cur.req) ? 'approve_for_session' : 'approve');
    }
  });
}

function current() {
  const v = activeView();
  return v && v.approvals.length ? { view: v, req: v.approvals[0] } : null;
}

async function decide(decision) {
  const cur = current();
  if (!cur) return;
  const { view, req } = cur;
  view.approvals.shift();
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
  emit('blocks', view.id);
  syncApproval();
  try {
    await transport.call('submit', { thread_id: view.id, op: { type: 'approval', request_id: req.request_id, decision } });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
  }
}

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

function bodyHtml(req) {
  const a = req.approval || {};
  if (a.kind === 'command' && a.sandbox_denied) {
    // The sandbox stopped it: what it said, then the command to run outside.
    return html`
      <div class="pr-approve-denied">
        <div class="pr-approve-denied-head">${icon('shield-alert', 13)}<span>${t('sandbox.blocked')}</span></div>
        <pre class="pr-approve-denied-out">${a.sandbox_denied}</pre>
      </div>
      <pre class="pr-approve-cmd">${a.command}</pre>
      <div class="pr-approve-where">${icon('folder', 12)}<span class="pr-mono" title="${a.cwd}">${tilde(a.cwd)}</span></div>
      <p class="pr-approve-note">${t('sandbox.rerunHint')}</p>`;
  }
  if (a.kind === 'command') {
    return html`
      <pre class="pr-approve-cmd">${a.command}</pre>
      <div class="pr-approve-where">${icon('folder', 12)}<span class="pr-mono" title="${a.cwd}">${tilde(a.cwd)}</span></div>
      ${a.ssh ? html`<p class="pr-approve-note is-warn">${icon('shield-alert', 12)}<span>${t('approval.sshLocal')}</span></p>` : ''}`;
  }
  if (a.kind === 'remote_command') {
    return html`
      <pre class="pr-approve-cmd">${a.command}</pre>
      <div class="pr-approve-where">${hostBadge(a)}<span class="pr-mono pr-approve-target">${a.target}</span><span class="pr-approve-sep">·</span>${icon('folder', 12)}<span class="pr-mono" title="${a.cwd}">${a.cwd}</span></div>
      <p class="pr-approve-note is-remote">${icon('shield-alert', 12)}<span>${prodPrefix(a)}${t('approval.remoteNote')}</span></p>`;
  }
  if (a.kind === 'remote_file_read') {
    return html`
      <div class="pr-approve-other pr-approve-remote-read">${icon('file', 14)}<span class="pr-mono">${a.path}</span></div>
      <div class="pr-approve-where">${hostBadge(a)}<span class="pr-mono pr-approve-target">${a.target}</span></div>
      <p class="pr-approve-note is-warn">${icon('shield-alert', 12)}<span>${t('approval.sensitiveNote')}</span></p>`;
  }
  if (a.kind === 'remote_file_change') {
    const { html: dh, stats } = diffHtml(a.diff);
    return html`
      <div class="pr-approve-file">
        <div class="pr-approve-file-head">
          ${hostBadge(a)}<span class="pr-mono">${a.path}</span>
          <span class="pr-diff-stats"><b class="is-add">+${stats.add}</b><b class="is-del">−${stats.del}</b></span>
        </div>
        <div class="pr-approve-diff">${a.diff ? dh : html`<div class="pr-dim pr-pad">${t('approval.emptyDiff')}</div>`}</div>
      </div>
      <p class="pr-approve-note is-remote">${icon('undo', 12)}<span>${prodPrefix(a)}${t('approval.remoteFileNote')}</span></p>`;
  }
  if (a.kind === 'mcp_tool') {
    const args = String(a.arguments || '').trim();
    return args && args !== '{}'
      ? html`<pre class="pr-approve-cmd is-json">${args}</pre>`
      : html`<div class="pr-approve-other">${t('approval.noArgs')}</div>`;
  }
  if (a.kind === 'file_change') {
    const { html: dh, stats } = diffHtml(a.diff);
    return html`
      <div class="pr-approve-file">
        <div class="pr-approve-file-head">
          ${icon('file-edit', 13)}<span class="pr-mono">${a.path}</span>
          <span class="pr-diff-stats"><b class="is-add">+${stats.add}</b><b class="is-del">−${stats.del}</b></span>
        </div>
        <div class="pr-approve-diff">${a.diff ? dh : html`<div class="pr-dim pr-pad">${t('approval.emptyDiff')}</div>`}</div>
      </div>`;
  }
  if (req.tool === 'web_fetch') {
    const url = String(a.description || '').replace(/^fetch /, '');
    let host = url;
    try { host = new URL(url).host; } catch {}
    return html`<div class="pr-approve-web">${icon('globe', 14)}<div><div class="pr-approve-web-host">${host}</div><div class="pr-approve-web-url pr-mono">${url}</div></div></div>`;
  }
  return html`<div class="pr-approve-other">${a.description || JSON.stringify(a)}</div>`;
}

export function syncApproval() {
  if (!root) return;
  const cur = current();
  // A group's room shows its conversation too: approvals come up there as well.
  if (!cur || (state.view !== 'chat' && state.view !== 'groups')) {
    if (!root.hidden) {
      root.dataset.closing = '1';
      setTimeout(() => {
        if (!current()) {
          root.hidden = true;
          root.replaceChildren();
        }
        delete root.dataset.closing;
      }, 160);
    }
    shownId = null;
    return;
  }
  const { view, req } = cur;
  if (shownId === req.request_id && !root.hidden) return;
  shownId = req.request_id;
  const a = req.approval || {};
  const kind = a.kind;
  const web = req.tool === 'web_fetch';
  let host = '';
  if (web) {
    try { host = new URL(String(a.description || '').replace(/^fetch /, '')).host; } catch {}
  }
  const base = String(a.path || '').split(/[\\/]/).pop();
  // One plain question, like Claude Desktop and Codex ask it.
  const remoteFile = String(a.path || '').split(',').length > 1 ? String(a.path).split(',').length + ' files' : base || a.path;
  const title = kind === 'command' && a.sandbox_denied ? t('sandbox.qRerun')
    : kind === 'remote_command' ? t('approval.qRemote', { host: a.host_label || a.host })
    : kind === 'remote_file_change' ? t('approval.qRemoteFile', { f: remoteFile, host: a.host_label || a.host })
    : kind === 'remote_file_read' ? t('approval.qRemoteRead', { f: base || a.path, host: a.host_label || a.host })
    : kind === 'command' ? t('approval.qCommand')
    : kind === 'file_change' ? t('approval.qFile', { f: base || a.path })
    : kind === 'mcp_tool' ? t('approval.qMcp', { tool: a.tool, server: a.server })
    : web ? t('approval.qWeb', { host: host || t('approval.thisSite') })
    : t('approval.qOther', { tool: req.tool });
  const glyph = REMOTE.has(kind) ? 'server' : kind === 'command' ? 'terminal' : kind === 'file_change' ? 'file-edit' : kind === 'mcp_tool' ? 'plug' : web ? 'globe' : 'shield-alert';
  const prod = REMOTE.has(kind) && !!hostById(a.host)?.production;
  const sessionLabel = REMOTE.has(kind) ? t('approval.allowSessionHost', { host: a.host_label || a.host }) : t('approval.allowSession');
  const more = view.approvals.length - 1;
  setHtml(
    root,
    html`
      <div class="pr-modal-scrim"></div>
      <div class="pr-modal pr-approve" role="dialog" aria-modal="true" aria-labelledby="pr-approve-title" data-kind="${kind}" data-prod="${prod}">
        <div class="pr-approve-head">
          <span class="pr-approve-glyph">${icon(glyph, 16)}</span>
          <div class="pr-approve-title" id="pr-approve-title">
            ${req.subagent ? html`<span class="pr-approve-from">${icon('agents', 12)}${t('agents.askedBy', { label: req.subagent.label })}</span>` : ''}
            ${title}
          </div>
          ${more > 0 ? html`<span class="pr-approve-queue">${t('approval.queue', { n: more })}</span>` : ''}
        </div>
        <div class="pr-approve-body">${bodyHtml(req)}</div>
        <div class="pr-approve-foot">
          <button type="button" class="pr-btn pr-approve-deny" data-decision="deny">${t('approval.deny')}<kbd>esc</kbd></button>
          <span class="pr-approve-gap"></span>
          ${sessionOk(req) ? html`<button type="button" class="pr-btn" data-decision="approve_for_session" title="⌘↵">${sessionLabel}</button>` : ''}
          <button type="button" class="pr-btn is-primary" data-decision="approve" data-autofocus>${t('approval.allow')}<kbd>↵</kbd></button>
        </div>
      </div>`,
  );
  root.hidden = false;
  requestAnimationFrame(() => $('[data-autofocus]', root)?.focus());
}
