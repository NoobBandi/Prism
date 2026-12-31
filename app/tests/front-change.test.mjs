// Changing the properties of a note: only what says something else is rewritten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '../ui/vendor/codemirror/codemirror.js';
import { addItem, addProp, cleanKey, cleanTag, isNumber, readFront, removeItem, removeProp, renameProp, setCheck, setText, turnInto } from '../ui/js/docs/front.js';

const change = (s, f) => {
  const state = EditorState.create({ doc: s });
  const found = readFront(state.doc);
  return state.update({ changes: f(found?.props[0], found) }).state.doc.toString();
};
const inside = (body, f) => change(`---\n${body}\n---\nx`, f).replace(/^---\n|\n---\nx$/g, '');

test('a text, in quotes only where it needs them', () => {
  assert.equal(inside('a: b # why', (p) => setText(p, 'c')), 'a: c # why');
  assert.equal(inside('a: b', (p) => setText(p, 'x: y')), 'a: "x: y"');
  assert.equal(inside('a: b', (p) => setText(p, '- x')), 'a: "- x"');
  assert.equal(inside('a: b', (p) => setText(p, 'null')), 'a: "null"');
  assert.equal(inside('a: b', (p) => setText(p, '  ')), 'a:');
  assert.equal(inside('a: true', (p) => setCheck(p, false)), 'a: false');
});

test('a value written is the value read again', () => {
  for (const v of ['plain', '#tag', '"q"', 'a: b', '[x]', 'back\\slash', '中文：好', '2026-01-01', '-', '*x*', '@me', "it's", 'a #b']) {
    const s = change('---\na: b\n---\n', (p) => setText(p, v));
    assert.equal(readFront(EditorState.create({ doc: s }).doc).props[0].value, v, s);
  }
});

test('items join a list the way it is written', () => {
  assert.equal(inside('t:\n  - a', (p) => addItem(p, 'b')), 't:\n  - a\n  - b');
  assert.equal(inside('t: [a]', (p) => addItem(p, 'b, c')), 't: [a, "b, c"]');
  assert.equal(inside('tags: a, b', (p) => addItem(p, 'c')), 'tags: [a, b, c]');
  assert.equal(inside('tags:', (p) => addItem(p, 'yes')), 'tags:\n  - "yes"');
});

test('items leave it; an empty list says that it is one', () => {
  assert.equal(inside('t:\n  - a\n  - b', (p) => removeItem(p, 0)), 't:\n  - b');
  assert.equal(inside('t: [a, b]', (p) => removeItem(p, 1)), 't: [a]');
  assert.equal(inside('t: [a]', (p) => removeItem(p, 0)), 't: []');
  assert.equal(inside('tags: [a]', (p) => removeItem(p, 0)), 'tags:');
});

test('a property goes, and the block with the last one, unless there is a remark', () => {
  assert.equal(change('---\na: b\nc: d\n---\nx', (p, f) => removeProp(f, p)), '---\nc: d\n---\nx');
  assert.equal(change('---\na: b\n---\nx', (p, f) => removeProp(f, p)), 'x');
  assert.equal(change('---\n# keep\na: b\n---\nx', (p, f) => removeProp(f, p)), '---\n# keep\n---\nx');
});

test('a new one, also in a note without any', () => {
  assert.equal(change('x', (p, f) => addProp(f, 'done', 'check', ['true'])), '---\ndone: true\n---\nx');
  assert.equal(change('---\na: b\n---\nx', (p, f) => addProp(f, 'l', 'list', ['1', '2'])), '---\na: b\nl:\n  - 1\n  - 2\n---\nx');
  assert.equal(inside('a: b', (p) => renameProp(p, 'name')), 'name: b');
});

test('the same property as something else', () => {
  assert.equal(inside('a: b', (p) => turnInto(p, 'list')), 'a:\n  - b');
  assert.equal(inside('a: [x, y]', (p) => turnInto(p, 'text')), 'a: x, y');
  assert.equal(inside('a:', (p) => turnInto(p, 'list')), 'a: []');
  assert.equal(inside('a: true', (p) => turnInto(p, 'text')), 'a: true');
});

test('names of properties and tags without what they cannot have', () => {
  assert.equal(cleanKey(' - my: key '), 'my key');
  assert.equal(cleanTag('#to do/ideas/'), 'todo/ideas');
  assert.equal(cleanTag('專案//點子！'), '專案/點子');
  assert.equal(isNumber('2026/01'), true);
  assert.equal(isNumber('y2026'), false);
});
