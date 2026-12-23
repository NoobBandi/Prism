// The Prism logo: a soft white prism and two sheets of coloured paper lying over
// it. Where they overlap, a new colour: each overlap is one shape clipped to the
// other. Every piece of a shape, clip paths too, carries its class (lg-stone,
// lg-coral, lg-blue), so giving them all the same transform moves the shape and
// the colours stay right. The same shapes as assets/logo.svg (the app icon).

import { raw } from './util.js';

const STONE = 'M402.5 219.4 C371.6 240.7 335.4 312.8 317.3 347.6 C293 394.1 270.3 438.6 249.5 486.9 C233.5 524 202.9 596.9 222 635.3 C243.7 678.7 322.2 673.8 364.1 675.2 C414.8 676.9 468 687 518.6 684.5 C572.6 681.9 624.5 652.4 618.2 591.7 C613.5 547.2 584.7 488.2 568.3 445.4 C550.1 398 531.9 347.7 509.9 301.9 C492.8 266.4 450.5 186.3 402.5 219.4 Z';
const CORAL = 'M784.6 518.6 C768.3 558.4 736.3 600.6 693.9 613.8 C649.5 627.5 600.8 607.9 569.1 575.9 C536.9 543.3 521.2 497.2 516.7 452.2 C512.1 407 519.2 358.2 553.2 325.2 C586 293.4 638.3 284.6 681.2 297.2 C724.3 309.8 761 346.3 780.5 385.9 C801.6 428.6 802.6 474.7 784.6 518.6 Z';
const BLUE = 'M743.6 688.3 C735.3 734 689.9 766.8 649.7 784.1 C605.3 803.1 558 805.6 512 790.5 C468.6 776.2 425.2 746.5 406.5 703.3 C388.4 661.7 393.7 605.3 423.4 570.1 C454.7 533 505.2 522.8 551.6 524.8 C598.5 526.7 645.5 540.1 683.3 568.6 C719.1 595.7 752.2 641.2 743.6 688.3 Z';

/** The mark's inside. `id` keeps its clip paths apart from another copy's. */
function sheets(id, stoneFill) {
  const stone = (fill) => `<path class="lg-stone" d="${STONE}" fill="${fill}"/>`;
  const coral = (fill) => `<path class="lg-coral" d="${CORAL}" fill="${fill}"/>`;
  const blue = (fill) => `<path class="lg-blue" d="${BLUE}" fill="${fill}"/>`;
  const def = (n, shape) => `<clipPath id="${id}-${n}">${shape}</clipPath>`;
  const within = (n, inside) => `<g clip-path="url(#${id}-${n})">${inside}</g>`;
  return `<defs>${def('s', stone('#000'))}${def('c', coral('#000'))}${def('b', blue('#000'))}</defs>`
    + stone(stoneFill) + coral('#E27A60') + blue('#6B9DD2')
    + within('s', coral('#E7AF58') + blue('#7FB490'))
    + within('c', blue('#4F5F96') + within('b', stone('#3E7F78')));
}

/** The app icon, cropped to its rounded square. */
export const brandMark = (size = 18) => raw(`<svg width="${size}" height="${size}" viewBox="100 100 824 824" aria-hidden="true"><rect x="100" y="100" width="824" height="824" rx="186" fill="#232A38"/>${sheets('pr-bm', '#F4EEE2')}</svg>`);

/** The mark alone, its prism in the text colour. */
export const bareMark = (id) => `<svg viewBox="200 196 614 620" role="img" aria-label="Prism">${sheets(id, 'currentColor')}</svg>`;
