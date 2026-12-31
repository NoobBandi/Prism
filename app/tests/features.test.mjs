// Features that can be left out: hidden, never while a group works unasked.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { FEATURES, featureOn, toggleFeature } = await import('../ui/js/features.js');
const { state } = await import('../ui/js/state.js');
const { LANGUAGES, setLang, t } = await import('../ui/js/i18n.js');

beforeEach(() => {
  state.prefs.features = {};
  state.threads = [];
});

test('what is on before anybody chose', () => {
  assert.deepEqual(FEATURES.map((f) => [f.id, featureOn(f.id)]), [['images', true], ['groups', true], ['docs', false]]);
  assert.equal(featureOn('something_new'), true);
});

test('switched, and remembered', async () => {
  await toggleFeature('docs');
  await toggleFeature('images');
  await toggleFeature('groups');
  assert.deepEqual(state.prefs.features, { docs: true, images: false, groups: false });
  assert.deepEqual(JSON.parse(localStorage.getItem('prism.features')), state.prefs.features);
});

test('each one has a name and a description in every language', () => {
  for (const { id: lang } of LANGUAGES.map((l) => (typeof l === 'string' ? { id: l } : l))) {
    setLang(lang);
    for (const { id } of FEATURES) for (const key of [`ft.${id}`, `ft.${id}Desc`]) assert.notEqual(t(key), key, `${lang} ${key}`);
  }
});
