// Composer attachments (GPL-3.0-only): reading files the user picks, drops or
// pastes, turning them into what the model receives, and the chips that show
// them in the composer and in sent messages.
//
//   • Images (PNG, JPEG, WebP, GIF) travel as `images` on the user message;
//     big ones are scaled down (long edge 2048 px) before sending.
//   • Text / code files are inlined with a filename header.
//   • PDF / Word (.docx) text is extracted by the bridge (`extract_document`,
//     `read_attachment`); a scanned PDF fails with `no_text`.
//
// On the wire a file is a block in the message text, so every model can read
// it and saved conversations re-render without protocol changes:
//
//   <attachment name="report.pdf" type="pdf" size="79595" pages="2">
//   …extracted text…
//   </attachment>
//
// Images get a one-line marker (`<attachment name="shot.png" type="image" … />`)
// so the bubble can name them. See docs/BRIDGE.md, "Attachments".

import { themeIcon } from './parts.js';
import { transport } from './transport.js';
import { floating } from './parts.js';
import { on } from './state.js';
import { html, raw } from './util.js';
import { t } from './i18n.js';

/** Most characters inlined per file (same cap as the bridge). */
export const TEXT_CAP = 100_000;
export const MAX_FILES = 10;
const MAX_TEXT_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Sent as bytes over the bridge (the dev WebSocket caps messages at 64 MiB). */
const MAX_DOC_BYTES = 25 * 1024 * 1024;
const IMAGE_EDGE = 2048;
const IMAGE_SEND_BYTES = 3.75 * 1024 * 1024; // decoded; stays under 5 MB as base64

const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IMAGE_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const TEXT_EXT = new Set(
  ('txt text md markdown mdx rst adoc org tex csv tsv log json jsonl ndjson json5 yaml yml toml ini cfg conf env properties xml html htm ' +
    'css scss sass less svg js mjs cjs jsx ts mts cts tsx vue svelte astro rs py pyi rb go java kt kts scala swift m mm c h cc cpp cxx hpp ' +
    'hh cs fs php pl lua r jl dart zig nim ex exs erl hs ml clj sql graphql gql proto sh bash zsh fish ps1 bat cmd dockerfile makefile ' +
    'cmake gradle lock gitignore editorconfig diff patch srt vtt bib ipynb').split(' '),
);
const MIME_TEXT = /^(text\/|application\/(json|xml|javascript|x-sh|x-yaml|toml|sql|x-tex))/;

// ── Small helpers ───────────────────────────────────────────────────────────

let seq = 0;
const newId = () => `f${Date.now().toString(36)}${++seq}`;

export function extOf(name = '') {
  const base = String(name).split(/[\\/]/).pop() || '';
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : base.replace(/^\./, '').toLowerCase();
}

export function fmtBytes(n) {
  if (n == null || !Number.isFinite(+n)) return '';
  n = +n;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function attr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, ' ');
}
function unattr(v) {
  return String(v).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Error code + message from a rejected bridge call (JSON string or text). */
function bridgeError(e) {
  const s = typeof e === 'string' ? e : e?.message || String(e);
  try {
    const v = JSON.parse(s);
    if (v && v.code) return { code: v.code, message: v.message || s };
  } catch {}
  return { code: 'read_failed', message: s };
}

function errorOf(code, message = '') {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

/** Category of a file from its name / type: image | text | pdf | docx | doc | other. */
export function classify(name, mime = '') {
  const ext = extOf(name);
  if (IMAGE_MIME.has(mime) || IMAGE_EXT[ext]) return 'image';
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'docx' || mime.includes('wordprocessingml')) return 'docx';
  if (ext === 'doc' || mime === 'application/msword') return 'doc';
  if (TEXT_EXT.has(ext) || MIME_TEXT.test(mime)) return 'text';
  return 'other';
}

function looksLikeText(bytes) {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head.length === 8192 ? head.subarray(0, 8188) : head);
    return true;
  } catch {
    return false;
  }
}

function capText(text) {
  const chars = [...text].length;
  if (chars <= TEXT_CAP) return { text, chars, truncated: false };
  return { text: [...text].slice(0, TEXT_CAP).join(''), chars, truncated: true };
}

export function bytesToBase64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const dataUrl = (mime, b64) => `data:${mime};base64,${b64}`;

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(errorOf('bad_file'));
    img.src = src;
  });
}

/**
 * Scale an image down when it is larger than the providers like (long edge
 * 2048 px, ~3.75 MB). PNG stays PNG unless that is still too big; others
 * become JPEG. Animated GIFs are kept as they are when small enough.
 */
async function fitImage(mime, b64, bytes) {
  const src = dataUrl(mime, b64);
  const img = await loadImage(src);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const supported = IMAGE_MIME.has(mime);
  if (supported && Math.max(w, h) <= IMAGE_EDGE && bytes <= IMAGE_SEND_BYTES) return { mime, data: b64, width: w, height: h, scaled: false };
  const k = Math.min(1, IMAGE_EDGE / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * k));
  const ch = Math.max(1, Math.round(h * k));
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  let out = null;
  if (mime === 'image/png') {
    ctx.drawImage(img, 0, 0, cw, ch);
    const png = canvas.toDataURL('image/png');
    if (png.length * 0.75 <= IMAGE_SEND_BYTES) out = png;
  }
  if (!out) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(img, 0, 0, cw, ch);
    out = canvas.toDataURL('image/jpeg', 0.88);
  }
  const [head, data] = out.split(',');
  return { mime: /data:([^;]+)/.exec(head)[1], data, width: cw, height: ch, scaled: true };
}

// ── Reading ─────────────────────────────────────────────────────────────────

/** A placeholder shown while the file is read. */
export function pending(name, size, mime = '') {
  return { id: newId(), name: name || 'file', size: size ?? null, mime, cat: classify(name, mime), status: 'loading' };
}

/** Read a DOM `File` into a ready attachment (throws Error with `.code`). */
export async function readFile(file) {
  const name = file.name || 'pasted';
  let cat = classify(name, file.type);
  if (cat === 'doc') throw errorOf('doc_legacy');
  if (cat === 'other' || (cat === 'text' && !TEXT_EXT.has(extOf(name)))) {
    const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
    if (cat === 'other' && looksLikeText(head)) cat = 'text';
    else if (cat === 'other') throw errorOf('unsupported');
  }
  if (cat === 'image') {
    if (file.size > MAX_IMAGE_BYTES) throw errorOf('too_large');
    const buf = await file.arrayBuffer();
    const mime = IMAGE_MIME.has(file.type) ? file.type : IMAGE_EXT[extOf(name)] || file.type || 'image/png';
    const img = await fitImage(mime, bytesToBase64(buf), file.size);
    return { cat, name, size: file.size, ...img };
  }
  if (cat === 'text') {
    const text = await file.slice(0, MAX_TEXT_BYTES).text();
    const c = capText(text.replace(/^﻿/, ''));
    return { cat, name, size: file.size, mime: file.type || 'text/plain', ...c, truncated: c.truncated || file.size > MAX_TEXT_BYTES };
  }
  // pdf / docx: the bridge extracts the text.
  if (file.size > MAX_DOC_BYTES) throw errorOf('too_large');
  const data = bytesToBase64(await file.arrayBuffer());
  let x;
  try {
    x = await transport.call('extract_document', { name, data });
  } catch (e) {
    const b = bridgeError(e);
    throw errorOf(b.code, b.message);
  }
  return { cat: x.kind, name, size: file.size, mime: file.type, text: x.text, chars: x.chars, truncated: x.truncated, pages: x.pages ?? null };
}

/** Read a file by path (Tauri drag-drop) through the bridge. */
export async function readPath(path) {
  if (classify(String(path)) === 'doc') throw errorOf('doc_legacy');
  let v;
  try {
    v = await transport.call('read_attachment', { path });
  } catch (e) {
    const b = bridgeError(e);
    throw errorOf(b.code, b.message);
  }
  if (v.kind === 'image') {
    const img = await fitImage(v.mime, v.data, v.size);
    return { cat: 'image', name: v.name, size: v.size, ...img };
  }
  return { cat: v.kind, name: v.name, size: v.size, mime: v.mime, text: v.text, chars: v.chars, truncated: !!v.truncated, pages: v.pages ?? null };
}

/** Localised reason for a failed attachment. */
export function errorText(code) {
  const k = `att.err.${code}`;
  const s = t(k);
  return s === k ? t('att.err.read_failed') : s;
}

// ── Serialisation ───────────────────────────────────────────────────────────

const TYPE_OF = { text: 'text', pdf: 'pdf', docx: 'docx' };

/** One text-bearing file as the block the model reads. */
function block(a) {
  const attrs = [`name="${attr(a.name)}"`, `type="${TYPE_OF[a.cat] || 'text'}"`];
  if (a.size != null) attrs.push(`size="${a.size}"`);
  if (a.pages) attrs.push(`pages="${a.pages}"`);
  if (a.truncated) attrs.push('truncated="true"', `chars="${a.chars}"`);
  const body = String(a.text || '').replace(/<\/attachment>/g, '<\\/attachment>');
  const note = a.truncated ? `\n${t('att.truncNote', { n: TEXT_CAP.toLocaleString('en'), total: (a.chars || 0).toLocaleString('en') })}` : '';
  return `<attachment ${attrs.join(' ')}>\n${body}${note}\n</attachment>`;
}

function imageMarker(a) {
  return `<attachment name="${attr(a.name)}" type="image"${a.size != null ? ` size="${a.size}"` : ''} />`;
}

/**
 * Message text + images for `Op::UserMessage`. Files come first (long material
 * before the question reads best), then the typed prompt.
 * `withImages: false` leaves the images (and their markers) out.
 */
export function compose(prompt, files, { withImages = true } = {}) {
  const ready = files.filter((f) => f.status === 'ready');
  const imgs = withImages ? ready.filter((f) => f.cat === 'image') : [];
  const docs = ready.filter((f) => f.cat !== 'image');
  const parts = [...docs.map(block), ...imgs.map(imageMarker)];
  if (prompt) parts.push(prompt);
  return {
    text: parts.join('\n\n'),
    images: imgs.map((f) => ({ mime: f.mime, data: f.data })),
    /** Live-session metadata for the bubble (names / sizes of the images). */
    imageMeta: imgs.map((f) => ({ name: f.name, size: f.size })),
  };
}

const BLOCK_RE = /<attachment ([^>\n]*?)(\/>|>\n([\s\S]*?)\n<\/attachment>)/g;

function attrsOf(s) {
  const out = {};
  for (const m of s.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = unattr(m[2]);
  return out;
}

/**
 * Split a sent message back into the typed prompt and its attachments:
 * `{ prompt, files: [{name, type, size, pages, truncated, chars, lines}], blocks }`
 * (`blocks` = the raw attachment text, kept when a prompt is edited).
 */
export function parseMessage(text) {
  const files = [];
  const blocks = [];
  if (!text || !text.includes('<attachment ')) return { prompt: text || '', files, blocks };
  const prompt = text
    .replace(BLOCK_RE, (all, a, _end, body) => {
      const at = attrsOf(a);
      files.push({
        name: at.name || 'file',
        type: at.type || 'text',
        size: at.size ? +at.size : null,
        pages: at.pages ? +at.pages : null,
        truncated: at.truncated === 'true',
        chars: at.chars ? +at.chars : body ? body.length : null,
        lines: body ? body.split('\n').length : null,
      });
      blocks.push(all);
      return '';
    })
    .replace(/^\s+|\s+$/g, '');
  return { prompt, files, blocks };
}

/** Rebuild a message from kept attachment blocks + a new prompt. */
export function withPrompt(blocks, prompt) {
  return [...blocks, prompt].filter(Boolean).join('\n\n');
}

// ── Chips ───────────────────────────────────────────────────────────────────

const svg = (name, body, size = 14, cls = '') =>
  raw(themeIcon({ name, size, cls }) || `<svg class="pr-ico ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`);

export const clipIcon = (size = 16) => svg('paperclip', '<path d="m20.5 11.5-8.4 8.4a5.2 5.2 0 0 1-7.4-7.4l8.6-8.6a3.5 3.5 0 0 1 4.9 4.9l-8.6 8.6a1.7 1.7 0 0 1-2.5-2.5l7.9-7.9"/>', size);
export const xIcon = (size = 12) => svg('x', '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>', size);
const docIcon = (size = 15) => svg('file-text', '<path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5Z"/><path d="M14 3.5v5h5"/><path d="M8.5 13h7M8.5 16.5h5"/>', size);
const codeIcon = (size = 15) => svg('file-code', '<path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5Z"/><path d="M14 3.5v5h5"/><path d="m10 12.5-2 2 2 2M14 12.5l2 2-2 2"/>', size);
const alertIcon = (size = 15) => svg('alert-triangle', '<path d="M12 4 3 19.5h18Z"/><path d="M12 10v4.2M12 17h.01"/>', size);
export const imageIcon = (size = 15) => svg('image', '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="9.5" r="1.6"/><path d="m4 17 4.6-4.6a1.5 1.5 0 0 1 2.1 0L15 16.7"/>', size);

const CODE_EXT = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'rs', 'py', 'go', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'bash', 'zsh', 'sql', 'css', 'scss', 'html', 'vue', 'svelte', 'json', 'toml', 'yaml', 'yml', 'xml']);

/** Short type label: PDF, Word, or the extension. */
function typeLabel(name, type) {
  if (type === 'pdf') return 'PDF';
  if (type === 'docx') return 'Word';
  const ext = extOf(name);
  return ext && ext.length <= 8 ? ext.toUpperCase() : t('att.text');
}

export function metaLine(f) {
  const bits = [typeLabel(f.name, f.type || f.cat)];
  if (f.pages) bits.push(t('att.pages', { n: f.pages }));
  if (f.size != null) bits.push(fmtBytes(f.size));
  return bits.join(' · ');
}

/** What came with a sent message, as data for a theme that draws it: the images, then the files. */
export function attachmentData(b, parsed) {
  const marks = parsed.files.filter((f) => f.type === 'image');
  const images = (b.images || []).map((im, i) => {
    const size = b.imageMeta?.[i]?.size ?? marks[i]?.size ?? null;
    const name = b.imageMeta?.[i]?.name || marks[i]?.name || '';
    return { name, meta: size != null ? fmtBytes(size) : '', title: name, src: dataUrl(im.mime, im.data), icon: '' };
  });
  const files = parsed.files.filter((f) => f.type !== 'image').map((f) => ({
    name: f.name,
    meta: metaLine(f) + (f.truncated ? ` · ${t('att.truncated')}` : ''),
    title: f.truncated ? `${f.name}\n${t('att.truncTip', { n: TEXT_CAP.toLocaleString() })}` : f.name,
    src: '',
    icon: (CODE_EXT.has(extOf(f.name)) ? codeIcon(16) : docIcon(16)).s,
  }));
  return [...images, ...files];
}

/** File card (text / PDF / Word), for the composer (`removable`) or a sent bubble. */
export function fileChipHtml(f, { removable = false } = {}) {
  const type = f.type || f.cat;
  const state = f.status || 'ready';
  const tone = state === 'error' ? 'error' : type === 'pdf' ? 'pdf' : type === 'docx' ? 'docx' : CODE_EXT.has(extOf(f.name)) ? 'code' : 'text';
  const glyph = state === 'loading' ? raw('<span class="pr-spin is-sm" aria-hidden="true"></span>') : state === 'error' ? alertIcon(18) : tone === 'code' ? codeIcon(18) : docIcon(18);
  const sub =
    state === 'loading'
      ? t(type === 'pdf' || type === 'docx' ? 'att.extracting' : 'att.reading')
      : state === 'error'
        ? errorText(f.error)
        : metaLine(f) + (f.truncated ? ` · ${t('att.truncated')}` : '');
  const title = state === 'error' ? `${f.name}\n${errorText(f.error)}` : f.truncated ? `${f.name}\n${t('att.truncTip', { n: TEXT_CAP.toLocaleString() })}` : f.name;
  // In a box (removable) a chip opens and folds its own room as it comes and goes.
  return html`<div class="pr-file-chip" data-id="${f.id || ''}" data-tone="${tone}" data-state="${state}" title="${title}" ${removable ? 'data-reveal=x' : ''}>
    <span class="pr-file-ico">${glyph}</span>
    <span class="pr-file-copy"><b>${f.name}</b><small>${sub}</small></span>
    ${removable ? html`<button type="button" class="pr-file-x" data-att="remove" data-id="${f.id}" aria-label="${t('att.remove')}" title="${t('att.remove')}">${xIcon()}</button>` : ''}
  </div>`;
}

/** Image thumbnail; `warn` marks an image the current model cannot see. */
export function imageChipHtml(f, { removable = false, warn = false, src = null } = {}) {
  const url = src || (f.data ? dataUrl(f.mime, f.data) : '');
  const state = f.status || 'ready';
  const label = [f.name, f.size != null ? fmtBytes(f.size) : '', warn ? t('att.noVisionTip') : ''].filter(Boolean).join('\n');
  return html`<div class="pr-img-chip" data-id="${f.id || ''}" data-state="${state}" data-warn="${!!warn}" title="${state === 'error' ? `${f.name}\n${errorText(f.error)}` : label}" ${removable ? 'data-reveal=x' : ''}>
    ${state === 'loading'
      ? html`<span class="pr-img-wait"><span class="pr-spin is-sm" aria-hidden="true"></span></span>`
      : state === 'error'
        ? html`<span class="pr-img-wait is-error">${alertIcon(18)}</span>`
        : html`<img src="${url}" alt="${f.name}" draggable="false" data-att="view" />`}
    ${warn && state === 'ready' ? html`<span class="pr-img-warn" aria-hidden="true">${imageIcon(11)}</span>` : ''}
    ${removable ? html`<button type="button" class="pr-file-x is-img" data-att="remove" data-id="${f.id}" aria-label="${t('att.remove')}" title="${t('att.remove')}">${xIcon(11)}</button>` : ''}
  </div>`;
}

// ── Lightbox ────────────────────────────────────────────────────────────────

let box = null;
/** The pictures of the message `src` is in, for a viewer that pages through them. */
function beside(src) {
  const all = [...document.querySelectorAll('img[data-att="view"]')];
  const row = all.find((i) => i.getAttribute('src') === src)?.closest('.pr-att-row');
  return row ? [...row.querySelectorAll('img[data-att="view"]')].map((i) => ({ src: i.getAttribute('src'), alt: i.alt })) : [];
}

export function openLightbox(src, alt = '') {
  closeLightbox();
  // A theme's viewer (the `lightbox` part), with zoom and rotate.
  const items = beside(src);
  const index = items.findIndex((x) => x.src === src);
  const theirs = floating('lightbox', () => ({ src, alt, ...(items.length > 1 ? { items, index } : {}), labels: { previous: t('ig.prev'), next: t('ig.next'), zoomIn: t('att.zoomIn'), zoomOut: t('att.zoomOut'), rotate: t('att.rotate'), close: t('common.close'), imagePreview: t('att.preview'), download: t('ig.download') } }), { close: closeLightbox });
  if (theirs) {
    box = theirs;
    box.parted = true;
    return;
  }
  box = document.createElement('div');
  box.className = 'pr-lightbox';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', alt);
  const img = document.createElement('img');
  img.src = src;
  img.alt = alt;
  box.appendChild(img);
  box.addEventListener('click', closeLightbox);
  document.addEventListener('keydown', onBoxKey, true);
  document.body.appendChild(box);
}
function onBoxKey(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeLightbox();
  }
}
export function closeLightbox() {
  if (!box) return;
  if (box.parted) {
    box.close();
    box = null;
    return;
  }
  // Fades out as it faded in (motion.css), then goes.
  const el = box;
  el.setAttribute('data-leaving', '');
  setTimeout(() => el.remove(), 130);
  box = null;
  document.removeEventListener('keydown', onBoxKey, true);
}

// Another theme: what is open was the old one's.
on('parts', () => closeLightbox());
