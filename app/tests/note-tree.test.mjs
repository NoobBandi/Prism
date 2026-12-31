// The list of notes: names, order and counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirOf, group, isNote, isPicture, marked, nameOf, titleOf } from '../ui/js/docs/tree.js';
import { html } from '../ui/js/util.js';

const E = (...paths) => paths.map((p) => (p.endsWith('/') ? { path: p.slice(0, -1), dir: true } : { path: p, dir: false }));
const names = (g, dir) => g.kids.get(dir).map((e) => e.path);

test('what is a note, what a picture, and how it is called', () => {
  assert.deepEqual(['a.md', 'x/B.MARKDOWN', '.md', 'a.txt'].map(isNote), [true, true, false, false]);
  assert.deepEqual(['a.PNG', 'a.jpeg', 'a.pdf'].map(isPicture), [true, true, false]);
  assert.deepEqual([titleOf('x/v1.2 plan.md'), titleOf('x/a.png'), nameOf('x/y'), dirOf('x/y/z'), dirOf('z')], ['v1.2 plan', 'a.png', 'y', 'x/y', '']);
});

test('folders first, numbers by their value', () => {
  const g = group(E('b.md', 'Week 10.md', 'Week 2.md', 'z/', 'a.md'));
  assert.deepEqual(names(g, ''), ['z', 'a.md', 'b.md', 'Week 2.md', 'Week 10.md']);
});

test('an order made by hand comes first, new notes after it', () => {
  const g = group(E('a.md', 'b.md', 'c.md', 'x/', 'y/'), { '': ['y', 'x', 'c.md', 'gone.md'] });
  assert.deepEqual(names(g, ''), ['y', 'x', 'c.md', 'a.md', 'b.md']);
});

test('each folder counts the notes in it and under it, not pictures', () => {
  const { notes } = group(E('x/', 'x/a.md', 'x/p.png', 'x/y/', 'x/y/b.md', 'c.md'));
  assert.deepEqual([notes.get(''), notes.get('x'), notes.get('x/y')], [3, 2, 1]);
});

test('the words that were found are marked, by character', () => {
  assert.equal(html`${marked('👍 <plan>', [[2, 4]])}`.s, '👍 <mark>&lt;p</mark>lan&gt;');
});
