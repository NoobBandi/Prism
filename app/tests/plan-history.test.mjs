// The plans of a conversation, out of the calls that wrote them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planDone, planHistory } from '../ui/js/plans.js';

const user = (id, text) => ({ id, kind: 'user', text });
const plan = (id, steps, more = {}) => ({ id, kind: 'tool', name: 'update_plan', args: { items: Object.entries(steps).map(([step, status]) => ({ step, status })) }, ...more });
const say = (v) => planHistory(v).map((g) => `${g.turn}:${g.updates}:${planDone(g)}/${g.items.length}:${g.state}`);

test('updates of one plan are one plan', () => {
  assert.deepEqual(say({ blocks: [user(1, 'go'), plan(2, { a: 'pending', b: 'pending' }), plan(3, { a: 'done', b: 'in progress' })], running: true }), ['1:2:1/2:active']);
});

test('the same steps in a later turn go on with it, others start a new one', () => {
  assert.deepEqual(say({ blocks: [user(1, 'go'), plan(2, { a: 'done', b: 'pending' }), user(3, 'continue'), plan(4, { a: 'done', b: 'done' }), user(5, 'now'), plan(6, { x: 'pending', y: 'pending' })] }), ['1:2:2/2:done', '3:1:0/2:paused']);
});

test('a finished plan and a different one in the same turn are two', () => {
  assert.deepEqual(say({ blocks: [user(1, 'go'), plan(2, { a: 'completed' }), plan(3, { x: 'pending' })] }), ['1:1:1/1:done', '1:1:0/1:paused']);
});

test('one that was left is stopped; failed and unreadable calls count for nothing', () => {
  const v = { blocks: [user(1, 'go'), plan(2, { a: 'pending' }), plan(3, { q: 'done' }, { status: 'error' }), { id: 4, kind: 'tool', name: 'update_plan', args: '{broken' }, user(5, 'other'), plan(6, { z: 'pending' })] };
  assert.deepEqual(say(v), ['1:1:0/1:stopped', '2:1:0/1:paused']);
});

test('the plan the conversation has now is the truth for the last one', () => {
  const v = { blocks: [user(1, 'go'), plan(2, { a: 'pending', b: 'pending' })], plan: [{ step: 'a', status: 'completed' }, { step: 'b', status: 'completed' }] };
  assert.deepEqual(say(v), ['1:1:2/2:done']);
  assert.deepEqual(say({ blocks: [], plan: [{ step: 'a', status: 'pending' }] }), ['0:1:0/1:paused']);
  assert.deepEqual(planHistory(null), []);
});
