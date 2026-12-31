// The thinking control: a slider, one fixed word, or nothing.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { effortLabel, reasoningMode } = await import('../ui/js/effort.js');
const { t } = await import('../ui/js/i18n.js');

test('what a model lets one choose', () => {
  assert.equal(reasoningMode(['low', 'medium', 'high']), 'levels');
  assert.equal(reasoningMode(['off', 'medium']), 'levels');
  assert.equal(reasoningMode(['high']), 'fixed');
  assert.equal(reasoningMode([], { supports_reasoning: true }), 'fixed');
  assert.equal(reasoningMode([], {}), 'none');
  assert.equal(reasoningMode(null), 'levels');
});

test('its words', () => {
  assert.equal(effortLabel('high', ['low', 'high']), t('effort.high'));
  assert.equal(effortLabel('high', ['high']), t('effort.fixedOn'));
  assert.equal(effortLabel('off', ['off', 'medium']), t('effort.off'));
});
