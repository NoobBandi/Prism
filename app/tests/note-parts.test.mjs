// The blocks of a note, and only one part of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blocksOf, nameFor, newName, partsOf, sectionOf } from '../ui/js/docs/parts.js';

const L = (s) => s.split('\n');
const blocks = (s) => blocksOf(L(s)).map((b) => `${b.from}-${b.to}${b.apart ? ' apart' : ''}${b.id ? ` ^${b.id}@${b.at}` : ''}`);

test('paragraphs, items, and what has its name on a line of its own', () => {
  assert.deepEqual(blocks('one\nstill one ^a\n\n- x\n- y ^b\n\n> quote\n> more\n\n^c'), ['1-2 ^a@2', '4-4', '5-5 ^b@5', '7-8 apart ^c@10']);
  assert.deepEqual(blocks('| a | b |\n|---|---|\n| 1 | 2 |\n\n```\ncode\n\nmore\n```\n\n$$\nx\n$$'), ['1-3 apart', '5-9 apart', '11-13 apart']);
});

test('headings, rules and properties are no blocks', () => {
  assert.deepEqual(blocks('---\na: b\n---\n# H\n\n***\n\ntext'), ['8-8']);
  assert.deepEqual(blocks('---\nnever closed'), []);
});

test('code that never closes goes to the end', () => assert.deepEqual(blocks('```\na\nb'), ['1-3 apart']));

const note = 'intro\n\n# A\none\n\n## Deep\ntwo ^x\n\n# B\nthree';
test('a heading with what stands under it', () => {
  assert.equal(sectionOf(note, 'A'), '# A\none\n\n## Deep\ntwo ^x');
  assert.equal(sectionOf(note, 'A#Deep'), '## Deep\ntwo ^x');
  assert.equal(sectionOf(note, 'B'), '# B\nthree');
});
test('a block without its name, and nothing when there is none', () => {
  assert.equal(sectionOf(note, '^x'), 'two');
  assert.equal(sectionOf('> a\n> b\n\n^q', '^q'), '> a\n> b');
  assert.equal(sectionOf(note, 'C'), null);
});

test('what can be linked to, each with its link', () => {
  const { headings, blocks: b } = partsOf(L('# Beans\n## Price\n# Cups\n## Price\n- [ ] **Buy** some ^todo\n\n| a | b |\n|--|--|'));
  assert.deepEqual(headings.map((h) => [h.depth, h.link]), [[0, 'Beans'], [1, 'Price'], [0, 'Cups'], [1, 'Cups#Price']]);
  assert.deepEqual(b.map((x) => [x.text, x.link]), [['Buy some', '^todo'], ['a · b', '']]);
});

test('a new name goes to the end of a line, or under what has no line of words', () => {
  assert.deepEqual(nameFor({ to: 3, apart: false }, 'n'), { line: 3, insert: ' ^n' });
  assert.deepEqual(nameFor({ to: 3, apart: true }, 'n'), { line: 3, insert: '\n\n^n' });
  assert.match(newName(['a ^x']), /^[a-z0-9]{6}$/);
});
