// Show replies written in Simplified Chinese in Taiwan Traditional, with
// Taiwan phrasing (OpenCC s2twp, opencc-s2twp.js). Display only: what is
// stored, what a file export writes and 「複製原文」 stay as the model wrote
// them. Code blocks, inline code, URLs, file paths and command lines are
// never converted.
//
// The setting (「把簡體中文回覆顯示為台灣繁體」) defaults to on when the UI
// is in 繁體中文. Detection is a quick count of characters only Simplified
// Chinese writes against their Traditional forms, so Traditional Chinese and
// Japanese (kana) are left alone. The converter (≈1.1 MB of dictionaries) is
// loaded the first time a Simplified reply is shown with the setting on.

import { lsGet, lsSet } from './util.js';
import { getLang } from './i18n.js';
import { emit } from './state.js';

// Common characters only Simplified Chinese writes (Traditional Chinese and
// Japanese write each one differently), and their Traditional forms.
const SIMP = '们这说为时对发经过还进现么长开关见问门间车东边样观认让论设识试话语读请谁调资质应该热电听兴书买卖实满气两题习乐报场处师张极线组织纪级给结统总务专连运选远钱铁银错须顾风飞馆马鸟鱼龙个吗种从动业头码库键输换获显环项网络页创删测档册户释帮谢历达图变营节规际优产华无义亏亚传价众闭阅队阶陆难预领颜类软转较辑递逻钟链闻阳险';
const TRAD = '們這說為時對發經過還進現麼長開關見問門間車東邊樣觀認讓論設識試話語讀請誰調資質應該熱電聽興書買賣實滿氣兩題習樂報場處師張極線組織紀級給結統總務專連運選遠錢鐵銀錯須顧風飛館馬鳥魚龍個嗎種從動業頭碼庫鍵輸換獲顯環項網絡頁創刪測檔冊戶釋幫謝歷達圖變營節規際優產華無義虧亞傳價眾閉閱隊階陸難預領顏類軟轉較輯遞邏鐘鏈聞陽險';
const simpSet = new Set(SIMP);
const tradSet = new Set(TRAD);
const KANA = /[\u3040-\u30ff]/;
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const SCAN = 4000;

/** Is `text` written in Simplified Chinese? (Not Traditional, not Japanese.) */
export function isSimplified(text) {
  const s = String(text || '');
  if (!CJK.test(s)) return false;
  let simp = 0;
  let trad = 0;
  let kana = 0;
  let han = 0;
  const n = Math.min(s.length, SCAN);
  for (let i = 0; i < n; i++) {
    const c = s[i];
    if (simpSet.has(c)) simp++;
    else if (tradSet.has(c)) trad++;
    if (KANA.test(c)) kana++;
    else if (CJK.test(c)) han++;
  }
  // Japanese: kana among the characters (a Chinese text has none).
  if (kana >= 2 && kana * 20 >= han + kana) return false;
  return simp >= 2 && simp >= trad * 3;
}

/** The setting: unset means on while the UI is in 繁體中文. */
export function zhOn() {
  const v = lsGet('zhTraditional', null);
  return v == null ? getLang() === 'zh-TW' : !!v;
}

export function setZhOn(on) {
  lsSet('zhTraditional', !!on);
  emit('zh');
}

let conv = null;
let loading = null;

export const zhReady = () => !!conv;

/** Load the converter (once); 'zh-ready' is emitted when it can be used. */
export function loadZh() {
  if (conv) return Promise.resolve(true);
  if (!loading) {
    loading = import('./opencc-s2twp.js')
      .then((m) => {
        conv = m.makeS2twp();
        emit('zh-ready');
        return true;
      })
      .catch(() => {
        loading = null;
        return false;
      });
  }
  return loading;
}

/**
 * Should `text` be shown converted? (The setting is on and it is Simplified.)
 * Starts loading the converter when it isn't there yet; callers show the
 * original meanwhile and draw again on 'zh-ready'.
 */
export function wantZh(text) {
  if (!zhOn() || !isSimplified(text)) return false;
  if (!conv) loadZh();
  return true;
}

/** Cached per block: is its text Simplified? (Re-checked as it grows.) */
export function blockSimplified(b) {
  const len = b.text?.length || 0;
  if (b._zhLen !== len) {
    // While streaming, check again every few hundred characters.
    if (b._zhLen == null || !b.done || Math.abs(len - b._zhLen) > 300 || b._zhSimp === false) {
      b._zhSimp = isSimplified(b.text);
      b._zhLen = len;
    }
  }
  return !!b._zhSimp;
}

const cache = new Map();
function cvt(s) {
  if (!conv || !s || !CJK.test(s)) return s;
  let r = cache.get(s);
  if (r == null) {
    r = conv(s);
    if (cache.size > 4000) cache.clear();
    cache.set(s, r);
  }
  return r;
}

const STOP = '\\s<>"\'，。；：！？、（）「」『』【】';
// What stays as written inside prose: URLs, paths (from a root, or after an
// ASCII name), and a file name standing on its own (with the space or
// punctuation before it — no lookbehind, for older WebKit).
const KEEP = new RegExp(
  [
    `[a-z][a-z0-9+.-]*:\\/\\/[^${STOP}]+`,
    `[A-Za-z]:\\\\[^${STOP}]*`,
    `(?:~\\/|\\.{1,2}\\/|\\/)[A-Za-z0-9_.~-][^${STOP}]*`,
    `[A-Za-z0-9_.~-]+[\\/\\\\][^${STOP}]+`,
    `(?:^|[${STOP}(])[^${STOP}\\/\\\\]{1,40}\\.[A-Za-z][A-Za-z0-9]{0,7}(?![A-Za-z0-9])`,
  ].join('|'),
  'g',
);

/** Prose converted, URLs / paths / command lines (`$ …`) kept. */
export function zhProse(s) {
  if (!conv || !CJK.test(s)) return s;
  return s
    .split('\n')
    .map((line) => {
      if (/^\s*\$ /.test(line)) return line;
      let out = '';
      let at = 0;
      for (const m of line.matchAll(KEEP)) {
        out += cvt(line.slice(at, m.index)) + m[0];
        at = m.index + m[0].length;
      }
      return out + cvt(line.slice(at));
    })
    .join('\n');
}

/** Markdown source converted for copying: fenced code and `inline code` kept. */
export function zhMarkdown(md) {
  if (!conv) return md;
  let fence = '';
  return String(md || '')
    .split('\n')
    .map((line) => {
      const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (f) {
        if (!fence) fence = f[1];
        else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = '';
        return line;
      }
      if (fence || /^( {4}|\t)/.test(line)) return line;
      // Inline code spans stay; the words between them are converted.
      return line
        .split(/(`+[^`]*`+)/)
        .map((part, i) => (i % 2 ? part : zhProse(part)))
        .join('');
    })
    .join('\n');
}

/** Elements whose text is never converted: code, math, the table's tools. */
const SKIP = 'pre, code, kbd, samp, .pr-code, .pr-math, .katex, .pr-table-tools';

/** Convert the text of a rendered Markdown fragment in place (code etc. skipped). */
export function zhFragment(root) {
  if (!conv) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (CJK.test(n.nodeValue) && !n.parentElement?.closest(SKIP) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  for (const n of nodes) {
    const next = zhProse(n.nodeValue);
    if (next !== n.nodeValue) n.nodeValue = next;
  }
}
