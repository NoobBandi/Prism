// Settings › Provider › 進階 › 覆寫: a model's 「取樣參數」, folded under a
// small button on its override row. Nine optional fields (temperature,
// top_p, top_k, min_p, repetition / presence / frequency penalty, max
// output tokens, seed), each with a one-line explanation and its usual
// range, and the model's 「額外系統提示詞」. Empty means the model's or the
// server's default and is never sent; the engine drops what a provider
// doesn't take. Saved in `model_overrides.<model>.sampling` /
// `.system_prompt` (config.toml) as each field is left.

import { html } from '../util.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { emit } from '../state.js';

/** Fields in the order shown: key, number kind, input hint (a usual value). */
export const FIELDS = [
  { k: 'temperature', kind: 'float', ph: '0.7' },
  { k: 'top_p', kind: 'float', ph: '0.95' },
  { k: 'top_k', kind: 'int', ph: '40' },
  { k: 'min_p', kind: 'float', ph: '0.05' },
  { k: 'repetition_penalty', kind: 'float', ph: '1.05' },
  { k: 'presence_penalty', kind: 'float', ph: '0' },
  { k: 'frequency_penalty', kind: 'float', ph: '0' },
  { k: 'max_tokens', kind: 'int', ph: '4096' },
  { k: 'seed', kind: 'int', ph: '42' },
];

/** `pid\nmodel` of the panels open (folded by default). */
const open = new Set();
const keyOf = (pid, m) => `${pid}\n${m}`;

/** How many settings a model has (sampling fields + its extra prompt). */
export function settingsCount(o) {
  const n = Object.values(o?.sampling || {}).filter((v) => v !== null && v !== undefined && v !== '').length;
  return n + (o?.system_prompt?.trim() ? 1 : 0);
}

/** The small button on the override row that opens the panel. */
export function samplingButtonHtml(pid, m, o) {
  const isOpen = open.has(keyOf(pid, m));
  const n = settingsCount(o);
  return html`<button type="button" class="pv-tri pv-samp-btn" data-pv="samp-toggle" data-pid="${pid}" data-model="${m}" data-state="${n ? 'on' : 'auto'}" aria-expanded="${isOpen}" title="${t('samp.tip')}" data-testid="samp-toggle">${icon(isOpen ? 'chevron-down' : 'chevron-right', 11)}${t('samp.title')}${n ? html`<b>${t('samp.count', { n })}</b>` : ''}</button>`;
}

const shown = (v) => (v === null || v === undefined ? '' : String(v));

/** The button and the panel as data, for a theme that draws them. */
export function samplingModel(pid, m, o) {
  const n = settingsCount(o);
  const s = o?.sampling || {};
  return {
    open: open.has(keyOf(pid, m)),
    label: t('samp.title'),
    tip: t('samp.tip'),
    count: n ? t('samp.count', { n }) : '',
    fields: open.has(keyOf(pid, m)) ? FIELDS.map((f) => ({ key: f.k, label: t(`samp.${f.k}`), desc: t(`samp.${f.k}.d`), value: shown(s[f.k]), inputMode: f.kind === 'int' ? 'numeric' : 'decimal', placeholder: t('samp.default') })) : [],
    prompt: { label: t('samp.prompt'), desc: t('samp.prompt.d'), value: o?.system_prompt || '', placeholder: t('samp.promptPh') },
    note: t('samp.note'),
    clear: n ? t('samp.clear') : '',
  };
}

/** The panel under the row (nothing while folded). */
export function samplingPanelHtml(pid, m, o) {
  if (!open.has(keyOf(pid, m))) return '';
  const s = o?.sampling || {};
  return html`<div class="pv-samp" data-key="samp-${m}" data-model="${m}" data-testid="samp-panel">
    <div class="pv-samp-grid">
      ${FIELDS.map((f) => html`<label class="pv-samp-field" data-field="${f.k}">
        <span class="pv-samp-label">${t(`samp.${f.k}`)}<code>${f.k}</code></span>
        <input class="pv-input pr-mono pv-samp-input" data-pv-f="samp" data-pid="${pid}" data-model="${m}" data-key="${f.k}" inputmode="${f.kind === 'int' ? 'numeric' : 'decimal'}" value="${shown(s[f.k])}" placeholder="${t('samp.default')}" autocomplete="off" spellcheck="false" aria-describedby="samp-d-${f.k}" />
        <span class="pv-samp-desc" id="samp-d-${f.k}">${t(`samp.${f.k}.d`)}</span>
      </label>`)}
    </div>
    <label class="pv-samp-prompt">
      <span class="pv-samp-label">${t('samp.prompt')}</span>
      <textarea class="pv-input pv-textarea pv-samp-text" data-pv-f="samp-prompt" data-pid="${pid}" data-model="${m}" rows="2" placeholder="${t('samp.promptPh')}" spellcheck="false">${o?.system_prompt || ''}</textarea>
      <span class="pv-samp-desc">${t('samp.prompt.d')}</span>
    </label>
    <div class="pv-samp-foot"><span class="pv-help">${t('samp.note')}</span>${settingsCount(o) ? html`<button type="button" class="pv-linkbtn" data-pv="samp-clear" data-pid="${pid}" data-model="${m}">${t('samp.clear')}</button>` : ''}</div>
  </div>`;
}

/** A typed value → number (null when empty; undefined when it isn't one). */
function parse(v, kind) {
  const s = String(v ?? '').trim().replace(/,/g, '');
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  return kind === 'int' ? Math.round(n) : n;
}

/**
 * Clicks of the panel's buttons. `setOverride(pid, model, patch)` saves;
 * `rerender()` redraws. Returns true when handled.
 */
export async function onSamplingClick(a, { setOverride, rerender, overrides }) {
  const pid = a.dataset.pid;
  const m = a.dataset.model;
  switch (a.dataset.pv) {
    case 'samp-toggle': {
      const k = keyOf(pid, m);
      if (open.has(k)) open.delete(k);
      else open.add(k);
      rerender();
      return true;
    }
    case 'samp-clear':
      await setOverride(pid, m, { sampling: null, system_prompt: null });
      return true;
    default:
      return false;
  }
}

/** A field left (change). Returns true when handled. */
export async function onSamplingChange(el, { setOverride, overrides }) {
  const f = el.dataset.pvF;
  if (f !== 'samp' && f !== 'samp-prompt') return false;
  const pid = el.dataset.pid;
  const m = el.dataset.model;
  const cur = overrides(pid)?.[m] || {};
  if (f === 'samp-prompt') {
    const v = el.value.trim();
    if (v === (cur.system_prompt || '').trim()) return true;
    await setOverride(pid, m, { system_prompt: v || null });
    return true;
  }
  const field = FIELDS.find((x) => x.k === el.dataset.key);
  if (!field) return true;
  const n = parse(el.value, field.kind);
  if (n === undefined) {
    emit('toast', { level: 'error', text: t('samp.bad', { v: el.value.trim() }) });
    el.value = shown(cur.sampling?.[field.k]);
    return true;
  }
  const next = { ...(cur.sampling || {}) };
  if (n === null) delete next[field.k];
  else next[field.k] = n;
  if ((cur.sampling?.[field.k] ?? null) === (next[field.k] ?? null)) return true;
  await setOverride(pid, m, { sampling: Object.keys(next).length ? next : null });
  return true;
}
