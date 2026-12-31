// A provider's error in plain words, with what helps.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { codeify, describeError, errorDetailText, errorLine, isShellCommand, locationAdvice, parseErr, serverName, stLabel } = await import('../ui/js/providers/core.js');
const { setLang, t } = await import('../ui/js/i18n.js');
setLang('en');

test('an error comes as an object, as JSON or as words', () => {
  const e = { code: 'timeout' };
  assert.equal(parseErr(e), e);
  assert.deepEqual(parseErr('{"code":"timeout"}'), e);
  assert.deepEqual(parseErr(new Error('{"code":"timeout"}')), e);
  assert.deepEqual(parseErr('no route'), { code: 'other', message: 'no route' });
  assert.deepEqual(parseErr('{"x":1}'), { code: 'other', message: '{"x":1}' });
});

test('a code nobody knows never shows its raw text as the title', () => {
  const d = describeError({ code: 'weird_new_one', message: 'stack trace' });
  assert.equal(d.title, t('perr.other'));
  assert.equal(d.detail, 'stack trace');
});

test('a wrong key: where to get one', () => {
  const d = describeError({ code: 'auth_failed', key_url: 'https://x.dev/keys' });
  assert.equal(d.link.href, 'https://x.dev/keys');
  assert.equal(describeError({ code: 'auth_failed' }).link, null);
});

test('how long to wait, when the provider says', () => {
  assert.match(describeError({ code: 'rate_limited', retry_after_secs: 42 }).hint, /42/);
  assert.equal(describeError({ code: 'rate_limited' }).hint, t('perr.hint.retryLater'));
});

test('a server that cannot be reached: advice for where it runs', () => {
  assert.equal(locationAdvice('lan', 'ollama'), t('perr.adv.lanOllama'));
  assert.notEqual(locationAdvice('lan', 'vllm'), locationAdvice('lan', 'ollama'));
  assert.notEqual(locationAdvice('local', 'ollama'), locationAdvice('local', 'something'));
  assert.equal(locationAdvice(null), '');
  assert.equal(describeError({ code: 'connection_refused' }, { location: 'lan', server: 'ollama' }).hint, t('perr.adv.lanOllama'));
});

test('a pasted terminal command is told apart from a bad address', () => {
  assert.equal(isShellCommand({ code: 'invalid_url', detail: 'Terminal command: ollama run x' }), true);
  assert.equal(isShellCommand({ code: 'invalid_url', detail: 'no host' }), false);
  assert.notEqual(describeError({ code: 'invalid_url', detail: 'terminal command: x' }).hint, describeError({ code: 'invalid_url' }).hint);
});

test('one line has no backticks, the rich text has code', () => {
  assert.doesNotMatch(errorLine({ code: 'connection_refused' }, { location: 'lan', server: 'ollama' }), /`/);
  assert.equal(codeify('run `a<b`').s, 'run <code>a&lt;b</code>');
});

test('details: codes first, JSON indented, the status not twice', () => {
  const text = errorDetailText({ code: 'bad_request', status: 400, provider: 'p', detail: 'http 400: {"error":{"message":"no"}}' });
  assert.match(text, /^code: bad_request · HTTP 400 · provider: p\n\n\{\n/);
  assert.doesNotMatch(text, /http 400:/);
  assert.equal(errorDetailText({ code: 'timeout' }), '');
});

test('names of servers and states', () => {
  assert.deepEqual([serverName('lmstudio'), serverName('mine'), serverName(null)], ['LM Studio', 'mine', '']);
  assert.equal(stLabel('never_heard'), t('pv.st.error'));
});
