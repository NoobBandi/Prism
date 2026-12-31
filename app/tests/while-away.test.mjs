// "While you were away": what a run did since the person left.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { awayMinutes, awaySummary, cameBackFrom, dismissAway } = await import('../ui/js/persist.js');

const left = Date.parse('2026-01-01T08:00:00Z');
const now = left + 3 * 3600_000;
const run = {
  wakes: [{ at: '2026-01-01T07:00:00Z', posts: 9, cost_usd: 9 }, { at: '2026-01-01T09:00:00Z', posts: 2, files: 1, cost_usd: 0.25 }, { at: '2026-01-01T10:00:00Z', cost_usd: 0.5 }],
  pending: [{ id: 1 }],
};

test('only what happened after leaving is counted', () => {
  cameBackFrom(left);
  const a = awaySummary('g', run, { checkpoints: [{ id: 'c1', created_at: '2026-01-01T07:30:00Z' }, { id: 'c2', created_at: '2026-01-01T09:30:00Z' }] }, now);
  assert.deepEqual([a.wakes, a.posts, a.files, a.spent, a.pending, a.checkpoint], [2, 2, 1, 0.75, 1, 'c2']);
});

test('not for a short absence, nor when nothing happened', () => {
  cameBackFrom(left);
  assert.equal(awayMinutes(), 60);
  assert.equal(awaySummary('g', run, null, left + 59 * 60_000), null);
  assert.equal(awaySummary('g', { wakes: [run.wakes[0]] }, null, now), null);
  assert.equal(awaySummary('g', null, null, now), null);
});

test('dismissed until the next absence, each group for itself', () => {
  cameBackFrom(left);
  dismissAway('g');
  assert.equal(awaySummary('g', run, null, now), null);
  assert.ok(awaySummary('other', run, null, now));
  cameBackFrom(left + 1);
  assert.ok(awaySummary('g', run, null, now));
});
