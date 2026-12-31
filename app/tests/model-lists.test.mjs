// The lists of models: fetched once, and again when something changed them.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { dropModels, enableSuggested, keyChanged, loadModels, refreshChangedModels } = await import('../ui/js/providers/core.js');
const { state } = await import('../ui/js/state.js');
const { transport } = await import('../ui/js/transport.js');

let calls;
const answer = (byCommand) => {
  transport.call = async (name, args) => {
    calls.push([name, args]);
    const r = byCommand[name];
    if (r instanceof Error) throw r;
    return r;
  };
};
beforeEach(() => {
  calls = [];
  state.models.clear();
  state.config = { providers: { p: { base_url: 'http://a' } }, has_key: {} };
});
const asked = (name) => calls.filter(([n]) => n === name).length;

test('fetched once, again when asked to', async () => {
  answer({ list_models: [{ id: 'm' }] });
  await Promise.all([loadModels('p'), loadModels('p')]);
  assert.equal(asked('list_models'), 1);
  await loadModels('p');
  assert.equal(asked('list_models'), 1);
  await loadModels('p', true);
  assert.deepEqual(calls.at(-1)[1], { provider_id: 'p', refresh: true });
});

test('a failure is kept in words', async () => {
  answer({ list_models: new Error('{"code":"auth_failed"}') });
  const entry = await loadModels('p');
  const e = entry.models ? entry : state.models.get('p');
  assert.equal(e.errorInfo.code, 'auth_failed');
  assert.ok(e.error);
  assert.equal(e.loading, false);
});

test('a new address asks again, a new name does not', async () => {
  answer({ list_models: [{ id: 'm' }] });
  await loadModels('p');
  state.config.providers.p.name = 'Other';
  refreshChangedModels();
  assert.equal(asked('list_models'), 1);
  state.config.providers.p.base_url = 'http://b';
  refreshChangedModels();
  assert.equal(asked('list_models'), 2);
  await state.models.get('p').promise;
  keyChanged('p');
  refreshChangedModels();
  assert.equal(asked('list_models'), 3);
  await state.models.get('p').promise;
  delete state.config.providers.p;
  refreshChangedModels();
  assert.equal(state.models.has('p'), false);
});

test('one list forgotten, or all of them', () => {
  state.models.set('p', {}).set('q', {});
  dropModels('p');
  assert.deepEqual([...state.models.keys()], ['q']);
  dropModels(null);
  assert.equal(state.models.size, 0);
});

test('a new provider starts with a few models: the preferred, else the suggested', async () => {
  const sync = { added: [{ id: 'a' }, { id: 'b' }], suggested: ['b'] };
  const enabled = () => calls.find(([n]) => n === 'upsert_provider')?.[1].provider.enabled_models;
  answer({ sync_models: sync });
  await enableSuggested('p', { preferred: ['a', 'zz'] });
  assert.deepEqual(enabled(), ['a']);
  calls = [];
  await enableSuggested('p');
  assert.deepEqual(enabled(), ['b']);
  calls = [];
  answer({ sync_models: { added: [{ id: 'ear', kind: 'transcription' }, { id: 'c', supports_tools: false }, { id: 'd' }] } });
  await enableSuggested('p');
  assert.deepEqual(enabled(), ['d']);
});
