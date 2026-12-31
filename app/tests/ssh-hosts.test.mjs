// SSH hosts: which ones a conversation has, and how they are.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { attachedIds, connectHost, draftHosts, hostState, labelOf, loadHosts, onSshEvent, setAttached, stateText, statusOf, toggleAttached, toneOf } = await import('../ui/js/hosts.js');
const { emit, newView, state } = await import('../ui/js/state.js');
const { transport } = await import('../ui/js/transport.js');

let sent;
beforeEach(() => {
  sent = [];
  transport.call = async (name, args) => void sent.push([name, args]);
  Object.assign(state, { activeId: null, view: 'home', projects: [{ id: 'p', cwd: '/w', ssh_hosts: ['box'] }], cwd: '/w', noFolder: false });
  state.draft.ssh_hosts = null;
  state.views.clear();
  hostState.list = [{ id: 'box', label: 'My box' }];
  hostState.status.clear();
});

test('names and dots', () => {
  assert.deepEqual([labelOf('box'), labelOf('gone')], ['My box', 'gone']);
  assert.deepEqual([toneOf('box'), toneOf('gone')], ['off', 'missing']);
  onSshEvent({ type: 'ssh_status', host: 'box', state: 'connected' });
  assert.equal(toneOf('box'), 'ok');
  onSshEvent({ type: 'ssh_status', host: 'box', state: 'failed', error: { code: 'auth_failed' } });
  assert.equal(toneOf('box'), 'bad');
  assert.notEqual(stateText('box'), stateText('gone'));
});

test('until the list is there, no host is called missing', () => {
  hostState.list = null;
  assert.equal(toneOf('box'), 'off');
});

test("a new conversation has its project's hosts, until others are picked", async () => {
  assert.deepEqual(draftHosts(), ['box']);
  await toggleAttached('two', true);
  assert.deepEqual(attachedIds(), ['box', 'two']);
  await toggleAttached('box', false);
  assert.deepEqual(attachedIds(), ['two']);
  assert.equal(sent.length, 0);
  emit('cwd');
  assert.deepEqual(draftHosts(), ['box']);
  state.noFolder = true;
  assert.deepEqual(draftHosts(), []);
});

test('an open conversation is told, each host once', async () => {
  state.activeId = 't';
  state.views.set('t', Object.assign(newView('t'), { session: { ssh_hosts: [] } }));
  await setAttached(['box', 'box']);
  assert.deepEqual(attachedIds(), ['box']);
  assert.deepEqual(sent[0], ['submit', { thread_id: 't', op: { type: 'set_hosts', hosts: ['box'] } }]);
});

test('connecting: a failure is a state, not a crash', async () => {
  transport.call = async () => { throw new Error('refused'); };
  assert.equal((await connectHost('box')).state, 'failed');
  assert.equal(statusOf('box').error.message, 'refused');
  transport.call = async () => ({ host: 'box', state: 'connected' });
  assert.equal((await connectHost('box')).state, 'connected');
});

test('a list that cannot be read keeps the one there was', async () => {
  transport.call = async () => { throw new Error('no'); };
  await loadHosts();
  assert.deepEqual([hostState.error, hostState.list.length], ['no', 1]);
  transport.call = async () => [{ id: 'a', status: { host: 'a', state: 'connected' } }];
  await loadHosts();
  assert.deepEqual([hostState.error, toneOf('a')], ['', 'ok']);
});
