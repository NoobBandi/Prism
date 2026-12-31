// What a pasted server leaves to fill in, and which values are secrets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holeName, holesIn, parseServers, secretName } from '../ui/js/mcp-target.js';

test('placeholders in the ways they are written', () => {
  for (const s of ['YOUR_API_KEY', '${input:token}', '${env:TOKEN}', '${TOKEN}', '<folder>', 'your-token-here', 'xxxx']) assert.equal(holesIn(s).length, 1, s);
  for (const s of ['', null, 'sk-live-1', 'https://x.dev/a', 'your', 'a<b', 'xxx']) assert.deepEqual(holesIn(s), [], String(s));
});

test('a placeholder says what it stands for', () => {
  assert.equal(holeName('${input:github_token}'), 'github_token');
  assert.equal(holeName('YOUR_API_KEY'), 'API_KEY');
  assert.equal(holeName('<folder>'), 'folder');
});

test('a value left open is blank and named', () => {
  const { items: [it] } = parseServers('{"a":{"command":"x","env":{"KEY":"YOUR_KEY","DOTS":"...","MODE":"fast","NONE":""}}}');
  assert.deepEqual(it.missing, ['KEY', 'DOTS', 'NONE']);
  assert.deepEqual(it.server.env, { KEY: '', DOTS: '', MODE: 'fast', NONE: '' });
});

test('names of secrets', () => {
  for (const k of ['API_KEY', 'GITHUB_TOKEN', 'db_password', 'Authorization', 'GH_PAT', 'DATABASE_URL', 'SENTRY_DSN']) assert.equal(secretName(k), true, k);
  for (const k of ['MODE', 'PATH', 'BASE_URL', 'PATTERN', 'folder']) assert.equal(secretName(k), false, k);
});
