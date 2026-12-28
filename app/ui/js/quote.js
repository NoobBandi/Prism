// Quoting: words selected in a reply go in front of the next message, as a
// Markdown quote. In Prism's own box they are typed in; a theme's box can show
// them apart from what is being typed (`quote` of the `composer` part).

import { floating } from './parts.js';
import { t } from './i18n.js';

/** The quote as it stands at the start of a message. */
export const quoteBlock = (text) => text.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');

/** A message that starts with a quote: { quote, rest }; without one: { quote: '', rest: text }. */
export function splitQuote(text) {
  const m = /^((?:>[^\n]*(?:\n|$))+)\n+([\s\S]+)$/.exec(text || '');
  return m ? { quote: m[1].trimEnd().replace(/^> ?/gm, ''), rest: m[2] } : { quote: '', rest: text || '' };
}

/** What is selected inside one reply of `root`, else ''. */
export function selectedReply(root) {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
  const of = (n) => (n?.nodeType === 1 ? n : n?.parentElement)?.closest('.pr-md');
  const md = of(sel.anchorNode);
  return md && md === of(sel.focusNode) && root.contains(md) && !md.closest('.ag-v2-turn-user') ? sel.toString().trim() : '';
}

/** A theme's own bar over the words (part `selection`), while they are selected. */
export function initQuoteBar(root, quote) {
  let bar = null;
  let at = null;
  const place = () => {
    const sel = getSelection();
    if (!sel?.rangeCount || sel.isCollapsed) return false;
    const r = sel.getRangeAt(0).getBoundingClientRect();
    at = { x: r.left, y: r.top, width: r.width, height: r.height };
    return r.height > 0;
  };
  const end = () => {
    bar?.close();
    bar = null;
  };
  const show = () => {
    const text = selectedReply(root);
    if (!text || !place()) return end();
    end();
    bar = floating('selection', () => ({ box: at, label: t('chat.quote'), copy: t('msg.copy') }), {
      quote: () => { quote(text); end(); },
      copy: () => { navigator.clipboard?.writeText(text); end(); },
      close: end,
    });
  };
  /** It goes with the words (a reply that is still coming in moves them), and leaves when they do. */
  const follow = () => {
    if (!bar) return;
    const view = root.getBoundingClientRect();
    if (!place() || at.y + at.height < view.top || at.y > view.bottom) end();
    else bar.update();
  };
  // (After the browser has settled what a click leaves selected.)
  root.addEventListener('pointerup', (e) => e.button === 0 && !e.ctrlKey && setTimeout(show));
  // The right-click menu has the same two in it.
  root.addEventListener('contextmenu', end);
  root.addEventListener('scroll', follow, { passive: true, capture: true });
  document.addEventListener('selectionchange', () => bar && getSelection()?.isCollapsed && end());
}
