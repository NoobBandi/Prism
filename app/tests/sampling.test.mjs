// The sampling settings of a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIELDS, settingsCount } from '../ui/js/providers/sampling.js';
import { t, setLang } from '../ui/js/i18n.js';

test('zero is a setting, empty is none', () => {
  assert.equal(settingsCount({ sampling: { temperature: 0, top_p: null, seed: '' }, system_prompt: '  ' }), 1);
  assert.equal(settingsCount({ sampling: { temperature: 0.7 }, system_prompt: 'Be brief.' }), 2);
  assert.equal(settingsCount(null), 0);
});

test('every field is explained', () => {
  for (const f of FIELDS) for (const key of [`samp.${f.k}`, `samp.${f.k}.d`]) assert.notEqual(t(key), key);
});
