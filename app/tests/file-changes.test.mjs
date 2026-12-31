// The files a turn changed: one entry for each, whatever was done to it.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { words } from './lib/page.mjs';
const { aggregate, noteKey, restoredBackups, statHtml, totals } = await import('../ui/js/changes.js');

const c = (path, kind = 'modified', more = {}) => ({ path, kind, added: 1, removed: 1, diff: `@@ ${path}`, ...more });
const of = (...changes) => aggregate(changes.map((x) => ({ changes: [x] })));

test('several changes of a file are one, with their sums', () => {
  const [a, b, ...rest] = of(c('a'), c('b'), c('a', 'modified', { added: 4, removed: 0 }));
  assert.deepEqual([a.path, a.added, a.removed, a.diffs.length], ['a', 5, 1, 2]);
  assert.equal(b.path, 'b');
  assert.equal(rest.length, 0);
});

test('created, deleted, and both', () => {
  assert.equal(of(c('a', 'created'), c('a'))[0].kind, 'created');
  assert.equal(of(c('a'), c('a', 'deleted'))[0].kind, 'deleted');
  assert.equal(of(c('a', 'deleted'), c('a', 'created'))[0].kind, 'modified');
  assert.deepEqual(of(c('a', 'created'), c('a', 'deleted')), []);
});

test('the same path on two hosts is two files, and the first backup is kept', () => {
  const list = of(c('/etc/x', 'modified', { host: 'a', backup: 'b1' }), c('/etc/x', 'modified', { host: 'b' }), c('/etc/x', 'modified', { host: 'a', backup: 'b2' }));
  assert.deepEqual(list.map((x) => [x.host, x.backup]), [['a', 'b1'], ['b', undefined]]);
});

test('a note is followed when it moves', () => {
  const [n, ...rest] = of(
    c('Old.md', 'modified', { note: { mtime_ms: 1, version: 'v1' } }),
    c('New.md', 'modified', { note: { mtime_ms: 2, version: 'v2', from: 'Old.md' } }),
  );
  assert.equal(rest.length, 0);
  assert.deepEqual([n.path, n.note], ['New.md', { mtime_ms: 2, version: 'v1', from: 'Old.md' }]);
});

test('a note made in this turn has no older text to go back to', () => {
  const [n] = of(c('A.md', 'created', { note: { mtime_ms: 1 } }), c('A.md', 'modified', { note: { mtime_ms: 2, version: 'v1' } }));
  assert.deepEqual(n.note, { mtime_ms: 2 });
});

test('lines added and removed', () => {
  assert.deepEqual(totals([c('a'), { path: 'b' }]), { added: 1, removed: 1 });
  assert.deepEqual(totals(null), { added: 0, removed: 0 });
  assert.equal(words(statHtml(3, 2)), '+3 −2');
  assert.equal(words(statHtml(0, 2)), '−2');
  assert.equal(statHtml(0, 0), '');
});

test('what was taken back is remembered, the newest five hundred', () => {
  for (let i = 0; i < 501; i++) restoredBackups.add(`b${i}`);
  assert.deepEqual([restoredBackups.has('b0'), restoredBackups.has('b1'), restoredBackups.has('b500')], [false, true, true]);
  assert.equal(JSON.parse(localStorage.getItem('prism.restored')).length, 500);
  assert.equal(noteKey({ path: 'A.md', note: { mtime_ms: 7 } }), 'note:A.md:7');
});
