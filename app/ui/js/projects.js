// Projects: a named working folder (+ optional instructions added to every
// conversation in it). Persisted by the bridge in $PRISM_HOME/projects.json.
// Also the shared folder menu used by the composer's folder chip.

import { state, emit } from './state.js';
import { transport } from './transport.js';
import { html, setHtml, $, basename } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog, promptDialog } from './dialogs.js';

const norm = (p) => String(p || '').replace(/[\\/]+$/, '') || String(p || '');

export async function loadProjects() {
  try {
    state.projects = (await transport.call('list_projects')) || [];
  } catch {
    state.projects = [];
  }
  emit('projects');
}

export function projectFor(cwd) {
  if (!cwd) return null;
  const c = norm(cwd);
  return (state.projects || []).find((p) => norm(p.cwd) === c) || null;
}

/** Label for a folder: its project's name, else the folder's own name. */
export function folderLabel(cwd) {
  return projectFor(cwd)?.name || basename(cwd) || cwd || '—';
}

/** `/Users/me/code/app` -> `~/code`, parent folder only. */
export function shortPath(p) {
  if (!p) return '';
  const parts = p.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  parts.pop();
  let parent = parts.join('/') || '/';
  parent = parent.replace(/^\/(Users|home)\/[^/]+/, '~');
  const segs = parent.split('/');
  return segs.length > 3 ? `${segs[0] || '/'}/…/${segs.slice(-2).join('/')}`.replace('//', '/') : parent;
}

/** Folders used by past conversations that are not projects, most recent first. */
export function recentFolders(limit = 5) {
  const map = new Map();
  for (const th of state.threads || []) {
    if (!th.cwd || projectFor(th.cwd)) continue;
    const at = th.updated_at || th.created_at || '';
    const cur = map.get(norm(th.cwd));
    if (!cur) map.set(norm(th.cwd), { path: th.cwd, at, n: 1 });
    else {
      cur.n++;
      if (at > cur.at) cur.at = at;
    }
  }
  return [...map.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}

export function chatsOf(project) {
  const c = norm(project.cwd);
  return (state.threads || []).filter((th) => norm(th.cwd) === c);
}

async function chooseFolder(current) {
  if (transport.pickFolder) return transport.pickFolder().catch(() => null);
  return promptDialog({ title: t('folder.title'), body: t('folder.browserHint'), value: current || state.cwd, placeholder: t('folder.placeholder'), confirm: t('folder.apply') });
}

/** Create (no `project`) or edit a project. Resolves to the saved project or null. */
export function projectDialog(project = null, { cwd = '' } = {}) {
  const editing = !!project;
  const draft = { id: project?.id || '', name: project?.name || '', cwd: project?.cwd || cwd || '', instructions: project?.instructions || '', created_at: project?.created_at || '' };
  let nameTouched = editing || !!draft.name;
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'pr-modal-layer';
    document.getElementById('stage').appendChild(el);
    setHtml(
      el,
      html`<div class="pr-modal-scrim" data-close></div>
        <form class="pr-modal pr-proj-dialog" role="dialog" aria-modal="true" aria-labelledby="pr-proj-title" novalidate>
          <div class="pr-proj-dialog-head">
            <span class="pr-proj-dialog-ico">${icon('folder', 16)}</span>
            <h2 id="pr-proj-title">${editing ? t('proj.editTitle') : t('proj.createTitle')}</h2>
          </div>
          <label class="pr-field">
            <span class="pr-field-label">${t('proj.folder')}</span>
            <span class="pr-field-row">
              <input class="pr-field-input pr-mono" name="cwd" type="text" value="${draft.cwd}" placeholder="${t('folder.placeholder')}" spellcheck="false" autocomplete="off" />
              <button type="button" class="pr-btn-ghost pr-field-btn" data-choose>${t('proj.choose')}</button>
            </span>
          </label>
          <label class="pr-field">
            <span class="pr-field-label">${t('proj.name')}</span>
            <input class="pr-field-input" name="name" type="text" value="${draft.name}" maxlength="60" spellcheck="false" autocomplete="off" />
          </label>
          <label class="pr-field">
            <span class="pr-field-label">${t('proj.instructions')} <em>${t('proj.optional')}</em></span>
            <textarea class="pr-field-input pr-field-area" name="instructions" rows="4" placeholder="${t('proj.instructionsPh')}">${draft.instructions}</textarea>
            <span class="pr-field-hint">${t('proj.instructionsHint')}</span>
          </label>
          <div class="pr-field-error" hidden></div>
          <div class="pr-proj-dialog-foot">
            <button type="button" class="pr-btn-ghost" data-close>${t('common.cancel')}</button>
            <button type="submit" class="pr-btn-solid">${editing ? t('proj.save') : t('proj.create')}</button>
          </div>
        </form>`,
    );
    const form = $('form', el);
    const f = (n) => form.elements.namedItem(n);
    const errEl = $('.pr-field-error', el);
    const close = (v) => {
      document.removeEventListener('keydown', onKey, true);
      el.dataset.closing = '1';
      setTimeout(() => el.remove(), 150);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    const syncName = () => {
      if (!nameTouched) f('name').value = basename(f('cwd').value.trim()) || '';
    };
    f('name').addEventListener('input', () => (nameTouched = !!f('name').value.trim()));
    f('cwd').addEventListener('input', syncName);
    el.addEventListener('click', async (e) => {
      if (e.target.closest('[data-choose]')) {
        const p = await chooseFolder(f('cwd').value.trim());
        if (p) {
          f('cwd').value = p;
          syncName();
          f('name').focus();
        }
      } else if (e.target.closest('[data-close]')) close(null);
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const next = { ...draft, name: f('name').value.trim(), cwd: f('cwd').value.trim(), instructions: f('instructions').value.trim() };
      if (!next.cwd || !next.name) {
        errEl.hidden = false;
        errEl.textContent = t('proj.required');
        (next.cwd ? f('name') : f('cwd')).focus();
        return;
      }
      try {
        const saved = await transport.call('save_project', { project: next });
        await loadProjects();
        close(saved);
      } catch (err) {
        errEl.hidden = false;
        errEl.textContent = err.message || String(err);
      }
    });
    requestAnimationFrame(() => (draft.cwd ? f('name') : f('cwd')).focus());
  });
}

export async function removeProject(project) {
  const ok = await confirmDialog({
    title: t('proj.remove'),
    body: t('proj.removeConfirm', { name: project.name }),
    confirm: t('proj.remove'),
    danger: true,
  });
  if (!ok) return false;
  try {
    await transport.call('delete_project', { id: project.id });
    await loadProjects();
    return true;
  } catch (e) {
    emit('toast', { level: 'error', text: t('err.generic', { e: e.message }) });
    return false;
  }
}

/** Menu for choosing the folder of a new chat (composer chip). */
export function folderMenuHtml() {
  const projects = state.projects || [];
  const recent = recentFolders();
  const cur = norm(state.cwd);
  const item = (path, name, sub, ico) => html`<button type="button" class="pr-fm-item" data-glide-row role="menuitem" data-action="fm-pick" data-path="${path}" data-current="${norm(path) === cur}" title="${path}">
      <span class="pr-fm-ico">${icon(ico, 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${name}</span><span class="pr-fm-path">${sub}</span></span>
      ${norm(path) === cur ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>`;
  return html`<div class="pr-fm" role="menu" data-exit data-glide-host>
    ${projects.length ? html`<div class="pr-fm-label">${t('folder.projects')}</div>${projects.map((p) => item(p.cwd, p.name, shortPath(p.cwd) + '/' + basename(p.cwd), 'folder'))}` : ''}
    ${recent.length ? html`<div class="pr-fm-label">${t('folder.recent')}</div>${recent.map((r) => item(r.path, basename(r.path) || r.path, shortPath(r.path), 'history'))}` : ''}
    ${!projects.length && !recent.length && state.cwd ? item(state.cwd, basename(state.cwd) || state.cwd, shortPath(state.cwd), 'folder') : ''}
    <div class="pr-fm-sep"></div>
    <button type="button" class="pr-fm-item is-action" data-glide-row role="menuitem" data-action="fm-open"><span class="pr-fm-ico">${icon('folder-plus', 14)}</span><span class="pr-fm-name">${t('folder.open')}</span></button>
    ${projectFor(state.cwd) ? '' : html`<button type="button" class="pr-fm-item is-action" data-glide-row role="menuitem" data-action="fm-project"><span class="pr-fm-ico">${icon('star', 14)}</span><span class="pr-fm-name">${t('folder.newProject')}</span></button>`}
  </div>`;
}
