// How models and their makers are called in the menus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shortModelName, splitModelId, vendorName } from '../ui/js/icons.js';

test('the maker is what stands right before the name', () => {
  assert.deepEqual(splitModelId('deepseek/deepseek-v4.1-flash'), { vendor: 'deepseek', name: 'deepseek-v4.1-flash' });
  assert.deepEqual(splitModelId('Pro/zai-org/GLM-5'), { vendor: 'zai-org', name: 'GLM-5' });
  assert.deepEqual(splitModelId('qwen4-max'), { vendor: '', name: 'qwen4-max' });
  assert.deepEqual(splitModelId('/x'), { vendor: '', name: '/x' });
  assert.deepEqual(splitModelId(null), { vendor: '', name: '' });
});

test('the maker as people write it', () => {
  assert.equal(vendorName('z-ai'), 'Z.ai');
  assert.equal(vendorName('some-new_lab'), 'Some New Lab');
  assert.equal(vendorName('x', 'Cool Lab: Model 1'), 'Cool Lab');
  assert.equal(vendorName(''), '');
});

test('the name without its maker', () => {
  assert.equal(shortModelName('deepseek/v4', 'DeepSeek: DeepSeek V4'), 'DeepSeek V4');
  assert.equal(shortModelName('deepseek/v4', ''), 'v4');
  assert.equal(shortModelName('deepseek/v4', 'deepseek/v4'), 'v4');
  assert.equal(shortModelName('llama3:8b', 'llama3:8b'), 'llama3:8b');
});
