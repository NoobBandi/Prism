// Named system prompts: kept in the config, picked by a conversation.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { choiceLabel, modelPrompt, presets, promptChange, promptClick } = await import('../ui/js/prompts.js');
const { state } = await import('../ui/js/state.js');
const { t } = await import('../ui/js/i18n.js');

const config = () => ({ system_prompts: [{ id: 'a', name: 'Short', text: 'Be brief.' }], providers: { p: { model_overrides: { m: { system_prompt: '  Hi  ' } } } } });
const field = (f, value, id = 'a') => ({ dataset: { promptF: f, id }, value });

test("a model's own prompt", () => {
  assert.equal(modelPrompt('p', 'm', config()), 'Hi');
  assert.equal(modelPrompt('p', 'other', config()), '');
  assert.deepEqual(presets(null), []);
});

test('the words for a pick, also when its prompt is gone', () => {
  state.config = config();
  assert.deepEqual(choiceLabel({ type: 'preset', id: 'a' }), { name: 'Short' });
  assert.equal(choiceLabel({ type: 'preset', id: 'zz' }).gone, true);
  assert.equal(choiceLabel({ type: 'off' }).name, t('pk.promptOff'));
  assert.equal(choiceLabel(null, 'p', 'm').none, false);
  assert.equal(choiceLabel(null, 'p', 'other').none, true);
});

test('an edit is a new config, the old one stays as it was', () => {
  const c = config();
  assert.equal(promptChange(c, field('text', 'Longer.')).system_prompts[0].text, 'Longer.');
  assert.equal(c.system_prompts[0].text, 'Be brief.');
  assert.equal(promptChange(c, field('name', '  ')).system_prompts[0].name, t('prompts.newName'));
});

test('nothing changed: nothing to save', () => {
  const c = config();
  assert.equal(promptChange(c, field('text', 'Be brief.')), null);
  assert.equal(promptChange(c, field('text', 'x', 'zz')), null);
  assert.equal(promptChange(c, { dataset: {} }), null);
});

test('added and deleted', () => {
  const click = (action, id) => ({ dataset: { action, id } });
  const more = promptClick(config(), click('prompt-add'));
  assert.equal(more.system_prompts.length, 2);
  assert.notEqual(more.system_prompts[1].id, 'a');
  assert.deepEqual(promptClick(config(), click('prompt-delete', 'a')).system_prompts, []);
  assert.equal(promptClick(config(), click('else')), null);
});
