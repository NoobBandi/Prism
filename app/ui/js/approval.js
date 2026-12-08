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
    tool.status = decision === 'deny' ? 'denied' : 'running';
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

function bodyHtml(req) {
  const a = req.approval || {};
  if (a.kind === 'command') {
    return html`
      <div class="pr-approve-term">
        <div class="pr-approve-term-head">${icon('terminal', 12)}<span>${t('approval.cwd')}</span><span class="pr-mono pr-dim">${a.cwd}</span></div>
        <pre class="pr-approve-cmd"><span class="pr-prompt">$</span> ${a.command}</pre>
      </div>`;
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
  if (!cur || state.view !== 'chat') {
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
  const kind = req.approval?.kind;
  const web = req.tool === 'web_fetch';
  const lead = kind === 'command' ? t('approval.command') : kind === 'file_change' ? t('approval.file') : web ? t('approval.web') : t('approval.other');
  const more = view.approvals.length - 1;
  setHtml(
    root,
    html`
      <div class="pr-modal-scrim"></div>
      <div class="pr-modal pr-approve" role="dialog" aria-modal="true" aria-labelledby="pr-approve-title" data-kind="${kind}">
        <div class="pr-approve-head">
          <span class="pr-approve-badge">${icon(kind === 'command' ? 'terminal' : kind === 'file_change' ? 'file-edit' : web ? 'globe' : 'shield-alert', 16)}</span>
          <div class="pr-approve-titles">
            <div class="pr-approve-title" id="pr-approve-title">${t('approval.title')}</div>
            <div class="pr-approve-lead">${lead} · <span class="pr-mono">${req.tool}</span></div>
          </div>
          ${more > 0 ? html`<span class="pr-pill is-warn">${t('approval.queue', { n: more })}</span>` : ''}
        </div>
        <div class="pr-approve-body">${bodyHtml(req)}</div>
        <div class="pr-approve-foot">
          <span class="pr-approve-hint">${t('approval.hint')}</span>
          <div class="pr-approve-actions">
            <button type="button" class="pr-btn is-danger-ghost" data-decision="deny">${t('approval.deny')}</button>
            <button type="button" class="pr-btn" data-decision="approve_for_session">${t('approval.allowSession')}</button>
            <button type="button" class="pr-btn is-primary" data-decision="approve" data-autofocus>${t('approval.allow')}</button>
          </div>
        </div>
      </div>`,
  );
  root.hidden = false;
  requestAnimationFrame(() => $('[data-autofocus]', root)?.focus());
}
