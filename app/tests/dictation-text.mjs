// node app/tests/dictation-text.mjs
import assert from 'node:assert/strict';
import { tidyChinese as tidy } from '../ui/js/dictation-text.js';

// What Apple's recogniser wrote (macOS 26, zh-TW), and what was meant.
for (const [heard, meant] of [
  ['把這兩個分支合並並且刪除舊的檔案。', '把這兩個分支合併並且刪除舊的檔案。'],
  ['要迴傳錯誤 ，然後迴到上一頁回覆使用者。', '要回傳錯誤，然後回到上一頁回覆使用者。'],
  ['匯出上個月的報錶錶格手錶不用。', '匯出上個月的報表表格手錶不用。'],
  ['資料夾裏麵有三個檔案在這裏新增一個。', '資料夾裡面有三個檔案在這裡新增一個。'],
  ['發送訊息之後 ，頭發的圖片會不見。', '發送訊息之後，頭髮的圖片會不見。'],
  ['隻要一隻貓就好 ，隻有這個需要改', '只要一隻貓就好，只有這個需要改'],
  ['係統關係圖要重新設計', '系統關係圖要重新設計'],
  ['製作一個復製按鈕恢復原本的樣子 ，重覆的就刪掉。', '製作一個複製按鈕恢復原本的樣子，重複的就刪掉。'],
  ['乾淨的環境才能測試幹嘛要這樣不要幹擾別人。', '乾淨的環境才能測試幹嘛要這樣不要干擾別人。'],
  ['批準才可以執行。範圍限製', '批准才可以執行。範圍限制'],
  ['試捲的版麵，往下捲動', '試卷的版面，往下捲動'],
  ['沖突要手動解決 ，沖水的動畫', '衝突要手動解決，沖水的動畫'],
  ['界麵的迴圈', '介面的迴圈'],
  ['週圍留白，台灣的網絡，日歷和歷史', '周圍留白，台灣的網路，日曆和歷史'],
  ['盡管如此還是要盡力', '儘管如此還是要盡力'],
]) assert.equal(tidy(heard), meant);

// Already right: stays.
for (const s of ['看著你，著作權', '通過測試的文件', '公里，這裡，哪裡', '皇后之後', '一台電腦，舞台', '他於是關於', '什麼時候', '時鐘和鍾先生', '乾杯，餅乾', '一種方法，種樹']) assert.equal(tidy(s), s);

// Spaces only beside Latin words.
assert.equal(tidy(' 重寫這個 component，然後開一個 pull request。'), '重寫這個 component，然後開一個 pull request。');
assert.equal(tidy('幫我跑 cargo test看 GitHub Actions有沒有過'), '幫我跑 cargo test 看 GitHub Actions 有沒有過');
assert.equal(tidy(''), '');
console.log('dictation-text: ok');
