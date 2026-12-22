// What the image page, the page of all works and the viewer share: pictures and
// their previews, what a model takes, the numbers of reference images in a
// prompt, and the actions on finished images.

import { emit } from './state.js';
import { transport } from './transport.js';
import { t } from './i18n.js';
import { parseErr, errorLine } from './providers/core.js';
import { isVideo, makePoster } from './images-media.js';

// ── Pictures ────────────────────────────────────────────────────────────────

const previews = new Map(); // `edge|path` → data URL (or its promise), oldest first
const KEEP = 600;

/** A video's is a frame of it, made the first time it is asked for. */
async function read(path, edge) {
  const url = await transport.call('image_data', { path, edge });
  if (url || !isVideo(path)) return url;
  await makePoster(path);
  return transport.call('image_data', { path, edge });
}

/** A preview no larger than `edge` px, kept (the engine keeps it on disk too). */
export async function preview(path, edge) {
  const k = `${edge}|${path}`;
  if (previews.has(k)) return previews.get(k);
  const p = read(path, edge);
  previews.set(k, p);
  try {
    const url = await p;
    previews.set(k, url);
    if (previews.size > KEEP) previews.delete(previews.keys().next().value);
    return url;
  } catch (e) {
    previews.delete(k);
    throw e;
  }
}

/** The preview if it is there already (sync), for templates. */
export function cachedPreview(path, edge) {
  const v = previews.get(`${edge}|${path}`);
  return typeof v === 'string' ? v : null;
}

/** The picture itself (a 4K one is over 10 MB: not kept). */
export const fullImage = (path) => transport.call('image_data', { path });

const THUMB = 160;
export const imageThumb = (path) => preview(path, THUMB);
export const cachedThumb = (path) => cachedPreview(path, THUMB);

/** A session id, made here so several generations can start a new session. */
export function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ── What a model takes ──────────────────────────────────────────────────────

/** Until the model list says more. */
const PLAIN = { known: false, tiers: [{ id: '1K' }], ratios: ['1:1', '4:3', '3:4', '16:9', '9:16'], count: 4, refs: { min: 0, max: 1 }, seed: false, negative: 0 };
export const capsOf = (m) => m?.caps || PLAIN;

/**
 * What would be sent for these wishes. The wishes stay as they are, so going
 * back to a model (or taking the references out) brings a choice back.
 */
export function fit(wish, caps, refs = 0) {
  const tiers = caps.tiers.filter((x) => !(x.text_only && refs > 0));
  const at = caps.tiers.findIndex((x) => x.id === wish.tier);
  // Not there: the nearest one below, else the lowest.
  const tier = tiers.find((x) => x.id === wish.tier) || (at < 0 && tiers.find((x) => x.id === '2K')) || tiers[tiers.length - 1] || caps.tiers[0];
  // Some have shapes but no resolutions, or neither.
  const plain = caps.auto || !caps.ratios.length ? 'auto' : caps.ratios.includes('1:1') ? '1:1' : caps.ratios[0];
  const ratio = caps.ratios.includes(wish.ratio) ? wish.ratio : plain;
  return {
    tier: tier?.id || '',
    ratio,
    // The model picks the size itself: no resolution is sent.
    free: ratio === 'auto' && caps.auto === 'omit',
    n: Math.max(1, Math.min(wish.n || 1, caps.count)),
    seed: caps.seed && Number.isInteger(wish.seed) ? wish.seed : null,
    negative: caps.negative ? (wish.negative || '').trim().slice(0, caps.negative) : '',
    quality: caps.quality?.length ? (caps.quality.includes(wish.quality) ? wish.quality : caps.quality[0]) : null,
  };
}

// ── Generations ─────────────────────────────────────────────────────────────

/** Reference images, in order (older ones kept a single `reference`). */
export const refsOf = (g) => (g.references?.length ? g.references : g.reference ? [g.reference] : []);

const pair = (s, sep) => {
  const [w, h] = String(s || '').split(sep).map(Number);
  return w > 0 && h > 0 ? [w, h] : null;
};
/** Width and height of image `i` (its shape at least). */
export function shapeOf(g, i = 0) {
  const d = g.dims?.[i];
  if (d?.[0] > 0 && d[1] > 0) return d;
  return pair(g.ratio, ':') || pair(g.size, '*') || [1, 1];
}
/** "3:4", as asked for; older generations only kept the size. */
export function ratioName(g) {
  if (g.ratio) return g.ratio === 'auto' ? t(g.kind === 'video' && refsOf(g).length ? 'ig.v.asFrame' : 'ig.auto') : g.ratio;
  const p = pair(g.size, '*');
  if (!p) return '';
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const k = gcd(p[0], p[1]);
  return `${p[0] / k}:${p[1] / k}`;
}
const QUALITY = ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'standard'];
export const qualityText = (q) => (QUALITY.includes(q) ? t(`ig.q.${q}`) : q);
/** "0.05", with as many places as it takes to say something. */
export const usdText = (n) => n.toFixed(n >= 0.1 ? 2 : n >= 0.01 ? 3 : 4);
export const countText = (n) => t(n === 1 ? 'ig.count1' : 'ig.count', { n });
/** "3:4 · 2K" */
export const sizeText = (g) => [ratioName(g), g.tier && (g.kind === 'video' || g.ratio !== 'auto' || g.size) ? g.tier : ''].filter(Boolean).join(' · ');

// ── 圖1, 圖2 … in the prompt ────────────────────────────────────────────────

const TAG = /([圖图])\s?(\d{1,2})(?!\d)|\b(image)\s(\d{1,2})\b/gi;

/** The prompt in pieces: strings, and `{ n, text }` for a reference it names. */
export function promptParts(text, refs) {
  if (!refs) return [text];
  const out = [];
  let from = 0;
  for (const m of text.matchAll(TAG)) {
    const n = +(m[2] || m[4]);
    if (n < 1 || n > refs) continue;
    if (m.index > from) out.push(text.slice(from, m.index));
    out.push({ n, text: m[0] });
    from = m.index + m[0].length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

/** Reference `k` (from 1) is taken out: its name goes, the later ones move up. */
export function withoutRef(text, k, refs) {
  return promptParts(text, refs)
    .map((x) => (typeof x === 'string' ? x : x.n === k ? '' : x.n > k ? x.text.replace(/\d+/, x.n - 1) : x.text))
    .join('')
    .replace(/ {2,}/g, ' ');
}

// ── Errors ──────────────────────────────────────────────────────────────────

/** What went wrong, and what helps: 'retry', 'edit' or 'setup'. */
export function imageError(e = '') {
  const s = String(e);
  if (/DataInspection|inappropriate|sensitive|safety|green|moderation|content_policy|refusal|prohibited_content|content_blocked|blocklist|recitation|\bspii\b/i.test(s)) return { text: t('ig.err.safety'), next: 'edit' };
  if (/returned no images|sent no video|\b(no_image|image_other)\b/i.test(s)) return { text: t('ig.err.nothing'), next: 'edit' };
  if (/organization must be verified/i.test(s)) return { text: t('ig.err.verify'), next: 'retry' };
  if (/\b401\b|InvalidApiKey|invalid.api.?key|API key not valid|missing_key|auth_failed|authentication|permission_?denied/i.test(s)) return { text: t('ig.err.key'), next: 'setup' };
  if (/^402\b|Arrearage|overdue|insufficient.?(balance|credit|quota|fund)|payment_required|billing/i.test(s)) return { text: t('ig.err.credit'), next: 'setup' };
  if (/\b429\b|Throttl|rate.?limit|RESOURCE_EXHAUSTED|quota_exceeded|too_many_requests/i.test(s)) return { text: t('ig.err.rate'), next: 'retry' };
  if (/^(HTTP )?500\b/i.test(s)) return { text: t('ig.err.server'), next: 'retry' };
  if (/^(HTTP )?50[234]\b|UNAVAILABLE|overloaded/i.test(s)) return { text: t('ig.err.busy'), next: 'retry' };
  if (/reference image is gone/i.test(s)) return { text: t('ig.err.refGone'), next: 'edit' };
  if (/timed? ?out|timeout/i.test(s)) return { text: t('ig.err.timeout'), next: 'retry' };
  if (/DashScope.*only|"code"\s*:\s*"unsupported"/i.test(s)) return { text: t('ig.err.provider'), next: 'setup' };
  // A ProviderErrorInfo JSON string: its plain sentence, never the JSON.
  if (/^\s*\{/.test(s)) return { text: errorLine(parseErr(s)), next: 'retry' };
  return { text: s.length > 180 ? `${s.slice(0, 180)}…` : s, next: 'retry' };
}

// ── Actions on finished images ──────────────────────────────────────────────

const failed = (e) => emit('toast', { level: 'error', text: t('err.generic', { e: e?.message ?? String(e) }) });

/** Download `[{ path, name }]`, one message for all. */
export async function download(items) {
  let last = '';
  let done = 0;
  try {
    for (const { path, name } of items) {
      last = await transport.call('image_download', { path, name });
      done++;
    }
  } catch (e) {
    failed(e);
  }
  if (done) emit('toast', { level: 'success', text: done === 1 ? t('ig.downloaded', { f: last.split(/[\\/]/).pop() }) : t(items.some((x) => isVideo(x.path)) ? 'ig.downloadedAny' : 'ig.downloadedN', { n: done }) });
}

/** The file name offered for image `i` of a generation. */
export const fileName = (g, i) => (isVideo(g.images[i]) ? g.prompt.trim().slice(0, 30) : `${g.prompt.trim().slice(0, 30)}-${i + 1}`);

export async function copyImage(path) {
  // Native first: the web clipboard rejects image writes once the click's
  // user-gesture is lost across the async image load (WebKit NotAllowedError).
  try {
    await transport.call('image_copy', { path });
    emit('toast', { level: 'success', text: t('ig.copied') });
    return;
  } catch {}
  try {
    const img = new Image();
    img.src = await fullImage(path);
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    emit('toast', { level: 'success', text: t('ig.copied') });
  } catch (e) {
    failed(e);
  }
}

/** Star images or take the stars away; true when it was kept. */
export async function star(paths, on) {
  try {
    await transport.call('image_star', { paths, on });
  } catch (e) {
    failed(e);
    return false;
  }
  emit('images-changed', { starred: paths, on });
  return true;
}

/** Delete images (the caller asked first). */
export async function removeImages(paths) {
  try {
    await transport.call('image_delete', { paths });
  } catch (e) {
    failed(e);
    return false;
  }
  emit('images-changed', { removed: paths });
  return true;
}
