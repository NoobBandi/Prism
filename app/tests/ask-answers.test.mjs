// Reading back what a person answered to several questions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerRows, answeredHtml, askSummary, isStructured, parseAnswer } from '../ui/js/ask-card.js';

test('answers in both languages, with defaults, own words and a note', () => {
  const zh = parseAnswer('The user answered:\n① 技術棧：Astro 5（預設）\n② 樣式：手寫 CSS（自填）\n備註：先做首頁');
  assert.deepEqual(zh.rows, [{ head: '技術棧', val: 'Astro 5', def: true, own: false }, { head: '樣式', val: '手寫 CSS', def: false, own: true }]);
  assert.equal(zh.note, '先做首頁');
  const en = parseAnswer('The user took your defaults:\n① Stack: Astro 5 (default)\nNote: home page first');
  assert.deepEqual(en.rows, [{ head: 'Stack', val: 'Astro 5', def: true, own: false }]);
  assert.equal(en.note, 'home page first');
});

test('any other text is no answer', () => {
  for (const s of ['', null, 'The user answered: yes', 'hello\n① a: b']) assert.equal(parseAnswer(s), null);
  assert.equal(answerRows('nothing here'), null);
});

test('a question in one line', () => {
  const items = [{ header: 'Stack' }, { header: 'Style' }];
  assert.equal(askSummary({ question: ' Which\n one? ', items }), 'Which one?');
  assert.equal(askSummary({ items }), 'Stack · Style');
  assert.equal(askSummary(null), '');
  assert.equal(isStructured({ items: [] }), false);
});

test('what a person wrote is shown as text', () => {
  assert.doesNotMatch(answeredHtml({ key: 'k', who: 'me', rows: [{ head: 'A', val: '<img src=x>' }], note: '<b>' }).s, /<img src=x>|<b>/);
});
