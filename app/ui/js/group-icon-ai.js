// A group's icon drawn by an image model: the group's name, description and
// roles make the description, the person may add a wish and a style, and picks
// one of the pictures. They are ordinary generations, so all of them stay in
// Images.

import { html, setHtml, $, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { transport } from './transport.js';
import { emit } from './state.js';
import { formModal, formHead, field } from './form-modal.js';
import { preview, newId, capsOf, fit, countText, imageError } from './images-data.js';
import { wait, settle } from './images-wait.js';
import { loadImageSessions } from './images.js';
import { providerLabel } from './providers/core.js';
import { iconOf } from './group-icon.js';

const STYLES = {
  paper: 'Cut-paper collage: a few large flat paper shapes in warm coral, yellow, sage green and soft blue laid over each other, slightly darker where they overlap, on a light paper background.',
  clay: 'Soft 3D clay render: rounded matte forms, gentle studio light, soft shadow, on a calm pastel background.',
  pixel: 'Chunky pixel art: large crisp square pixels, a small palette, on a plain dark background.',
  free: '',
};
const COUNTS = [1, 2, 4];

/** What the model is asked for. No quotes round the name: models like to write quoted words into the picture. */
export function iconPrompt(g, wish, style) {
  const line = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const roles = [...new Set(g.members.map((m) => line(m.title || m.name, 40)).filter(Boolean))].slice(0, 6).join(', ');
  const about = [line(g.description, 200), roles && `roles: ${roles}`].filter(Boolean).join('; ');
  return [
    // The name first: the start of it is the title in Images.
    `${line(g.name, 80)}: app icon for this team (${about}).`,
    line(wish, 300) ? `It shows: ${line(wish, 300)}.` : 'It shows one concrete, instantly recognisable object that stands for this work.',
    STYLES[style],
    'One single subject, centred and large, with a bold simple silhouette that is still clear at 40 pixels. The background fills the whole square to its edges. No text, letters, numbers, border, frame, rounded corners or mock-up.',
  ].filter(Boolean).join(' ');
}

const key = (m) => `${m.provider}::${m.id}`;

/** Opens the dialog; `save(dataUrl)` gets the picture the person takes. */
export async function drawGroupIcon(g, save) {
  // A model that only changes pictures can't start from words.
  const models = ((await transport.call('image_models').catch(() => [])) || []).filter((m) => !m.caps?.refs?.min);
  if (!models.length) {
    const { close } = formModal(
      html`${formHead(t('grp.icon.ai'))}
        <div class="pv-form-body"><p class="gp-ai-none"><b>${t('ig.noModelsTitle')}</b>${t('ig.noModels')}</p><div class="pr-mcp-formerr" hidden></div></div>
        <div class="pv-form-foot"><span></span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink" data-testid="group-ai-setup">${t('ig.setup')}</button></div>`,
      { testid: 'group-ai-dialog', onSubmit: () => { close(); emit('open-settings', 'providers'); return null; } },
    );
    return;
  }
  const kept = lsGet('groupIconAi', {}) || {};
  const s = { style: kept.style in STYLES ? kept.style : 'paper', n: COUNTS.includes(kept.n) ? kept.n : 4, model: models.some((m) => key(m) === kept.model) ? kept.model : key(models[0]), busy: false, shots: [], on: -1 };
  const now = () => models.find((m) => key(m) === s.model);
  const most = () => capsOf(now()).count || 1;
  const count = () => Math.min(s.n, most());

  const { layer, close } = formModal(
    html`${formHead(t('grp.icon.ai'))}
      <div class="pv-form-body gp-ai">
        ${field(t('grp.icon.wish'), html`<input type="text" class="pr-input-field" name="wish" maxlength="300" placeholder="${t('grp.icon.wishPh')}" autocomplete="off" data-testid="group-ai-wish" />`)}
        ${field(t('grp.icon.style'), html`<div class="gp-roles" role="group" aria-label="${t('grp.icon.style')}">${Object.keys(STYLES).map((k) => html`<button type="button" class="gp-role gp-ai-style" data-style="${k}">${t(`grp.icon.style.${k}`)}</button>`)}</div>`)}
        ${field(t('grp.icon.model'), html`<div class="gp-ai-row"><select class="pr-select" name="model" aria-label="${t('grp.icon.model')}" data-testid="group-ai-model">${models.map((m) => html`<option value="${key(m)}" ${key(m) === s.model ? 'selected' : ''}>${m.name || m.id} · ${providerLabel(m.provider)}</option>`)}</select><select class="pr-select" name="n" aria-label="${t('grp.icon.count')}" data-testid="group-ai-count"></select></div>`)}
        <div class="gp-ai-shots" role="group" aria-label="${t('grp.icon.pickOne')}" data-testid="group-ai-shots"></div>
        <div class="pr-mcp-formerr" role="alert" hidden></div>
      </div>
      <div class="pv-form-foot"><span class="pv-foot-note">${t('grp.icon.aiNote')}</span><button type="submit" class="pv-btn" data-act="draw" data-testid="group-ai-draw"></button><button type="submit" class="pv-btn is-ink" data-act="use" data-testid="group-ai-use">${t('grp.icon.use')}</button></div>`,
    { testid: 'group-ai-dialog', wide: true, onSubmit: (form, by) => (by?.dataset.act === 'use' ? use() : (draw(form.elements.wish.value), null)) },
  );
  const box = $('.gp-ai-shots', layer);
  const err = $('.pr-mcp-formerr', layer);
  const say = (text) => { err.textContent = text; err.hidden = !text; };

  /** Everything but the pictures. */
  function show() {
    for (const b of layer.querySelectorAll('[data-style]')) {
      b.dataset.on = b.dataset.style === s.style;
      b.setAttribute('aria-pressed', b.dataset.style === s.style);
    }
    const sel = layer.querySelector('[name="n"]');
    const can = COUNTS.filter((n) => n <= most());
    setHtml(sel, html`${can.map((n) => html`<option value="${n}">${countText(n)}</option>`)}`);
    sel.value = String(can.includes(s.n) ? s.n : can.at(-1));
    const [d, u] = ['draw', 'use'].map((a) => $(`[data-act="${a}"]`, layer));
    d.textContent = s.busy ? t('grp.icon.drawing') : s.shots.length ? t('grp.icon.redraw') : t('grp.icon.draw');
    d.disabled = s.busy;
    d.classList.toggle('is-ink', !s.shots.length);
    u.hidden = !s.shots.length;
    u.disabled = s.on < 0;
    for (const [i, b] of [...box.children].entries()) b.setAttribute('aria-pressed', i === s.on);
  }

  async function draw(wish) {
    if (s.busy) return;
    const m = now();
    const o = fit({ tier: capsOf(m).tiers.some((x) => x.id === '1K') ? '1K' : capsOf(m).tiers.at(-1)?.id, ratio: '1:1', n: count() }, capsOf(m));
    const prompt = iconPrompt(g, wish, s.style);
    lsSet('groupIconAi', { style: s.style, n: s.n, model: s.model });
    Object.assign(s, { busy: true, shots: [], on: -1 });
    say('');
    const id = newId();
    const job = { id, prompt, started: Date.now(), typical: 15000, shape: [1, 1] };
    setHtml(box, html`${Array.from({ length: o.n }, () => html`<button type="button" class="ig-card gp-ai-shot" data-state="wait" style="--ar:1" disabled></button>`)}`);
    const cards = [...box.children];
    cards.forEach((c, i) => wait(c, job, i));
    show();
    let bad = '';
    try {
      const { generation: r } = await transport.call('image_generate', { session_id: id, provider: m.provider, model: m.id, prompt, tier: o.tier, ratio: o.ratio, n: o.n, references: [], seed: null, negative: null, quality: o.quality });
      if (r.status === 'error') bad = imageError(r.error).text;
      else s.shots = r.images;
    } catch (e) {
      bad = imageError(e?.message ?? String(e)).text;
    }
    s.busy = false;
    loadImageSessions();
    if (!layer.isConnected || layer.dataset.closing) {
      // Closed meanwhile: what was made is in Images.
      emit('toast', bad ? { level: 'error', text: bad } : { level: 'success', text: t('grp.icon.inImages') });
      return;
    }
    await Promise.all(cards.map(async (card, i) => {
      const path = s.shots[i];
      const src = path && (await preview(path, 512).catch(() => null));
      if (!src) {
        settle(card, null);
        card.remove();
        return;
      }
      const img = new Image();
      img.alt = '';
      img.draggable = false;
      img.src = src;
      await img.decode().catch(() => {});
      card.dataset.path = path;
      card.dataset.state = 'done';
      card.disabled = false;
      card.setAttribute('aria-label', t('grp.icon.nth', { n: i + 1 }));
      card.prepend(img);
      settle(card, img);
    }));
    s.shots = [...box.children].map((c) => c.dataset.path);
    if (s.shots.length === 1) s.on = 0;
    if (!s.shots.length) say(bad || t('ig.err.nothing'));
    show();
  }

  async function use() {
    if (s.on < 0) return null;
    try {
      save(await iconOf(await preview(s.shots[s.on], 512)));
      return '';
    } catch {
      return t('grp.icon.bad');
    }
  }

  box.addEventListener('click', (e) => {
    const b = e.target.closest('.gp-ai-shot');
    if (!b || b.disabled) return;
    s.on = [...box.children].indexOf(b);
    show();
  });
  box.addEventListener('dblclick', async (e) => {
    if (e.target.closest('.gp-ai-shot') && s.on >= 0 && (await use()) === '') close();
  });
  layer.addEventListener('click', (e) => {
    const b = e.target.closest('[data-style]');
    if (b) { s.style = b.dataset.style; show(); }
  });
  layer.addEventListener('change', (e) => {
    if (e.target.name === 'model') s.model = e.target.value;
    else if (e.target.name === 'n') s.n = +e.target.value;
    else return;
    show();
  });
  show();
  $('[name="wish"]', layer).focus();
}
