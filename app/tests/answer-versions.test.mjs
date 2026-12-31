// Answers made again: which one is shown, and going back and forth.
import './lib/page.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { adjustNote, canRegen, isLatest, showVersion, stepVersion, turnOf, versionInfo } = await import('../ui/js/regen.js');
const { newView } = await import('../ui/js/state.js');
const { transport } = await import('../ui/js/transport.js');
const { setLang } = await import('../ui/js/i18n.js');
setLang('en');

let v;
let first;
let last;
beforeEach(() => {
  transport.call = async () => ({});
  first = { kind: 'user', text: 'one' };
  last = { kind: 'user', text: 'two' };
  v = Object.assign(newView('t'), { blocks: [first, { kind: 'text', text: 'a' }, last, { kind: 'reasoning' }, { kind: 'text', text: 'new' }] });
  last.replies = { current: { n: 3, adjust: 'concise' }, live: 3, others: [{ n: 1, blocks: [{ kind: 'text', text: 'oldest' }] }, { n: 2, adjust: 'rephrase', blocks: [{ kind: 'text', text: 'older' }] }] };
});
const shown = () => v.blocks.slice(3).map((b) => b.text ?? b.kind);

test('a turn is a prompt with what answers it', () => {
  assert.deepEqual(turnOf(v, first).blocks.length, 1);
  assert.deepEqual([isLatest(v, first), isLatest(v, last)], [false, true]);
  assert.deepEqual(turnOf(v, {}).blocks, []);
});

test('only the latest answer can be made again, and not while something works', () => {
  assert.deepEqual([canRegen(v, last), canRegen(v, first), canRegen(v, null)], [true, false, false]);
  assert.equal(canRegen({ ...v, running: true }, last), false);
  assert.equal(canRegen({ ...v, group: {} }, last), false);
  assert.equal(canRegen({ ...v, persistent: { status: 'resting' } }, last), false);
  v.blocks.push({ kind: 'wake' });
  assert.equal(canRegen(v, last), false);
});

test('"3 of 3", and nothing where there is one', () => {
  assert.deepEqual(versionInfo(last), { i: 3, n: 3, ns: [1, 2, 3], live: 3 });
  assert.equal(versionInfo(first), null);
  assert.equal(versionInfo({ replies: { current: { n: 1 }, others: [] } }), null);
});

test('another version takes its place, and this one is kept', async () => {
  await stepVersion(v, last, -1);
  assert.deepEqual(shown(), ['older']);
  assert.deepEqual(versionInfo(last).i, 2);
  await showVersion(v, last, 3);
  assert.deepEqual(shown(), ['reasoning', 'new']);
  assert.deepEqual(last.replies.others.map((o) => o.n), [1, 2]);
});

test('no step past the ends, none while it answers', async () => {
  await stepVersion(v, last, 1);
  await showVersion(v, last, 9);
  assert.deepEqual(shown(), ['reasoning', 'new']);
  v.running = true;
  await showVersion(v, last, 1);
  assert.deepEqual(shown(), ['reasoning', 'new']);
});

test('how it was asked for is noted', () => {
  assert.match(adjustNote(last), /Shorter/);
  assert.equal(adjustNote({ replies: { current: { adjust: 'made_up' } } }), '');
  assert.equal(adjustNote(first), '');
});
