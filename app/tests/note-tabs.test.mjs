// The tabs of the Documents page, and days in a date field.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { words } from './lib/page.mjs';
const { tabIcon, tabName, tabsHtml } = await import('../ui/js/docs/tabs.js');
const { dayOf } = await import('../ui/js/docs/calendar.js');

const tab = (id, path, kind = 'note') => ({ id, path, kind });

test('a tab is named after what is in it', () => {
  assert.equal(tabName(tab(1, 'Work/Plan.md')), 'Plan');
  assert.equal(tabName(tab(2, 'a/cat.png', 'picture')), 'cat.png');
  assert.notEqual(tabName(tab(3, '')), '');
  assert.deepEqual([tabIcon(tab(1, 'x', 'graph')), tabIcon(tab(1, 'x', 'picture')), tabIcon(tab(1, 'x'))], ['graph', 'image', 'file']);
});

test('two notes with one title say where they are', () => {
  const one = tab(1, 'Work/Plan.md');
  const alone = words(tabsHtml([one, tab(2, 'Home/Other.md')], one));
  assert.doesNotMatch(alone, /Work/);
  const both = words(tabsHtml([one, tab(2, 'Home/Plan.md')], one));
  assert.match(both, /Plan Work .*Plan Home/);
});

test('a name with markup in it stays a name', () => {
  const t1 = tab(1, '<img src=x onerror=y>.md');
  assert.doesNotMatch(tabsHtml([t1], t1).s, /<img/);
});

test('a date is only one that exists', () => {
  const d = dayOf(' 2026-02-28 ');
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate()], [2026, 1, 28]);
  for (const s of ['2026-02-30', '2026-13-01', 'soon', '']) assert.equal(dayOf(s), null, s);
  assert.ok(dayOf('2028-02-29'));
});
