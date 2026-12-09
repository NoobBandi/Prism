// Settings › Skills: the skills Prism found for the current folder, each with
// an on/off switch; problems with SKILL.md files; a new personal skill.

import { state, emit } from './state.js';
import { transport } from './transport.js';
import { html } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { promptDialog } from './dialogs.js';

let data = null; // list_skills result
let loading = false;
let error = '';
let rerender = () => {};

const tilde = (p) => String(p || '').replace(/^\/(Users|home)\/[^/]+/, '~');
const cwdNow = () => state.views?.get?.(state.activeId)?.session?.cwd || state.cwd || '';

export function initSkillsPage(onChange) {
  rerender = onChange;
}

export async function loadSkills() {
  loading = true;
  error = '';
  rerender();
  try {
    data = await transport.call('list_skills', { cwd: cwdNow() });
  } catch (e) {
    error = String(e?.message || e);
  }
  loading = false;
  rerender();
}

function rowHtml(s) {
  return html`<div class="pr-skill-row" data-name="${s.name}" data-enabled="${s.enabled}">
    <div class="pr-skill-copy">
      <div class="pr-skill-name"><span class="pr-mono">${s.name}</span></div>
      <div class="pr-skill-desc">${s.description}</div>
    </div>
    <button type="button" class="pr-icon-btn pr-skill-edit" data-skact="edit" data-path="${s.path}" title="${t('sk.edit')}" aria-label="${t('sk.edit')}">${icon('file-edit', 14)}</button>
    <button type="button" class="ag-v2-switch pr-switch" data-skact="toggle" data-name="${s.name}" data-on="${!!s.enabled}" aria-pressed="${!!s.enabled}" aria-label="${s.name}"></button>
  </div>`;
}

function groupHtml(title, sub, list) {
  if (!list.length) return '';
  return html`<section class="pr-set-card pr-skill-card">
    <div class="pr-set-card-title"><span>${title}</span>${sub ? html`<span class="pr-set-card-sub pr-mono">${sub}</span>` : ''}</div>
    ${list.map(rowHtml)}
  </section>`;
}

export function skillsPageHtml() {
  const skills = data?.skills || [];
  const project = skills.filter((s) => s.scope === 'project');
  const user = skills.filter((s) => s.scope === 'user');
  const problems = data?.problems || [];
  const cwd = cwdNow();
  return html`
    <div class="pr-skill-head">
      <p class="pr-set-desc pr-skill-intro">${t('sk.intro')}</p>
      <div class="pr-skill-tools">
        <button type="button" class="pr-btn" data-skact="reveal" ${data?.user_dir ? '' : 'disabled'}>${icon('folder', 13)}<span>${t('sk.openFolder')}</span></button>
        <button type="button" class="pr-btn is-primary" data-skact="new">${icon('plus', 13)}<span>${t('sk.new')}</span></button>
      </div>
    </div>
    ${error ? html`<div class="pr-skill-err">${error}</div>` : ''}
    ${loading && !data ? html`<div class="pr-skill-empty"><span class="pr-spin is-sm"></span>${t('wb.loading')}</div>` : ''}
    ${data && !skills.length
      ? html`<section class="pr-set-card pr-skill-none">
          <div class="pr-skill-none-title">${t('sk.none')}</div>
          <p class="pr-set-desc">${t('sk.noneDesc')}</p>
        </section>`
      : ''}
    ${groupHtml(t('sk.project'), cwd ? tilde(cwd) : '', project)}
    ${groupHtml(t('sk.user'), '', user)}
    ${problems.length
      ? html`<section class="pr-set-card pr-skill-card is-problems">
          <div class="pr-set-card-title">${icon('shield-alert', 14)}<span>${t('sk.problems', { n: problems.length })}</span></div>
          ${problems.map((p) => html`<div class="pr-skill-problem">
            <button type="button" class="pr-skill-ppath pr-mono" data-skact="edit" data-path="${p.path}">${tilde(p.path)}</button>
            <span>${p.message}</span>
          </div>`)}
        </section>`
      : ''}
    ${data?.roots?.length
      ? html`<details class="pr-skill-roots"><summary>${t('sk.where')}</summary>
          <ul>${data.roots.map(([scope, p]) => html`<li><span class="pr-mono">${tilde(p)}</span><span class="pr-dim">${scope === 'project' ? t('sk.project') : t('sk.user')}</span></li>`)}</ul>
          <p class="pr-set-desc">${t('sk.whereDesc')}</p>
        </details>`
      : ''}`;
}

export async function onSkillsClick(e) {
  const b = e.target.closest('[data-skact]');
  if (!b) return false;
  const act = b.dataset.skact;
  if (act === 'toggle') {
    const name = b.dataset.name;
    const on = b.dataset.on !== 'true';
    const s = data?.skills?.find((x) => x.name === name);
    if (s) s.enabled = on;
    rerender();
    try {
      await transport.call('set_skill_enabled', { name, enabled: on });
    } catch (err) {
      if (s) s.enabled = !on;
      rerender();
      emit('toast', { level: 'error', text: String(err?.message || err) });
    }
  } else if (act === 'edit') {
    emit('open-file', { path: b.dataset.path, cwd: '' });
  } else if (act === 'reveal') {
    const dir = data?.user_dir;
    try {
      if (window.__TAURI__?.opener?.revealItemInDir) await window.__TAURI__.opener.revealItemInDir(dir);
      else emit('toast', { level: 'info', text: tilde(dir) });
    } catch (err) {
      emit('toast', { level: 'error', text: String(err?.message || err) });
    }
  } else if (act === 'new') {
    const name = await promptDialog({ title: t('sk.newTitle'), body: t('sk.newBody'), placeholder: 'release-notes', confirm: t('sk.create') });
    if (!name) return true;
    try {
      const res = await transport.call('create_skill', { name: name.trim(), description: '' });
      await loadSkills();
      emit('open-file', { path: res.path, cwd: '' });
      emit('toast', { level: 'success', text: t('sk.created') });
    } catch (err) {
      emit('toast', { level: 'error', text: String(err?.message || err) });
    }
  }
  return true;
}
