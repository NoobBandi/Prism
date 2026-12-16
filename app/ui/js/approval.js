// Approval dialog for Event::ApprovalRequest -> Op::Approval.

import { state, activeView, emit } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { diffHtml } from './diff.js';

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
      decide(e.metaKey || e.ctrlKey ? 'approve_for_session' : 'approve');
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
      <div class="pr-approve-where">${icon('folder', 12)}<span class="pr-mono" title="${a.cwd}">${tilde(a.cwd)}</span></div>`;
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
  const title = kind === 'command' && a.sandbox_denied ? t('sandbox.qRerun')
    : kind === 'command' ? t('approval.qCommand')
    : kind === 'file_change' ? t('approval.qFile', { f: base || a.path })
    : kind === 'mcp_tool' ? t('approval.qMcp', { tool: a.tool, server: a.server })
    : web ? t('approval.qWeb', { host: host || t('approval.thisSite') })
    : t('approval.qOther', { tool: req.tool });
  const glyph = kind === 'command' ? 'terminal' : kind === 'file_change' ? 'file-edit' : kind === 'mcp_tool' ? 'plug' : web ? 'globe' : 'shield-alert';
  const more = view.approvals.length - 1;
  setHtml(
    root,
    html`
      <div class="pr-modal-scrim"></div>
      <div class="pr-modal pr-approve" role="dialog" aria-modal="true" aria-labelledby="pr-approve-title" data-kind="${kind}">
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
          <button type="button" class="pr-btn" data-decision="approve_for_session" title="⌘↵">${t('approval.allowSession')}</button>
          <button type="button" class="pr-btn is-primary" data-decision="approve" data-autofocus>${t('approval.allow')}<kbd>↵</kbd></button>
        </div>
      </div>`,
  );
  root.hidden = false;
  requestAnimationFrame(() => $('[data-autofocus]', root)?.focus());
}
