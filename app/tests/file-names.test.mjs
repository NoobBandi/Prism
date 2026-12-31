// Names of the files a person saves: no character a system refuses.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { convTitle, fileName, isoDay, isoMinute, saveText } = await import('../ui/js/save.js');
const { state, newView, on } = await import('../ui/js/state.js');
const { transport } = await import('../ui/js/transport.js');

const day = new Date(2026, 0, 5, 9, 3);

test('a title becomes a file name with its day', () => {
  assert.equal(fileName('Plan: a/b\\c "x"?', 'md', day), 'Plan a b c x-2026-01-05.md');
  assert.equal(fileName('...hidden', 'csv', day), 'hidden-2026-01-05.csv');
  assert.equal(fileName('週報\n第一週', 'md', day), '週報 第一週-2026-01-05.md');
  assert.equal(fileName('???', 'md', day), 'Prism-2026-01-05.md');
  assert.equal(fileName('x'.repeat(90), 'md', day).length, 60 + '-2026-01-05.md'.length);
});

test('days and minutes', () => {
  assert.equal(isoDay(day), '2026-01-05');
  assert.equal(isoMinute(day), '2026-01-05 09:03');
  assert.deepEqual([isoMinute('soon'), isoMinute(null)], ['', '']);
});

test('a conversation is named by its group, its title, or nothing', () => {
  state.groups = [{ id: 'g', name: 'Team' }];
  state.threads = [{ id: 'a', title: 'Listed', group_id: null }, { id: 'b', title: 'x', group_id: 'g' }];
  assert.equal(convTitle('a'), 'Listed');
  assert.equal(convTitle('b'), 'Team');
  state.views.set('a', Object.assign(newView('a'), { title: 'Open' }));
  assert.equal(convTitle('a'), 'Open');
  assert.ok(convTitle('gone'));
});

test('saved, called off, failed', async () => {
  const said = [];
  const off = on('toast', (x) => said.push(x.level));
  transport.saveText = async () => '/Users/me/plan.md';
  assert.equal(await saveText('plan.md', 'x'), '/Users/me/plan.md');
  transport.saveText = async () => null;
  assert.equal(await saveText('plan.md', 'x'), null);
  transport.saveText = async () => { throw new Error('disk full'); };
  assert.equal(await saveText('plan.md', 'x'), null);
  assert.deepEqual(said, ['success', 'error']);
  off();
});
