// A part of a request that scrolls, and says so: the row under it tells how
// many lines are still below. Overlay scrollbars are invisible until used, so
// without it a request can look complete when it isn't.
//
//   ${scroller}${moreBelow()}        the row speaks for the element before it
//   ${scroller}${moreBelow(false)}   the same without a count (mixed content)
//
// An element of its own, so a request drawn anywhere (the approval box, a card
// in the chat or a group's room) keeps its row right without any wiring;
// data-morph: a re-render leaves what it says alone.

import { html, setHtml, prefersReducedMotion } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';

/** Less than this below is a rounding or a padding, not a line. */
const SLACK = 4;

class MoreBelow extends HTMLElement {
  connectedCallback() {
    this.box = this.previousElementSibling;
    if (!this.box) return;
    // In the next frame: drawing in the size observer itself would change sizes again.
    this.update = () => { this.frame ||= requestAnimationFrame(() => { this.frame = 0; if (this.isConnected) this.draw(); }); };
    this.box.addEventListener('scroll', this.update, { passive: true });
    this.sizes = new ResizeObserver(this.update);
    for (const el of [this.box, ...this.box.children]) this.sizes.observe(el);
    this.onclick = () => this.box.scrollBy({ top: this.box.clientHeight * 0.85, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    this.draw();
  }

  disconnectedCallback() {
    this.box?.removeEventListener('scroll', this.update);
    this.sizes?.disconnect();
  }

  draw() {
    const { box } = this;
    // Folded on purpose: the row that unfolds it says how long it is.
    const long = box.scrollHeight - box.clientHeight > SLACK && getComputedStyle(box).overflowY !== 'hidden';
    this.hidden = !long;
    // (WebKit leaves a table as wide as it was before the scroll bar came, and the bar over its end.)
    box.style.scrollbarGutter = long ? 'stable' : '';
    if (!long) return;
    const rest = box.scrollHeight - box.clientHeight - box.scrollTop;
    const line = parseFloat(getComputedStyle(box.querySelector('.pr-diff-code') || box).lineHeight) || 20;
    const n = Math.max(1, Math.round(rest / line));
    const end = rest <= SLACK;
    const says = end ? t('approval.belowEnd') : !this.hasAttribute('data-count') ? t('approval.belowMore') : t(n === 1 ? 'approval.below1' : 'approval.below', { n });
    if (says === this.says) return;
    this.says = says;
    setHtml(this, html`<button type="button" class="pr-ap-below" data-end="${end}" ${end ? 'disabled' : ''}>${end ? '' : icon('chevron-down', 12)}<span>${says}</span></button>`);
  }
}
if (!customElements.get('pr-more-below')) customElements.define('pr-more-below', MoreBelow);

export const moreBelow = (count = true) => html`<pr-more-below data-morph="skip" ${count ? 'data-count' : ''} hidden></pr-more-below>`;
