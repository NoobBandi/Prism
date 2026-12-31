// Keep working: where a run stands, in a few words.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { answerReq, groupRun, isActive, isShown, money, openPending, runStatusOf, span, statusOf } = await import('../ui/js/persist.js');
const { newView, state } = await import('../ui/js/state.js');
const { setLang } = await import('../ui/js/i18n.js');
const { transport } = await import('../ui/js/transport.js');
setLang('en');
beforeEach(() => {
  state.views.clear();
  state.persist = null;
});

const MIN = 60_000;

test('money and stretches of time', () => {
  assert.deepEqual([0, 1.234, 12, 12.34, 'x'].map(money), ['$0.00', '$1.23', '$12', '$12.3', '$0.00']);
  assert.deepEqual([-5, 4 * MIN, 72 * MIN, 120 * MIN, 72 * 60 * MIN].map(span), ['0 min', '4 min', '1 h 12 min', '2 h', '3 days']);
});

test('a run at work says for how long, from a minute on', () => {
  const now = Date.parse('2026-01-01T10:00:00Z');
  const run = { status: 'working', working_since: '2026-01-01T09:48:00Z' };
  assert.match(statusOf(run, now).text, /12 min/);
  assert.doesNotMatch(statusOf(run, Date.parse('2026-01-01T09:48:30Z')).text, /\d/);
});

test('every state has words and a tone, an unknown one nothing', () => {
  const tones = ['working', 'needs_you', 'resting', 'paused', 'done', 'stopped', 'expired'].map((status) => statusOf({ status }).tone);
  assert.deepEqual(tones, ['live', 'warn', 'calm', 'muted', 'done', 'muted', 'muted']);
  assert.equal(statusOf({ status: 'dreaming' }), null);
  assert.equal(statusOf(null), null);
});

test('several questions are counted, answered ones are not', () => {
  const run = { status: 'needs_you', pending: [{ id: 1 }, { id: 2 }, { id: 3, answer: {} }] };
  assert.equal(openPending(run).length, 2);
  assert.match(statusOf(run).text, /2/);
});

test('going on, and still on show', () => {
  assert.deepEqual(['working', 'resting', 'needs_you', 'paused', 'done', 'stopped'].map((status) => [isActive({ status }), isShown({ status })]), [[true, true], [true, true], [true, true], [false, true], [false, true], [false, false]]);
  assert.deepEqual([isActive(null), isShown(null)], [false, false]);
});

test('the state of a row: what is open, else the summary, else what was saved', () => {
  assert.equal(runStatusOf('t', 'paused'), 'paused');
  state.persist = { runs: [{ thread_id: 't', status: 'resting' }] };
  assert.equal(runStatusOf('t', 'paused'), 'resting');
  assert.equal(runStatusOf('u', 'paused'), '');
  state.views.set('t', Object.assign(newView('t'), { persistent: { status: 'working' } }));
  assert.equal(runStatusOf('t'), 'working');
});

test("a group's run is the one of its latest conversation", () => {
  state.persist = { runs: [{ thread_id: 'a', status: 'done' }, { thread_id: 'b', status: 'paused', reason: 'budget' }] };
  const { id, run } = groupRun([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  assert.deepEqual([id, run.status, run.paused.reason], ['b', 'paused', 'budget']);
  assert.deepEqual(groupRun([]), { run: null, id: null });
});

test('an answer shows at once and is sent', async () => {
  let sent;
  transport.call = async (_, args) => { sent = args.op.action; };
  state.views.set('t', Object.assign(newView('t'), { persistent: { status: 'needs_you', pending: [{ id: 'r' }, { id: 's' }] } }));
  await answerReq('t', 'r', { approve: false });
  assert.deepEqual(sent, { action: 'answer', request_id: 'r', approve: false });
  assert.deepEqual(openPending(state.views.get('t').persistent).map((p) => p.id), ['s']);
});
