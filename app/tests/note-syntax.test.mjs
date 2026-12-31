// What a note knows beyond Markdown: links between notes, colours, tags.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COLOURS, formatOf, lookOf, marksFor, noteParser } from '../ui/js/docs/syntax.js';

const found = (s, ...names) => {
  const out = [];
  noteParser.parse(s).iterate({ enter: (n) => { if (names.includes(n.name)) out.push(s.slice(n.from, n.to)); } });
  return out;
};
const format = (s) => {
  let out = null;
  noteParser.parse(s).iterate({ enter: (n) => { const f = !out && formatOf(n.node, (a, b) => s.slice(a, b)); if (f) out = [f.k, f.v, s.slice(f.from, f.to)]; } });
  return out;
};

test('links between notes, and pictures in them', () => {
  assert.deepEqual(found('see [[Plan]], [[Plan#Costs|costs]] and ![[a.png]]', 'WikiLink', 'WikiEmbed'), ['[[Plan]]', '[[Plan#Costs|costs]]', '![[a.png]]']);
  assert.deepEqual(found('`[[Plan]]` [[]] [[a\nb]] [x]', 'WikiLink'), []);
});

test('addresses in the text, not in code', () => {
  assert.deepEqual(found('看 github.com/x。`a.com`', 'WebLink'), ['github.com/x']);
});

test('highlights, also in the middle of a Chinese sentence', () => {
  assert.deepEqual(format('先==不要==做'), ['hl', 'yellow', '不要']);
  assert.deepEqual(format('先==🟢不要==做'), ['hl', 'green', '不要']);
  assert.equal(format('a == b == c'), null);
  assert.equal(format('=== x ==='), null);
  assert.deepEqual(format('==🟢=='), ['hl', 'yellow', '🟢']);
});

test('coloured letters and underlined words, as tags', () => {
  assert.deepEqual(format('<span style="color:#e03e3e">hot</span>'), ['color', 'red', 'hot']);
  assert.deepEqual(format('<span style="color: teal;">x</span>'), ['color', 'teal', 'x']);
  assert.deepEqual(format('<mark class="hltr-blue">x</mark>'), ['hl', 'blue', 'x']);
  assert.deepEqual(format('<u>x</u>'), ['u', true, 'x']);
});

test('a tag that says anything else is no formatting', () => {
  for (const s of ['<span style="color:red;position:fixed">x</span>', '<span style="background:url(//a.b)">x</span>', '<span onclick="x()">x</span>', '<u class="a">x</u>', '<b>x</b>']) assert.equal(format(s), null, s);
});

test('what is written for a format is read as that format', () => {
  for (const [k, v] of [['b', true], ['i', true], ['s', true], ['u', true], ...COLOURS.flatMap((c) => [['hl', c.name], ['color', c.name]]), ['color', '#123456'], ['hl', '#123456']]) {
    const [a, b] = marksFor(k, v);
    assert.deepEqual(format(`${a}words${b}`), [k, v, 'words']);
  }
});

test('colours of Prism have a class, others are brought closer to the theme', () => {
  assert.deepEqual(lookOf('hl', 'red'), { class: 'lv-hl lv-hl-red' });
  assert.match(lookOf('color', '#123456').style, /^color:color-mix\(.*#123456/);
});
