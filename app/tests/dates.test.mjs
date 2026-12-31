// Dates, ages and file names.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { basename, dateFmt, debounce, fmtDate, fmtTime, timeAgo } from '../ui/js/util.js';

test('the age of a running thing', () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T12:00:00Z') });
  try {
    for (const [at, s] of [['2026-01-01T11:59:48Z', '12s'], ['2026-01-01T11:55:30Z', '4m'], ['2026-01-01T09:30:00Z', '2h'], ['2026-01-01T12:00:05Z', '0s'], ['', '0s'], [null, '0s']]) assert.equal(timeAgo(at), s);
  } finally {
    mock.timers.reset();
  }
});

test('what is no date is shown as nothing', () => {
  for (const d of ['', 'soon', undefined]) assert.equal(fmtTime(d, 'en'), '');
  assert.equal(fmtDate(new Date(2026, 0, 2), 'en', { month: 'short', day: 'numeric' }), 'Jan 2');
});

test('a formatter is made once for a language and its options', () => {
  assert.equal(dateFmt('en', { hour: '2-digit' }), dateFmt('en', { hour: '2-digit' }));
  assert.notEqual(dateFmt('en', { hour: '2-digit' }), dateFmt('zh-TW', { hour: '2-digit' }));
});

test('the last part of a path, on every system', () => {
  for (const [p, s] of [['/a/b.txt', 'b.txt'], ['/a/b/', 'b'], ['C:\\a\\b.txt', 'b.txt'], ['b', 'b'], ['/', '/'], ['', '']]) assert.equal(basename(p), s, p);
});

test('calls that come close together run once, with the last words', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const seen = [];
    const f = debounce((x) => seen.push(x), 100);
    f(1);
    mock.timers.tick(60);
    f(2);
    mock.timers.tick(99);
    assert.deepEqual(seen, []);
    mock.timers.tick(1);
    assert.deepEqual(seen, [2]);
  } finally {
    mock.timers.reset();
  }
});
