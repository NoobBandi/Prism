// Login prompts ssh asks while connecting a host (the askpass bridge): trust
// a new host key, a key passphrase, a password, a one-time code; and the
// password sudo wants there. They come as `ssh_prompt` events, queue like
// approvals and are answered with `ssh_prompt_answer`. What is typed goes
// straight to ssh or sudo: it is never kept here after the answer is sent.
//
// Also a small diff confirmation (restoring a remote file from its backup).

import { html, setHtml, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { transport } from './transport.js';
import { diffHtml } from './diff.js';
import { emit } from './state.js';

const queue = [];
let layer = null;
let shown = null;
let before = null; // where the cursor was

function stage() {
  return document.getElementById('stage') || document.body;
}

export function showPrompt(p) {
  if (queue.some((x) => x.request_id === p.request_id)) return;
  queue.push(p);
  sync();
}

export function closePrompt(requestId) {
  const i = queue.findIndex((x) => x.request_id === requestId);
  if (i < 0) return;
  queue.splice(i, 1);
  sync();
}

async function answer(value) {
  const p = queue.shift();
  sync();
  if (!p) return;
  try {
    await transport.call('ssh_prompt_answer', { request_id: p.request_id, answer: value });
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e?.message || e }) });
  }
}

function close() {
  if (!layer) return;
  const el = layer;
  layer = null;
  shown = null;
  document.removeEventListener('keydown', onKey, true);
  if (before?.isConnected) before.focus();
  before = null;
  el.dataset.closing = '1';
  setTimeout(() => el.remove(), 150);
}

const focusFirst = () => $('.pr-sp-secret, [type="submit"]', layer)?.focus();

// While it is open the keyboard is the dialog's, wherever the cursor is:
// a password never lands in the composer, nor does Esc stop the turn.
function onKey(e) {
  if (e.key === 'Escape' && !e.isComposing) {
    e.preventDefault();
    e.stopImmediatePropagation();
    answer(null);
  } else if (!layer.contains(document.activeElement)) {
    e.stopImmediatePropagation();
    focusFirst();
  }
}

const KEY_CMD = {
  ED25519: 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub',
  ECDSA: 'ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub',
  RSA: 'ssh-keygen -lf /etc/ssh/ssh_host_rsa_key.pub',
};

function hostKeyHtml(p) {
  const cmd = KEY_CMD[p.key_type] || KEY_CMD.ED25519;
  return html`
    <p class="pr-sp-lead">${t('prompt.hostKeyBody')}</p>
    <div class="pr-sp-fp">
      <div class="pr-sp-fp-head"><span>${p.key_type ? t('prompt.key', { type: p.key_type }) : 'SHA256'}</span><span class="pr-grow"></span>
        <button type="button" class="pr-btn-ghost pr-sp-copy" data-sp="copy" data-text="${p.fingerprint || ''}">${icon('copy', 12)}<span>${t('prompt.copy')}</span></button></div>
      <div class="pr-sp-fp-value pr-mono pr-selectable" data-testid="ssh-fingerprint">${p.fingerprint || p.text}</div>
    </div>
    <div class="pr-sp-verify"><span>${t('prompt.verify')}</span><div class="pr-sp-cmd pr-mono pr-selectable">${cmd}</div></div>
    <label class="pr-sp-paste"><span>${t('prompt.paste')}</span>
      <input class="pv-input pr-mono" name="fp" type="text" spellcheck="false" autocomplete="off" placeholder="SHA256:…" /></label>`;
}

function secretHtml(p) {
  const body = p.kind === 'passphrase' ? t('prompt.passphraseBody', { key: p.key_path || 'key' }) : p.kind === 'password' ? t('prompt.passwordBody') : p.kind === 'sudo' ? t('prompt.sudoBody') : '';
  return html`
    ${p.kind === 'sudo' ? html`<pre class="pr-sp-raw pr-selectable" data-testid="sudo-command">${p.text}</pre>` : ''}
    ${body ? html`<p class="pr-sp-lead">${body}</p>` : ''}
    ${p.retry ? html`<p class="pr-sp-wrong" role="alert" id="pr-sp-wrong">${icon('alert-triangle', 14)}<span>${t('prompt.wrong')}</span></p>` : ''}
    ${p.kind === 'other' || p.kind === 'otp' ? html`<pre class="pr-sp-raw">${p.text}</pre>` : ''}
    <input class="pv-input pr-sp-secret" name="secret" type="${p.kind === 'otp' || p.kind === 'other' ? 'text' : 'password'}" autocomplete="off" spellcheck="false" data-testid="ssh-secret" aria-label="${p.kind === 'otp' ? t('prompt.code') : p.kind === 'other' ? p.text : t('prompt.password')}" ${p.retry ? 'aria-invalid="true" aria-describedby="pr-sp-wrong"' : ''} ${p.kind === 'otp' ? 'inputmode="numeric"' : ''} />`;
}

function render(p) {
  const host = p.host_label || p.host;
  const title = p.kind === 'host_key' ? t('prompt.hostKeyTitle', { host })
    : p.kind === 'passphrase' ? t('prompt.passphraseTitle', { host })
    : p.kind === 'password' ? t('prompt.passwordTitle', { host })
    : p.kind === 'otp' ? t('prompt.otpTitle', { host })
    : p.kind === 'sudo' ? t('prompt.sudoTitle', { host })
    : t('prompt.otherTitle', { host });
  const more = queue.length - 1;
  setHtml(
    layer,
    html`<div class="pr-modal-scrim"></div>
      <form class="pr-modal pr-sp" role="dialog" aria-modal="true" aria-labelledby="pr-sp-title" data-kind="${p.kind}" data-testid="ssh-prompt">
        <div class="pr-sp-head">
          <span class="pr-sp-glyph">${icon(p.kind === 'host_key' ? 'shield' : 'key', 16)}</span>
          <div class="pr-sp-titles">
            <div class="pr-sp-title" id="pr-sp-title">${title}</div>
            <div class="pr-sp-target pr-mono">${p.target || p.host}</div>
          </div>
          ${more > 0 ? html`<span class="pr-approve-queue">${t('prompt.queue', { n: more })}</span>` : ''}
        </div>
        <div class="pr-sp-body">${p.kind === 'host_key' ? hostKeyHtml(p) : secretHtml(p)}</div>
        <div class="pr-sp-foot">
          <button type="button" class="pr-btn pr-approve-deny" data-sp="cancel">${t('prompt.cancel')}<kbd>esc</kbd></button>
          <span class="pr-approve-gap"></span>
          <button type="submit" class="pr-btn is-primary" data-testid="ssh-prompt-ok">${p.kind === 'host_key' ? t('prompt.trust') : t('prompt.continue')}<kbd>↵</kbd></button>
        </div>
      </form>`,
  );
  // Now, not in the next frame: what is typed until then would go elsewhere.
  focusFirst();
}

function sync() {
  const p = queue[0];
  if (!p) return close();
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'pr-modal-layer pr-sp-layer';
    layer.addEventListener('submit', (e) => {
      e.preventDefault();
      const cur = queue[0];
      if (!cur) return;
      const form = e.target;
      if (cur.kind === 'host_key') {
        const fp = form.elements.fp?.value.trim();
        answer(fp || 'yes');
      } else {
        const v = form.elements.secret?.value ?? '';
        // The field is cleared before anything else happens.
        if (form.elements.secret) form.elements.secret.value = '';
        answer(v);
      }
    });
    layer.addEventListener('click', (e) => {
      const b = e.target.closest('[data-sp]');
      if (!b) return;
      if (b.dataset.sp === 'cancel') answer(null);
      if (b.dataset.sp === 'copy') {
        navigator.clipboard?.writeText(b.dataset.text || '').catch(() => {});
        const label = b.querySelector('span');
        if (label) label.textContent = t('prompt.copied');
        setTimeout(() => label && (label.textContent = t('prompt.copy')), 1300);
      }
    });
    before = document.activeElement;
    document.addEventListener('keydown', onKey, true);
    stage().appendChild(layer);
  }
  if (shown === p.request_id) return;
  shown = p.request_id;
  render(p);
}

/** A confirmation that shows a diff (restoring a remote file). */
export function diffConfirm({ title, sub, path, diff, note, confirm }) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'pr-modal-layer';
    const { html: dh, stats } = diffHtml(diff || '');
    setHtml(
      el,
      html`<div class="pr-modal-scrim" data-close></div>
        <div class="pr-modal pr-approve" role="dialog" aria-modal="true" data-kind="remote_file_change" data-testid="restore-dialog">
          <div class="pr-approve-head">
            <span class="pr-approve-glyph">${icon('undo', 16)}</span>
            <div class="pr-approve-title">${title}${sub ? html`<span class="pr-approve-sub pr-mono">${sub}</span>` : ''}</div>
          </div>
          <div class="pr-approve-body">
            <div class="pr-approve-file">
              <div class="pr-approve-file-head">${icon('file-edit', 13)}<span class="pr-mono">${path}</span>
                <span class="pr-diff-stats"><b class="is-add">+${stats.add}</b><b class="is-del">−${stats.del}</b></span></div>
              <div class="pr-approve-diff">${diff ? dh : html`<div class="pr-dim pr-pad">${t('approval.emptyDiff')}</div>`}</div>
            </div>
            ${note ? html`<p class="pr-approve-note">${note}</p>` : ''}
          </div>
          <div class="pr-approve-foot">
            <button type="button" class="pr-btn pr-approve-deny" data-close>${t('common.cancel')}<kbd>esc</kbd></button>
            <span class="pr-approve-gap"></span>
            <button type="button" class="pr-btn is-primary" data-ok>${confirm}<kbd>↵</kbd></button>
          </div>
        </div>`,
    );
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      el.dataset.closing = '1';
      setTimeout(() => el.remove(), 150);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        done(false);
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        done(true);
      }
    };
    document.addEventListener('keydown', onKey, true);
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) done(false);
      if (e.target.closest('[data-ok]')) done(true);
    });
    stage().appendChild(el);
    requestAnimationFrame(() => $('[data-ok]', el)?.focus());
  });
}
