// Keep working: the limits of a run, and what is left of them.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { chatLimitDefaults, dollars, hoursLabel, limitsChipText } = await import('../ui/js/keep-chip.js');
const { kwMoneyText, kwMoneyTip, kwNoMoney, kwTimeLeft, kwVerifyText, restUntil, verificationFor } = await import('../ui/js/persist-rows.js');
const { setLang } = await import('../ui/js/i18n.js');
setLang('en');

test('where a chat starts: the settings, else ten dollars and a day', () => {
  assert.deepEqual(chatLimitDefaults(null), { max_cost_usd: 10, deadline_hours: 24, no_spend_limit: false });
  assert.deepEqual(chatLimitDefaults({ persistent: { max_cost_usd: '25', deadline_hours: 5.6 } }), { max_cost_usd: 25, deadline_hours: 6, no_spend_limit: false });
  assert.equal(chatLimitDefaults({ persistent: { max_cost_usd: -1 } }).max_cost_usd, 10);
  assert.ok(chatLimitDefaults({ persistent: { deadline_hours: 1e9 } }).deadline_hours < 1e9);
});

test('the chip only says what differs', () => {
  const def = { max_cost_usd: 10, deadline_hours: 24, no_spend_limit: false };
  assert.equal(limitsChipText(def, def), '');
  assert.equal(limitsChipText({ ...def, max_cost_usd: 20, deadline_hours: 72 }, def), `$20 · ${hoursLabel(72)}`);
  assert.equal(limitsChipText({ ...def, max_cost_usd: 20 }, def, true), '');
  assert.doesNotMatch(limitsChipText({ ...def, max_cost_usd: 20, no_spend_limit: true }, def), /\$/);
  assert.deepEqual([dollars(2.5), dollars(10), dollars(null)], ['$2.5', '$10', '$0']);
  assert.match(hoursLabel(24), /24/);
  assert.match(hoursLabel(72), /3/);
});

test('money in the row: of a limit, without one, or none at all', () => {
  const run = { spent: { cost_usd: 0.42 }, budget: { max_cost_usd: 10 } };
  assert.equal(kwMoneyText(run), '$0.42 / $10');
  assert.equal(kwMoneyText(run, true), '');
  assert.equal(kwMoneyText({ ...run, budget: { no_spend_limit: true } }), '$0.42 spent');
  assert.match(kwMoneyTip({ ...run, budget: { max_cost_usd: 10, max_cost_per_day_usd: 3 } }), /\$3/);
  assert.deepEqual([kwNoMoney(run), kwNoMoney(run, true), kwNoMoney({ budget: { no_spend_limit: true } })], [false, true, true]);
});

test('the time left, coarse, and nothing once it is up', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const left = (iso) => kwTimeLeft({ deadline_at: iso }, now);
  assert.match(left('2026-01-04T00:00:00Z'), /3 days/);
  assert.match(left('2026-01-01T22:50:00Z'), /23 h/);
  assert.match(left('2026-01-01T01:20:00Z'), /1 h 20 min/);
  assert.equal(left('2026-01-01T00:00:20Z'), '');
  assert.equal(kwTimeLeft(null, now), '');
});

test('where checking stands', () => {
  const say = (state, more = {}) => kwVerifyText({ status: 'working', verify: { state, ...more } });
  assert.match(say('repairing', { attempt: 2 }), /2/);
  assert.notEqual(say('checking'), say('reviewing'));
  assert.equal(say('verified'), '');
  assert.ok(kwVerifyText({ status: 'done', verify: { state: 'verified' } }));
  assert.equal(kwVerifyText({ status: 'paused', verify: { state: 'checking' } }), '');
});

test('a rest ends when its result says; a check belongs to its own summary', () => {
  assert.equal(restUntil({ output: 'Resting until 15:00 (2026-01-01T15:00:00Z).' }), Date.parse('2026-01-01T15:00:00Z'));
  assert.equal(restUntil({ output: 'Resting.' }), 0);
  const run = { finished: { summary: 'all done', verification: { reviewed: true } } };
  assert.equal(verificationFor(run, 'all done').reviewed, true);
  assert.equal(verificationFor(run, 'something else'), null);
});
