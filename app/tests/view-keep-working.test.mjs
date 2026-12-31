// Keep working: the rows a conversation gets while a run goes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addUserBlock, applyEvent, isWakeText, newView, wakeIdOf } from '../ui/js/state.js';

const go = (...runs) => {
  const v = newView('t');
  addUserBlock(v, 'keep at it');
  for (const run of runs) applyEvent(v, { type: 'persistent', run });
  return v;
};
const rows = (v) => v.blocks.map((b) => b.code || b.wake || b.kind);
const R = { id: 'r1', status: 'working', seq: { wake: 0 }, wakes: [] };

test('a run starts before the words that ordered it', () => assert.deepEqual(rows(go(R)), ['started', 'user']));

test('paused, going on, done', () => {
  assert.deepEqual(rows(go(R, { ...R, status: 'paused', paused: { reason: 'budget' } }, R, { ...R, status: 'done' })), ['started', 'user', 'paused:budget', 'resumed', 'done']);
});

test('a wake is a row, but not one the person caused', () => {
  const wake = (n, kind) => ({ ...R, seq: { wake: n }, waking: { kind } });
  assert.deepEqual(rows(go(R, wake(1, 'start'), wake(2, 'timer'), wake(2, 'timer'), wake(3, 'person'))), ['started', 'user', 'w2']);
});

test('the same failure is said once', () => {
  const stuck = { ...R, blocker: { at: 5 } };
  assert.deepEqual(rows(go(R, stuck, stuck)), ['started', 'user', 'blocker']);
});

test('a question that waits in the run is not asked in the conversation, too', () => {
  const v = go(R);
  applyEvent(v, { type: 'approval_request', request_id: 'a' });
  applyEvent(v, { type: 'question', request_id: 'q' });
  applyEvent(v, { type: 'persistent', run: { ...R, pending: [{ live_request: 'a' }, { live_request: 'q' }] } });
  assert.deepEqual([v.approvals, v.questions], [[], []]);
});

test('a run seen for the first time while it goes on did not start just now', () => {
  assert.deepEqual(rows(go({ ...R, status: 'paused', wakes: [1] })), ['user']);
});

test('the message that wakes it', () => {
  assert.equal(isWakeText('[Wake w3] go on'), true);
  assert.equal(isWakeText('Wake up'), false);
  assert.equal(wakeIdOf('[Wake w3] go on'), 'w3');
  assert.equal(wakeIdOf(null), '');
});
