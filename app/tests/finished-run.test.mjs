// What a run that kept working shows of its checks, and why it is stuck.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { words } from './lib/page.mjs';
const { pendingHtml, persistMarkHtml, verificationHtml, wakeHtml, toggleOpen } = await import('../ui/js/persist-rows.js');
const { setLang, t } = await import('../ui/js/i18n.js');
setLang('en');

const command = (name, last) => ({ name, kind: 'command', command: name, last });
const judged = { name: 'Reads well', kind: 'judgement' };

test('checks that passed, failed and never ran', () => {
  const s = words(verificationHtml({ reviewed: true, checks: [command('test', { passed: true, detail: 'exit 0' }), command('lint', { passed: false, detail: 'exit 1' }), command('build'), judged] }));
  assert.match(s, /✓ test exit 0 ✗ lint exit 1 · build ✓ Reads well/);
  assert.ok(s.includes(t('kw.fin.reviewed')));
});

test('a review with open issues never reads as passed', () => {
  const s = words(verificationHtml({ checks: [judged], unresolved: ['No docs', '<b>x</b>'], repairs: 2 }));
  assert.match(s, /✗ Reads well/);
  assert.match(s, /No docs/);
  assert.ok(!s.includes(t('kw.fin.reviewed')) && !s.includes(t('kw.fin.rounds', { n: 2 })), s);
  assert.equal(verificationHtml(null), '');
});

test('why it is stuck, from the lines it left', () => {
  const s = words(persistMarkHtml({ key: 'k', persist: 'blocker', blocker: 'Trying to: ship it\nFails at: cargo test\n- attempt 1: cleaned\n- attempt 2: updated' }));
  assert.match(s, /ship it .*cargo test .*cleaned updated/);
});

test('a wake says what it cost, and opens to its notes', () => {
  const it = { key: 'w1', t: Date.now(), log: { why: { kind: 'timer' }, steps: 6, cost_usd: 0.04 }, notes: ['Looked at CI'] };
  assert.match(words(wakeHtml(it, null)), /6 .*\$0\.04/);
  assert.doesNotMatch(words(wakeHtml(it, null)), /Looked at CI/);
  toggleOpen('wake', 'w1');
  assert.match(words(wakeHtml(it, null)), /Looked at CI/);
});

test('only open requests are shown, a hidden character written out', () => {
  const view = { id: 't', persistent: { pending: [{ id: 'r1', kind: 'approval', from: 'x', summary: 'rm \u202efdp.txt' }, { id: 'r2', kind: 'question', from: 'x', summary: 'Which port?', answer: {} }] } };
  const s = pendingHtml(view, () => 'Ada').s;
  assert.match(s, /⟨U\+202E⟩/);
  assert.match(s, /Ada/);
  assert.doesNotMatch(s, /Which port/);
  assert.equal(pendingHtml({ persistent: { pending: [] } }, () => ''), '');
});
