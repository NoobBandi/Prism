// Named extra system prompts (Settings › General 「系統提示詞範本」,
// `[[system_prompts]]` in config.toml): a conversation picks one in its model
// menu (picker.js), or 「無」, or keeps its model's own 「額外系統提示詞」
// (Settings › Provider › 進階). The pick is stored on the thread
// (Op::SetExtraPrompt) and comes back with SessionConfigured.

import { html } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { state } from './state.js';

/** The presets in the current config. */
export function presets(c = state.config) {
  return Array.isArray(c?.system_prompts) ? c.system_prompts : [];
}

/** The model's own extra prompt (Provider › 進階 › 覆寫), if any. */
export function modelPrompt(provider, model, c = state.config) {
  const s = c?.providers?.[provider]?.model_overrides?.[model]?.system_prompt;
  return typeof s === 'string' && s.trim() ? s.trim() : '';
}

/** The words for a conversation's pick: { name, gone }. */
export function choiceLabel(choice, provider, model) {
  if (choice?.type === 'off') return { name: t('pk.promptOff') };
  if (choice?.type === 'preset') {
    const p = presets().find((x) => x.id === choice.id);
    return p ? { name: p.name } : { name: t('pk.promptModel'), gone: true };
  }
  return { name: t('pk.promptModel'), none: !modelPrompt(provider, model) };
}

const newId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function promptsCardHtml(c) {
  const list = presets(c);
  return html`<section class="pr-set-card" data-card="prompts" data-testid="prompt-presets">
    <div class="pr-set-card-title">${icon('message', 14)}<span>${t('prompts.title')}</span><span class="pr-set-card-sub">${t('prompts.sub')}</span></div>
    ${list.length
      ? html`<div class="pr-prompts">${list.map((p) => html`<div class="pr-prompt" data-key="prompt-${p.id}" data-id="${p.id}">
          <div class="pr-prompt-head">
            <input class="pr-input-field pr-prompt-name" data-prompt-f="name" data-id="${p.id}" value="${p.name}" placeholder="${t('prompts.namePh')}" aria-label="${t('prompts.name')}" spellcheck="false" />
            <button type="button" class="pr-btn-ghost pr-prompt-del" data-action="prompt-delete" data-id="${p.id}" title="${t('prompts.delete')}" aria-label="${t('prompts.delete')}">${icon('trash', 13)}</button>
          </div>
          <textarea class="pr-input-field pr-prompt-text" data-prompt-f="text" data-id="${p.id}" rows="2" placeholder="${t('prompts.textPh')}" spellcheck="false">${p.text || ''}</textarea>
        </div>`)}</div>`
      : html`<p class="pr-prompts-empty">${t('prompts.empty')}</p>`}
    <button type="button" class="pr-btn pr-prompt-add" data-action="prompt-add" data-testid="prompt-add">${icon('plus', 13)}<span>${t('prompts.add')}</span></button>
  </section>`;
}

/** A field of a preset left: the next config, or null (not ours / unchanged). */
export function promptChange(c, el) {
  const f = el.dataset?.promptF;
  if (!f) return null;
  const list = presets(c);
  const i = list.findIndex((p) => p.id === el.dataset.id);
  if (i < 0) return null;
  const v = f === 'name' ? el.value.trim() || t('prompts.newName') : el.value;
  if (list[i][f] === v) return null;
  const next = structuredClone(c);
  next.system_prompts[i] = { ...list[i], [f]: v };
  return next;
}

/** Add / delete: the next config, or null. */
export function promptClick(c, a) {
  const act = a.dataset.action;
  if (act === 'prompt-add') {
    const next = structuredClone(c);
    next.system_prompts = [...presets(c), { id: newId(), name: t('prompts.newName'), text: '' }];
    return next;
  }
  if (act === 'prompt-delete') {
    const next = structuredClone(c);
    next.system_prompts = presets(c).filter((p) => p.id !== a.dataset.id);
    return next;
  }
  return null;
}
