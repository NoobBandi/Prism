// Settings › Appearance, under the theme cards: the themes the person installed
// ($PRISM_HOME/themes), bringing one in, and the ones that can't be used.

import { state, emit } from './state.js';
import { transport } from './transport.js';
import { html } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog, promptDialog } from './dialogs.js';
import { openMenuAt } from './contextmenu.js';
import { loadUserThemes } from './theme.js';
import { textOf as userName } from './theme-colors.js';
import { rippleInvalidate } from './ripple.js';
import { openThemeCheck } from './theme-check.js';
import { openThemePreview } from './theme-preview.js';

let data = null; // list_themes result
let error = '';
let rerender = () => {};

const message = (e) => String(e?.message || e);
const tilde = (p) => String(p || '').replace(/^\/(Users|home)\/[^/]+/, '~');
const toast = (level, text) => emit('toast', { level, text });

/** The reasons people are most likely to meet, in their language; others as the engine says them. */
function reasonText(m) {
  const known = [
    [/there is no theme\.json/, 'noJson'],
    [/a theme with the id `(.+)` is already installed/, 'taken'],
    [/comes with Prism/, 'builtIn'],
    [/isn't valid JSON/, 'badJson'],
    [/links aren't allowed|is a link/, 'link'],
    [/may only have/, 'fileType'],
    [/too large|larger than|too many/, 'tooLarge'],
  ];
  for (const [re, key] of known) {
    const hit = m.match(re);
    if (hit) return t(`th.err.${key}`, { id: hit[1], detail: m });
  }
  return t('th.err.other', { detail: m });
}

export function initThemesPage(onChange) {
  rerender = onChange;
}

export async function loadThemes() {
  try {
    data = await loadUserThemes();
    error = '';
    rippleInvalidate();
  } catch (e) {
    error = message(e);
  }
  rerender();
}

function rowHtml(id, title, sub, notes, homepage) {
  return html`<div class="pr-host-row is-found" data-mytheme="${id}">
    <div class="pr-host-copy">
      <div class="pr-host-name">${title}</div>
      ${sub ? html`<span class="pr-skill-desc">${sub}</span>` : ''}
      ${homepage ? html`<a class="pr-about-link pr-mytheme-note" href="${homepage}">${homepage}</a>` : ''}
      ${notes.map((n) => html`<span class="pr-set-desc pr-mytheme-note">${n}</span>`)}
    </div>
    <div class="pr-host-ctrl"><button type="button" class="pv-btn is-sm" data-thact="check">${icon('shield-alert', 12)}<span>${t('ck.ui.check')}</span></button><button type="button" class="pv-btn is-sm" data-thact="remove">${icon('trash', 12)}<span>${t('th.remove')}</span></button></div>
  </div>`;
}

export function themesPageHtml() {
  const themes = data?.themes || [];
  const broken = data?.broken || [];
  return html`<div class="pr-mythemes" data-testid="my-themes">
    <div class="pr-mythemes-head">
      <p class="pr-set-desc">${t('th.intro')}</p>
      <button type="button" class="pv-btn is-sm" data-thact="import" aria-haspopup="menu" aria-expanded="false">${icon('plus', 12)}<span>${t('th.import')}</span></button>
      <button type="button" class="pv-btn is-sm" data-thact="folder">${icon('folder', 12)}<span>${t('th.openFolder')}</span></button>
      <button type="button" class="pv-btn is-sm" data-thact="preview">${icon('eye', 12)}<span>${t('ck.ui.preview')}</span></button>
    </div>
    ${error ? html`<div class="pr-skill-err">${error}</div>` : ''}
    ${themes.length
      ? html`<div class="pr-host-box">${themes.map((x) =>
          rowHtml(x.id, userName(x.name), [x.author, x.version].filter(Boolean).join(' · '), x.notices.map((n) => t(`th.note.${n}`)), x.homepage),
        )}</div>`
      : ''}
    ${broken.length
      ? html`<div class="pr-skill-group is-problems">
          <div class="pr-skill-grouphead">${icon('shield-alert', 13)}<span>${t('th.broken', { n: broken.length })}</span></div>
          <div class="pr-host-box">${broken.map((x) => rowHtml(x.folder, x.folder, '', [reasonText(x.reason)]))}</div>
        </div>`
      : ''}
  </div>`;
}

async function importFrom(path) {
  try {
    const got = await transport.call('import_theme', { path });
    toast('success', t('th.imported', { name: userName(got.name) }));
    for (const n of got.notices) toast('info', t(`th.note.${n}`));
    await loadThemes();
    await openThemeCheck({ folder: got.id, name: userName(got.name), quiet: true });
  } catch (e) {
    toast('error', reasonText(message(e)));
    await loadThemes();
    // Everything that is wrong with it, not only the first. (Not when it is only installed already.)
    if (!/already installed/.test(message(e))) await openThemeCheck({ path, name: path.split(/[\\/]/).filter(Boolean).pop() });
  }
}

async function pick(kind) {
  const native = kind === 'folder' ? transport.pickFolder : transport.pickFile && (() => transport.pickFile(['zip', 'json'], 'Theme'));
  // Without the app's dialogs (a browser), the path is typed.
  const path = native ? await native() : await promptDialog({ title: t(kind === 'folder' ? 'th.fromFolder' : 'th.fromFile'), body: t('th.pathBody'), placeholder: '~/Downloads/my-theme', confirm: t('th.add') });
  if (path) await importFrom(path);
}

async function openFolder() {
  try {
    const { path } = await transport.call('theme_folder', {});
    if (window.__TAURI__?.opener?.revealItemInDir) await window.__TAURI__.opener.revealItemInDir(path);
    else toast('info', tilde(path));
  } catch (e) {
    toast('error', message(e));
  }
}

async function remove(id) {
  const theme = data?.themes.find((x) => x.id === id);
  const name = theme ? userName(theme.name) : id;
  const inUse = state.prefs.theme === `user-${id}`;
  const ok = await confirmDialog({ title: t('th.removeTitle', { name }), body: t(inUse ? 'th.removeInUse' : 'th.removeBody'), confirm: t('th.remove'), danger: true });
  if (!ok) return;
  try {
    await transport.call('remove_theme', { id });
  } catch (e) {
    toast('error', message(e));
  }
  await loadThemes();
}

export async function onThemesClick(e) {
  const b = e.target.closest('[data-thact]');
  if (!b) return false;
  const act = b.dataset.thact;
  if (act === 'remove') await remove(b.closest('[data-mytheme]').dataset.mytheme);
  else if (act === 'check') {
    const folder = b.closest('[data-mytheme]').dataset.mytheme;
    const theme = data?.themes.find((x) => x.id === folder);
    openThemeCheck({ folder, name: theme ? userName(theme.name) : folder });
  }
  else if (act === 'folder') await openFolder();
  // Every page in the theme in use.
  else if (act === 'preview') openThemePreview();
  else if (act === 'import') {
    openMenuAt(
      b,
      [
        { id: 'folder', label: t('th.fromFolder'), icon: 'folder', run: () => pick('folder') },
        { id: 'file', label: t('th.fromFile'), icon: 'file', run: () => pick('file') },
      ],
      { focus: e.detail === 0 },
    );
  }
  return true;
}
