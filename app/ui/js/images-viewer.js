// One picture, large (GPL-3.0-only): opened from the image page and from all
// works, with its prompt and what can be done with it. Shows the preview at
// once and the full picture as soon as it is read.

import { emit } from './state.js';
import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog } from './dialogs.js';
import { preview, fullImage, shapeOf, sizeText, copyImage, download, fileName, star, removeImages } from './images-data.js';

export const CARD_EDGE = 1024;
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('stage')?.dataset.motion === 'off';

let box = null; // { el, close }

/**
 * `items`: [{ path, gen, session? }] (`session`: offer the way to it).
 * `from`: the element the picture grows out of.
 */
export function openViewer(items, idx, { from = null } = {}) {
  box?.close();
  const el = document.createElement('div');
  el.className = 'ig-lightbox';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-label', t('ig.zoom'));
  el.tabIndex = -1;
  const back = document.activeElement;
  const cur = () => items[idx];
  const at = () => cur().gen.images.indexOf(cur().path);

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
          <small>${[gen.model, sizeText(gen), gen.dims?.length ? `${w}×${h}` : '', items.length > 1 ? `${idx + 1} / ${items.length}` : ''].filter(Boolean).join('　')}</small></div>
        <div class="ig-lb-acts">
          ${act('star', 'star', t(on ? 'ig.unstar' : 'ig.star'), on ? 'is-on' : '')}
          ${act('ref', 'image', t('ig.useRef'))}
          ${act('copy', 'copy', t('ig.copy'))}
          ${act('download', 'download', t('ig.download'))}
          ${session ? act('session', 'message', t('ig.toSession')) : ''}
          ${act('delete', 'trash', t('ig.deleteImage'))}
        </div>`,
    );
    el.querySelector('.is-prev').hidden = idx === 0;
    el.querySelector('.is-next').hidden = idx === items.length - 1;
  };

  let run = 0;
  const show = async (grow) => {
    const me = ++run;
    const { path } = cur();
    drawBar();
    const small = await preview(path, CARD_EDGE).catch(() => '');
    if (me !== run) return;
    img.src = small;
    // The size it will have, so the full picture doesn't jump in.
    const [w, h] = shapeOf(cur().gen, at());
    img.style.aspectRatio = `${w} / ${h}`;
    img.style.setProperty('--ar', w / h);
    if (grow && from && !reduce()) {
      const f = from.getBoundingClientRect();
      const l = img.getBoundingClientRect();
      if (l.width && f.width) {
        img.animate(
          [{ transform: `translate(${f.left + f.width / 2 - l.left - l.width / 2}px,${f.top + f.height / 2 - l.top - l.height / 2}px) scale(${f.width / l.width})` }, { transform: 'none' }],
          { duration: 360, easing: 'cubic-bezier(.23,1,.32,1)' },
        );
      }
    }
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
    document.removeEventListener('keydown', onKey, true);
    el.animate({ opacity: [1, 0] }, { duration: reduce() ? 0 : 160, fill: 'forwards' }).finished.then(() => el.remove());
    back?.isConnected && back.focus?.({ preventScroll: true });
  };
  const onKey = (e) => {
    if (document.querySelector('.pr-modal-layer:not([data-closing], [hidden])')) return; // its question first
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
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
    } else if (act === 'session') {
      close();
      emit('images-open', it.session);
    } else if (act === 'star') {
      const on = !it.gen.starred?.includes(it.path);
      if (!(await star([it.path], on))) return;
      it.gen.starred = [...(it.gen.starred || []).filter((x) => x !== it.path), ...(on ? [it.path] : [])];
      if (box?.el === el && cur() === it) drawBar();
    } else if (act === 'delete') {
      const ok = await confirmDialog({ title: t('ig.deleteImage'), body: t('ig.deleteOne'), confirm: t('ig.deleteDo'), danger: true });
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
  el.animate({ backgroundColor: ['rgba(8,8,12,0)', 'rgba(8,8,12,.86)'] }, { duration: reduce() ? 0 : 240, fill: 'forwards' });
  show(true);
}
