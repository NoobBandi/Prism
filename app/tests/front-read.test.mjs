// Reading the properties at the top of a note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '../ui/vendor/codemirror/codemirror.js';
import { readFront } from '../ui/js/docs/front.js';

const read = (s) => readFront(EditorState.create({ doc: s }).doc);
const props = (body) => read(`---\n${body}\n---\ntext`).props.map((p) => [p.key, p.kind, p.kind === 'list' ? p.items.map((x) => x.value) : p.kind === 'raw' ? p.source : p.value]);

test('a note without them, or with a block that never closes', () => {
  assert.equal(read('text\n---\na: b\n---'), null);
  assert.equal(read('---\na: b\n'), null);
  assert.equal(read(''), null);
});

test('texts, boxes to check and lists', () => {
  assert.deepEqual(props('Title: Hello world\ndone: true\nopen: False\nempty:'), [['Title', 'text', 'Hello world'], ['done', 'check', true], ['open', 'check', false], ['empty', 'text', '']]);
  assert.deepEqual(props('people: [Ann, "Lee, Bo"]'), [['people', 'list', ['Ann', 'Lee, Bo']]]);
  assert.deepEqual(props('people:\n  - Ann\n  - Bo'), [['people', 'list', ['Ann', 'Bo']]]);
});

test('tags and aliases are lists however they are written', () => {
  assert.deepEqual(props('tags: one, two three'), [['tags', 'list', ['one', 'two', 'three']]]);
  assert.deepEqual(props('Tag: "a b"'), [['Tag', 'list', ['a b']]]);
  assert.deepEqual(props('aliases: Big plan, Plan B'), [['aliases', 'list', ['Big plan', 'Plan B']]]);
  assert.deepEqual(props('tags: [#a, b]'), [['tags', 'list', ['#a', 'b']]]);
});

test('quotes and remarks', () => {
  assert.deepEqual(props(`a: "say \\"hi\\"" # why`), [['a', 'text', 'say "hi"']]);
  assert.deepEqual(props(`a: 'it''s'`), [['a', 'text', "it's"]]);
  assert.deepEqual(props('a: b # c\nd: e#f'), [['a', 'text', 'b'], ['d', 'text', 'e#f']]);
  assert.deepEqual(props('a: "true"\nb: ~'), [['a', 'text', 'true'], ['b', 'text', '']]);
});

test('what it does not understand is kept as it is written', () => {
  assert.deepEqual(props('a: {x: 1}\nb: |\n  long\n  text'), [['a', 'raw', '{x: 1}'], ['b', 'raw', '|\n  long\n  text']]);
  assert.equal(read('---\njust words\n---\n').ok, false);
  assert.equal(read('---\na: b\n---\n').ok, true);
});

test('where the note goes on', () => {
  const s = '---\na: b\n---\ntext';
  assert.equal(s.slice(read(s).body), 'text');
  assert.equal(read('---\na: b\n---').body, null);
});
