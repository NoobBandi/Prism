// A group's own picture: picked from a file, placed in its frame, kept small.
// It is saved with the group (groups.json) as a data: URL of SIZE pixels.

import { html, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { formModal, formHead } from './form-modal.js';

const SIZE = 192;
const ZOOM = 4; // the closest, times the size that just fills the frame

/** Asks for a picture file; null when none was picked. */
function pickFile() {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.hidden = true;
    inp.dataset.testid = 'group-icon-file';
    inp.addEventListener('change', () => { inp.remove(); resolve(inp.files[0] || null); });
    inp.addEventListener('cancel', () => { inp.remove(); resolve(null); });
    document.body.append(inp);
    inp.click();
  });
}

/** The picture at an address, on a canvas: dragging draws it many times, and a huge photo is slow. */
async function onCanvas(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  if (!img.naturalWidth || !img.naturalHeight) throw new Error('no size');
  const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(img.naturalWidth * k));
  c.height = Math.max(1, Math.round(img.naturalHeight * k));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}

async function load(file) {
  const url = URL.createObjectURL(file);
  try {
    return await onCanvas(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The middle of the picture at an address, as a group keeps it. */
export const iconOf = async (url) => encode(await onCanvas(url), { zoom: 1, x: 0.5, y: 0.5 });

/** The part in the frame, `size` px a side. `at`: zoom and the middle (0 … 1 of the picture). */
function draw(canvas, size, pic, at) {
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  g.imageSmoothingQuality = 'high';
  const side = Math.min(pic.width, pic.height) / at.zoom;
  g.drawImage(pic, at.x * pic.width - side / 2, at.y * pic.height - side / 2, side, side, 0, 0, size, size);
  return canvas;
}

function encode(pic, at) {
  const c = draw(document.createElement('canvas'), SIZE, pic, at);
  const d = c.getContext('2d').getImageData(0, 0, SIZE, SIZE).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return c.toDataURL('image/png');
  return c.toDataURL('image/jpeg', 0.9);
}

/** Lets the person choose a picture and place it, then calls `save(dataUrl)`; `fail()` when it can't be read. */
export async function chooseGroupIcon(save, fail) {
  const file = await pickFile();
  if (!file) return;
  let pic;
  try {
    pic = await load(file);
  } catch {
    fail();
    return;
  }
  const at = { zoom: 1, x: 0.5, y: 0.5 };
  const { layer } = formModal(
    html`${formHead(t('grp.icon.title'))}
      <div class="pv-form-body">
        <div class="gp-crop">
          <div class="gp-crop-stage" tabindex="0" role="img" aria-label="${t('grp.icon.place')}" data-testid="group-icon-stage"><canvas></canvas></div>
          <div class="gp-crop-sizes" aria-hidden="true">${[64, 40, 28].map((n) => html`<span style="width:${n}px;height:${n}px"><canvas data-n="${n}"></canvas></span>`)}</div>
        </div>
        <label class="gp-crop-zoom">${icon('image', 12)}<input type="range" class="ig-range" min="1" max="${ZOOM}" step="0.01" value="1" style="--at:0" aria-label="${t('grp.icon.zoom')}" data-testid="group-icon-zoom" />${icon('image', 17)}</label>
        <div class="pr-mcp-formerr" hidden></div>
      </div>
      <div class="pv-form-foot"><span class="pv-foot-note">${t('grp.icon.place')}</span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink" data-testid="group-icon-save">${t('grp.icon.use')}</button></div>`,
    { testid: 'group-icon-dialog', onSubmit: () => { save(encode(pic, at)); return ''; } },
  );
  const stage = $('.gp-crop-stage', layer);
  const range = $('.ig-range', layer);
  const show = () => {
    // Never past an edge of the picture.
    const side = Math.min(pic.width, pic.height) / at.zoom / 2;
    at.x = Math.min(1 - side / pic.width, Math.max(side / pic.width, at.x));
    at.y = Math.min(1 - side / pic.height, Math.max(side / pic.height, at.y));
    draw($('canvas', stage), 240 * devicePixelRatio, pic, at);
    for (const c of layer.querySelectorAll('[data-n]')) draw(c, c.dataset.n * devicePixelRatio, pic, at);
    range.value = at.zoom;
    range.style.setProperty('--at', (at.zoom - 1) / (ZOOM - 1));
  };
  const move = (dx, dy) => { // px on the stage
    const k = Math.min(pic.width, pic.height) / at.zoom / 240;
    at.x -= (dx * k) / pic.width;
    at.y -= (dy * k) / pic.height;
    show();
  };
  const zoom = (z) => { at.zoom = Math.min(ZOOM, Math.max(1, z)); show(); };
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    let [x, y] = [e.clientX, e.clientY];
    const go = (ev) => { move(ev.clientX - x, ev.clientY - y); [x, y] = [ev.clientX, ev.clientY]; };
    stage.addEventListener('pointermove', go);
    stage.addEventListener('lostpointercapture', () => stage.removeEventListener('pointermove', go), { once: true });
  });
  stage.addEventListener('wheel', (e) => { e.preventDefault(); zoom(at.zoom * Math.exp(-e.deltaY / 300)); }, { passive: false });
  stage.addEventListener('keydown', (e) => {
    const by = { ArrowLeft: [8, 0], ArrowRight: [-8, 0], ArrowUp: [0, 8], ArrowDown: [0, -8] }[e.key];
    if (by) { e.preventDefault(); move(...by); }
    else if (e.key === '+' || e.key === '=') zoom(at.zoom * 1.1);
    else if (e.key === '-') zoom(at.zoom / 1.1);
  });
  range.addEventListener('input', () => zoom(+range.value));
  show();
  stage.focus({ preventScroll: true });
}
