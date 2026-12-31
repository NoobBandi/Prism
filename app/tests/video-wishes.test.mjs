// What is asked of a video model, what it costs and how long it takes.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { costText, fitVideo, isActive, learnFilm, lengths, sinceText, usualText } = await import('../ui/js/images-video.js');
const { state } = await import('../ui/js/state.js');

const caps = { tiers: [{ id: '720P', usd: 0.1, usd_silent: 0.05 }, { id: '1080P' }], tier: '720P', ratios: ['16:9'], audio: true, seconds: { min: 4, max: 12, start: 5, only: [4, 8, 12], between: 8 } };

test('lengths: a list or a range, shorter between two frames', () => {
  assert.deepEqual(lengths(caps), { min: 4, max: 12, only: [4, 8, 12] });
  assert.deepEqual(lengths(caps, 2), { min: 4, max: 8, only: [4, 8] });
  assert.equal(lengths({ seconds: { min: 2, max: 10 } }).only, null);
});

test('wishes become what the model takes', () => {
  assert.deepEqual(fitVideo({ tier: '4K', ratio: '1:1', seconds: 99 }, caps), { tier: '720P', ratio: 'auto', seconds: 12, audio: true });
  assert.equal(fitVideo({}, caps).seconds, 4);
  assert.equal(fitVideo({ seconds: 7 }, caps).seconds, 8);
  assert.equal(fitVideo({ seconds: 6.6 }, { ...caps, seconds: { min: 2, max: 10, start: 5 } }).seconds, 7);
  assert.equal(fitVideo({ audio: false }, caps).audio, false);
  assert.equal(fitVideo({ audio: false }, { ...caps, audio: false }).audio, true);
});

test('the price: by the second, less without sound, nothing where unknown', () => {
  const model = { price: 'listed', caps };
  assert.match(costText(model, { tier: '720P', seconds: 8, audio: true }), /0\.80/);
  assert.match(costText(model, { tier: '720P', seconds: 8, audio: false }), /0\.40/);
  assert.equal(costText(model, { tier: '1080P', seconds: 8, audio: true }), '');
  assert.equal(costText({ price: null, caps }, { tier: '720P', seconds: 8 }), '');
  assert.ok(costText({ price: 'plan', caps }, {}));
});

test('how long it takes is learned here: the middle of the last ten', () => {
  state.videoModels = [{ id: 'm', caps: { minutes: [1, 3] } }];
  assert.match(usualText('m', '720P', 8), /1.*3/);
  for (const min of [9, 2, 4]) learnFilm({ status: 'done', elapsed_ms: min * 60_000, model: 'm', tier: '720P', seconds: 8 });
  learnFilm({ status: 'failed', elapsed_ms: 1, model: 'm', tier: '720P', seconds: 8 });
  assert.match(usualText('m', '720P', 8), /4/);
  for (let i = 0; i < 10; i++) learnFilm({ status: 'done', elapsed_ms: 60_000, model: 'm', tier: '720P', seconds: 8 });
  assert.equal(JSON.parse(localStorage.getItem('prism.videoTimes'))['m|720P|8'].length, 10);
  assert.equal(usualText('nobody', '720P', 8), '');
});

test('time gone by, and whether it goes on', () => {
  assert.match(sinceText(72_000), /1\D+12/);
  assert.match(sinceText(3_720_000), /1\D+2/);
  assert.match(sinceText(-5), /0/);
  assert.equal(isActive({ kind: 'video', status: 'queued' }), true);
  assert.equal(isActive({ kind: 'video', status: 'done' }), false);
  assert.equal(isActive({ kind: 'image', status: 'running' }), false);
});
