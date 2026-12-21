// Simplified Chinese → Taiwan Traditional with Taiwan phrasing (OpenCC's
// s2twp), built from the opencc-js files vendored in ../vendor/opencc (only
// the dictionaries s2twp uses). Loaded on demand by zh.js — about 1.1 MB, so
// never at startup.
//
// The chain is opencc-js 1.4.2's own s2twp configuration
// (dist/esm-lib/preset/cn2t.js): normalise compatibility ideographs, segment
// with the s→t phrase dictionaries, convert s→t, then Taiwan phrases and
// variants.

import { ConverterBuilder } from '../vendor/opencc/core.js';
import CJK from '../vendor/opencc/dict/CJK_Compatibility_Ideographs.js';
import STPhrases from '../vendor/opencc/dict/STPhrases.js';
import STPhrasesRegional from '../vendor/opencc/dict/STPhrases_GeneratedFromRegionalPhrases.js';
import STCharacters from '../vendor/opencc/dict/STCharacters.js';
import TWPhrases from '../vendor/opencc/dict/TWPhrases.js';
import TWVariantsPhrases from '../vendor/opencc/dict/TWVariantsPhrases.js';
import TWVariants from '../vendor/opencc/dict/TWVariants.js';

/** A function converting a string from Simplified Chinese to Taiwan Traditional. */
export function makeS2twp() {
  return ConverterBuilder({
    from: { cn: [[STPhrases, STCharacters]] },
    to: { twp: [[TWPhrases], [TWVariantsPhrases, TWVariants]] },
    configs: {
      s2twp: {
        normalizationChain: [[CJK]],
        segmentation: [STPhrases, STPhrasesRegional],
        conversionChain: [[STPhrases, STPhrasesRegional, STCharacters], [TWPhrases, TWVariantsPhrases, TWVariants]],
      },
    },
  })({ from: 'cn', to: 'twp' });
}
