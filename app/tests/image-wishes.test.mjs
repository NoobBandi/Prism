// What is asked of an image model: only what it takes, whatever was chosen.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { capsOf, fit } = await import('../ui/js/images-data.js');

const caps = {
  tiers: [{ id: '1K' }, { id: '2K' }, { id: '4K', text_only: true }], ratios: ['1:1', '16:9'], count: 4,
  refs: { min: 0, max: 3 }, seed: true, negative: 5, quality: ['high', 'low'],
};

test('a choice the model has is kept', () => {
  assert.deepEqual(fit({ tier: '4K', ratio: '16:9', n: 2, seed: 7, negative: ' blurry ', quality: 'low' }, caps), {
    tier: '4K', ratio: '16:9', free: false, n: 2, seed: 7, negative: 'blurr', quality: 'low',
  });
});

test('one it lacks becomes the nearest', () => {
  const s = fit({ tier: '8K', ratio: '21:9', n: 9, seed: 1.5, quality: 'max' }, caps);
  assert.deepEqual([s.tier, s.ratio, s.n, s.seed, s.quality], ['2K', '1:1', 4, null, 'high']);
  assert.equal(fit({ n: -1 }, caps).n, 1);
});

test('a size only for text is not offered beside pictures', () => {
  assert.equal(fit({ tier: '4K' }, caps, 1).tier, '2K');
});

test('models without shapes, or that choose the size themselves', () => {
  const bare = { tiers: [], ratios: [], count: 1 };
  assert.deepEqual([fit({}, bare).tier, fit({}, bare).ratio], ['', 'auto']);
  const auto = { ...caps, auto: 'omit' };
  assert.equal(fit({ ratio: 'auto' }, auto).free, true);
  assert.equal(fit({ ratio: '16:9' }, auto).free, false);
  assert.equal(fit({ ratio: '9:16' }, { ...caps, ratios: ['16:9'] }).ratio, '16:9');
});

test('a model nothing is known about', () => {
  assert.equal(capsOf(null).known, false);
  assert.equal(capsOf({ caps }), caps);
  const s = fit({ seed: 3, negative: 'x' }, capsOf(null));
  assert.deepEqual([s.seed, s.negative, s.quality], [null, '', null]);
});
