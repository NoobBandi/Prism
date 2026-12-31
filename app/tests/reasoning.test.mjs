// The reasoning levels of a model, and the one that is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isToggle, levelsFor, nearest } from '../ui/js/reasoning.js';
import { reasoningMode } from '../ui/js/effort.js';

const model = (levels) => ({ reasoning: { levels } });

test('the levels of a model, weakest first, without unknown ones', () => {
  assert.deepEqual(levelsFor('p', 'm', model(['high', 'off', 'turbo', 'low'])), ['off', 'low', 'high']);
  assert.deepEqual(levelsFor('p', 'm', { supports_reasoning: false }), []);
  assert.equal(levelsFor('p', 'm', {}), null);
  assert.equal(levelsFor('nobody', 'knows'), null);
});

test('a level the model lacks becomes the next lower one, else the next higher', () => {
  const l = ['off', 'low', 'high'];
  assert.equal(nearest('high', l), 'high');
  assert.equal(nearest('medium', l), 'low');
  assert.equal(nearest('max', l), 'high');
  assert.equal(nearest('minimal', l), 'low');
});

test('thinking is never switched off by itself', () => {
  assert.equal(nearest('low', ['off', 'high']), 'high');
  assert.equal(nearest('minimal', ['off']), 'off');
  assert.equal(nearest('off', ['low', 'high']), 'low');
  assert.equal(nearest('low', []), null);
  assert.equal(nearest('low', null), null);
});

test('a switch, a slider, a fixed text or nothing', () => {
  assert.equal(isToggle(['off', 'high']), true);
  assert.equal(isToggle(['low', 'high']), false);
  assert.equal(reasoningMode(['off', 'low', 'high']), 'levels');
  assert.equal(reasoningMode(null), 'levels');
  assert.equal(reasoningMode(['high']), 'fixed');
  assert.equal(reasoningMode([]), 'none');
  assert.equal(reasoningMode([], { supports_reasoning: true }), 'fixed');
});
