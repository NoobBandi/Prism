// The password sudo wants on a host: asked in its conversation, sent once, never kept.
import './lib/page.mjs';
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
const { cancelSudo, expectSudo, onSudoClosed, onSudoPrompt, sudoSubmit } = await import('../ui/js/ask-sudo.js');
const { getView, state } = await import('../ui/js/state.js');
const { transport } = await import('../ui/js/transport.js');

let sent;
let n = 0;
let id;
beforeEach(() => {
  state.views.clear();
  sent = [];
  id = `t${++n}`;
  transport.call = async (name, args) => void sent.push([name, args]);
});
const prompt = (more = {}) => ({ thread_id: id, request_id: 'r', kind: 'sudo', host: 'box', text: 'sudo ls /root', ...more });
const waiting = () => getView(id).approvals;
/** The part of the box that `sudoSubmit` touches, with `typed` in its field. */
const box = (typed) => {
  const field = { value: typed, focus() {}, removeAttribute() {}, setAttribute() {} };
  const el = { setAttribute() {}, dataset: {}, title: '' };
  return { field, querySelector: (s) => (s.endsWith('input') ? field : s === '.pr-ap-secret' ? null : el) };
};

test('it waits in the conversation the command belongs to', () => {
  onSudoPrompt(prompt());
  assert.deepEqual([waiting().length, waiting()[0].sudo.text], [1, 'sudo ls /root']);
  onSudoPrompt(prompt({ thread_id: null, request_id: 'x' }));
  assert.equal(waiting().length, 1);
});

test('what was typed goes out once and leaves no copy', () => {
  onSudoPrompt(prompt());
  const [item] = waiting();
  const root = box('hunter2');
  sudoSubmit(root, id, item);
  sudoSubmit(root, id, item);
  assert.deepEqual(sent, [['ssh_prompt_answer', { request_id: 'r', answer: 'hunter2' }]]);
  assert.equal(root.field.value, '');
  assert.doesNotMatch(JSON.stringify(item), /hunter2/);
});

test('an empty field sends nothing', () => {
  onSudoPrompt(prompt());
  sudoSubmit(box(''), id, waiting()[0]);
  assert.equal(sent.length, 0);
});

test('a wrong one is asked again in the same place', () => {
  onSudoPrompt(prompt());
  const [item] = waiting();
  sudoSubmit(box('x'), id, item);
  onSudoPrompt(prompt({ retry: true }));
  assert.equal(waiting().length, 1);
  assert.deepEqual([item.sudo.retry, item.sudo.busy], [true, false]);
});

test('called off, or no longer needed: the box goes', () => {
  onSudoPrompt(prompt());
  cancelSudo(id, waiting()[0]);
  assert.deepEqual(sent[0][1], { request_id: 'r', answer: null });
  assert.equal(waiting().length, 0);
  onSudoPrompt(prompt({ request_id: 'q' }));
  assert.equal(onSudoClosed('q'), true);
  assert.equal(waiting().length, 0);
  assert.equal(onSudoClosed('q'), false);
});

const allowed = () => ({ call_id: 'c', approval: { host: 'box', command: 'sudo ls /root ', asks_password: true } });

test('typed before the host asked: sent as soon as it does', () => {
  expectSudo(id, allowed());
  const [item] = waiting();
  sudoSubmit(box('early'), id, item);
  assert.equal(sent.length, 0);
  onSudoPrompt(prompt());
  assert.equal(waiting().length, 1);
  assert.deepEqual(sent[0][1], { request_id: 'r', answer: 'early' });
});

test('the host never asks: the box goes by itself', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  expectSudo(id, allowed());
  mock.timers.tick(8000);
  assert.equal(waiting().length, 0);
  mock.timers.reset();
});
