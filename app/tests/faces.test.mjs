// The faces of group members.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COLORS, clusterHtml, facesHtml, initial, memberColor } from '../ui/js/faces.js';

const M = (id, more) => ({ id, name: id, ...more });
const order = (h) => [...h.s.matchAll(/title="([^"]*)"/g)].map((m) => m[1]);

test('the first letter, whole also for emoji and Chinese', () => {
  assert.deepEqual(['ann', '@bo', '小明', '👩‍💻 dev', 'é', '  ', null].map(initial), ['A', 'B', '小', '👩‍💻', 'É', '?', '?']);
});

test('a colour that was picked, else always the same one', () => {
  assert.equal(memberColor(M('a', { color: 'rose' })), 'rose');
  assert.ok(COLORS.includes(memberColor(M('a', { color: 'url(x)' }))));
  assert.equal(memberColor(M('a')), memberColor({ id: 'a', name: 'other' }));
  assert.ok(COLORS.includes(memberColor(null)));
});

test('the lead first, who works before the others, the rest as a number', () => {
  const list = ['a', 'b', 'c', 'd'].map((x) => M(x));
  assert.deepEqual(order(facesHtml(list, { lead: 'c' })), ['c', 'a', 'b']);
  assert.deepEqual(order(facesHtml(list, { lead: 'c', working: new Set(['d']) })), ['d', 'c', 'a']);
  assert.match(facesHtml(list).s, /\+1</);
  assert.doesNotMatch(facesHtml(list.slice(0, 3)).s, /gf-more/);
});

test('a group shows its lead and at most two more', () => {
  const list = ['a', 'b', 'c', 'd'].map((x) => M(x));
  assert.deepEqual(order(clusterHtml(list, { lead: 'd' })), ['d', 'a', 'b']);
  assert.match(clusterHtml([M('a')]).s, /data-n="1"/);
  assert.match(clusterHtml([]).s, /data-n="1"/);
});

test('names are escaped', () => assert.doesNotMatch(facesHtml([M('<img>')]).s, /<img>/));
