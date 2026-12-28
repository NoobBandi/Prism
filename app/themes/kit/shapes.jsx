// What the kit's parts are laid out with. Only places and gaps: how a thing
// looks is its component's (`ui`).

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/** An icon as Prism hands it over, as markup. */
export const Icon = ({ markup }) => (markup ? <span aria-hidden="true" style={{ display: 'inline-flex', flex: 'none' }} dangerouslySetInnerHTML={{ __html: markup }} /> : null);
export const drag = { 'data-tauri-drag-region': '' };
export const cut = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
export const row = (gap = 8) => ({ display: 'flex', alignItems: 'center', gap, minWidth: 0 });
export const col = (gap = 8) => ({ display: 'flex', flexDirection: 'column', gap, minWidth: 0 });
/** The width of the conversation's column. */
export const lane = { width: '100%', maxWidth: 820, marginInline: 'auto', boxSizing: 'border-box' };
export const Row = ({ gap, wrap, style, children, ...rest }) => <div style={{ ...row(gap), flexWrap: wrap ? 'wrap' : undefined, ...style }} {...rest}>{children}</div>;
export const Col = ({ gap, style, children, ...rest }) => <div style={{ ...col(gap), ...style }} {...rest}>{children}</div>;
export const Grow = () => <span style={{ flex: 1 }} />;

/** How long ago, in a word: "5m", "2h", "3d". */
export const ago = (iso) => {
  const min = Math.max(0, (Date.now() - new Date(iso)) / 6e4);
  return Number.isNaN(min) ? '' : min < 1 ? '' : min < 60 ? `${Math.floor(min)}m` : min < 1440 ? `${Math.floor(min / 60)}h` : `${Math.floor(min / 1440)}d`;
};
// Esc or Enter that ends a composition is the input method's.
export const composing = (e) => e.nativeEvent?.isComposing || e.isComposing || e.keyCode === 229;
/** Where a press was, for a menu of Prism's that hangs from it. */
export const boxOf = (e) => (e?.currentTarget || e?.target)?.getBoundingClientRect?.();
/** Prism's words for how something is, as a tone. */
export const toneOf = (x) => ({ ok: 'success', on: 'success', live: 'success', online: 'success', working: 'success', warn: 'warning', wait: 'warning', away: 'warning', busy: 'warning', new: 'info', bad: 'danger', err: 'danger', error: 'danger', failed: 'danger', prod: 'danger' })[x] || (['success', 'warning', 'danger', 'info'].includes(x) ? x : 'neutral');
/**
 * What is typed into a field whose words Prism keeps. They show at once; Prism hears of them and tells the part its
 * words again a moment later, when more may have been typed: what comes back of what was said is no change. Other words are.
 */
export function useTyped(value, tell) {
  const [text, setText] = useState(value ?? '');
  const said = useRef([]);
  useEffect(() => {
    const at = said.current.lastIndexOf(value ?? '');
    if (at < 0) {
      said.current = [];
      setText(value ?? '');
    } else said.current.splice(0, at + 1);
  }, [value]);
  return [text, (next) => {
    said.current.push(next);
    setText(next);
    tell?.(next);
  }, setText];
}
/** The same for several fields at once. `values`: Prism's words by field. Returns what each shows, and how to say it was typed in. */
export function useTypedAll(values) {
  const [typed, setTyped] = useState({});
  const said = useRef({});
  const was = useRef({});
  useLayoutEffect(() => {
    const over = Object.keys(values).filter((k) => {
      if (was.current[k] === values[k]) return false;
      was.current[k] = values[k];
      const list = (said.current[k] ||= []);
      const at = list.lastIndexOf(values[k]);
      list.splice(0, at < 0 ? list.length : at + 1);
      return at < 0;
    });
    if (over.length) setTyped((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !over.includes(k))));
  });
  return [(k) => typed[k] ?? values[k], (k, v) => {
    (said.current[k] ||= []).push(v);
    setTyped((d) => ({ ...d, [k]: v }));
  }];
}
/** A list that scrolls in a box of its own. A scroll bar that takes room (a mouse, Windows) has it from the start: one that
 *  comes later covers the ends of the rows. `width`: of the rows. */
export const scrolls = (width) => ({ overflowY: 'auto', overflowX: 'hidden', scrollbarWidth: 'thin', scrollbarGutter: 'stable', ...(width && { width: `calc(${width}px + var(--scroll-bar, 0px))` }) });
/** A text box as tall as its words, up to a third of the window. (Prism draws a part before it is on the page: measured once it is. After every drawing: a library's own box may size itself.) */
export function useTall(field) {
  useEffect(() => {
    let id = 0;
    const fit = () => {
      const t = field.current;
      if (!t) return;
      if (!t.isConnected) return void (id = requestAnimationFrame(fit));
      t.style.height = 'auto';
      t.style.height = `${Math.min(t.scrollHeight, innerHeight / 3)}px`;
    };
    fit();
    // The same words take more lines in a narrower box.
    let wide = field.current?.clientWidth;
    const sized = new ResizeObserver(() => { const now = field.current?.clientWidth; if (now !== wide) { wide = now; fit(); } });
    if (field.current) sized.observe(field.current);
    return () => { cancelAnimationFrame(id); sized.disconnect(); };
  });
}
/** `code` marked in backticks. */
export const words = (ui, text) => String(text ?? '').split('`').map((s, i) => (i % 2 ? <ui.Code key={i}>{s}</ui.Code> : s));
/** A control that keeps what is typed until it is left or Enter is pressed (`onCommit`). */
export const commits = (value, onCommit) => ({
  onBlur: (e) => e.target.value !== String(value ?? '') && onCommit(e.target.value),
  onKeyDown: (e) => {
    if (e.key !== 'Enter' || composing(e) || e.target.tagName === 'TEXTAREA') return;
    e.preventDefault();
    e.target.blur();
  },
});
/** Prism's name of a member's colour, as a colour. */
const HUES = { blue: 255, teal: 190, green: 150, amber: 75, orange: 50, rose: 10, violet: 295 };
export const memberColour = (c) => (c in HUES ? `oklch(0.58 0.15 ${HUES[c]})` : c === 'slate' ? 'oklch(0.55 0.03 255)' : c || undefined);
