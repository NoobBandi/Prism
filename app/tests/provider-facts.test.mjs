// What is known about the providers: their models, addresses and state.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const core = await import('../ui/js/providers/core.js');
const { state } = await import('../ui/js/state.js');

const { chatIds, defaultRef, enabledOf, hasUsableModel, hostOf, hostPort, matchPreset, providerLabel, statusOf, verifyResults } = core;
beforeEach(() => {
  state.config = { providers: { a: { name: 'Mine', base_url: 'http://10.0.0.5:8000/v1', server: 'vllm', enabled_models: ['m', 'whisper'] }, b: { base_url: 'https://api.x.dev/v1' } }, has_key: {} };
  state.models.clear();
  verifyResults.clear();
});

test('the default model, also as older versions wrote it', () => {
  assert.deepEqual(defaultRef({ default: { provider: 'a', model: 'm' } }), { provider: 'a', model: 'm' });
  assert.deepEqual(defaultRef({ default_provider: 'a' }), { provider: 'a', model: '' });
  assert.equal(defaultRef({}), null);
  assert.equal(defaultRef(null), null);
});

test('is there a model to talk to', () => {
  assert.equal(hasUsableModel(), true);
  state.config.providers.a.enabled_models = [];
  assert.equal(hasUsableModel(), false);
  state.config.default = { provider: 'gone', model: 'm' };
  assert.equal(hasUsableModel(), false);
  state.config.default = { provider: 'b', model: 'm' };
  assert.equal(hasUsableModel(), true);
});

test('models that hear or draw are not offered for a conversation', () => {
  state.models.set('a', { models: [{ id: 'whisper', kind: 'transcription' }, { id: 'm' }] });
  assert.deepEqual(chatIds('a'), ['m']);
  assert.deepEqual(enabledOf({ models: ['old'] }), ['old']);
  assert.deepEqual(enabledOf(null), []);
});

test('hosts and ports', () => {
  assert.equal(hostOf(state.config.providers.a), '10.0.0.5:8000');
  assert.equal(hostOf({ base_url: 'not a url' }), 'not a url');
  assert.deepEqual(hostPort({ base_url: 'http://box/v1' }, { default_port: 11434 }), { host: 'box', port: '11434' });
  assert.deepEqual(hostPort({ base_url: 'https://box/v1' }, { default_port: 11434 }), { host: 'box', port: '' });
  assert.deepEqual(hostPort({}, null), { host: '', port: '' });
});

test('a provider is found by any of its names, all words counting', () => {
  const p = { id: 'zai', name: 'Z.ai', aliases: ['智譜', 'GLM'] };
  assert.equal(matchPreset(p, 'glm'), true);
  assert.equal(matchPreset(p, 'z.ai 智譜'), true);
  assert.equal(matchPreset(p, 'glm openai'), false);
  assert.equal(matchPreset(p, ''), true);
  assert.deepEqual([providerLabel('a'), providerLabel('b')], ['Mine', 'b']);
});

test('the dot: busy, fine, to be mended, away, not known', () => {
  const tone = (id) => statusOf(id).tone;
  assert.equal(tone('a'), 'idle');
  assert.equal(tone('b'), 'warn');
  verifyResults.set('a', { checking: true });
  assert.equal(tone('a'), 'busy');
  verifyResults.set('a', { ok: false, error: { code: 'auth_failed' } });
  assert.equal(tone('a'), 'warn');
  verifyResults.set('a', { ok: false, error: { code: 'connection_refused' } });
  assert.equal(tone('a'), 'off');
  verifyResults.clear();
  state.models.set('a', { models: [{ id: 'm' }], error: null });
  assert.deepEqual([tone('a'), statusOf('a').count], ['ok', 1]);
});
