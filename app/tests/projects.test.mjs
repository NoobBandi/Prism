// Projects: the folder of a conversation, and which project it belongs to.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { chatsOf, composerShown, currentProject, draftFolder, folderLabel, isScratch, loadProjects, projectFor, recentFolders, shortPath } = await import('../ui/js/projects.js');
const { state, newView } = await import('../ui/js/state.js');
const { transport } = await import('../ui/js/transport.js');

const site = { id: 'p', name: 'Site', cwd: '/w/site/' };
beforeEach(() => {
  Object.assign(state, { projects: [site], threads: [], groups: [], activeId: null, view: 'home', projectPage: null, cwd: '', noFolder: false, paths: { scratch: '/home/.prism/scratch' } });
  state.views.clear();
});

test('a folder is a project with or without a slash at its end', () => {
  assert.equal(projectFor('/w/site'), site);
  assert.equal(projectFor('/w/site/sub'), null);
  assert.equal(projectFor(''), null);
});

test('a conversation without a folder has a scratch one', () => {
  assert.equal(isScratch('/home/.prism/scratch/abc'), true);
  assert.equal(isScratch('/home/.prism/scratch/abc/deeper'), false);
  assert.equal(isScratch('/home/.prism/scratch-2/abc'), false);
  state.paths.scratch = 'C:\\prism\\scratch';
  assert.equal(isScratch('C:\\prism\\scratch\\abc'), true);
});

test('names and short paths', () => {
  assert.equal(folderLabel('/w/site'), 'Site');
  assert.equal(folderLabel('/w/other'), 'other');
  assert.equal(folderLabel(''), '—');
  assert.equal(shortPath('/Users/me/code/app'), '~/code');
  assert.equal(shortPath('/Users/me/a/b/c/app'), '~/…/b/c');
  assert.equal(shortPath('/app'), '/');
});

test('folders used lately: no projects, no scratch, newest first', () => {
  state.threads = [
    { cwd: '/a', updated_at: '2026-01-01' }, { cwd: '/b', updated_at: '2026-01-02' }, { cwd: '/a/', updated_at: '2026-01-03' },
    { cwd: '/w/site', updated_at: '2026-01-09' }, { cwd: '/home/.prism/scratch/x', updated_at: '2026-01-09' }, { cwd: null },
  ];
  assert.deepEqual(recentFolders().map((f) => [f.path, f.n]), [['/a', 2], ['/b', 1]]);
  assert.equal(recentFolders(1).length, 1);
  assert.equal(chatsOf(site).length, 1);
});

test('a new conversation starts in the project whose page is open', () => {
  state.cwd = '/elsewhere';
  assert.deepEqual(draftFolder(), { cwd: '/elsewhere', none: false, project: null });
  Object.assign(state, { view: 'projects', projectPage: 'p' });
  assert.equal(draftFolder().project, site);
  assert.equal(composerShown(), true);
  state.projectPage = null;
  assert.equal(composerShown(), false);
});

test('the project on screen, never for a group', () => {
  state.cwd = '/w/site';
  assert.equal(currentProject(), site);
  state.noFolder = true;
  assert.equal(currentProject(), null);
  Object.assign(state, { view: 'chat', activeId: 't', threads: [{ id: 't', cwd: '/w/site' }] });
  assert.equal(currentProject(), site);
  state.threads[0].group_id = 'g';
  assert.equal(currentProject(), null);
  state.threads[0].group_id = null;
  state.views.set('t', Object.assign(newView('t'), { session: { cwd: '/moved' } }));
  assert.equal(currentProject(), null);
});

test('pinned projects come first, the rest as they were', async () => {
  transport.call = async () => [{ id: 1 }, { id: 2, pinned: true }, { id: 3 }];
  await loadProjects();
  assert.deepEqual(state.projects.map((p) => p.id), [2, 1, 3]);
  transport.call = async () => { throw new Error('gone'); };
  await loadProjects();
  assert.deepEqual(state.projects, []);
});
