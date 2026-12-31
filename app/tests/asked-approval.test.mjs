// What a request for approval shows: all of it, and nothing that hides or misleads.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { words } from './lib/page.mjs';
const { askedHtml } = await import('../ui/js/approval.js');

const shown = (approval, tool) => askedHtml(approval, tool).s;

test('characters that turn text round or cannot be seen are written out', () => {
  const s = shown({ kind: 'command', command: 'echo \u202egnp.exe\u202c a\u200bb', cwd: '/w' }, 'shell');
  assert.match(s, /⟨U\+202E⟩/);
  assert.match(s, /⟨U\+200B⟩/);
  assert.doesNotMatch(s, /[\u202a-\u202e\u200b]/);
});

test('a command is text, not markup', () => {
  const s = shown({ kind: 'command', command: '<img src=x onerror=alert(1)>', cwd: '/w' }, 'shell');
  assert.doesNotMatch(s, /<img/);
  assert.match(s, /&lt;img/);
});

test('a page to be read: its host, and the whole address', () => {
  const s = words(shown({ kind: 'other', description: 'fetch https://a.dev.evil.example/x?y=1' }, 'web_fetch'));
  assert.match(s, /a\.dev\.evil\.example/);
  assert.match(s, /\/x\?y=1/);
});

test('a kind nobody knows is still shown in full', () => {
  assert.match(words(shown({ kind: 'new_kind', target: 'prod-db' }, 'x')), /prod-db/);
});
