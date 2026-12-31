// "/icon" in a group: what is asked for, and where the drawn ones show.
import './lib/page.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { iconCommand, keepPath, withIcons } = await import('../ui/js/group-icon-chat.js');
const { transport } = await import('../ui/js/transport.js');

test('the command, in both languages, with and without words', () => {
  assert.equal(iconCommand('/icon a red fox'), 'a red fox');
  assert.equal(iconCommand('/圖示 狐狸\n紅色'), '狐狸\n紅色');
  assert.equal(iconCommand('/ICON'), '');
  assert.equal(iconCommand('/icons'), null);
  assert.equal(iconCommand('make an /icon'), null);
});

test('drawn icons stand where they were asked for', async () => {
  const drawn = (ask, created_at, by) => ({ session_id: 's', generation: { status: 'done', created_at, icon: { ask, text: 'fox', by } } });
  transport.call = async () => [drawn('1', '2026-01-01T00:00:10Z'), drawn('2', '2026-01-01T00:00:30Z', 'lead')];
  const rows = [5, 20, 40].map((s) => ({ key: `r${s}`, when: Date.parse('2026-01-01T00:00:00Z') + s * 1000, seg: 0 }));
  const g = { id: 'g', members: [] };
  assert.equal(withIcons(rows, g), rows);
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(withIcons(rows, g).map((r) => r.key), ['r5', 'ic:1:me', 'ic:1', 'r20', 'ic:2', 'r40']);
  assert.deepEqual(withIcons(rows, g, rows[1].when).map((r) => r.key), ['r5', 'r20', 'ic:2', 'r40']);
});

test('which picture an icon is, until another is chosen', () => {
  const kept = () => JSON.parse(localStorage.getItem('prism.groupIconFrom'));
  keepPath('g', '/a.png');
  keepPath('h', '/b.png');
  keepPath('g', null);
  assert.deepEqual(kept(), { h: '/b.png' });
});
