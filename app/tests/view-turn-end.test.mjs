// When a turn ends, nothing in it keeps running or waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, newView } from '../ui/js/state.js';

const begin = (call_id, name = 'shell') => ({ type: 'tool_call_begin', call_id, name, arguments: {} });
const run = (...events) => {
  const v = newView('t');
  const hints = events.map((e) => applyEvent(v, e));
  return { v, hint: hints.at(-1) };
};
const ask = { type: 'approval_request', request_id: 'r', call_id: 'c', approval: { kind: 'shell' } };

test('a call waits while a person is asked', () => {
  const { v } = run({ type: 'turn_started' }, begin('c'), ask);
  assert.equal(v.blocks[0].status, 'awaiting');
  assert.equal(v.approvals.length, 1);
});

test('stopped by the person, or by a failure', () => {
  for (const [reason, status, level] of [['interrupted', 'denied', 'warning'], ['error', 'error', 'error']]) {
    const { v, hint } = run({ type: 'turn_started' }, begin('c'), ask, { type: 'question', request_id: 'q' }, { type: 'turn_complete', reason });
    assert.equal(v.running, false);
    assert.equal(v.blocks[0].status, status);
    assert.deepEqual([v.approvals, v.questions], [[], []]);
    assert.deepEqual([v.blocks.at(-1).key, v.blocks.at(-1).level], [`turn.${reason}`, level]);
    assert.equal(hint.turnComplete, reason);
  }
});

test('a turn that went well says nothing', () => {
  const { v } = run({ type: 'turn_started' }, { type: 'text_delta', delta: 'hi' }, { type: 'turn_complete', reason: 'completed' });
  assert.deepEqual(v.blocks.map((b) => [b.kind, b.done]), [['text', true]]);
});

test('the same question asked again is one question', () => {
  const { v } = run({ type: 'question', request_id: 'q' }, { type: 'question', request_id: 'q' });
  assert.equal(v.questions.length, 1);
});

test('the first checkpoint of a turn undoes it, not the one a restore makes', () => {
  const cp = (id, label) => ({ type: 'checkpoint_created', checkpoint: { id, label } });
  assert.equal(run({ type: 'turn_started' }, cp('a', 'before restore'), cp('b', 'x'), cp('c', 'y')).v.turnCheckpoint, 'b');
  assert.equal(run(cp('a', 'x')).v.turnCheckpoint, null);
});
