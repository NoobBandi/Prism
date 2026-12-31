// The rows of tools in a conversation: how each one ended.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, exitOnly, newView } from '../ui/js/state.js';

const start = (name = 'shell', call_id = 'c1') => ({ type: 'tool_call_begin', call_id, name, arguments: {} });
const end = (output, is_error = false, call_id = 'c1') => ({ type: 'tool_call_end', call_id, output, is_error });
const run = (...events) => {
  const v = newView('t');
  for (const e of events) applyEvent(v, e);
  return v.blocks.find((b) => b.kind === 'tool');
};

test('done, failed and refused', () => {
  assert.equal(run(start()).status, 'running');
  assert.equal(run(start(), end('ok')).status, 'ok');
  const failed = run(start(), end('no such file', true));
  assert.deepEqual([failed.status, failed.open], ['error', true]);
  const denied = run(start(), end('The user denied this tool call.', true));
  assert.deepEqual([denied.status, denied.open], ['denied', false]);
  assert.equal(run(start(), end('open: permission denied', true)).status, 'error');
});

test('a command that only said no is not shown as broken', () => {
  assert.equal(exitOnly('shell', 'x\n[exit code: 1; 0.1s]'), 1);
  assert.equal(exitOnly('ssh_exec', '[box] exit 2 · 0.1s\nx'), 2);
  assert.equal(exitOnly('shell', '[exit code: 0; 0.1s]'), null);
  assert.equal(exitOnly('shell', 'timed out'), null);
  assert.equal(exitOnly('read_file', '[exit code: 1; 0.1s]'), null);
  assert.equal(run(start(), end('\n[exit code: 1; 0.1s]', true)).open, false);
});

test('a call that is announced twice is one row', () => {
  const v = newView('t');
  applyEvent(v, start());
  applyEvent(v, { ...start(), arguments: { command: 'ls' } });
  assert.equal(v.blocks.length, 1);
  assert.deepEqual(v.blocks[0].args, { command: 'ls' });
});

test('the end of a call nobody began is no row', () => assert.equal(run(end('x')), undefined));

test('changed files stay with the call that changed them', () => {
  const b = run(start('apply_patch', 'a'), start('shell', 'b'), { type: 'file_changes', call_id: 'a', changes: [{ path: 'x' }] });
  assert.deepEqual(b.changes, [{ path: 'x' }]);
});
