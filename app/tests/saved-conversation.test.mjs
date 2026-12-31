// A conversation opened again looks as it did.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadRecord, newView } from '../ui/js/state.js';

const user = (text, ...more) => ({ role: 'user', parts: [{ type: 'text', text }, ...more] });
const open = (rec, opts) => {
  const v = newView('t');
  loadRecord(v, rec, opts);
  return v;
};
const rows = (v) => v.blocks.map((b) => [b.kind, b.text ?? b.key ?? b.status ?? b.code]);
const text = (t) => ({ type: 'text', text: t });
const call = (id, name = 'shell') => ({ type: 'tool_call', id, name, arguments: {} });
const result = (call_id, content, is_error = false) => ({ role: 'tool', parts: [{ type: 'tool_result', call_id, content, is_error }] });

test('messages, thoughts, tools and their results', () => {
  const v = open({
    title: 'T',
    messages: [{ role: 'system', parts: [text('secret')] }, user('hi'), { role: 'assistant', parts: [{ type: 'reasoning', text: 'hm' }, text('sure'), call('a'), call('b')], stats: { total_ms: 5 } }, result('a', 'ok'), result('b', 'The user denied this tool call', true)],
    file_changes: { a: [{ path: 'x' }] },
  });
  assert.deepEqual(rows(v), [['user', 'hi'], ['reasoning', 'hm'], ['text', 'sure'], ['tool', 'ok'], ['tool', 'denied']]);
  assert.equal(v.blocks[2].stats.total_ms, 5);
  assert.deepEqual(v.blocks[3].changes, [{ path: 'x' }]);
  assert.equal(v.loaded, true);
});

test('the summary of a long conversation is a notice, not words of the person', () => {
  const v = open({ messages: [user('[Conversation summary]\nlong ago'), { role: 'assistant', parts: [text('Understood. I will continue from this summary.')] }, user('go on')] });
  assert.deepEqual(rows(v), [['notice', 'msg.summary'], ['user', 'go on']]);
});

test('pictures stay with the words they were sent with, or stand alone', () => {
  const image = { type: 'image', data: 'AAAA' };
  const v = open({ messages: [user('look', image), { role: 'user', parts: [image] }] });
  assert.deepEqual(v.blocks.map((b) => [b.text, b.images.length, b.imageMeta[0].size]), [['look', 1, 3], ['', 1, 3]]);
});

test('saved notices stand where they came, in the words of the interface', () => {
  const v = open(
    { provider: 'p', messages: [user('a'), user('b')], notices: [{ at: 2, kind: 'room', message: 'hops:Ann, Bo' }, { at: 1, kind: 'error', message: 'raw', error: { code: 'rate_limited' } }, { at: 1, kind: 'later-version' }] },
    { errorText: (e, p) => ({ text: `${p}: ${e.code}`, more: 'body' }) },
  );
  assert.deepEqual(rows(v), [['user', 'a'], ['notice', 'p: rate_limited'], ['notice', 'turn.error'], ['user', 'b'], ['notice', 'grp.room.leftHops']]);
  assert.equal(v.blocks[1].more, 'body');
  assert.equal(v.blocks[4].vars.names, 'Ann, Bo');
});

test('subagents and members have their own saved conversation', () => {
  const sub = (t) => ({ description: 'd', messages: [{ role: 'assistant', parts: [text(t)] }], reason: 'completed' });
  const v = open({ messages: [{ role: 'assistant', parts: [call('s', 'spawn_agent'), call('g', 'assign')] }], subagents: { s: sub('one'), 'g/ann': sub('two') } });
  assert.equal(v.blocks[0].sub.blocks[0].text, 'one');
  assert.equal(v.blocks[0].subReason, 'completed');
  assert.equal(v.blocks[1].members.ann.blocks[0].text, 'two');
});

test('a wake message is not the person speaking; what was said before a summary keeps its time', () => {
  const v = open({ messages: [user('[Wake w2] go on'), user('hello')], group: { earlier: [user('first')], said_at: ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'], group: { members: [] } } });
  assert.deepEqual(v.blocks.map((b) => [b.kind, b.at, b.mi]), [['user', Date.parse('2026-01-01T00:00:00Z'), undefined], ['wake', undefined, undefined], ['user', Date.parse('2026-01-02T00:00:00Z'), 1]]);
});
