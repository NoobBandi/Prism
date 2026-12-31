// The open note: saved while it is written, and nobody's words are lost when its file changes.
import './lib/page.mjs';
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
const { noteKeeper } = await import('../ui/js/docs/note.js');
const { transport } = await import('../ui/js/transport.js');

let disk; // the file: { text, mtime_ms }
let saves;
let fail;
let mine; // what stands in the editor
let keep;
beforeEach(async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  disk = { text: 'old', mtime_ms: 1 };
  saves = [];
  fail = null;
  mine = 'old';
  transport.call = async (name, a) => {
    if (name === 'docs_read') return { path: a.path, eol: '\n', readonly: false, ...disk };
    saves.push([name, a]);
    if (name === 'docs_keep') return null;
    if (fail) throw new Error(fail);
    if (a.expected_mtime_ms != null && a.expected_mtime_ms !== disk.mtime_ms) throw new Error('changed_on_disk');
    disk = { text: a.text, mtime_ms: disk.mtime_ms + 1 };
    return { path: a.path, mtime_ms: disk.mtime_ms };
  };
  keep = noteKeeper({ text: () => mine, changed() {}, theirs: (now) => { mine = now.text; }, saved() {} });
  await keep.open('A.md');
});
afterEach(() => mock.timers.reset());
const type = (text) => {
  mine = text;
  keep.typed();
};
const settle = async () => { for (let i = 0; i < 20; i++) await null; };
const after = async (ms) => {
  mock.timers.tick(ms);
  await settle();
};

test('saved when the typing pauses, once', async () => {
  type('one');
  await after(700);
  type('two');
  await after(700);
  assert.equal(saves.length, 0);
  await after(100);
  assert.deepEqual([saves.length, disk.text, keep.note.status], [1, 'two', 'saved']);
});

test('somebody who never pauses is saved all the same', async () => {
  for (let i = 0; i < 11; i++) {
    type(`word ${i}`);
    await after(500);
  }
  assert.ok(saves.length >= 1);
});

test('not in the middle of a composition', async () => {
  type(null);
  await after(800);
  assert.equal(saves.length, 0);
  mine = '你好';
  await after(800);
  assert.equal(disk.text, '你好');
});

test('a full disk is tried again', async () => {
  fail = 'no space left';
  type('new');
  await after(800);
  assert.deepEqual([keep.note.status, keep.note.problem, keep.note.error], ['unsaved', '', 'no space left']);
  fail = null;
  await after(15_000);
  assert.deepEqual([disk.text, keep.note.status], ['new', 'saved']);
});

test('changed elsewhere while nothing was written: the new text comes in', async () => {
  disk = { text: 'theirs', mtime_ms: 9 };
  await keep.seen({ mtime_ms: 9 });
  assert.deepEqual([mine, keep.note.problem], ['theirs', '']);
});

test('changed on both sides: nothing is written over until the person says', async () => {
  type('mine');
  disk = { text: 'theirs', mtime_ms: 9 };
  await after(800);
  assert.deepEqual([keep.note.problem, disk.text, mine], ['changed', 'theirs', 'mine']);
  type('mine, more');
  await after(20_000);
  assert.equal(disk.text, 'theirs');
  await assert.rejects(keep.open('B.md'), /unsaved/);
  await keep.keepMine();
  assert.deepEqual([disk.text, saves.at(-1)[1].keep, keep.note.problem], ['mine, more', true, '']);
});

test('or theirs is taken, and mine is kept as an old version', async () => {
  type('mine');
  disk = { text: 'theirs', mtime_ms: 9 };
  await keep.seen({ mtime_ms: 9 });
  await keep.takeTheirs();
  assert.deepEqual(saves.find(([n]) => n === 'docs_keep')[1], { path: 'A.md', text: 'mine' });
  assert.deepEqual([mine, keep.note.status, keep.note.problem], ['theirs', 'saved', '']);
});

test('its file is gone', async () => {
  await keep.seen(undefined);
  assert.equal(keep.note.problem, 'removed');
});

test('the next note opens when this one is safe', async () => {
  type('last words');
  await keep.open('B.md');
  assert.deepEqual([saves[0][1].path, saves[0][1].text, keep.note.path], ['A.md', 'last words', 'B.md']);
});
