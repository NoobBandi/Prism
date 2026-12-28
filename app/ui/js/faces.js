// Group members' faces: a round avatar with the member's initial on a quiet
// tint of its colour (picked by the person, else one from its id). The
// colour shows only on the avatar, never on message backgrounds. Used on
// the Groups page, in hand-off rows, the lead's answers, the inspector's
// Group tab, the @ menu and the sidebar.

import { html, raw } from './util.js';

export const COLORS = ['blue', 'teal', 'green', 'amber', 'orange', 'rose', 'violet', 'slate'];

function hash(s) {
  let h = 2166136261;
  for (const c of String(s || '')) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return h >>> 0;
}

/** The member's colour name. */
export function memberColor(m) {
  if (COLORS.includes(m?.color)) return m.color;
  return COLORS[hash(m?.id || m?.name) % COLORS.length];
}

// One segmenter and a small cache: faces render many times a second while a
// group works, and building an Intl.Segmenter per face was a hot spot.
const SEG = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter() : null;
const initials = new Map();

/** First letter of the name (a whole character for CJK, emoji and surrogates). */
export function initial(name) {
  const s = String(name || '').trim().replace(/^@/, '');
  if (!s) return '?';
  let v = initials.get(s);
  if (v === undefined) {
    const seg = SEG ? SEG.segment(s)[Symbol.iterator]().next().value?.segment : [...s][0];
    v = (seg || '?').toUpperCase();
    if (initials.size > 500) initials.clear();
    initials.set(s, v);
  }
  return v;
}

const IMAGE_MARK = raw('<svg viewBox="0 0 10 10" aria-hidden="true"><rect x="1.3" y="1.8" width="7.4" height="6.4" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M2.4 7.2 4.4 5l1.4 1.4 0.9-0.9 1 1.7" fill="none" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/></svg>');
const LEAD_MARK = raw('<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 1.2 6 4 8.8 5 6 6 5 8.8 4 6 1.2 5 4 4Z" fill="currentColor"/></svg>');

/**
 * One member's face. opts: size (px, default 28), lead (mark the lead),
 * state ('working' rings it), title (tooltip; default the name), mark (the
 * picture mark of an image member also on a small face: no words beside it say so).
 */
export function faceHtml(m, opts = {}) {
  const size = opts.size || 28;
  // Small faces (in rows of text) stay plain; the marks would only be noise.
  const badge = size < 24 ? '' : opts.lead ? 'lead' : m?.kind === 'image' && (size >= 40 || opts.mark) ? 'image' : '';
  return html`<span class="gf" data-id="${m?.id || ''}" data-c="${memberColor(m)}" data-state="${opts.state || ''}" style="--gf:${size}px" title="${opts.title ?? m?.name ?? ''}" aria-hidden="true">
    <span class="gf-i">${initial(m?.name)}</span>${badge ? html`<span class="gf-b" data-b="${badge}">${badge === 'lead' ? LEAD_MARK : IMAGE_MARK}</span>` : ''}
  </span>`;
}

/**
 * Overlapping faces, lead first. opts: max (default 3), size (default 24),
 * lead (its id, to put first), working (Set of member ids at work).
 */
export function facesHtml(members, opts = {}) {
  const max = opts.max || 3;
  const list = [...(members || [])];
  if (opts.lead) list.sort((a, b) => (b.id === opts.lead) - (a.id === opts.lead));
  if (opts.working?.size) list.sort((a, b) => opts.working.has(b.id) - opts.working.has(a.id));
  const more = list.length - max;
  return html`<span class="gf-stack" style="--gf:${opts.size || 24}px">${list.slice(0, max).map((m) => faceHtml(m, { size: opts.size || 24, mark: true, state: opts.working?.has(m.id) ? 'working' : '' }))}${more > 0 ? html`<span class="gf gf-more"><span class="gf-i">+${more}</span></span>` : ''}</span>`;
}

// Rows are drawn many times a second while a group works: a short address for
// each picture instead of its thousands of letters every time.
const pictures = new Map();
function pictureUrl(data) {
  let url = pictures.get(data);
  if (!url) {
    const [head, body] = data.split(',');
    const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
    url = URL.createObjectURL(new Blob([bytes], { type: head.slice(5, head.indexOf(';')) }));
    pictures.set(data, url);
  }
  return url;
}

/**
 * A group's own avatar, one fixed size like a messenger's: its picture
 * (opts.icon), else the lead with up to two members laid behind it. Who is at
 * work is said beside it, not drawn on faces this small.
 */
export function clusterHtml(members, opts = {}) {
  const size = opts.size || 40;
  if (opts.icon) return html`<img class="gf-pic" src="${pictureUrl(opts.icon)}" alt="" draggable="false" style="--gfc:${size}px" />`;
  const list = [...(members || [])];
  if (opts.lead) list.sort((a, b) => (b.id === opts.lead) - (a.id === opts.lead));
  if (list.length <= 1) return html`<span class="gf-cluster" data-n="1" style="--gfc:${size}px">${faceHtml(list[0], { size })}</span>`;
  const n = Math.min(list.length, 3);
  const of = n === 2 ? [25, 25] : [24, 22, 22]; // of 40, like the places in groups.css
  return html`<span class="gf-cluster" data-n="${n}" style="--gfc:${size}px">${list.slice(0, n).map((m, i) => faceHtml(m, { size: (size * of[i]) / 40 }))}</span>`;
}
