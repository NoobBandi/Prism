// Finding formulas in a reply, and leaving money alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractMath } from '../ui/js/math.js';

const tex = (s) => extractMath(s).math.map((m) => (m.display ? `[${m.tex}]` : m.tex));

test('the ways models write formulas', () => {
  assert.deepEqual(tex('$x_1$ and \\(y\\)'), ['x_1', 'y']);
  assert.deepEqual(tex('$$\na*b\n$$ and \\[c\\]'), ['[a*b]', '[c]']);
});

test('prices are not formulas', () => {
  for (const s of ['$5 and $10', 'cost: $ 5 $', '\\$5 and \\$6', 'US$3，HK$4']) {
    const r = extractMath(s);
    assert.deepEqual(r.math, [], s);
    assert.equal(r.src, s);
  }
});

test('nothing is taken out of code', () => {
  for (const s of ['`$x$`', '``a ` $x$``', '```sh\necho $HOME $PATH\n```', '~~~\n$x$\n~~~', '```\n$x$']) assert.deepEqual(tex(s), [], s);
  assert.deepEqual(tex('```\n$x$\n```\n$y$'), ['y']);
});

test('one that never closes, or crosses a paragraph, stays text', () => {
  for (const s of ['$x', '$$x', '\\(x', '$a\n\nb$', '$$ $$', '$$$$']) assert.deepEqual(tex(s), [], s);
});

test('the text keeps one place for each formula', () => {
  const { src, math } = extractMath('a $x$ b $$y$$ c');
  assert.equal(math.length, 2);
  assert.match(src, /^a .+ b .+ c$/);
  assert.doesNotMatch(src, /[$xy]/);
});
