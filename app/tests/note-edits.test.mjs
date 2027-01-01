// Changes an AI proposes to single places of a note: where they stand, and what becomes of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { around, editsOf, hunksOf, place, plain, textWith } from '../ui/js/docs/edits.js';
import { wordChanges } from '../ui/js/docs/difference.js';

const open = (from, to, more = {}) => ({ from, to, state: 'open', ...more });
const places = (list, text, start) => place(list, text, start).map((e) => (e.there ? e.at : -1));
const made = (text, list) => [...list].sort((a, b) => b.at - a.at).reduce((s, e) => s.slice(0, e.at) + e.to + s.slice(e.at + e.from.length), text);

test('the same words twice are two places', () => {
  assert.deepEqual(places([open('a', 'b'), open('a', 'c')], 'a x a'), [0, 4]);
  assert.deepEqual(places([open('a', 'b'), open('a', 'c'), open('a', 'd')], 'a x a'), [0, 4, -1]);
});

test('out of order, and not in the text at all', () => {
  assert.deepEqual(places([open('two', '2'), open('one', '1'), open('none', '0')], 'one two'), [4, 0, -1]);
});

test('two changes never share words', () => {
  assert.deepEqual(places([open('the old shop', 'x'), open('old', 'y')], 'the old shop'), [0, -1]);
});

test('a change to the properties is not made, nor in the text instead', () => {
  assert.deepEqual(places([open('x', 'y'), open('x', 'z')], 'x: 1\nx\nx', 5), [-1, 5]);
});

test('words that are gone are not looked for elsewhere, and can come back', () => {
  const e = open('a', 'b', { at: 4 });
  const there = (text, anew) => place([e], text, 0, anew)[0].there;
  assert.equal(there('a x a'), true);
  assert.equal(there('a x '), false);
  assert.equal(e.at, 4);
  assert.equal(there('a x a'), true);
});

test('a note that was changed unseen: the closest place', () => {
  const at = (text, was) => place([open('a', 'b', { at: was })], text, 0, true)[0].at;
  assert.equal(at('a x y a', 5), 6);
  assert.equal(at('a x y a', 1), 0);
  assert.equal(at('a', 9), 0);
  assert.equal(place([open('a', 'b', { at: 3 })], 'none of it here', 0, true)[0].there, false);
});

test('a change taken back in the note is open again', () => {
  const state = (e, text) => place([e], text)[0].state;
  const in_ = (from, to) => ({ from, to, at: 0, state: 'in' });
  assert.equal(state(in_('因', '應'), '應該'), 'in');
  assert.equal(state(in_('因', '應'), '因該'), 'open');
  assert.equal(state(in_('shop', 'shops'), 'shops'), 'in', 'a longer one begins like the old words');
  assert.equal(state(in_('shop', 'shops'), 'shop'), 'open');
  assert.equal(state(in_('shops', 'shop'), 'shops'), 'open', 'and a shorter one like the new');
  assert.equal(state(in_('gone', ''), ' here'), 'in');
  assert.equal(state(in_('gone', ''), 'gone here'), 'open');
  assert.equal(state({ from: 'a', to: 'b', at: 0, state: 'out' }, 'a'), 'out');
});

test('a text that was written again, as single changes', () => {
  for (const [old, next] of [['星期三以前因該要訂，不然會來不急', '星期三以前應該要訂，不然會來不及'], ['ab', 'xab'], ['ab', 'abx'], ['a b', 'a new b'], ['one two', 'one'], ['😀 a', '😀! a'], ['same', 'same']]) {
    const hunks = hunksOf(wordChanges(old, next));
    const edits = editsOf(hunks);
    for (const e of edits) assert.ok(e.from && old.startsWith(e.from, e.at), `${old} → ${next}: ${JSON.stringify(e)}`);
    assert.equal(made(old, edits), next);
    assert.equal(textWith(hunks, new Set()), next);
    assert.equal(textWith(hunks, new Set(hunks.keys())), old, 'without any change');
  }
});

test('one change is left out of a passage', () => {
  const hunks = hunksOf(wordChanges('因該來不急', '應該來不及'));
  assert.equal(textWith(hunks, new Set([hunks.findIndex((h) => h.old === '因')])), '因該來不及');
});

test('the words around a change, in its line, without the mark of a list', () => {
  const text = '# 開店\n- [ ] 星期三以前因該要訂\n尾巴';
  assert.deepEqual(around(text, open('因該', '應該', { at: text.indexOf('因該') })), ['星期三以前', '要訂']);
  assert.deepEqual(around('a long line of words here', open('words', 'x', { at: 15 }), 5), ['…e of ', ' here']);
});

test('a deleted line leaves no gap', () => {
  const del = (text, from) => made(text, place([open(from, '')], text));
  assert.equal(del('| a |\n| b |\n| c |', '| b |'), '| a |\n| c |');
  assert.equal(del('one\n\ntwo\n\nthree', 'two'), 'one\n\nthree');
  assert.equal(del('one two three', ' two'), 'one three');
  assert.equal(del('two\none', 'two'), 'one');
  assert.equal(del('one\ntwo', 'two'), 'one\n');
});

test('read without the marks of Markdown', () => {
  assert.equal(plain('**a** ==b== [[c|d]] `e`'), 'a b d e');
  assert.equal(plain('| a | b |').trim(), 'a  b');
});
