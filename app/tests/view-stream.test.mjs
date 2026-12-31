// A conversation built from the engine's events: words, thoughts and numbers.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { addUserBlock, applyEvent, newView } from '../ui/js/state.js';

const feed = (v, ...events) => events.map((e) => applyEvent(v, typeof e === 'string' ? { type: 'text_delta', delta: e } : e));
const seen = (v) => v.blocks.map((b) => [b.kind, b.text, b.done]);

test('pieces of a text are one block until something else comes', () => {
  const v = newView('t');
  feed(v, 'Hel', 'lo', { type: 'reasoning_delta', delta: 'hm' }, 'again', { type: 'assistant_message_complete' });
  assert.deepEqual(seen(v), [['text', 'Hello', true], ['reasoning', 'hm', true], ['text', 'again', true]]);
});

test('what a person says ends the text before it', () => {
  const v = newView('t');
  feed(v, 'a');
  addUserBlock(v, 'wait', { imageMeta: [{ name: 'x.png', size: 1 }] });
  feed(v, 'b');
  assert.deepEqual(seen(v).map((x) => x[0]), ['text', 'user', 'text']);
  assert.equal(v.blocks[1].imageMeta[0].name, 'x.png');
});

test('each change of a block raises its number, so only it is drawn again', () => {
  const v = newView('t');
  feed(v, 'a');
  const [b] = v.blocks;
  const { id, rev } = b;
  feed(v, 'b');
  assert.equal(b.id, id);
  assert.ok(b.rev > rev);
});

test('the numbers of a reply go on its last text, not on an older one', () => {
  const v = newView('t');
  feed(v, { type: 'turn_started' }, 'first', { type: 'token_usage', total: {}, reply: { total_ms: 1 } }, { type: 'reasoning_delta', delta: 'x' }, { type: 'token_usage', total: {}, reply: { total_ms: 2 } });
  assert.equal(v.blocks[0].stats.total_ms, 1);
  assert.equal(v.lastReply.total_ms, 2);
});

test('the speed is counted from the first word of the step', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const v = newView('t');
    feed(v, { type: 'turn_started' });
    mock.timers.tick(5000);
    feed(v, 'a');
    mock.timers.tick(2000);
    feed(v, { type: 'token_usage', last: { output_tokens: 100 }, total: {} });
    assert.equal(v.rate, 50);
    assert.equal(v.liveTokens, 0);
  } finally {
    mock.timers.reset();
  }
});

test('the size of the context stays known when an event leaves it out', () => {
  const v = newView('t');
  feed(v, { type: 'session_configured', context_window: 200_000 }, { type: 'token_usage', total: {}, context_tokens: 9 }, { type: 'compacted', tokens_before: 9, tokens_after: 3 });
  assert.equal(v.usage.context_window, 200_000);
  assert.equal(v.usage.context_tokens, 3);
  assert.equal(v.blocks.at(-1).key, 'notice.compacted');
});

test('an event nobody knows changes nothing', () => {
  const v = newView('t');
  assert.deepEqual(applyEvent(v, { type: 'from_the_future' }), { blocks: false });
  assert.deepEqual(v.blocks, []);
});
