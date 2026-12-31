// Splitting a pasted command line into words, as a shell does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../ui/js/shellwords.js';

test('spaces separate words, quotes hold them together', () => {
  assert.deepEqual(words('  npx   -y pkg '), ['npx', '-y', 'pkg']);
  assert.deepEqual(words(`echo "two words" 'and three more'`), ['echo', 'two words', 'and three more']);
  assert.deepEqual(words(`--name="My server"`), ['--name=My server']);
});

test('an empty quoted word is a word', () => {
  assert.deepEqual(words(`cmd "" ''`), ['cmd', '', '']);
  assert.deepEqual(words('   '), []);
});

test('a backslash takes the next character as it is', () => {
  assert.deepEqual(words('my\\ folder'), ['my folder']);
  assert.deepEqual(words('"say \\"hi\\""'), ['say "hi"']);
  assert.deepEqual(words("'no \\escape'"), ['no \\escape']);
  assert.deepEqual(words('"a \\n stays"'), ['a \\n stays']);
});

test('a line that ends in a backslash goes on with the next one', () => {
  assert.deepEqual(words('claude mcp add \\\n  git'), ['claude', 'mcp', 'add', 'git']);
});

test('Windows paths keep their backslashes', () => {
  assert.deepEqual(words('C:\\Tools\\server.exe --port 1', { win: true }), ['C:\\Tools\\server.exe', '--port', '1']);
  assert.deepEqual(words('C:\\Tools\\x', { win: false }), ['C:Toolsx']);
});
