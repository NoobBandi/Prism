// A month to pick a day from (GPL-3.0-only), under the field it is for. Arrow
// keys go by days and weeks, Page Up / Down by months, Enter takes the day.

import { html, setHtml } from '../util.js';
import { t, getLang } from '../i18n.js';
import { icon } from '../icons.js';

const DAY = /^(\d{4})-(\d\d)-(\d\d)(?=$|[T ])/;
const two = (n) => String(n).padStart(2, '0');
const iso = (d) => `${String(d.getFullYear()).padStart(4, '0')}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
/** Noon, so that no summer time makes a day of 23 hours the day before. */
const at = (y, m, d) => {
  const day = new Date(2000, 0, 1, 12);
  day.setFullYear(y, m, d);
  return day;
};
/** The day a text starts with; null when it is no date. */
export function dayOf(text) {
  const m = DAY.exec(text.trim());
  const d = m && at(+m[1], m[2] - 1, +m[3]);
  return d && iso(d) === m[0] ? d : null;
}

let shown = null; // { el, close }
export const closeCalendar = () => shown?.close();

/** `value`: the text of the field, whose time of day is kept; `onPick(text)`, '' for no date. */
export function openCalendar(anchor, { value = '', onPick }) {
  const again = shown?.anchor === anchor;
  closeCalendar();
  if (again) return;
  const lang = getLang();
  const now = dayOf(value);
  const time = now ? value.trim().slice(10) : '';
  const today = new Date();
  let on = now || at(today.getFullYear(), today.getMonth(), today.getDate());
  const say = (d, how) => new Intl.DateTimeFormat(lang, how).format(d);
  let first = 0; // the day a week starts with, 0: Sunday
  try {
    const place = new Intl.Locale(lang);
    first = (place.getWeekInfo?.() || place.weekInfo)?.firstDay % 7 || 0;
  } catch {}

  const el = document.createElement('div');
  el.className = 'dc';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('dc.pick'));
  const draw = (focus = true) => {
    const start = at(on.getFullYear(), on.getMonth(), 1);
    start.setDate(1 - ((start.getDay() - first + 7) % 7));
    const days = Array.from({ length: 42 }, (_, i) => at(start.getFullYear(), start.getMonth(), start.getDate() + i));
    const day = (d) => html`<button type="button" class="dc-day" data-day="${iso(d)}" data-out="${d.getMonth() !== on.getMonth()}" data-today="${iso(d) === iso(today)}" aria-pressed="${!!now && iso(d) === iso(now)}" tabindex="${iso(d) === iso(on) ? 0 : -1}" aria-label="${say(d, { dateStyle: 'full' })}">${d.getDate()}</button>`;
    setHtml(el, html`<div class="dc-head"><button type="button" class="dc-go" data-go="-1" aria-label="${t('dc.before')}">${icon('chevron-left', 16)}</button><b aria-live="polite">${say(on, { year: 'numeric', month: 'long' })}</b><button type="button" class="dc-go" data-go="1" aria-label="${t('dc.after')}">${icon('chevron-right', 16)}</button></div>
      <div class="dc-days">${days.slice(0, 7).map((d) => html`<span aria-hidden="true">${say(d, { weekday: 'narrow' })}</span>`)}${days.map(day)}</div>
      <div class="dc-foot"><button type="button" class="dc-word" data-day="${iso(today)}">${t('dc.today')}</button>${value.trim() ? html`<button type="button" class="dc-word" data-day="">${t('dc.none')}</button>` : ''}</div>`);
    if (focus) el.querySelector('.dc-day[tabindex="0"]').focus({ preventScroll: true });
  };
  const month = (by) => {
    const last = at(on.getFullYear(), on.getMonth() + by + 1, 0).getDate();
    on = at(on.getFullYear(), on.getMonth() + by, Math.min(on.getDate(), last));
  };
  const close = (back = false) => {
    if (shown?.el !== el) return;
    shown = null;
    el.remove();
    for (const [name, fn] of away) document.removeEventListener(name, fn, true);
    anchor.setAttribute('aria-expanded', 'false');
    if (back) anchor.focus({ preventScroll: true });
  };
  const away = [
    ['pointerdown', (e) => !el.contains(e.target) && !anchor.contains(e.target) && close()],
    ['scroll', (e) => !el.contains(e.target) && close()],
    ['focusin', (e) => !el.contains(e.target) && close()],
  ];
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.go) {
      month(+b.dataset.go);
      draw(false);
      el.querySelector(`[data-go="${b.dataset.go}"]`).focus({ preventScroll: true });
      return;
    }
    const { day } = b.dataset;
    close(true);
    onPick(day && day + time);
  });
  el.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (e.key === 'Escape') close(true);
    else if (step && e.target.matches('.dc-day')) {
      on = at(on.getFullYear(), on.getMonth(), on.getDate() + step);
      draw();
    } else if (/^Page(Up|Down)$/.test(e.key)) {
      month(e.key === 'PageUp' ? -1 : 1);
      draw();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });

  (document.getElementById('stage') || document.body).append(el);
  draw(false);
  const r = anchor.getBoundingClientRect();
  el.style.left = `${Math.max(8, Math.min(r.right - el.offsetWidth, window.innerWidth - el.offsetWidth - 8))}px`;
  el.style.top = `${r.bottom + 6 + el.offsetHeight > window.innerHeight - 8 ? Math.max(8, r.top - el.offsetHeight - 6) : r.bottom + 6}px`;
  shown = { el, anchor, close };
  anchor.setAttribute('aria-expanded', 'true');
  draw();
  for (const [name, fn] of away) document.addEventListener(name, fn, true);
}
