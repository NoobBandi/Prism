// First-run card on the home screen: shown instead of 「WORKSPACE READY」 while
// no provider is configured. Four popular cloud presets, a self-hosted row
// (Ollama · LM Studio · 更多) and 「更多…」. Every choice opens the add form on
// top of the home screen; nothing navigates to Settings.
//
// chat.js renders the home once and caches it, so the card lives in a slot
// (`.pv-home-slot`) that this module keeps up to date on config changes.

import { on } from '../state.js';
import { html, morph, $ } from '../util.js';
import { t, onLang } from '../i18n.js';
import { hasProviders, loadPresets, presetsNow, presetById, logoHtml } from './core.js';
import { openAddPalette, openPresetForm } from './palette.js';

const CLOUD = ['deepseek', 'openai', 'anthropic', 'gemini'];
const SELF = ['ollama', 'lmstudio'];

function cardHtml() {
  const name = (id, fallback) => presetById(id)?.name || fallback;
  const logo = (id) => logoHtml(presetById(id) || { logo: id === 'anthropic' ? 'claude' : id }, 18);
  return html`<div class="pv-onb" data-testid="first-run">
    <div class="pv-onb-title pv-serif">${t('onb.title')}</div>
    <div class="pv-onb-sub">${t('onb.sub')}</div>
    <div class="pv-onb-grid">
      ${CLOUD.map((id) => html`<button type="button" class="pv-onb-tile" data-onb="${id}">${logo(id)}<span>${name(id, id)}</span></button>`)}
    </div>
    <div class="pv-onb-self">
      <span class="pv-onb-label">${t('onb.self')}</span>
      ${SELF.map((id, i) => html`${i ? html`<span class="pv-sep">·</span>` : ''}<button type="button" class="pv-onb-link" data-onb="${id}">${name(id, id === 'ollama' ? 'Ollama' : 'LM Studio')}</button>`)}
      <span class="pv-sep">·</span><button type="button" class="pv-onb-link" data-onb-more="self">${t('onb.moreServers')}</button>
    </div>
    <button type="button" class="pv-onb-more" data-onb-more="all">${t('onb.more')}<kbd>⌘K</kbd></button>
  </div>`;
}

function slotInner() {
  if (hasProviders()) return html`<div class="pr-home-badge"><span class="pr-home-dots"><i></i><i></i><i></i><i></i></span>WORKSPACE READY</div>`;
  return cardHtml();
}

/** Markup for the home screen's top slot (called by chat.js when it renders home). */
export function homeSlotHtml() {
  if (!presetsNow().length) loadPresets();
  return html`<div class="pv-home-slot" data-first-run="${!hasProviders()}">${slotInner()}</div>`;
}

function refresh() {
  const slot = $('.pv-home-slot');
  if (!slot) return;
  slot.dataset.firstRun = String(!hasProviders());
  morph(slot, slotInner());
}

on('config', refresh);
on('presets', refresh);
onLang(refresh);

document.addEventListener('click', (e) => {
  const b = e.target.closest?.('.pv-onb [data-onb], .pv-onb [data-onb-more]');
  if (!b) return;
  e.preventDefault();
  if (b.dataset.onb) openPresetForm(b.dataset.onb);
  else openAddPalette({ servers: b.dataset.onbMore === 'self' });
});

