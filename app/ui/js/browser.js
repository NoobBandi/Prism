// Built-in browser tabs for the workbench.
//
// In the desktop app each tab is a native child webview (see
// app/src-tauri/src/browser.rs) laid over a placeholder element; the
// placeholder's rectangle is sent to Rust whenever it moves, and the webview
// is hidden whenever the tab isn't showing or one of the app's own popups
// (menus, dialogs, Quick Open, toasts…) overlaps it — a native view always
// draws above the page. In the browser dev server an <iframe> stands in.
//
// mountBrowser(el, tb, { onChange }) → { sync(), navigate(url), destroy() }

import { html, setHtml } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { on } from './state.js';
import { describe, redraw } from './theme-hooks.js';

// A theme's `browser-bar`: each tab says what its bar shows.
const bars = new WeakMap(); // bar → () => ({ props, act })
describe('browser-bar', (el) => bars.get(el)?.());

const tauri = () => window.__TAURI__;
const isNative = () => !!tauri()?.core?.invoke;
const invoke = (cmd, args) => tauri().core.invoke(cmd, args);

/** What the user typed → a URL (or a web search). */
export function toUrl(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^localhost:\d/i.test(s)) return null; // other schemes: not here
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return `http://${s}`;
  if (!/\s/.test(s) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(s)) return `https://${s}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(s)}`;
}

export const hostOf = (u) => { try { return new URL(u).host; } catch { return u || ''; } };

// One listener for every native tab.
const tabsById = new Map();
let listening = false;
function listen() {
  if (listening || !isNative()) return;
  listening = true;
  tauri().event.listen('prism://browser', (e) => tabsById.get(e.payload?.id)?.(e.payload));
}

const OVERLAYS = '.pr-modal-layer, .pr-qo-layer, .pr-ctx, .pr-ctx-part [data-part], .ag-v2-popover, .pr-toast, .pr-toasts.is-part, .pr-tip:not([hidden])';

export function mountBrowser(el, tb, { onChange } = {}) {
  setHtml(el, html`<div class="pr-br">
    <div class="pr-br-bar">
      <button type="button" class="pr-wb-tool" data-br="back" data-tip="${t('br.back')}">${icon('arrow-left', 14)}</button>
      <button type="button" class="pr-wb-tool pr-br-fwd" data-br="forward" data-tip="${t('br.forward')}">${icon('arrow-left', 14)}</button>
      <button type="button" class="pr-wb-tool pr-br-reload" data-br="reload" data-tip="${t('br.reload')}">${icon('refresh', 14)}</button>
      <form class="pr-br-addr"><span class="pr-br-lock">${icon('globe', 12)}</span><input type="text" spellcheck="false" autocomplete="off" placeholder="${t('br.placeholder')}" /></form>
      <button type="button" class="pr-wb-tool" data-br="external" data-tip="${t('br.external')}">${icon('external', 14)}</button>
    </div>
    <div class="pr-br-progress" hidden></div>
    <div class="pr-br-host"></div>
  </div>`);
  const host = el.querySelector('.pr-br-host');
  const input = el.querySelector('.pr-br-addr input');
  const progress = el.querySelector('.pr-br-progress');
  const native = isNative();
  let created = false;
  let dead = false;
  let lastKey = '';
  let frame = null;

  const setLoading = (v) => {
    tb.loading = v;
    progress.hidden = !v;
    queueMicrotask(() => redraw('browser-bar'));
    const r = el.querySelector('.pr-br-reload');
    r.dataset.br = v ? 'stop' : 'reload';
    r.dataset.tip = v ? t('br.stop') : t('br.reload');
    setHtml(r, v ? icon('x', 14) : icon('refresh', 14));
  };
  const setUrl = (u) => {
    tb.url = u;
    if (document.activeElement !== input) input.value = u === 'about:blank' ? '' : u;
    redraw('browser-bar');
    onChange?.();
  };

  function rect() {
    const r = host.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }

  function covered(r) {
    for (const o of document.querySelectorAll(OVERLAYS)) {
      const b = o.getBoundingClientRect();
      if (!b.width || !b.height) continue;
      if (o.classList.contains('pr-modal-layer') || o.classList.contains('pr-qo-layer')) return true;
      if (b.left < r.x + r.w && b.right > r.x && b.top < r.y + r.h && b.bottom > r.y) return true;
    }
    return false;
  }

  /** Push position / visibility to the native webview. */
  function sync() {
    if (dead || !native || !created) return;
    const r = rect();
    const stage = document.getElementById('stage');
    const moving = stage?.dataset.wbMoving != null; // workbench sliding
    const away = stage?.dataset.view === 'groups'; // the groups place hides the workbench
    const visible = !moving && !away && r.w > 4 && r.h > 4 && host.offsetParent !== null && !document.hidden && !covered(r);
    const key = visible ? `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}` : 'hidden';
    if (key === lastKey) return;
    lastKey = key;
    invoke('browser_bounds', { id: tb.id, bounds: r, visible }).catch(() => {});
  }
  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; sync(); });
  };

  function navigate(raw) {
    const url = toUrl(raw);
    if (!url) return;
    setUrl(url);
    if (native) {
      setLoading(true);
      lastKey = '';
      invoke('browser_open', { id: tb.id, url, bounds: rect() })
        .then(() => { created = true; lastKey = ''; schedule(); })
        .catch(() => setLoading(false));
    } else {
      if (!frame) {
        frame = document.createElement('iframe');
        frame.className = 'pr-br-frame';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.addEventListener('load', () => {
          setLoading(false);
          try {
            const d = frame.contentDocument;
            if (d?.title) { tb.title = d.title; onChange?.(); }
            if (frame.contentWindow?.location.href && frame.contentWindow.location.href !== 'about:blank') setUrl(frame.contentWindow.location.href);
          } catch {}
        });
        host.appendChild(frame);
      }
      setLoading(true);
      frame.src = url;
    }
  }

  if (native) {
    listen();
    tabsById.set(tb.id, (p) => {
      if (p.kind === 'load') {
        setLoading(p.phase === 'started');
        if (p.url) setUrl(p.url);
      } else if (p.kind === 'title') {
        tb.title = p.title || '';
        onChange?.();
      }
    });
  }

  el.querySelector('.pr-br-addr').addEventListener('submit', (e) => {
    e.preventDefault();
    navigate(input.value);
    input.blur();
    input.value = tb.url || '';
  });
  input.addEventListener('focus', () => input.select());
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { input.value = tb.url || ''; input.blur(); } });
  el.querySelector('.pr-br-bar').addEventListener('click', (e) => {
    const a = e.target.closest('[data-br]')?.dataset.br;
    if (!a) return;
    if (a === 'external') {
      if (tb.url && /^https?:/i.test(tb.url)) (tauri()?.opener?.openUrl ? tauri().opener.openUrl(tb.url) : window.open(tb.url, '_blank', 'noopener'));
      return;
    }
    if (native) {
      invoke('browser_nav', { id: tb.id, action: a }).catch(() => {});
      if (a === 'stop') setLoading(false);
      return;
    }
    if (!frame) return;
    try {
      if (a === 'back') frame.contentWindow.history.back();
      else if (a === 'forward') frame.contentWindow.history.forward();
      else if (a === 'reload') { setLoading(true); frame.contentWindow.location.reload(); }
      else if (a === 'stop') { frame.contentWindow.stop(); setLoading(false); }
    } catch {
      if (a === 'reload') frame.src = tb.url;
    }
  });

  const bar = el.querySelector('.pr-br-bar');
  const press = (which) => () => bar.querySelector(`[data-br="${which}"]`)?.click();
  bars.set(bar, () => ({
    props: {
      url: !tb.url || tb.url === 'about:blank' ? '' : tb.url,
      loading: !!tb.loading,
      labels: { back: t('br.back'), forward: t('br.forward'), reload: t('br.reload'), stop: t('br.stop'), external: t('br.external'), placeholder: t('br.placeholder') },
    },
    act: { back: press('back'), forward: press('forward'), reload: press('reload'), stop: press('stop'), external: press('external'), go: navigate },
  }));

  // Anything that may move or cover the placeholder.
  const ro = new ResizeObserver(schedule);
  ro.observe(host);
  const mo = new MutationObserver(schedule);
  const stage = document.getElementById('stage') || document.body;
  mo.observe(stage, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'data-wb', 'data-wb-moving', 'data-view'] });
  window.addEventListener('resize', schedule);
  document.addEventListener('visibilitychange', schedule);
  const offs = [on('workbench', schedule), on('view', schedule)];

  if (tb.url) navigate(tb.url);
  else requestAnimationFrame(() => input.focus());

  return {
    sync: schedule,
    navigate,
    focusAddress() { input.focus(); },
    destroy() {
      dead = true;
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', schedule);
      for (const off of offs) if (typeof off === 'function') off();
      tabsById.delete(tb.id);
      if (native && created) invoke('browser_close', { id: tb.id }).catch(() => {});
      frame?.remove();
    },
  };
}
