// Settings › Skills: the skills Prism found for the current folder as rows of
// one card, the ones Claude and Codex have, and problems with SKILL.md files.
// A new one is written in a form (a whole SKILL.md can be pasted into it) or
// brought in from a folder, a .zip or a SKILL.md.

import { state, emit } from './state.js';
import { transport } from './transport.js';
import { html } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog, promptDialog } from './dialogs.js';
import { openMenuAt } from './contextmenu.js';
import { formModal, formHead, field, saveOnEnter, focusOnOpen } from './form-modal.js';

let data = null; // list_skills result
let found = []; // skills of other apps: [{ app, name, description, path }]
let loading = false;
let error = '';
const adding = new Set(); // paths being added
let rerender = () => {};

const tilde = (p) => String(p || '').replace(/^\/(Users|home)\/[^/]+/, '~');
const cwdNow = () => state.views?.get?.(state.activeId)?.session?.cwd || state.cwd || '';
const message = (e) => String(e?.message || e);

/** Why a SKILL.md can't be used, in the person's language. */
const problemText = (m) => {
  const key = [[/^description is missing/, 'noDesc'], [/frontmatter/, 'noFront'], [/^description is longer/, 'longDesc'], [/^name/, 'badName']].find(([re]) => re.test(m))?.[1];
  return key ? t(`sk.problem.${key}`) : m;
};

export function initSkillsPage(onChange) {
  rerender = onChange;
}

export async function loadSkills() {
  loading = true;
  error = '';
  rerender();
  const [mine, others] = await Promise.allSettled([transport.call('list_skills', { cwd: cwdNow() }), transport.call('found_skills', {})]);
  if (mine.status === 'fulfilled') data = mine.value;
  else error = message(mine.reason);
  found = others.status === 'fulfilled' ? others.value?.skills || [] : [];
  loading = false;
  rerender();
}

function rowHtml(s) {
  return html`<div class="pr-host-row pr-skill-row" data-name="${s.name}" data-path="${s.path}" data-enabled="${s.enabled}">
    <span class="pr-host-tile" aria-hidden="true">${icon('sparkle', 18)}</span>
    <div class="pr-host-copy">
      <div class="pr-host-name">${s.name}</div>
      <div class="pr-skill-desc" title="${s.description}">${s.description}</div>
    </div>
    <div class="pr-host-ctrl">
      <button type="button" class="pr-host-menu" data-skact="more" aria-haspopup="menu" aria-expanded="false" aria-label="${t('hosts.more', { name: s.name })}">${icon('more', 16)}</button>
      <button type="button" class="ag-v2-switch pr-switch" data-skact="toggle" data-name="${s.name}" data-on="${!!s.enabled}" aria-pressed="${!!s.enabled}" aria-label="${s.name}"></button>
    </div>
  </div>`;
}

function groupHtml(title, sub, list) {
  if (!list.length) return '';
  return html`<div class="pr-skill-group">
    <div class="pr-skill-grouphead"><span>${title}</span>${sub ? html`<span class="pr-mono">${sub}</span>` : ''}</div>
    <div class="pr-host-box">${list.map(rowHtml)}</div>
  </div>`;
}

function foundHtml() {
  const have = new Set((data?.skills || []).map((s) => s.name));
  const list = found.filter((f) => !have.has(f.name));
  if (!list.length) return '';
  return html`<section class="pr-host-sec" data-testid="skills-found">
    <div class="pr-host-sechead"><div><h3 class="pr-host-h">${t('sk.found')}</h3><p class="pr-set-desc">${t('sk.foundDesc')}</p></div></div>
    <div class="pr-host-box">${list.map((f) => html`<div class="pr-host-row is-found" data-found="${f.path}">
      <span class="pr-host-tile" aria-hidden="true">${icon('sparkle', 18)}</span>
      <div class="pr-host-copy">
        <div class="pr-host-name">${f.name}<span class="pr-mcp-from">${f.app}</span></div>
        <div class="pr-skill-desc" title="${f.description}">${f.description}</div>
      </div>
      <div class="pr-host-ctrl"><button type="button" class="pv-btn pr-host-go" data-skact="add-found" ${adding.has(f.path) ? 'disabled' : ''}>${t('hosts.addOne')}</button></div>
    </div>`)}</div>
  </section>`;
}

export function skillsPageHtml() {
  const skills = data?.skills || [];
  const problems = data?.problems || [];
  const cwd = cwdNow();
  return html`
    <section class="pr-host-sec">
      <div class="pr-host-sechead">
        <div><h3 class="pr-host-h is-page">${t('settings.skills')}</h3><p class="pr-set-desc">${t('sk.intro')}</p></div>
        <button type="button" class="pv-btn is-ink" data-skact="add" aria-haspopup="menu" aria-expanded="false">${icon('plus', 13)}<span>${t('sk.new')}</span>${icon('chevron-down', 11)}</button>
      </div>
      ${error ? html`<div class="pr-skill-err">${error}</div>` : ''}
      ${loading && !data ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>` : ''}
      ${data && !skills.length
        ? html`<div class="pr-host-box is-empty" data-testid="skills-none">
            <span class="pr-host-tile" aria-hidden="true">${icon('sparkle', 28)}</span>
            <div class="pr-host-name">${t('sk.none')}</div>
            <p class="pr-set-desc">${t('sk.noneDesc')}</p>
          </div>`
        : ''}
      ${groupHtml(t('sk.project'), cwd ? tilde(cwd) : '', skills.filter((s) => s.scope === 'project'))}
      ${groupHtml(t('sk.user'), '', skills.filter((s) => s.scope === 'user'))}
      ${problems.length
        ? html`<div class="pr-skill-group is-problems">
            <div class="pr-skill-grouphead">${icon('shield-alert', 13)}<span>${t('sk.problems', { n: problems.length })}</span></div>
            <div class="pr-host-box">${problems.map((p) => html`<div class="pr-host-row is-found pr-skill-problem">
              <div class="pr-host-copy"><span class="pr-skill-ppath pr-mono">${tilde(p.path)}</span><span class="pr-skill-desc">${problemText(p.message)}</span></div>
              <div class="pr-host-ctrl"><button type="button" class="pv-btn pr-host-go" data-skact="edit" data-path="${p.path}">${t('sk.fix')}</button></div>
            </div>`)}</div>
          </div>`
        : ''}
    </section>
    ${data ? foundHtml() : ''}
    ${data?.roots?.length
      ? html`<div class="pr-skill-roots"><details><summary>${t('sk.where')}</summary>
          <ul>${data.roots.map(([scope, p]) => html`<li><span class="pr-mono">${tilde(p)}</span><span class="pr-dim">${scope === 'project' ? t('sk.project') : t('sk.user')}</span></li>`)}</ul>
          <p class="pr-set-desc">${t('sk.whereDesc')}</p>
          <button type="button" class="pv-btn is-sm" data-skact="reveal" ${data.user_dir ? '' : 'disabled'}>${t('sk.openFolder')}</button>
        </details></div>`
      : ''}`;
}

async function reveal(path) {
  try {
    if (window.__TAURI__?.opener?.revealItemInDir) await window.__TAURI__.opener.revealItemInDir(path);
    else emit('toast', { level: 'info', text: tilde(path) });
  } catch (err) {
    emit('toast', { level: 'error', text: message(err) });
  }
}

/** Copies the skills at `path` into the personal folder. */
async function importFrom(path) {
  try {
    const { names } = await transport.call('import_skill', { path });
    emit('skills-changed');
    emit('toast', { level: 'success', text: t(names.length > 1 ? 'sk.importedMany' : 'sk.ready', { name: names[0], n: names.length }) });
  } catch (err) {
    const msg = message(err);
    const taken = msg.match(/a skill folder named (\S+) already exists/)?.[1];
    emit('toast', { level: 'error', text: taken ? t('sk.err.taken', { name: taken }) : /no SKILL\.md/.test(msg) ? t('sk.err.noFile') : problemText(msg) });
  }
  await loadSkills();
}

async function pick(kind) {
  const native = kind === 'folder' ? transport.pickFolder : transport.pickFile && (() => transport.pickFile(['zip', 'skill', 'md'], 'Skill'));
  // Without the app's dialogs (a browser), the path is typed.
  const path = native ? await native() : await promptDialog({ title: t(kind === 'folder' ? 'sk.fromFolder' : 'sk.fromFile'), body: t('sk.pathBody'), placeholder: '~/skills/release-notes', confirm: t('hosts.addOne') });
  if (path) await importFrom(path);
}

function addMenu(btn, focus) {
  openMenuAt(
    btn,
    [
      { id: 'write', label: t('sk.write'), desc: t('sk.writeDesc'), icon: 'pencil', run: () => openForm() },
      { id: 'folder', label: t('sk.fromFolder'), desc: t('sk.fromFolderDesc'), icon: 'folder', run: () => pick('folder') },
      { id: 'file', label: t('sk.fromFile'), desc: t('sk.fromFileDesc'), icon: 'file', run: () => pick('file') },
    ],
    { focus },
  );
}

function moreMenu(btn, s, focus) {
  openMenuAt(
    btn,
    [
      { id: 'edit', label: t('sk.edit'), icon: 'file-edit', run: () => emit('open-file', { path: s.path, cwd: '' }) },
      { id: 'reveal', label: t('sk.reveal'), icon: 'folder', run: () => reveal(s.path) },
      'sep',
      { id: 'delete', label: t('sk.delete'), icon: 'trash', danger: true, run: () => remove(s) },
    ],
    { focus },
  );
}

async function remove(s) {
  const ok = await confirmDialog({ title: t('mcp.deleteTitle', { name: s.name }), body: t('sk.deleteBody', { path: tilde(s.path).replace(/[\\/]SKILL\.md$/, '') }), confirm: t('sk.delete'), danger: true });
  if (!ok) return;
  try {
    await transport.call('delete_skill', { path: s.path, cwd: cwdNow() });
    emit('skills-changed');
  } catch (err) {
    emit('toast', { level: 'error', text: message(err) });
  }
  await loadSkills();
}

export async function onSkillsClick(e) {
  const b = e.target.closest('[data-skact]');
  if (!b) return false;
  const act = b.dataset.skact;
  const s = data?.skills?.find((x) => x.name === b.closest('.pr-skill-row')?.dataset.name);
  if (act === 'toggle' && s) {
    const on = b.dataset.on !== 'true';
    s.enabled = on;
    rerender();
    try {
      await transport.call('set_skill_enabled', { name: s.name, enabled: on });
      emit('skills-changed');
    } catch (err) {
      s.enabled = !on;
      rerender();
      emit('toast', { level: 'error', text: message(err) });
    }
  } else if (act === 'more' && s) moreMenu(b, s, e.detail === 0);
  else if (act === 'add') addMenu(b, e.detail === 0);
  else if (act === 'edit') emit('open-file', { path: b.dataset.path, cwd: '' });
  else if (act === 'reveal') await reveal(data?.user_dir);
  else if (act === 'add-found') {
    const path = b.closest('[data-found]')?.dataset.found;
    if (!path || adding.has(path)) return true;
    adding.add(path);
    rerender();
    await importFrom(path);
    adding.delete(path);
    rerender();
  }
  return true;
}

// ── Writing one ─────────────────────────────────────────────────────────────

/** `Weekly Report` → weekly-report, as `$weekly-report` calls it. */
export const skillName = (s) =>
  String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/^[-.]+|-+$/g, '')
    .slice(0, 64);

/** A whole SKILL.md: { name, description, body }, or null when it isn't one. */
export function readSkillMd(text) {
  const m = String(text || '').trim().match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const get = (key) => {
    const i = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (i < 0) return '';
    let v = lines[i].slice(key.length + 1).trim();
    if (!v || /^[>|][+-]?$/.test(v)) {
      const more = [];
      for (const l of lines.slice(i + 1)) {
        if (l.trim() && !/^\s/.test(l)) break;
        more.push(l.trim());
      }
      v = more.join(' ');
    } else if (/^".*"$/.test(v)) v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    else if (/^'.*'$/.test(v)) v = v.slice(1, -1).replaceAll("''", "'");
    return v.replace(/\s+/g, ' ').trim();
  };
  const name = get('name');
  const description = get('description');
  return name || description ? { name, description, body: (m[2] || '').trim() } : null;
}

function openForm() {
  const { layer } = formModal(
    html`
      ${formHead(t('sk.writeTitle'))}
      <div class="pv-form-body">
        ${field(t('sk.f.name'), html`<input class="pv-input" name="name" placeholder="${t('sk.f.namePh')}" maxlength="80" autocomplete="off" autocapitalize="off" spellcheck="false" />`, html`<span data-slug></span>`)}
        ${field(t('sk.f.desc'), html`<textarea class="pv-input pv-textarea" name="description" rows="2" maxlength="1024" placeholder="${t('sk.f.descPh')}"></textarea>`, t('sk.f.descHint'))}
        ${field(t('sk.f.body'), html`<textarea class="pv-input pv-textarea pr-skill-body" name="instructions" rows="10" placeholder="${t('sk.f.bodyPh')}"></textarea>`)}
        <div class="pr-mcp-formerr" role="alert" hidden></div>
      </div>
      <div class="pv-form-foot"><span class="pv-foot-note">${t('sk.f.note')}</span><button type="button" class="pv-btn" data-close>${t('common.cancel')}</button><button type="submit" class="pv-btn is-ink" data-act="save">${t('sk.create')}</button></div>`,
    {
      testid: 'skill-form',
      wide: true,
      onSubmit: async (form) => {
        const v = (n) => form.elements[n].value.trim();
        const name = skillName(v('name'));
        const miss = !name ? 'name' : !v('description') ? 'description' : !v('instructions') ? 'instructions' : '';
        if (miss) {
          form.elements[miss].focus();
          return t(`sk.err.${miss}`);
        }
        try {
          await transport.call('create_skill', { name, description: v('description'), instructions: v('instructions') });
        } catch (e) {
          return /already exists/.test(message(e)) ? t('sk.err.taken', { name }) : message(e);
        }
        emit('skills-changed');
        emit('toast', { level: 'success', text: t('sk.ready', { name }) });
        loadSkills();
        return '';
      },
    },
  );
  const form = layer.querySelector('form');
  const slug = () => {
    const name = skillName(form.elements.name.value);
    layer.querySelector('[data-slug]').textContent = t('sk.f.nameHint', { name: name || t('sk.f.namePh') });
  };
  form.addEventListener('input', () => {
    layer.querySelector('.pr-mcp-formerr').hidden = true;
    slug();
  });
  // A SKILL.md pasted into any field fills all three.
  form.addEventListener('paste', (e) => {
    const md = readSkillMd(e.clipboardData?.getData('text'));
    if (!md) return;
    e.preventDefault();
    form.elements.name.value = md.name || form.elements.name.value;
    form.elements.description.value = md.description;
    form.elements.instructions.value = md.body;
    form.dispatchEvent(new Event('input'));
  });
  saveOnEnter(form, layer.querySelector('[data-act="save"]'));
  slug();
  focusOnOpen(layer, () => form.elements.name.focus());
}
