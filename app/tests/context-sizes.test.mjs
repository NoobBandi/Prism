// How large a model's context is, the way people write it.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { ctxLow, ctxText, fmtCtx } = await import('../ui/js/providers/core.js');

test('binary sizes read the usual way, decimal ones as they are', () => {
  assert.deepEqual([4096, 32768, 131072, 1048576, 10485760].map(fmtCtx), ['4K', '32K', '128K', '1M', '10M']);
  assert.deepEqual([200_000, 1_000_000].map(fmtCtx), ['200K', '1M']);
  assert.deepEqual([0, null, 'x'].map(fmtCtx), ['—', '—', '—']);
});

test('smaller than the model could: both are shown', () => {
  assert.equal(ctxText({ context_window: 32768, context_max: 131072 }), '32K / 128K');
  assert.equal(ctxText({ context_window: 131072, context_max: 131072 }), '128K');
  assert.equal(ctxText(null), '—');
});

test('a server that runs it far too small is pointed out', () => {
  assert.equal(ctxLow({ context_window: 4096, context_max: 131072 }), true);
  assert.equal(ctxLow({ context_window: 65536, context_max: 1048576 }), false);
  assert.equal(ctxLow({ context_window: 4096 }), false);
});
