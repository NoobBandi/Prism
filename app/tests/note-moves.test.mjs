// Moving notes between folders, days in properties, and text that changed on disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '../ui/vendor/codemirror/codemirror.js';
import { mayGo } from '../ui/js/docs/carry.js';
import { dayOf } from '../ui/js/docs/calendar.js';
import { changesBetween } from '../ui/js/docs/editor.js';

test('not where it is already, and no folder into itself', () => {
  assert.equal(mayGo('a/x.md', 'b'), true);
  assert.equal(mayGo('a/x.md', ''), true);
  assert.equal(mayGo('a/x.md', 'a'), false);
  assert.equal(mayGo('x.md', ''), false);
  assert.equal(mayGo('a', 'a'), false);
  assert.equal(mayGo('a', 'a/b'), false);
  assert.equal(mayGo('a', 'ab'), true);
});

test('only days that exist', () => {
  const d = dayOf(' 2028-02-29 ');
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate()], [2028, 1, 29]);
  assert.ok(dayOf('2026-12-31T08:00'));
  for (const s of ['2026-02-29', '2026-13-01', '2026-1-1', 'today', '']) assert.equal(dayOf(s), null, s);
});

const change = (old, next) => {
  const state = EditorState.create({ doc: old });
  const changes = changesBetween(old, next);
  assert.equal(state.update({ changes }).state.doc.toString(), next);
  return changes;
};

test('only the lines that differ are written', () => {
  assert.deepEqual(change('a\nb\nc\n', 'a\nB\nc\n'), [{ from: 2, to: 3, insert: 'B' }]);
  assert.deepEqual(change('same\n', 'same\n'), []);
  const two = change('one\nkeep\ntwo\n', 'ONE\nkeep\nTWO\n');
  assert.equal(two.length, 2);
  assert.ok(two.every((c) => c.to <= 4 || c.from >= 9), 'the line between stays untouched');
});

test('added, taken away, moved, and lines that come more than once', () => {
  for (const [a, b] of [['', 'x\ny'], ['x\ny', ''], ['a\nb\nc', 'c\na\nb'], ['x\nx\nx\n', 'x\nx\n'], ['a\n\nb\n\nc', 'a\n\nc\n\nb'], ['no end', 'no end\n']]) change(a, b);
});
