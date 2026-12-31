// Word of finished work: only when it is worth it, only to somebody who isn't looking.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
// The window is behind another one.
globalThis.document = new Proxy(globalThis.document, { get: (d, k) => (k === 'hasFocus' ? () => false : k === 'hidden' ? false : d[k]) });
const { LONG_MS, initNotify, notifyOn, setNotify, tellFilm } = await import('../ui/js/notify.js');
const { emit, newView, on, state } = await import('../ui/js/state.js');
const { transport } = await import('../ui/js/transport.js');

let sent = [];
let opened = [];
let bridge;
transport.kind = 'tauri';
transport.call = async (name, a) => { if (name === 'app_notify') sent.push(a); };
transport.on = (fn) => { bridge = fn; };
initNotify({ openThread: (id) => opened.push(id) });

beforeEach(() => {
  sent = [];
  opened = [];
  setNotify(true);
  state.views.clear();
  state.activeId = null;
  Object.assign(state, { threads: [{ id: 'a', title: 'Fix the build' }], settingsOpen: false });
});
const worked = (ms, more = {}) => state.views.set('a', Object.assign(newView('a'), { turnStartedAt: Date.now() - ms, ...more }));
const done = (reason = 'completed') => emit('turn-complete', { id: 'a', reason });

test('long work is told, a quick answer is not', () => {
  worked(LONG_MS + 1000);
  done();
  assert.deepEqual([sent.length, sent[0].title, sent[0].thread_id], [1, 'Fix the build', 'a']);
  sent = [];
  worked(1000);
  done();
  assert.equal(sent.length, 0);
});

test('stopped by the person, or a run that tells for itself: nothing', () => {
  worked(60_000);
  done('interrupted');
  worked(60_000, { persistent: { status: 'resting' } });
  done();
  assert.equal(sent.length, 0);
});

test('a failure reads differently from success', () => {
  worked(60_000);
  done();
  done('error');
  assert.notEqual(sent[0].body, sent[1].body);
});

test('that it waits for somebody is said once, until they have looked', () => {
  emit('attention', { id: 'a', kind: 'approve' });
  emit('attention', { id: 'a', kind: 'approve' });
  assert.equal(sent.length, 1);
  state.activeId = 'a';
  emit('active');
  emit('attention', { id: 'a', kind: 'answer' });
  assert.equal(sent.length, 2);
});

test('switched off: not a word', () => {
  setNotify(false);
  assert.equal(notifyOn(), false);
  worked(60_000);
  done();
  tellFilm({ session: 's', title: 'cat', kind: 'done', text: 'Ready' });
  assert.equal(sent.length, 0);
});

test('a click opens what it was about', () => {
  let image;
  on('open-image', (id) => { image = id; });
  bridge({ event: { type: 'notification_click', thread_id: 'a' } });
  bridge({ thread_id: 'b', event: { type: 'notification_click', thread_id: 'b' } });
  bridge({ event: { type: 'notification_click', image_id: 'i' } });
  assert.deepEqual([opened, image], [['a'], 'i']);
});
