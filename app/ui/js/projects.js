// Projects: a named working folder (+ optional instructions added to every
// conversation in it). Persisted by the bridge in $PRISM_HOME/projects.json.
// Also the shared folder menu used by the composer's folder chip.

import { state, emit } from './state.js';
import { transport } from './transport.js';
import { html, basename } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { confirmDialog } from './dialogs.js';

const norm = (p) => String(p || '').replace(/[\\/]+$/, '') || String(p || '');

export async function loadProjects() {
  try {
    // Pinned ones first (a stable sort: otherwise in the order they were added).
    state.projects = ((await transport.call('list_projects')) || []).sort((x, y) => !!y.pinned - !!x.pinned);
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

/** Where a new conversation would start: the project whose page is open, else
 *  the folder picked on the new-chat screen. */
export function draftFolder() {
  const p = projectPage();
  return p ? { cwd: p.cwd, none: false, project: p } : { cwd: state.cwd, none: !!state.noFolder, project: null };
}

/** The project whose page is open (the message box is on it), or null. */
export function projectPage() {
  return (state.view === 'projects' && (state.projects || []).find((p) => p.id === state.projectPage)) || null;
}

/** Whether the message box is on screen. */
export const composerShown = () => state.view === 'chat' || state.view === 'home' || !!projectPage();

/** The project of what is on screen: the open conversation's, or the one a new
 *  chat would start in. null elsewhere, and for a group's conversation. */
export function currentProject() {
  if (state.view !== 'chat' && state.view !== 'home') return null;
  const id = state.activeId;
  if (!id) return state.noFolder ? null : projectFor(state.cwd);
  const th = state.threads.find((x) => x.id === id);
  if (th?.group_id || state.views.get(id)?.group) return null;
  return projectFor(state.views.get(id)?.session?.cwd || th?.cwd);
}

/** True for a conversation's own scratch folder (a conversation without a folder). */
export function isScratch(cwd) {
  const root = state.paths?.scratch;
  if (!cwd || !root) return false;
  const c = norm(cwd).replace(/\\/g, '/');
  const r = norm(root).replace(/\\/g, '/');
  return c.startsWith(`${r}/`) && !c.slice(r.length + 1).includes('/');
}

/** Label for a folder: its project's name, else the folder's own name. */
export function folderLabel(cwd) {
  if (isScratch(cwd)) return t('folder.scratch');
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
    if (!th.cwd || projectFor(th.cwd) || isScratch(th.cwd)) continue;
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
/** The same choices as data, for a theme's menu. */
export function folderChoices() {
  const projects = state.projects || [];
  const recent = recentFolders();
  const cur = state.noFolder ? null : norm(state.cwd);
  const item = (path, name, sub, icon) => ({ id: 'pick', path, name, sub, icon, current: norm(path) === cur });
  const actions = [{ id: 'open', path: '', name: t('folder.open'), icon: 'open' }];
  if (!projectFor(state.cwd) && !state.noFolder) actions.push({ id: 'project', path: '', name: t('folder.newProject'), icon: 'project' });
  return [
    { id: 'none', items: [{ id: 'none', path: '', name: t('folder.none'), sub: t('folder.noneSub'), icon: 'scratch', current: !!state.noFolder }] },
    { id: 'projects', label: t('folder.projects'), items: projects.map((p) => item(p.cwd, p.name, `${shortPath(p.cwd)}/${basename(p.cwd)}`, 'folder')) },
    { id: 'recent', label: t('folder.recent'), items: recent.map((r) => item(r.path, basename(r.path) || r.path, shortPath(r.path), 'history')) },
    { id: 'current', items: !projects.length && !recent.length && state.cwd && !isScratch(state.cwd) ? [item(state.cwd, basename(state.cwd) || state.cwd, shortPath(state.cwd), 'folder')] : [] },
    { id: 'actions', items: actions },
  ].filter((g) => g.items.length);
}

export function folderMenuHtml() {
  const projects = state.projects || [];
  const recent = recentFolders();
  const cur = state.noFolder ? null : norm(state.cwd);
  const item = (path, name, sub, ico) => html`<button type="button" class="pr-fm-item" data-glide-row role="menuitem" data-action="fm-pick" data-path="${path}" data-current="${norm(path) === cur}" title="${path}">
      <span class="pr-fm-ico">${icon(ico, 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${name}</span><span class="pr-fm-path">${sub}</span></span>
      ${norm(path) === cur ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>`;
  return html`<div class="pr-fm" role="menu" data-exit data-glide-host>
    <button type="button" class="pr-fm-item" data-glide-row role="menuitem" data-action="fm-none" data-testid="folder-none" data-current="${state.noFolder}">
      <span class="pr-fm-ico">${icon('message', 14)}</span>
      <span class="pr-fm-text"><span class="pr-fm-name">${t('folder.none')}</span><span class="pr-fm-path">${t('folder.noneSub')}</span></span>
      ${state.noFolder ? html`<span class="pr-fm-check">${icon('check', 13)}</span>` : ''}
    </button>
    <div class="pr-fm-sep"></div>
    ${projects.length ? html`<div class="pr-fm-label">${t('folder.projects')}</div>${projects.map((p) => item(p.cwd, p.name, shortPath(p.cwd) + '/' + basename(p.cwd), 'folder'))}` : ''}
    ${recent.length ? html`<div class="pr-fm-label">${t('folder.recent')}</div>${recent.map((r) => item(r.path, basename(r.path) || r.path, shortPath(r.path), 'history'))}` : ''}
    ${!projects.length && !recent.length && state.cwd && !isScratch(state.cwd) ? item(state.cwd, basename(state.cwd) || state.cwd, shortPath(state.cwd), 'folder') : ''}
    <div class="pr-fm-sep"></div>
    <button type="button" class="pr-fm-item is-action" data-glide-row role="menuitem" data-action="fm-open"><span class="pr-fm-ico">${icon('folder-plus', 14)}</span><span class="pr-fm-name">${t('folder.open')}</span></button>
    ${projectFor(state.cwd) || state.noFolder ? '' : html`<button type="button" class="pr-fm-item is-action" data-glide-row role="menuitem" data-action="fm-project"><span class="pr-fm-ico">${icon('star', 14)}</span><span class="pr-fm-name">${t('folder.newProject')}</span></button>`}
  </div>`;
}
