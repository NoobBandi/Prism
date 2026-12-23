// The Prism mark on a new conversation: the outline is drawn, then the bands of
// light run in from the left, one after another. It plays once when the page
// opens and again when pointed at; nothing moves in between (no idle power).
// Same shapes as assets/logo.svg, without its dark tile.

import { raw } from './util.js';

const TRI = 'M512 270 L740 676 Q752 700 726 700 L298 700 Q272 700 284 676 Z';
const BANDS = [
  ['M200 560 L840 470 L840 522 L200 612 Z', '#E8836F'],
  ['M200 610 L840 520 L840 572 L200 662 Z', '#EDB861'],
  ['M200 660 L840 570 L840 622 L200 712 Z', '#7CC08E'],
  ['M200 710 L840 620 L840 670 L200 760 Z', '#6FA8E8'],
];

export function homeMarkHtml() {
  // Drawn again in place (another language): it has played already.
  const done = document.querySelector('.pr-home-mark') ? ' is-done' : '';
  const bands = BANDS.map(([d, fill], i) => `<path class="hm-band" style="--i:${i}" d="${d}" fill="${fill}"/>`).join('');
  return raw(
    `<span class="pr-home-mark${done}" data-testid="home-mark"><svg viewBox="250 240 524 490" role="img" aria-label="Prism"><defs><clipPath id="pr-hm-tri"><path d="${TRI}"/></clipPath></defs><g clip-path="url(#pr-hm-tri)">${bands}</g><path class="hm-line" pathLength="1" d="${TRI}"/></svg></span>`,
  );
}

const over = (e) => e.target.closest?.('.pr-home-mark');
document.addEventListener('pointerover', (e) => {
  const m = over(e);
  // Not while it is still playing: the light would jump back.
  if (m && !m.contains(e.relatedTarget) && !m.getAnimations({ subtree: true }).some((a) => a.playState === 'running')) m.classList.add('is-again');
});
document.addEventListener('animationend', (e) => {
  const m = over(e);
  if (!m || !e.target.matches('.hm-band:last-child')) return;
  m.classList.add('is-done');
  m.classList.remove('is-again');
});
