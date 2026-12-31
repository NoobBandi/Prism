// Pictures in a note: their size, and paths that are pasted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '../ui/vendor/codemirror/codemirror.js';
import { PICTURE_FILE, sizeIn, widthChange } from '../ui/js/docs/picture.js';
import { picturePath } from '../ui/js/docs/intake.js';

const wide = (s, width, pos = 0) => {
  const state = EditorState.create({ doc: s });
  const c = widthChange(state.doc, pos, width);
  return c && state.update({ changes: c }).state.doc.toString();
};

test('the size behind the bar', () => {
  assert.deepEqual(sizeIn('300', true), { alt: '', width: 300, height: 0 });
  assert.deepEqual(sizeIn('A cup|300x200', true), { alt: 'A cup', width: 300, height: 200 });
  assert.deepEqual(sizeIn('300', false), { alt: '300', width: 0, height: 0 });
  assert.deepEqual(sizeIn('A cup|0', true), { alt: 'A cup|0', width: 0, height: 0 });
});

test('a width is written, changed and taken away; the words stay', () => {
  assert.equal(wide('![[a.png]]', 300), '![[a.png|300]]');
  assert.equal(wide('![[a.png|A cup|300]]', 200), '![[a.png|A cup|200]]');
  assert.equal(wide('![[a.png|300]]', 0), '![[a.png]]');
  assert.equal(wide('x ![A cup](a.png)', 300, 2), 'x ![A cup|300](a.png)');
  assert.equal(wide('![A cup|300](a.png)', 0), '![A cup](a.png)');
  assert.equal(wide('no picture', 300), null);
});

test('a pasted path to a picture', () => {
  for (const [s, p] of [
    ['/Users/me/a b.png', '/Users/me/a b.png'],
    ["'/Users/me/a.png'", '/Users/me/a.png'],
    ['/Users/me/a\\ b.png', '/Users/me/a b.png'],
    ['file:///Users/me/a%20b.png', '/Users/me/a b.png'],
    ['file:///C:/a.png', 'C:/a.png'],
    ['~/a.JPG', '~/a.JPG'],
    ['C:\\Users\\me\\a.png', 'C:\\Users\\me\\a.png'],
  ]) assert.equal(picturePath(s), p, s);
});

test('what is no picture on this computer', () => {
  for (const s of ['a.png', '//server/a.png', 'file://server/a.png', 'https://a.b/c.png', '/etc/passwd', '/a.png.exe', 'file:///%E0%A4%A.png', '']) assert.equal(picturePath(s), '', s);
  assert.equal(PICTURE_FILE.test('x.WEBP'), true);
});
