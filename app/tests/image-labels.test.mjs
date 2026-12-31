// The small print of an image: its shape, size, price and file name.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { fileName, newId, qualityText, ratioName, shapeOf, sizeText, usdText } = await import('../ui/js/images-data.js');

test('its shape: as it came, as asked for, else a square', () => {
  assert.deepEqual(shapeOf({ dims: [[800, 600]], ratio: '1:1' }), [800, 600]);
  assert.deepEqual(shapeOf({ dims: [[0, 0]], ratio: '16:9' }), [16, 9]);
  assert.deepEqual(shapeOf({ size: '1024*768' }), [1024, 768]);
  assert.deepEqual(shapeOf({ ratio: 'auto' }), [1, 1]);
});

test('its ratio, worked out where only the size was kept', () => {
  assert.equal(ratioName({ ratio: '3:4' }), '3:4');
  assert.equal(ratioName({ size: '1024*768' }), '4:3');
  assert.equal(ratioName({}), '');
  assert.equal(sizeText({ ratio: '3:4', tier: '2K' }), '3:4 · 2K');
});

test('a small price keeps the digits that say something', () => {
  assert.deepEqual([1.5, 0.134, 0.0321, 0.00567].map(usdText), ['1.50', '0.13', '0.032', '0.0057']);
});

test('a quality only the provider knows is shown as it is', () => {
  assert.equal(qualityText('ultra-plus'), 'ultra-plus');
  assert.notEqual(qualityText('high'), 'ig.q.high');
});

test('file names: numbered images, a video alone', () => {
  const g = { prompt: ` ${'a'.repeat(40)}`, images: ['x.png', 'y.png'] };
  assert.equal(fileName(g, 1), `${'a'.repeat(30)}-2`);
  assert.equal(fileName({ prompt: 'cat', images: ['x.mp4'] }, 0), 'cat');
});

test('ids are ids, also where the browser makes none', () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(newId(), uuid);
  const own = crypto.randomUUID;
  Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true, writable: true });
  assert.match(newId(), uuid);
  Object.defineProperty(crypto, 'randomUUID', { value: own, configurable: true, writable: true });
});
