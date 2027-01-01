// What the answer of "Ask AI" is offered for: to replace words, to go into the note, or to be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './lib/page.mjs';
import { isSmall } from '../ui/js/docs/edits.js';
import { wordChanges } from '../ui/js/docs/difference.js';

const { useOf } = await import('../ui/js/docs/ask.js');
const use = (task, more = {}) => useOf({ args: { task }, about: {}, answer: 'text', ...more });
const whole = { about: { whole: true } };

test('a rewritten passage can take its place', () => {
  for (const task of ['improve', 'fix', 'shorter', 'longer', 'list', 'translate']) assert.equal(use(task), 'over', task);
});

test('a summary goes into the note, an explanation is to be read', () => {
  assert.equal(use('summary'), 'add');
  assert.equal(use('summary', whole), 'add');
  assert.equal(use('explain'), 'read');
});

test('own words: what the model made of them', () => {
  assert.equal(use('ask', { told: 'It is about a shop.', answer: '' }), 'read');
  assert.equal(use('ask', { kind: 'new' }), 'add');
  assert.equal(use('ask', { kind: 'change' }), 'over');
  assert.equal(use('ask', { told: 'Two mistakes.', kind: 'change' }), 'over');
  for (const kind of [null, undefined, 'other']) assert.equal(use('ask', { kind }), 'unsure');
});

test('the whole note is never replaced', () => {
  assert.equal(use('ask', { ...whole, kind: 'change' }), 'add');
  assert.equal(use('ask', { ...whole, kind: 'new' }), 'add');
  assert.equal(use('ask', { ...whole, told: 'Nothing.', answer: '' }), 'read');
  assert.equal(use('fix', { ...whole, told: 'No mistakes.', answer: '' }), 'read');
  assert.equal(use('ask', { ...whole, adds: true, answer: '' }), 'add', 'asked for as text');
});

test('a few changes are marked word by word, a new wording is not', () => {
  assert.equal(isSmall(wordChanges('星期三以前因該要訂，不然會來不急', '星期三以前應該要訂，不然會來不及')), true);
  assert.equal(isSmall(wordChanges('We open at ten.', 'The shop will be opening its doors at ten.')), false);
  assert.equal(isSmall(null), false);
});
