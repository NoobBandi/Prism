// The Prism logo: an open book, and the light that rises from its fold in every
// colour. The picture is the app icon's; js/home-mark.js draws the book again, by
// hand and moving, on a new conversation.

import { raw } from './util.js';

/** The app icon, cropped to its rounded square. */
export function brandMark(size = 18) {
  return raw(`<img src="assets/logo.webp" width="${size}" height="${size}" alt="" draggable="false">`);
}
