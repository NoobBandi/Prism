// "Check theme" (Settings › Appearance): the report of an installed theme, or of
// one that couldn't be imported; and the live mode, which checks and applies
// the theme again whenever its files change.

import { state, emit } from './state.js';
import { html, setHtml, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { transport } from './transport.js';
import { THEMES, loadUserThemes, applyTheme, themeName } from './theme.js';
import { rgb } from './theme-colors.js';
import { toolLayer } from './theme-tool-layer.js';
import { measureTheme, openThemePreview } from './theme-preview.js';

const ORDER = ['error', 'warning', 'hint'];
const PLURAL = { error: 'errors', warning: 'warnings', hint: 'hints' };

const hexOf = (color) => `#${[...rgb(color)].map((x) => x.toString(16).padStart(2, '0')).join('')}`;

/** The checker's report; colours it couldn't work out are sent back as the browser shows them. */
export async function checkTheme(args) {
  let report = await transport.call('check_theme', args);
  if (report.uncomputed.length) {
    const resolved = Object.fromEntries(report.uncomputed.map((c) => [c, hexOf(c)]));
    report = await transport.call('check_theme', { ...args, resolved });
  }
  return report;
}

const words = (f) => ['', '.see', '.fix'].map((part) => t(`ck.${f.code}${part}`, f.params));
// The colour style by its name, as Settings shows it.
let styles = new Map();
const where = (f) => [f.file && (f.line ? `${f.file}:${f.line}` : f.file), styles.get(f.palette) || f.palette, f.mode && t(f.mode === 'dark' ? 'ck.ui.pvDark' : 'ck.ui.pvLight')].filter(Boolean).join(' · ');
const summary = (list) => {
  const n = (s) => list.filter((f) => f.severity === s).length;
  return list.length ? t('ck.ui.summary', { e: n('error'), w: n('warning'), h: n('hint') }) : t('ck.ui.clean');
};

function asText(name, list) {
  const lines = list.map((f) => {
    const [what, see, fix] = words(f);
    return `${t(`ck.ui.${PLURAL[f.severity]}`)} · ${f.code} · ${where(f)}\n  ${what}\n  ${see}\n  → ${fix}`;
  });
  return `${t('ck.ui.title', { name })}\n${lines.join('\n')}\n${summary(list)}\n`;
}

const itemHtml = (f, i) => {
  const [what, see, fix] = words(f);
  return html`<details class="pr-ck-item" data-code="${f.code}" data-key="${f.code}${where(f)}${what}${i}" ${f.severity === 'error' ? 'open' : ''}>
    <summary><i aria-hidden="true"></i><span class="pr-ck-what">${what}</span><span class="pr-ck-where">${where(f)}</span></summary>
    <p>${see}</p><p class="pr-ck-fix"><b>${t('ck.ui.fix')}</b> ${fix}</p>
  </details>`;
};

let open = null;

export const closeThemeCheck = () => open?.close();

/**
 * The report of the installed theme `folder`, or of what is at `path`.
 * `quiet`: only shown when something is wrong (after an import).
 */
export async function openThemeCheck({ folder, path, name, quiet = false }) {
  open?.close();
  const args = path ? { path } : { id: folder };
  let report = null;
  let seen = [];
  let measuring = '';
  let failed = '';
  let live = false;
  let timer = 0;
  let stamp = '';
  let run = 0;
  if (quiet) {
    report = await checkTheme(args);
    if (!report.errors && !report.warnings) return;
  }

  const { el, remove } = toolLayer('pr-ck');
  const last = document.activeElement;
  const id = folder && `user-${folder}`;
  const usable = () => !!id && THEMES.some((x) => x.id === id);
  const all = () => [...(report?.findings || []), ...seen].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));

  const draw = () => {
    styles = new Map((THEMES.find((x) => x.id === id)?.palettes || []).map((p) => [p.id, themeName(p)]));
    const list = all();
    const title = t('ck.ui.title', { name });
    el.toggleAttribute('data-live', live);
    const scroll = $('.pr-ck-list', el)?.scrollTop || 0;
    const opened = new Set([...el.querySelectorAll('details[open]')].map((d) => d.dataset.key));
    const shut = new Set([...el.querySelectorAll('details:not([open])')].map((d) => d.dataset.key));
    const focused = el.querySelector(':focus')?.dataset.ck;
    setHtml(el, html`<div class="pr-ck-scrim" data-ck="close"></div>
      <div class="pr-ck-panel" role="dialog" aria-label="${title}" ${live ? '' : 'aria-modal="true"'}>
        <div class="pr-ck-head">
          <strong>${title}</strong>
          <button type="button" class="pr-icon-btn" data-ck="close" aria-label="${t('ck.ui.close')}" title="${t('ck.ui.close')}">${icon('x', 15)}</button>
        </div>
        <p class="pr-ck-sum" role="status">${failed || (report ? summary(list) : t('ck.ui.running'))}${measuring ? html` <span>${measuring}</span>` : ''}</p>
        ${report && !usable() ? html`<p class="pr-set-desc">${t('ck.ui.noVisual')}</p>` : ''}
        ${live ? html`<p class="pr-set-desc">${t('ck.ui.liveOn')}</p>` : ''}
        <div class="pr-ck-list">
          ${ORDER.map((s) => {
            const of = list.filter((f) => f.severity === s);
            return of.length ? html`<section data-severity="${s}"><h4>${t(`ck.ui.${PLURAL[s]}`)} <span>${of.length}</span></h4>${of.map(itemHtml)}</section>` : '';
          })}
        </div>
        <div class="pr-ck-foot">
          ${folder ? html`<label class="pr-ck-live"><input type="checkbox" data-ck="live" ${live ? 'checked' : ''} />${t('ck.ui.live')}</label>` : ''}
          <button type="button" class="pv-btn is-sm" data-ck="again">${t('ck.ui.again')}</button>
          <button type="button" class="pv-btn is-sm" data-ck="copy">${t('ck.ui.copy')}</button>
          ${usable() ? html`<button type="button" class="pv-btn is-sm" data-ck="preview">${t('ck.ui.preview')}</button>` : ''}
        </div>
      </div>`);
    for (const d of el.querySelectorAll('details')) {
      if (opened.has(d.dataset.key)) d.open = true;
      if (shut.has(d.dataset.key)) d.open = false;
    }
    $('.pr-ck-list', el).scrollTop = scroll;
    if (focused) el.querySelector(`[data-ck="${focused}"]`)?.focus();
  };

  async function check() {
    const ticket = ++run;
    failed = '';
    draw();
    try {
      const next = await checkTheme(args);
      if (ticket !== run) return;
      report = next;
      seen = [];
      await loadUserThemes();
      wear();
      if (ticket !== run) return;
      if (usable()) {
        measuring = t('ck.ui.measuring');
        draw();
        const found = await measureTheme(id, (i, n) => {
          if (ticket !== run) return;
          measuring = `${t('ck.ui.measuring')} ${Math.min(i + 1, n)}/${n}`;
          draw();
        });
        if (ticket !== run) return;
        seen = found || [];
      }
    } catch (e) {
      failed = String(e?.message || e);
    }
    if (ticket !== run) return;
    measuring = '';
    draw();
  }

  // Live: the theme is what is shown, also when it comes back from being broken.
  function wear() {
    if (live && usable() && state.prefs.theme !== id) applyTheme(id);
  }

  async function poll() {
    try {
      const now = await transport.call('theme_stamp', { id: folder });
      if (stamp && now !== stamp) {
        // Shown at once; the report follows.
        await loadUserThemes();
        wear();
        check();
      }
      stamp = now;
    } catch {
      stamp = '';
    }
    if (live) timer = setTimeout(poll, 1000);
  }

  function setLive(on) {
    live = on;
    clearTimeout(timer);
    stamp = '';
    if (live) {
      wear();
      // Settings out of the way: the app is what is looked at, the report beside it.
      emit('close-settings');
      poll();
    }
    draw();
  }

  const onKey = (e) => {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
    // The preview is over it: that one closes first.
    if (document.querySelector('.pr-tp')) return;
    // Beside the app, Escape is the app's unless the focus is in here.
    if (live && !el.contains(document.activeElement)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  };
  function close() {
    open = null;
    run++;
    live = false;
    clearTimeout(timer);
    window.removeEventListener('keydown', onKey, true);
    remove();
    last?.focus?.({ preventScroll: true });
  }
  open = { close };
  window.addEventListener('keydown', onKey, true);
  el.addEventListener('change', (e) => e.target.dataset.ck === 'live' && setLive(e.target.checked));
  el.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-ck]')?.dataset.ck;
    if (act === 'close') close();
    else if (act === 'again') check();
    else if (act === 'preview') openThemePreview({ id });
    else if (act === 'copy') {
      try {
        await navigator.clipboard.writeText(asText(name, all()));
        emit('toast', { level: 'success', text: t('ck.ui.copied') });
      } catch (err) {
        emit('toast', { level: 'error', text: String(err?.message || err) });
      }
    }
  });

  draw();
  el.querySelector('.pr-icon-btn').focus();
  check();
}
