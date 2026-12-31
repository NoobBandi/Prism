// The line of numbers under a reply.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { estTokens, liveRate, statsLine, statsTip } from '../ui/js/reply-stats.js';
import { setLang } from '../ui/js/i18n.js';
import { state } from '../ui/js/state.js';

const text = (r) => r.tpl.s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const S = { tokens_per_sec: 52.34, total_ms: 12_340, tool_calls: 3 };
try { setLang('en'); } catch {}

test('tokens in streamed text: a Chinese character about one, four letters one', () => {
  assert.equal(estTokens('abcd'), 1);
  assert.equal(estTokens('中文'), 2);
  assert.equal(estTokens(null), 0);
});

test('speed first, then time and tools', () => {
  const line = text(statsLine(S));
  assert.ok(line.indexOf('52.3') < line.indexOf('12.3') && line.indexOf('12.3') < line.indexOf('3', line.indexOf('12.3') + 4), line);
  assert.equal(statsTip(S).split('\n').length, 3);
});

test('beside a bubble only the speed, rounded', () => {
  assert.match(text(statsLine(S, { compact: true })), /\b52\b/);
  assert.doesNotMatch(text(statsLine(S, { compact: true })), /12\.3|52\.3/);
});

test('nothing to say: no line', () => {
  assert.equal(statsLine(null), null);
  assert.equal(statsLine({}), null);
});

test('switched off, it still says when a reply was continued', () => {
  state.prefs.replyStats = false;
  try {
    assert.equal(statsLine(S), null);
    assert.equal(statsLine(null, { live: 5 }), null);
    assert.match(statsLine({ ...S, continuations: 2 }).tpl.s, /data-only-cont="true"/);
  } finally {
    delete state.prefs.replyStats;
  }
});

test('the live speed waits until there is something to measure', () => {
  mock.timers.enable({ apis: ['Date'], now: 10_000 });
  try {
    assert.equal(liveRate(null), null);
    assert.equal(liveRate({ liveStart: 9_800, liveTokens: 50 }), null);
    assert.equal(liveRate({ liveStart: 8_000, liveTokens: 1 }), null);
    assert.equal(liveRate({ liveStart: 8_000, liveTokens: 50 }), 25);
  } finally {
    mock.timers.reset();
  }
});
