// An edit the engine turns down puts the conversation back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addUserBlock, applyEvent, guardEdit, newView, on } from '../ui/js/state.js';

const NO = { type: 'error', message: 'the message to edit does not match the conversation history' };

test('what was cut away comes back, and it is said why', async () => {
  const v = newView('t');
  addUserBlock(v, 'one');
  addUserBlock(v, 'two');
  let more = 0;
  const said = [];
  const off = on('toast', (x) => said.push(x.level));
  const refused = guardEdit(v, () => more++);
  v.blocks.length = 1;
  applyEvent(v, NO);
  off();
  assert.deepEqual(v.blocks.map((b) => b.text), ['one', 'two']);
  assert.equal(more, 1);
  assert.deepEqual(said, ['error']);
  assert.equal(await refused(1000), true);
  assert.equal(v.undoEdit, null);
});

test('accepted: nobody waits longer than asked', async () => {
  const refused = guardEdit(newView('t'));
  assert.equal(await refused(5), false);
});

test('without an edit going on it is an error like any other', () => {
  const v = newView('t');
  applyEvent(v, { ...NO, detail: 'body' });
  assert.deepEqual([v.blocks[0].level, v.blocks[0].more], ['error', 'body']);
});
