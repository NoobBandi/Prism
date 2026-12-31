// "Image 2" in a prompt: which picture it means, and what is left when one goes.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { promptParts, refsOf, withoutRef } = await import('../ui/js/images-data.js');

test('the pictures a prompt names', () => {
  assert.deepEqual(promptParts('把圖1的貓放到圖 2', 2), ['把', { n: 1, text: '圖1' }, '的貓放到', { n: 2, text: '圖 2' }]);
  assert.deepEqual(promptParts('Image 1 in the style of image 2.', 2), [{ n: 1, text: 'Image 1' }, ' in the style of ', { n: 2, text: 'image 2' }, '.']);
});

test('a number without its picture is only words', () => {
  assert.deepEqual(promptParts('圖3 圖0 圖123', 2), ['圖3 圖0 圖123']);
  assert.deepEqual(promptParts('images 12', 2), ['images 12']);
  assert.deepEqual(promptParts('圖1', 0), ['圖1']);
});

test('one taken out: its name goes, the later ones move up', () => {
  assert.equal(withoutRef('圖1和圖2和圖3', 2, 3), '圖1和和圖2');
  assert.equal(withoutRef('mix image 1 with image 2', 1, 2), 'mix with image 1');
});

test('older images kept only one', () => {
  assert.deepEqual(refsOf({ reference: 'a' }), ['a']);
  assert.deepEqual(refsOf({ references: ['a', 'b'], reference: 'a' }), ['a', 'b']);
  assert.deepEqual(refsOf({}), []);
});
