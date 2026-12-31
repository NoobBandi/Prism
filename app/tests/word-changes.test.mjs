// What changed between two versions of some words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { difference, wordChanges } from '../ui/js/docs/difference.js';

const put = (old, { from, to, insert }) => old.slice(0, from) + insert + old.slice(to);
const show = (list) => list.map(({ how, text }) => (how ? `${how > 0 ? '+' : '-'}[${text}]` : text)).join('');

test('one replacement, without what both ends share', () => {
  assert.deepEqual(difference('one two three', 'one 2 three'), { from: 4, to: 7, insert: '2' });
  assert.deepEqual(difference('aa', 'aaa'), { from: 2, to: 2, insert: 'a' });
  assert.deepEqual(difference('same', 'same'), { from: 4, to: 4, insert: '' });
  for (const [a, b] of [['', 'x'], ['x', ''], ['abab', 'ab'], ['ab', 'abab']]) assert.equal(put(a, difference(a, b)), b);
});

test('words are compared whole', () => {
  assert.equal(show(wordChanges('We opens at seven', 'We open at seven')), 'We -[opens]+[open] at seven');
  assert.equal(show(wordChanges('a b c', 'a c')), 'a -[b ]c');
});

test('Chinese and Japanese are compared by character', () => {
  assert.equal(show(wordChanges('合約下週簽', '合約下月簽')), '合約下-[週]+[月]簽');
  assert.equal(show(wordChanges('用 Prism 寫', '用 Prism 改寫')), '用 Prism +[改]寫');
});

test('the old text is what stays and goes, the new one what stays and comes', () => {
  for (const [a, b] of [['', 'new'], ['old', ''], ['x y z', 'z y x'], ['一二 three', 'three 一二'], ['a\nb', 'a\n\nb']]) {
    const list = wordChanges(a, b);
    assert.equal(list.filter((x) => x.how <= 0).map((x) => x.text).join(''), a);
    assert.equal(list.filter((x) => x.how >= 0).map((x) => x.text).join(''), b);
  }
});

test('texts too long to compare are not compared', () => {
  assert.equal(wordChanges('a '.repeat(1500), 'b\t'.repeat(1500)), null);
  assert.deepEqual(wordChanges('字'.repeat(50_000), '字'.repeat(50_000)).length, 1);
});
