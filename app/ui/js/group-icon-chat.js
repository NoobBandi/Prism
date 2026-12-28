// A group's icon drawn in its room. `/icon a cup of coffee` (or the panel's
// menu) goes straight to an image model; asked in words, the lead has it drawn
// (the engine's `group_icon`). Either way the pictures arrive as a message in
// the room: tap one and it is the group's icon, tap a style under them and
// they are drawn again. They are ordinary generations, so all of them stay in
// Images, and the room reads them from there.

import { html, setHtml, lsGet, lsSet } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { transport } from './transport.js';
import { emit } from './state.js';
import { faceHtml } from './faces.js';
import { preview, countText, imageError } from './images-data.js';
import { wait, settle } from './images-wait.js';
import { loadImageSessions } from './images.js';
import { iconOf } from './group-icon.js';

const STYLES = ['clay', 'pixel'];
const EDGE = 512;

const drawn = new Map(); // group id → [{ session_id, generation }] | 'loading'
const missing = new Map(); // group id → { t, text }: asked for without any image model
let changed = () => {};
let shown = () => false;

const forOf = (d) => d.generation.icon;
const listOf = (id) => (Array.isArray(drawn.get(id)) ? drawn.get(id) : []);
const drawingNow = (id) => listOf(id).some((d) => d.generation.status === 'running');

/** `onChange()` repaints the room; `isShown(id)`: whether that room is in view. */
export function initGroupIcons({ onChange, isShown }) {
  changed = onChange;
  shown = isShown;
  transport.on((p) => {
    if (p?.thread_id || p?.event?.type !== 'group_icon') return;
    const d = { session_id: p.event.session_id, generation: p.event.generation };
    const id = forOf(d).group;
    if (Array.isArray(drawn.get(id))) put(id, d);
    else drawn.delete(id);
    if (d.generation.status !== 'running') {
      loadImageSessions();
      if (!shown(id) && d.generation.status === 'done') emit('toast', { level: 'success', text: t('grp.icon.ready') });
    }
    changed();
  });
}

function put(id, d) {
  const list = listOf(id);
  const i = list.findIndex((x) => forOf(x).ask === forOf(d).ask);
  if (i < 0) list.push(d);
  // The answer to the call may come after the event that it is done.
  else if (d.generation.status !== 'running') list[i] = d;
}

function ensure(id) {
  if (drawn.has(id)) return;
  drawn.set(id, 'loading');
  transport
    .call('group_icons', { id })
    .then((l) => drawn.set(id, l || []))
    .catch(() => drawn.set(id, []))
    .then(() => listOf(id).length && changed());
}

// ── Asking ──────────────────────────────────────────────────────────────────

const COMMAND = /^\/(?:icon|圖示)(?:\s+([\s\S]*))?$/i;
/** What `/icon …` asks for ('' when it is left to the model), else null. */
export function iconCommand(text) {
  const m = COMMAND.exec(text);
  return m ? (m[1] || '').trim() : null;
}

/** Has the icon drawn; false when one is being drawn already. */
export async function drawIcon(id, text, { style = '', model = null } = {}) {
  if (drawingNow(id)) {
    emit('toast', { level: 'info', text: t('grp.icon.busy') });
    return false;
  }
  missing.delete(id);
  try {
    put(id, await transport.call('group_icon_draw', { id, text, style, ...(model || {}) }));
  } catch (e) {
    const why = e?.message ?? String(e);
    if (why.includes('no_image_model')) missing.set(id, { t: Date.now(), text });
    else if (why.includes('icon_busy')) emit('toast', { level: 'info', text: t('grp.icon.busy') });
    else emit('toast', { level: 'error', text: imageError(why).text });
  }
  changed();
  return true;
}

// ── In the room's timeline ──────────────────────────────────────────────────

/** The room's rows with the icons drawn in it, each where it was asked for. `since`: older ones wait for the threads above. */
export function withIcons(rows, g, since = 0) {
  ensure(g.id);
  const list = listOf(g.id);
  const none = missing.get(g.id);
  if (!list.length && !none) return rows;
  const out = rows.slice();
  const add = (at, ...items) => {
    let i = out.length;
    while (i > 0 && (out[i - 1].when ?? out[i - 1].t ?? 0) > at) i--;
    const seg = out[i - 1]?.seg ?? 'icons';
    out.splice(i, 0, ...items.map((it) => ({ ...it, t: at, when: at, seg })));
  };
  const asked = (key, f) => ({ key: `${key}:me`, me: true, b: { text: ['/icon', f.text, f.style && t(`grp.icon.style.${f.style}`)].filter(Boolean).join(' ') } });
  for (const d of list) {
    const f = forOf(d);
    const at = Date.parse(d.generation.created_at) || 0;
    if (at < since) continue;
    const key = `ic:${f.ask}`;
    const card = { key, icon: d, newest: d === list.at(-1) && !none };
    add(at, ...(f.by ? [card] : [asked(key, f), card]));
  }
  if (none) add(none.t, asked('ic:none', none), { key: 'ic:none', icon: null });
  return out;
}

const pathOf = (id) => (lsGet('groupIconFrom', {}) || {})[id];
/** Which picture a group's icon is (null: none of these). */
export function keepPath(id, path) {
  const all = { ...(lsGet('groupIconFrom', {}) || {}) };
  if (path) all[id] = path;
  else delete all[id];
  lsSet('groupIconFrom', all);
}

/** A message with the pictures; `models`: the image models there are (null while loading); `prev`: the row above. */
export function iconRowHtml(it, g, models, prev = null) {
  const by = it.icon && g.members.find((m) => m.id === forOf(it.icon).by);
  const gen = it.icon?.generation;
  const name = gen && (models?.find((m) => m.provider === gen.provider && m.id === gen.model)?.name || gen.model);
  // Right under the lead's own words: the same speaker goes on.
  const first = !by || prev?.say?.id !== by.id;
  const chip = (attrs, label) => html`<button type="button" class="gp-ic-chip" ${attrs}>${label}</button>`;
  let say;
  let foot = '';
  if (!gen) {
    say = html`<b>${t('ig.noModelsTitle')}</b><br />${t('ig.noModels')}`;
    foot = html`${chip(html`data-gp="icon-setup" data-testid="group-icon-setup"`, t('ig.setup'))}${chip(html`data-gp="icon-upload"`, t('grp.icon.other'))}`;
  } else if (gen.status === 'running') say = t('grp.icon.drawing', { n: countText(gen.n) });
  else if (gen.status === 'error') {
    const e = imageError(gen.error);
    say = html`<span class="gp-ic-bad">${e.text}</span>`;
    foot = html`${chip(html`data-gp="icon-again" data-ask="${forOf(it.icon).ask}"`, t('grp.icon.retry'))}${e.next === 'setup' ? chip(html`data-gp="icon-setup"`, t('ig.setup')) : ''}`;
  } else {
    say = t(g.icon && gen.images.includes(pathOf(g.id)) ? 'grp.icon.taken' : 'grp.icon.tap');
    const can = (models || []).filter((m) => !m.caps?.refs?.min);
    if (it.newest) {
      foot = html`${chip(html`data-gp="icon-again" data-ask="${forOf(it.icon).ask}" data-testid="group-icon-again"`, t('grp.icon.redraw'))}
        ${STYLES.filter((k) => k !== forOf(it.icon).style).map((k) => chip(html`data-gp="icon-again" data-ask="${forOf(it.icon).ask}" data-style="${k}"`, t(`grp.icon.style.${k}`)))}
        ${can.length > 1 ? html`<label class="gp-ic-model"><select aria-label="${t('grp.icon.model')}" data-kind="model" data-testid="group-icon-model" data-ask="${forOf(it.icon).ask}">${can.map((m) => html`<option value="${m.provider}::${m.id}" data-provider="${m.provider}" data-model="${m.id}" ${m.provider === gen.provider && m.id === gen.model ? 'selected' : ''}>${m.name || m.id}</option>`)}</select>${icon('chevron-down', 12)}</label>` : ''}`;
    }
  }
  return html`<div class="gp-msg is-member gp-ic" data-key="${it.key}" data-first="${first}" data-quiet="${it.quiet}" data-state="${gen?.status || 'none'}" data-by="${by ? by.id : ''}" data-testid="group-icon-card">
    ${!first ? html`<span class="gp-msg-gap" aria-hidden="true"></span>` : by ? faceHtml(by, { size: 30, lead: by.id === g.lead }) : html`<span class="gp-ic-face" aria-hidden="true">${icon('image', 15)}</span>`}
    <div class="gp-msg-body">
      ${first ? html`<div class="gp-msg-who"><b>${by ? by.name : name || t('grp.icon.label')}</b>${by ? html`<span>${name}</span>` : ''}</div>` : ''}
      <p class="gp-ic-say" aria-live="polite">${say}</p>
      ${gen && gen.status !== 'error' ? html`<div class="gp-ic-shots" role="group" aria-label="${t('grp.icon.pickOne')}" data-n="${gen.images.length || gen.n}" data-shots="${forOf(it.icon).ask}" data-morph="skip"></div>` : ''}
      ${foot ? html`<div class="gp-ic-foot">${foot}</div>` : ''}
    </div>
  </div>`;
}

/** After a paint: the pictures (their places are skipped by the morph, so the wait goes on moving). */
export function fillIcons(node, rows, g) {
  const by = new Map(rows.filter((r) => r.icon).map((r) => [forOf(r.icon).ask, r.icon.generation]));
  for (const box of node.querySelectorAll('[data-shots]')) {
    const gen = by.get(box.dataset.shots);
    if (!gen) continue;
    if (!box.children.length) {
      setHtml(box, html`${Array.from({ length: gen.images.length || gen.n }, (_, i) => html`<button type="button" class="ig-card gp-ic-shot" data-gp="icon-take" data-i="${i}" data-state="wait" style="--ar:1" aria-label="${t('grp.icon.nth', { n: i + 1 })}" disabled></button>`)}`);
      if (gen.status === 'running') [...box.children].forEach((c, i) => wait(c, { id: box.dataset.shots, prompt: forOf({ generation: gen }).text || gen.prompt, started: Date.parse(gen.created_at), typical: 15000, shape: [1, 1] }, i));
    }
    box._mine = g.icon ? pathOf(g.id) : null;
    if (gen.status === 'done' && !box._filled) {
      box._filled = true;
      [...box.children].forEach((c, i) => fill(c, gen.images[i]).then(() => mark(box)));
    }
    mark(box);
  }
}

/** Marks the picture that is the group's icon. */
function mark(box) {
  for (const c of box.children) c.setAttribute('aria-pressed', String(!!box._mine && c.dataset.path === box._mine));
}

async function fill(card, path) {
  const src = path && (await preview(path, EDGE).catch(() => null));
  if (!src) {
    settle(card, null);
    // Fewer came than were asked for, or it was deleted from Images.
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
  card.prepend(img);
  settle(card, img);
}

// ── Acting on a card ────────────────────────────────────────────────────────

/** The picture tapped, as a group keeps it. */
export const takeIcon = async (path) => iconOf(await preview(path, EDGE));

/** Drawn again: the same wish, another style or model if one was picked. */
export function redraw(id, ask, { style, model } = {}) {
  const d = listOf(id).find((x) => forOf(x).ask === ask);
  if (!d) return;
  const [provider, ...rest] = (model || `${d.generation.provider}::${d.generation.model}`).split('::');
  drawIcon(id, forOf(d).text, { style: style ?? forOf(d).style, model: { provider, model: rest.join('::') } });
}
