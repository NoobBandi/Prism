// Subagents and group members have their own conversation on the row that started them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, findBlock, groupStatusOf, newView } from '../ui/js/state.js';

const begin = (call_id, name) => ({ type: 'tool_call_begin', call_id, name, arguments: {} });
const text = (delta) => ({ type: 'text_delta', delta });
const feed = (...events) => {
  const v = newView('t');
  for (const e of events) applyEvent(v, e);
  return v;
};

test('a subagent speaks on its own row', () => {
  const v = feed(begin('s', 'spawn_agent'), { type: 'subagent', call_id: 's', event: { type: 'turn_started' } }, { type: 'subagent', call_id: 's', event: text('found it') });
  assert.equal(v.blocks.length, 1);
  assert.equal(v.blocks[0].sub.blocks[0].text, 'found it');
  assert.equal(v.blocks[0].sub.running, true);
});

test('one that never said it ended is ended with the turn', () => {
  const v = feed(begin('s', 'spawn_agent'), { type: 'subagent', call_id: 's', event: { type: 'turn_started' } }, { type: 'turn_complete', reason: 'interrupted' });
  assert.equal(v.blocks[0].sub.running, false);
  assert.equal(v.blocks[0].subReason, 'interrupted');
});

test('members of a group are kept apart', () => {
  const say = (member, delta) => ({ type: 'group_member', call_id: 'a', member, event: text(delta) });
  const v = feed(begin('a', 'assign'), say('ann', 'one'), say('bo', 'two'), say('ann', ' more'));
  const { members } = v.blocks[0];
  assert.equal(members.ann.blocks[0].text, 'one more');
  assert.equal(members.bo.blocks[0].text, 'two');
  const inner = members.bo.blocks[0];
  assert.deepEqual(findBlock(v, inner.id), { b: inner, parent: v.blocks[0] });
});

test('events for a row that is not there are left out', () => {
  assert.deepEqual(feed({ type: 'subagent', call_id: 'x', event: text('a') }, { type: 'group_member', call_id: 'x', member: 'm', event: text('b') }).blocks, []);
  assert.deepEqual(findBlock(newView('t'), 99), { b: null, parent: null });
});

test('the state of members in a saved group, from the last run only', () => {
  const s = groupStatusOf({
    group: { members: [{ id: 'ann' }, { id: 'bo' }, { id: 'cy' }] },
    run: { index: 2 },
    assignments: [{ id: '1', run: 1, member: 'cy', status: 'completed' }, { id: '2', run: 2, member: 'ann', status: 'failed' }, { id: '3', run: 2, member: 'ann', status: 'completed' }, { id: '4', run: 2, member: 'bo', status: 'failed' }],
  });
  assert.deepEqual(s.members.map((m) => m.state), ['done', 'failed', 'idle']);
  assert.equal(s.assignments.length, 3);
});
