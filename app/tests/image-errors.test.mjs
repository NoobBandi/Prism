// When an image fails: what to do next, from whatever the provider said.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { imageError } = await import('../ui/js/images-data.js');
const { filmError } = await import('../ui/js/images-video.js');

const next = (s) => imageError(s).next;

test('the prompt is to be changed', () => {
  for (const s of ['DataInspectionFailed', 'blocked by our content_policy', 'finish: PROHIBITED_CONTENT', 'the model returned no images', 'NO_IMAGE', 'the reference image is gone']) assert.equal(next(s), 'edit', s);
});

test('the provider is to be set up', () => {
  for (const s of ['HTTP 401 Unauthorized', 'API key not valid', 'InvalidApiKey', '402 Payment', 'Arrearage', 'insufficient_quota', 'insufficient balance']) assert.equal(next(s), 'setup', s);
});

test('it may work the next time', () => {
  for (const s of ['429 Too Many Requests', 'RESOURCE_EXHAUSTED', '500 oops', '503 overloaded', 'request timed out', 'Your organization must be verified', 'anything else', '']) assert.equal(next(s), 'retry', s);
});

test('an account problem is not taken for a busy server', () => {
  assert.notEqual(imageError('402 Payment').text, imageError('429 rate limit').text);
  assert.notEqual(imageError('500 oops').text, imageError('503 busy').text);
});

test('no JSON and no wall of text', () => {
  assert.doesNotMatch(imageError('{"code":"bad_request","message":"no"}').text, /[{}"]/);
  assert.equal(imageError('x'.repeat(500)).text.length, 181);
});

test('a video stopped by the person is no failure', () => {
  assert.equal(filmError({ status: 'canceled' }).calm, true);
  assert.notEqual(filmError({ status: 'canceled', error: 'may_be_billed' }).text, filmError({ status: 'canceled' }).text);
  assert.equal(filmError({ status: 'failed', error: '401' }).next, 'setup');
  assert.equal(filmError({ status: 'expired' }).next, 'retry');
});
