// Which replies are in Simplified Chinese, and what of them is converted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockSimplified, isSimplified, loadZh, zhMarkdown, zhProse, zhReady } from '../ui/js/zh.js';

test('Simplified, not Traditional, Japanese or English', () => {
  assert.equal(isSimplified('这个问题我们可以这样处理'), true);
  for (const s of ['這個問題我們可以這樣處理', '資料庫的邏輯和遞迴', 'この問題は会社の経済に関する資料です', '国', 'hello', '', null]) assert.equal(isSimplified(s), false, String(s));
});

test('a few Simplified words quoted in a Traditional text change nothing', () => {
  assert.equal(isSimplified('簡體的「软件」在這裡說成軟體，還有「网络」說成網路，這樣對讀者來說會比較順，問題也會變少'), false);
});

test('a reply that grows is looked at again', () => {
  const b = { text: 'Hello', done: false };
  assert.equal(blockSimplified(b), false);
  b.text = '这个问题我们可以这样处理';
  assert.equal(blockSimplified(b), true);
});

test('until the dictionaries are there, the text stays', () => {
  assert.equal(zhReady(), false);
  assert.equal(zhProse('软件'), '软件');
});

test('words become those used in Taiwan', async () => {
  assert.equal(await loadZh(), true);
  assert.equal(zhProse('这个软件的默认设置'), '這個軟體的預設設定');
});

test('addresses, paths, file names and commands stay as written', async () => {
  await loadZh();
  for (const s of ['https://例子.com/软件', '~/项目/软件', './软件/设置', '$ cd 软件']) assert.equal(zhProse(s), s);
  assert.equal(zhProse('打开 设置.json 软件'), '開啟 设置.json 軟體');
});

test('code in Markdown stays, the text around it changes', async () => {
  await loadZh();
  assert.equal(zhMarkdown('软件 `软件`\n```\n软件\n```\n    软件\n软件'), '軟體 `软件`\n```\n软件\n```\n    软件\n軟體');
});
