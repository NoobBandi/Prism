// One picture or video, large (GPL-3.0-only): opened from the image page and
// from all works, with its prompt and what can be done with it. Shows the preview at
// once and the full picture as soon as it is read.

import { html, setHtml, deepActive, pace, curve } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { describe } from './theme-hooks.js';
import { state, emit } from './state.js';
import { preview, fullImage, shapeOf, sizeText, copyImage, download, fileName, star, removeImages } from './images-data.js';
import { isVideo, videoNode, withVolume, stopPreview, keepFrame, canHandOver, openOutside, showInFolder } from './images-media.js';

export const CARD_EDGE = 1024;
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';

const failed = (e) => emit('toast', { level: 'error', text: t('err.generic', { e: e?.message ?? String(e) }) });

let box = null; // { el, close }

// A theme's viewer: the one on the page as data; its buttons press Prism's.
describe('image-viewer', (el) => {
  const press = (id) => el.querySelector(`[data-lb="${id}"]`)?.click();
  const meta = el.querySelector('.ig-lb-text small')?.textContent || '';
  const [, at, total] = /(\d+) \/ (\d+)/.exec(meta) || [];
  return {
    props: {
      src: el.querySelector(':scope > img')?.getAttribute('src') || '',
      prompt: el.querySelector('.ig-lb-text p')?.textContent || '',
      meta,
      video: !!el.querySelector(':scope > video, :scope > .ig-lb-cannot'),
      index: at ? +at - 1 : 0,
      total: total ? +total : 1,
      buttons: [...el.querySelectorAll('.ig-lb-acts [data-lb]')].map((b) => ({ id: b.dataset.lb, label: b.getAttribute('aria-label'), icon: b.querySelector('svg')?.outerHTML || '', on: b.classList.contains('is-on') })),
      labels: { previous: t('ig.prev'), next: t('ig.next'), zoomIn: t('att.zoomIn'), zoomOut: t('att.zoomOut'), rotate: t('att.rotate'), close: t('common.close'), imagePreview: t('ig.zoom'), download: t('ig.download') },
    },
    act: { press, step: (d) => press(d > 0 ? 'next' : 'prev') },
  };
});

/**
 * `items`: [{ path, gen, session? }] (`session`: offer the way to it).
 * `from`: the element the picture grows out of.
 */
export function openViewer(items, idx, { from = null } = {}) {
  box?.close();
  stopPreview();
  const el = document.createElement('div');
  el.className = 'ig-lightbox';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-label', t('ig.zoom'));
  el.tabIndex = -1;
  const back = deepActive();
  const cur = () => items[idx];
  const at = () => cur().gen.images.indexOf(cur().path);
  const film = () => isVideo(cur().path);
  let player = null; // the <video> while one is shown

  setHtml(
    el,
    html`<img alt="" />
      <button type="button" class="ig-lb-x" data-lb="close" aria-label="${t('common.close')}" title="${t('common.close')}">${icon('x', 16)}</button>
      <button type="button" class="ig-lb-nav is-prev" data-lb="prev" aria-label="${t('ig.prev')}" title="${t('ig.prev')}">${icon('chevron-left', 18)}</button>
      <button type="button" class="ig-lb-nav is-next" data-lb="next" aria-label="${t('ig.next')}" title="${t('ig.next')}">${icon('chevron-right', 18)}</button>
      <div class="ig-lb-bar"></div>`,
  );
  const img = el.querySelector('img');
  const bar = el.querySelector('.ig-lb-bar');

  const drawBar = () => {
    const { gen, session } = cur();
    const on = !!gen.starred?.includes(cur().path);
    const [w, h] = shapeOf(gen, at());
    const act = (id, ic, label, cls = '') => html`<button type="button" class="${cls}" data-lb="${id}" aria-label="${label}" title="${label}">${icon(ic, 15)}</button>`;
    setHtml(
      bar,
      html`<div class="ig-lb-text"><p title="${gen.prompt}">${gen.prompt}</p>
          <small>${[gen.model, sizeText(gen), gen.seconds ? t('ig.secs', { s: gen.seconds }) : '', gen.dims?.length ? `${w}×${h}` : '', items.length > 1 ? `${idx + 1} / ${items.length}` : ''].filter(Boolean).join('　')}</small></div>
        <div class="ig-lb-acts">
          ${act('star', 'star', t(on ? 'ig.unstar' : 'ig.star'), on ? 'is-on' : '')}
          ${film() ? act('frame', 'image', t('ig.v.frame')) : html`${act('ref', 'image', t('ig.useRef'))}
          ${state.videoModels.length ? act('animate', 'film', t('ig.v.animate')) : ''}
          ${act('copy', 'copy', t('ig.copy'))}`}
          ${act('download', 'download', t('ig.download'))}
          ${film() && canHandOver() ? act('folder', 'folder', t('ig.v.folder')) : ''}
          ${session ? act('session', 'message', t('ig.toSession')) : ''}
          ${act('delete', 'trash', t(film() ? 'ig.v.delete' : 'ig.deleteImage'))}
        </div>`,
    );
    el.querySelector('.is-prev').hidden = idx === 0;
    el.querySelector('.is-next').hidden = idx === items.length - 1;
  };

  const sized = (node, w, h, grow) => {
    node.style.aspectRatio = `${w} / ${h}`;
    node.style.setProperty('--ar', w / h);
    if (!grow || !from || reduce()) return;
    const f = from.getBoundingClientRect();
    const l = node.getBoundingClientRect();
    if (!l.width || !f.width) return;
    node.animate(
      [{ transform: `translate(${f.left + f.width / 2 - l.left - l.width / 2}px,${f.top + f.height / 2 - l.top - l.height / 2}px) scale(${f.width / l.width})` }, { transform: 'none' }],
      { duration: pace(360), easing: curve('--pr-ease-out', 'cubic-bezier(.23,1,.32,1)') },
    );
  };

  /** The player goes with the decoder and what it has read. */
  const stop = () => {
    el.querySelector('.ig-lb-cannot')?.remove();
    if (!player) return;
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.remove();
    player = null;
  };
  const play = async (path, me, grow) => {
    img.hidden = true;
    const v = videoNode(path, { muted: false });
    v.controls = true;
    v.tabIndex = -1;
    withVolume(v);
    player = v;
    v.addEventListener('error', () => player === v && cannot(path), { once: true });
    el.insertBefore(v, img);
    sized(v, ...shapeOf(cur().gen, at()), grow);
    preview(path, CARD_EDGE).then((u) => me === run && (v.poster = u)).catch(() => {});
    // Without a gesture that counts, it waits for its play button.
    v.play().catch(() => {});
  };
  const cannot = (path) => {
    stop();
    const box = document.createElement('div');
    box.className = 'ig-lb-cannot';
    setHtml(
      box,
      html`${icon('film', 26)}<p>${t(canHandOver() ? 'ig.v.cannot' : 'ig.v.cannotWeb')}</p>
        ${canHandOver() ? html`<span><button type="button" class="pr-btn" data-lb="outside" data-path="${path}">${t('ig.v.outside')}</button><button type="button" class="pr-btn" data-lb="folder">${t('ig.v.folder')}</button></span>` : ''}`,
    );
    el.insertBefore(box, img);
  };

  let run = 0;
  const show = async (grow) => {
    const me = ++run;
    const { path } = cur();
    drawBar();
    stop();
    if (film()) return play(path, me, grow);
    img.hidden = false;
    const small = await preview(path, CARD_EDGE).catch(() => '');
    if (me !== run) return;
    img.src = small;
    // The size it will have, so the full picture doesn't jump in.
    const [w, h] = shapeOf(cur().gen, at());
    sized(img, w, h, grow);
    try {
      const full = new Image();
      full.src = await fullImage(path);
      await full.decode();
      if (me === run) img.src = full.src;
    } catch {
      // the preview stays
    }
  };
  const go = (d) => {
    if (!items[idx + d]) return;
    idx += d;
    show(false);
  };

  const close = () => {
    if (box?.el !== el) return;
    box = null;
    run++;
    player?.pause();
    document.removeEventListener('keydown', onKey, true);
    el.animate({ opacity: [1, 0] }, { duration: reduce() ? 0 : pace(160), fill: 'forwards' }).finished.then(() => {
      stop();
      el.remove();
    });
    back?.isConnected && back.focus?.({ preventScroll: true });
  };
  const onKey = (e) => {
    if (document.querySelector('.pr-modal-layer:not([data-closing], [hidden])')) return; // its question first
    if (e.composedPath()[0] !== e.target) return; // a theme's viewer has its own keys
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === ' ' && player && !e.target.closest?.('button')) {
      e.preventDefault();
      player.paused ? player.play().catch(() => {}) : player.pause();
    } else if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'Tab') {
      // Focus stays on the viewer's own buttons.
      const all = [...el.querySelectorAll('button:not([hidden])')];
      const i = all.indexOf(document.activeElement);
      e.preventDefault();
      all[(i + (e.shiftKey ? -1 : 1) + all.length) % all.length]?.focus();
    }
  };

  el.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-lb]')?.dataset.lb;
    const it = cur();
    if (!act) {
      if (e.target === el) close();
    } else if (act === 'close') close();
    else if (act === 'prev') go(-1);
    else if (act === 'next') go(1);
    else if (act === 'copy') copyImage(it.path);
    else if (act === 'download') download([{ path: it.path, name: fileName(it.gen, at()) }]);
    else if (act === 'ref') {
      close();
      emit('images-reference', [it.path]);
    } else if (act === 'animate') {
      close();
      emit('images-animate', it.path);
    } else if (act === 'frame') {
      if (!player) return;
      player.pause();
      try {
        const kept = await keepFrame(player);
        close();
        emit('images-reference', [kept.path]);
      } catch (err) {
        failed(err);
      }
    } else if (act === 'folder') showInFolder(it.path).catch(failed);
    else if (act === 'outside') openOutside(it.path).catch(failed);
    else if (act === 'session') {
      close();
      emit('images-open', it.session);
    } else if (act === 'star') {
      const on = !it.gen.starred?.includes(it.path);
      if (!(await star([it.path], on))) return;
      it.gen.starred = [...(it.gen.starred || []).filter((x) => x !== it.path), ...(on ? [it.path] : [])];
      if (box?.el === el && cur() === it) drawBar();
    } else if (act === 'delete') {
      const ok = await confirmDialog({ title: t(film() ? 'ig.v.delete' : 'ig.deleteImage'), body: t(film() ? 'ig.v.deleteOne' : 'ig.deleteOne'), confirm: t('ig.deleteDo'), danger: true });
      if (!ok || !(await removeImages([it.path])) || box?.el !== el) return;
      items.splice(items.indexOf(it), 1);
      if (!items.length) return close();
      idx = Math.min(idx, items.length - 1);
      show(false);
    }
  });

  document.getElementById('stage').appendChild(el);
  box = { el, close };
  document.addEventListener('keydown', onKey, true);
  el.focus({ preventScroll: true });
  el.animate({ backgroundColor: ['rgba(8,8,12,0)', 'rgba(8,8,12,.86)'] }, { duration: reduce() ? 0 : pace(240), fill: 'forwards' });
  show(true);
}
