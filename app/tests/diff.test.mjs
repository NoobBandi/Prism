// Reading a unified diff.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffHtml, parseUnifiedDiff } from '../ui/js/diff.js';

const D = '--- a/x.sql\n+++ b/x.sql\n@@ -1,3 +1,3 @@ top\n one\n-two\n+TWO\n three\n';

test('lines get the numbers they have in the old and the new file', () => {
  const { rows, stats } = parseUnifiedDiff(D);
  assert.deepEqual(rows.map((r) => r.type), ['file', 'file', 'hunk', 'ctx', 'del', 'add', 'ctx']);
  assert.deepEqual(rows.slice(3).map((r) => [r.old, r.new]), [[1, 1], [2, ''], ['', 2], [3, 3]]);
  assert.deepEqual(stats, { add: 1, del: 1 });
});

test('a changed line that starts with -- or ++ is no file name', () => {
  const { rows, stats } = parseUnifiedDiff('--- a/x.sql\n+++ b/x.sql\n@@ -1 +1 @@\n--- drop table\n+++ added\n');
  assert.deepEqual(rows.slice(3).map((r) => [r.type, r.text]), [['del', '-- drop table'], ['add', '++ added']]);
  assert.deepEqual(stats, { add: 1, del: 1 });
});

test('the next file starts after the last line of a hunk', () => {
  const { rows } = parseUnifiedDiff(D + D);
  assert.equal(rows.filter((r) => r.type === 'file').length, 4);
});

test('Windows line ends, nothing at all, and the missing newline', () => {
  assert.deepEqual(parseUnifiedDiff(D.replace(/\n/g, '\r\n')), parseUnifiedDiff(D));
  assert.deepEqual(parseUnifiedDiff(null).rows, []);
  assert.equal(parseUnifiedDiff('@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file').rows.at(-1).type, 'meta');
});

test('several files each show their name and their own counts', () => {
  const { html, stats } = diffHtml('--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-c\n');
  assert.match(html.s, /new\.txt.*\+2.*−0.*old\.txt.*\+0.*−1/s);
  assert.deepEqual(stats, { add: 2, del: 1 });
});

test('hidden characters and markup are shown, not used', () => {
  const { s } = diffHtml('@@ -0,0 +1 @@\n+a\u202eb<script>\n').html;
  assert.match(s, /⟨U\+202E⟩/);
  assert.doesNotMatch(s, /<script>/);
});
