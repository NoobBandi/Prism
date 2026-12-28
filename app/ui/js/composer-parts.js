// The parts every composer shares (GPL-3.0-only): the chat's box, the image
// page's and a group's room are one box (a project's page has the chat's own)
// (styles/composer-box.css, `.pr-composer`): the + key at the start of its
// bar and the round send key at its end. Each view keeps its own controls
// between them and its own click hooks (`hook`: data-action="send",
// data-gp="stop", data-ig="generate"…, trusted markup from our own code).

import { html, raw } from './util.js';
import { icon } from './icons.js';

/** The + key: a round, quietly filled key that opens the view's + menu. */
export function plusKeyHtml({ hook, testid, label, title = label, cls = '' }) {
  return html`<button type="button" class="pr-composer__plus ${cls}" ${raw(hook)} data-testid="${testid}" aria-haspopup="menu" aria-expanded="false" aria-label="${label}" title="${title}">${icon('plus', 16)}</button>`;
}

/** The send key: a round key with an arrow (dim until there is something to
 *  send). While the view works it turns into its stop (a square) or, during
 *  a Keep-working run's wake, its pause (two bars; stopping it pauses the
 *  run); while dictating it is a tick. `face`: 'send' | 'stop' | 'pause' | 'done'. The glyph has its own data-key,
 *  so a change of face fades the new one in (morph's data-reveal="fade"). */
export function sendKeyHtml({ face = 'send', hook, testid, label, title = label, disabled = false, type = 'button', cls = '', attrs = '' }) {
  const glyph = face === 'stop'
    ? html`<span class="pr-sk-glyph pr-sk-stop" data-key="sk-stop" data-reveal="fade" aria-hidden="true"></span>`
    : face === 'pause'
      ? html`<span class="pr-sk-glyph pr-sk-pause" data-key="sk-pause" data-reveal="fade" aria-hidden="true"></span>`
      : face === 'done'
        ? html`<span class="pr-sk-glyph" data-key="sk-done" data-reveal="fade" aria-hidden="true">${icon('check', 16)}</span>`
        : html`<span class="pr-sk-glyph" data-key="sk-send" data-reveal="fade" aria-hidden="true">${icon('arrow-up', 16)}</span>`;
  return html`<button type="${type}" class="pr-composer__send ${face === 'send' || face === 'done' ? '' : 'is-running'} ${cls}" ${raw(hook)} ${raw(attrs)} data-key="send" data-face="${face}" data-testid="${testid}" aria-label="${label}" title="${title}" ${disabled ? 'disabled' : ''}>${glyph}</button>`;
}
