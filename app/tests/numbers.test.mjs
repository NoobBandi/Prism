// Tokens, money and time as they are shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtDuration, fmtTokens, fmtUsd } from '../ui/js/util.js';

const table = (f, rows) => rows.forEach(([v, s]) => assert.equal(f(v), s, String(v)));

test('tokens', () => table(fmtTokens, [[0, '0'], [999, '999'], [1000, '1.0K'], [12345, '12.3K'], [100000, '100K'], [1_000_000, '1.0M'], [12_000_000, '12M'], [null, '—'], ['x', '—']]));
test('tokens just under a million are not "1000K"', () => table(fmtTokens, [[999_999, '1.0M'], [99_999, '100K'], [999.7, '1.0K'], [9_999_999, '10M']]));
test('dollars', () => table(fmtUsd, [[0, '$0'], [0.0012, '$0.0012'], [0.25, '$0.250'], [1.5, '$1.50'], [null, '—'], [NaN, '—']]));
test('durations', () => table(fmtDuration, [[null, ''], [850, '850ms'], [1500, '1.5s'], [12_300, '12s'], [61_000, '1m1s'], [3_600_000, '60m0s']]));
test('durations never show 60 seconds', () => table(fmtDuration, [[59_700, '1m0s'], [119_800, '2m0s']]));
