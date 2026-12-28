// What recognisers do to Chinese, mended (GPL-3.0-only). Apple's writes
// Traditional one character at a time (合並, 迴傳, 報錶, 裏麵). Through Simplified
// and back by whole words (OpenCC's s2tw, from the dictionaries vendored for
// zh.js) it comes out right; the wording stays as spoken. Then the spaces: none
// between Chinese characters, one beside Latin words.

import { ConverterBuilder } from '../vendor/opencc/core.js';
import STPhrases from '../vendor/opencc/dict/STPhrases.js';
import STCharacters from '../vendor/opencc/dict/STCharacters.js';
import TWVariantsPhrases from '../vendor/opencc/dict/TWVariantsPhrases.js';
import TWVariants from '../vendor/opencc/dict/TWVariants.js';

const taiwan = ConverterBuilder({
  from: { cn: [[STPhrases, STCharacters]] },
  to: { tw: [[TWVariantsPhrases, TWVariants]] },
  configs: { s2tw: { segmentation: [STPhrases], conversionChain: [[STPhrases, STCharacters], [TWVariantsPhrases, TWVariants]] } },
})({ from: 'cn', to: 'tw' });

// Traditional → Simplified, by character.
const simple = new Map();
const pairs = (d) => d.split('|').map((p) => p.split(' '));
for (const [s, tr] of pairs(STCharacters)) simple.set(tr, s);
// (A character with several Traditional forms has only one of them there; the others are in the words.)
for (const [s, tr] of pairs(STPhrases)) {
  const [a, b] = [[...s], [...tr]];
  if (a.length === b.length) b.forEach((c, i) => c !== a[i] && !simple.has(c) && simple.set(c, a[i]));
}
simple.set('麪', '面');
for (const [tr, tw] of pairs(TWVariants)) if (simple.has(tr)) simple.set(tw, simple.get(tr));
for (const c of '乾覆讚') simple.delete(c); // right as heard; back they would come wrong (乾坤, 覆蓋)

// Words the dictionaries leave as they are.
const WORDS = [['臺', '台'], ['重覆', '重複'], ['界面', '介面'], ['回圈', '迴圈'], ['網絡', '網路']];

const HAN = /\p{Script=Han}/u;
const WIDE = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
const LATIN = /[\p{Script=Latin}\p{N}]/u;

/** Tidy text in Taiwan's characters from what was heard. */
export function tidyChinese(text) {
  let s = taiwan([...text].map((c) => simple.get(c) || c).join(''));
  for (const [a, b] of WORDS) s = s.replaceAll(a, b);
  let out = '';
  let prev = '';
  let gap = false;
  for (const c of s) {
    if (/\s/.test(c)) {
      gap = true;
      continue;
    }
    if (prev && ((HAN.test(prev) && LATIN.test(c)) || (LATIN.test(prev) && HAN.test(c)) || (gap && !WIDE.test(prev) && !WIDE.test(c)))) out += ' ';
    out += c;
    prev = c;
    gap = false;
  }
  return out;
}
