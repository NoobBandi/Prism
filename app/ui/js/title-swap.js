// A conversation's title changing where it is shown (sidebar, title bar, a
// project's card and page): the old one fades, the new one is uncovered from
// left to right. Elements that show a title carry data-title-of="<id>".

import { powerSaver } from './power.js';
import { prefersReducedMotion, pace, curve } from './util.js';

const OUT = 160;
const IN = 520;
const still = () => powerSaver() || prefersReducedMotion() || document.getElementById('stage')?.dataset.motion === 'off' || document.hidden;

/** Runs `render`, which puts the new title of conversation `id` on the page. */
export function swapTitle(id, render) {
  const all = () => document.querySelectorAll(`[data-title-of="${CSS.escape(id)}"]`);
  if (still()) return render();
  const old = new Map([...all()].map((el) => [el, { text: el.textContent, rect: el.getBoundingClientRect(), ghost: el.cloneNode(true) }]));
  render();
  for (const el of all()) {
    const was = old.get(el);
    if (was && was.rect.width && was.text.trim() && was.text !== el.textContent) play(el, was);
  }
}

function play(el, { rect, ghost }) {
  // The old title, over the new one: same look, at the place it had.
  const box = el.offsetParent?.getBoundingClientRect();
  if (box) {
    ghost.removeAttribute('data-title-of');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.classList.add('pr-title-ghost');
    Object.assign(ghost.style, { left: `${rect.left - box.left - el.offsetParent.clientLeft}px`, top: `${rect.top - box.top - el.offsetParent.clientTop}px`, width: `${Math.ceil(rect.width)}px` });
    el.after(ghost);
    const gone = () => ghost.remove();
    ghost.animate({ opacity: [1, 0] }, { duration: pace(OUT), easing: 'ease-out', fill: 'forwards' }).finished.then(gone, gone);
  }
  // Only its latest change plays.
  for (const a of el.getAnimations()) if (a.id === 'title-swap') a.cancel();
  const mask = { maskImage: 'linear-gradient(90deg, #000 40%, transparent 60%)', maskSize: '250% 100%', maskRepeat: 'no-repeat' };
  el.animate(
    [
      { ...mask, maskPosition: '100% 0' },
      { ...mask, maskPosition: '0% 0' },
    ],
    { id: 'title-swap', duration: pace(IN), delay: pace(OUT * 0.6), easing: curve('--motion-open-ease', 'cubic-bezier(.3, .1, .3, 1)'), fill: 'backwards' },
  );
}
