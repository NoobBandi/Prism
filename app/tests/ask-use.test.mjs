// What the answer of "Ask AI" is offered for: to replace words, to go into the note, or to be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './lib/page.mjs';

const { useOf } = await import('../ui/js/docs/ask.js');
const use = (task, more = {}) => useOf({ args: { task }, about: {}, ...more });
const whole = { about: { whole: true } };

test('a rewritten passage can take its place', () => {
  for (const task of ['improve', 'fix', 'shorter', 'longer', 'list', 'translate']) assert.equal(use(task), 'over', task);
});

test('words about a passage are to be read', () => {
  for (const task of ['summary', 'explain']) assert.equal(use(task), 'read', task);
});

test('own words: what the model says they were', () => {
  assert.equal(use('ask', { kind: 'change' }), 'over');
  assert.equal(use('ask', { kind: 'answer' }), 'read');
  for (const kind of [null, undefined, 'other']) assert.equal(use('ask', { kind }), 'unsure');
});

test('the whole note is never replaced', () => {
  assert.equal(use('ask', whole), 'read');
  assert.equal(use('ask', { ...whole, kind: 'change' }), 'read');
  assert.equal(use('ask', { ...whole, adds: true }), 'add');
});
