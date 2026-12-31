// Background processes belong to the command that started them; the bus that tells the pages.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, attachJobs, emit, getView, newView, on, state } from '../ui/js/state.js';

test('a process shows on its command, and only a change draws it again', () => {
  const v = newView('t');
  applyEvent(v, { type: 'tool_call_begin', call_id: 'c', name: 'shell', arguments: {} });
  const job = { id: 'j', call_id: 'c', status: 'running' };
  applyEvent(v, { type: 'background', job });
  attachJobs(v);
  const [b] = v.blocks;
  assert.equal(b.job, job);
  const { rev } = b;
  attachJobs(v);
  assert.equal(b.rev, rev);
  applyEvent(v, { type: 'background', job: { ...job, status: 'exited' } });
  attachJobs(v);
  assert.ok(b.rev > rev);
});

test('a listener that fails does not keep the others from hearing', () => {
  const log = mock.method(console, 'error', () => {});
  const heard = [];
  const offs = [on('x', () => { throw new Error('no'); }), on('x', (d) => heard.push(d))];
  emit('x', 1);
  offs.forEach((off) => off());
  emit('x', 2);
  log.mock.restore();
  assert.deepEqual(heard, [1]);
  assert.equal(log.mock.callCount(), 1);
});

test('a conversation has one view', () => {
  assert.equal(getView('same'), getView('same'));
  assert.equal(getView(null), null);
});

test('a model that refused pictures is remembered as one that sees none', () => {
  state.models.set('p', { models: [{ id: 'm', supports_images: true }] });
  const v = newView('t');
  applyEvent(v, { type: 'images_refused', provider: 'p', model: 'm', count: 2 });
  assert.equal(state.models.get('p').models[0].supports_images, false);
  assert.deepEqual(v.blocks[0].vars, { model: 'm', n: 2 });
});
