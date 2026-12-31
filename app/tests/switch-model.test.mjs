// Another model for a conversation: its thinking level, and the default for new ones.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { current, rederiveDraft, resetDraftFromConfig, setEffort, setModel, setPolicy } = await import('../ui/js/session.js');
const { newView, state } = await import('../ui/js/state.js');
const { transport } = await import('../ui/js/transport.js');

let sent;
beforeEach(() => {
  sent = [];
  transport.call = async (name, args) => void sent.push([name, args?.op?.type ?? args]);
  localStorage.removeItem('prism.effortByModel');
  state.views.clear();
  state.models.clear();
  state.activeId = null;
  state.config = { providers: { p: { enabled_models: ['ear', 'm'] }, q: { models: ['n'] } } };
  state.models.set('p', { models: [{ id: 'ear', kind: 'transcription' }, { id: 'm' }] });
});

test('a new conversation starts with the first model that can talk', () => {
  resetDraftFromConfig();
  assert.deepEqual([current().provider, current().model, current().effort, current().mode, current().approval_policy], ['p', 'm', 'medium', 'build', 'always_ask']);
});

test('or with the default, as long as its provider is there', () => {
  state.config.default = { provider: 'q', model: 'n' };
  resetDraftFromConfig();
  assert.equal(current().model, 'n');
  state.config.default = { provider: 'gone', model: 'n' };
  resetDraftFromConfig();
  assert.equal(current().model, 'm');
  state.config = { providers: {} };
  resetDraftFromConfig();
  assert.deepEqual([current().provider, current().model], [null, null]);
});

test('the draft changes only when it has to', () => {
  resetDraftFromConfig();
  assert.equal(rederiveDraft(), false);
  delete state.config.providers.p;
  assert.equal(rederiveDraft(), true);
  assert.deepEqual([current().provider, current().model], ['q', 'n']);
  state.draft = { ...state.draft, provider: 'q', model: 'n' };
  assert.equal(rederiveDraft(), false);
});

test('an open conversation is told, and the pick becomes the default', async () => {
  state.activeId = 't';
  state.views.set('t', Object.assign(newView('t'), { session: { provider: 'p', model: 'm', effort: 'medium' } }));
  await setModel('q', 'n', { context_window: 1000 });
  assert.deepEqual([current().model, current().context_window], ['n', 1000]);
  assert.ok(sent.some(([, op]) => op === 'set_model'));
  assert.deepEqual(state.config.default, { provider: 'q', model: 'n' });
  sent = [];
  await setModel('q', 'n', null);
  assert.ok(!sent.some(([name]) => name === 'set_default_model'));
  await setPolicy('auto');
  assert.equal(current().approval_policy, 'auto');
});

test('without a conversation nothing is sent to one', async () => {
  resetDraftFromConfig();
  await setEffort('high');
  assert.equal(current().effort, 'high');
  assert.ok(!sent.some(([name]) => name === 'submit'));
});
