// Tables in a note: what their Markdown says, and what stands beside them.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { EditorState, markdown, markdownLanguage } = await import('../ui/vendor/codemirror/codemirror.js');
const { besideTable, inTable, readTable, tables } = await import('../ui/js/docs/table.js');
const { noteSyntax } = await import('../ui/js/docs/syntax.js');

const open = (doc) => EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, extensions: noteSyntax }), tables] });
const cells = (doc, at = 0) => readTable(open(doc), at)?.rows.map((r) => r.cells.map((c) => c.raw));

test('its cells and the side of each column', () => {
  const doc = '| Name | Cost | X |\n| :--- | ---: | :-: |\n| tea | 3 | |';
  assert.deepEqual(cells(doc), [['Name', 'Cost', 'X'], ['tea', '3', '']]);
  assert.deepEqual(readTable(open(doc), 0).align, ['left', 'right', 'center']);
});

test('without pipes at the ends, and with one that is only text', () => {
  assert.deepEqual(cells('a | b\n--- | ---\n1 \\| 2 | 3'), [['a', 'b'], ['1 \\| 2', '3']]);
});

test('a table further down, and what is none', () => {
  const doc = 'Text\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nMore';
  assert.equal(cells(doc), undefined);
  assert.deepEqual(cells(doc, 6), [['a', 'b'], ['1', '2']]);
  assert.equal(cells('| a | b |\nno dashes'), undefined);
});

test('beside a table: before, behind, right under it', () => {
  const doc = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\nMore';
  const end = doc.indexOf('\n\n');
  const s = open(doc);
  assert.deepEqual([0, end, end + 1, doc.length].map((p) => besideTable(s, p)), ['start', 'end', 'under', null]);
});

test('words written into a cell cannot break it', () => {
  assert.equal(inTable('a|b\nc'), 'a\\|b<br>c');
  assert.equal(inTable('a\\|b'), 'a\\|b');
});
