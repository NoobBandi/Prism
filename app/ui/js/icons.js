// Icons: Prism's animated icon set (vendor/prism/animated-icons.js) where it has
// the glyph, plus a few extra line icons in the same 24px / 1.8 stroke style.

import { raw, modelBrand } from './util.js';
import { LOGOS } from './logos.js';
import { makerLogo } from './maker-logos.js';

const EXTRA = {
  download: '<path d="M12 4v11"/><path d="m7 10.5 5 5 5-5"/><path d="M5 19.5h14"/>',
  // Subagents: one agent handing work to three.
  agents: '<circle cx="12" cy="5.5" r="2.3"/><circle cx="5" cy="18.5" r="2.3"/><circle cx="12" cy="18.5" r="2.3"/><circle cx="19" cy="18.5" r="2.3"/><path d="M12 7.8v8.4M10.7 7.4 6.2 16.4M13.3 7.4l4.5 9"/>',
  // Prism refraction: one beam in, three spectral beams out (light → image).
  'prism-ray': '<path d="M10.4 4.8 17.4 18.2H3.4Z"/><path d="M1.4 13.4 6.9 11.9"/><path d="M14.2 11 21.6 8.4" stroke="var(--p1,#4c8df6)"/><path d="M15.1 12.8 21.6 12.6" stroke="var(--p3,#d96570)"/><path d="M16 14.6 21.6 16.8" stroke="var(--p4,#f2b84b)"/>',
  // Magic wand with three glints.
  wand: '<path d="m4 20 11.2-11.2"/><path d="m13.6 7.2 1.6-1.6a1.5 1.5 0 0 1 2.1 0l1.1 1.1a1.5 1.5 0 0 1 0 2.1l-1.6 1.6"/><path d="M6 3.5v3M4.5 5h3"/><path d="M18.5 14v3M17 15.5h3"/><path d="M11 3v2M10 4h2"/>',
  // Filled smooth four-point sparkle (single star, no outline).
  'spark-fill': '<path fill="currentColor" stroke="none" d="M12 2.5c.3 0 .5.2.6.5.9 4.3 3.4 6.8 7.9 7.9.3.1.5.3.5.6s-.2.5-.5.6c-4.5 1.1-7 3.6-7.9 7.9-.1.3-.3.5-.6.5s-.5-.2-.6-.5c-.9-4.3-3.4-6.8-7.9-7.9-.3-.1-.5-.3-.5-.6s.2-.5.5-.6c4.5-1.1 7-3.6 7.9-7.9.1-.3.3-.5.6-.5Z"/>',
  'folder-plus': '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2.2h7.4a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><path d="M12 11v5M9.5 13.5h5"/>',
  code: '<path d="m8 8-4 4 4 4"/><path d="m16 8 4 4-4 4"/><path d="m13.5 5-3 14"/>',
  scissors: '<circle cx="6" cy="6" r="2.6"/><circle cx="6" cy="18" r="2.6"/><path d="M8.2 7.6 20 18M8.2 16.4 20 6"/>',
  clipboard: '<rect x="6" y="4.5" width="12" height="16" rx="2.2"/><path d="M9.5 4.5V4a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 4v.5"/>',
  'select-all': '<path d="M4 7V5.5A1.5 1.5 0 0 1 5.5 4H7M17 4h1.5A1.5 1.5 0 0 1 20 5.5V7M20 17v1.5a1.5 1.5 0 0 1-1.5 1.5H17M7 20H5.5A1.5 1.5 0 0 1 4 18.5V17"/><path d="M8.5 9.5h7M8.5 14.5h5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="9.5" r="1.6"/><path d="m4 17 4.6-4.6a1.5 1.5 0 0 1 2.1 0L15 16.7"/><path d="m13.5 15.2 1.8-1.8a1.5 1.5 0 0 1 2.1 0L20.5 16.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  more: '<circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none"/>',
  copy: '<rect x="8.5" y="8.5" width="12" height="12" rx="2.5"/><path d="M15.5 8.5V6a2.5 2.5 0 0 0-2.5-2.5H6A2.5 2.5 0 0 0 3.5 6v7A2.5 2.5 0 0 0 6 15.5h2.5"/>',
  pencil: '<path d="M4 20h4L19.3 8.7a2.1 2.1 0 0 0-3-3L5 17v3Z"/><path d="m14.5 7.5 3 3"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2.2h7.4a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/>',
  bold: '<path d="M7.500 5h5.200a3.500 3.500 0 0 1 0 7H7.500Z"/><path d="M7.500 12h6a3.500 3.500 0 0 1 0 7h-6Z"/>',
  italic: '<path d="M10.500 5h7M6.500 19h7M14.200 5 9.800 19"/>',
  underline: '<path d="M7 4.5V11a5 5 0 0 0 10 0V4.5M5.5 20h13"/>',
  'clear-format': '<path d="M6.5 5h12M13 5l-1.4 6M10.6 15l-1 4.500M4 4l16 16"/>',
  quote: '<path d="M5 6v12"/><path d="M9.500 8h10M9.500 12h10M9.500 16h6"/>',
  strike: '<path d="M4 12h16"/><path d="M16.500 8.200C16 6.300 14.400 5 12.100 5 9.600 5 7.800 6.300 7.800 8.300c0 1 .4 1.700 1 2.300"/><path d="M7.500 15.600c.5 2.100 2.200 3.400 4.600 3.400 2.600 0 4.400-1.300 4.400-3.400 0-.4-.1-.8-.2-1.100"/>',
  heading: '<path d="M6.5 5v14M17.5 5v14M6.5 12h11"/>',
  'list-numbered': '<path d="M10.5 6.5H20M10.5 12H20M10.5 17.5H20"/><path d="M4.3 5.4 5.6 4.8v4M4.2 15.9c.3-.8 2.2-.9 2.2.3 0 .9-2.2 1.6-2.2 3h2.3"/>',
  calendar: '<rect x="4" y="5.5" width="16" height="14.5" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
  'check-square': '<rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="m8.3 12.2 2.6 2.6 4.9-5.3"/>',
  bulb: '<path d="M9.3 16.6c0-1.3-.6-2-1.4-2.9A5.7 5.7 0 0 1 12 4a5.7 5.7 0 0 1 4.1 9.7c-.8.9-1.4 1.6-1.4 2.9Z"/><path d="M9.8 19.8h4.4"/>',
  rule: '<path d="M3.5 12h17"/><path d="M6 6.5h12M6 17.5h12" opacity=".4"/>',
  table: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9.8h17M3.5 14.6h17M10 9.8v9.7"/>',
  book: '<path d="M12 6.8C10.3 5.5 7.6 4.9 4 5v13c3.6-.1 6.3.5 8 1.8 1.7-1.3 4.4-1.9 8-1.8V5c-3.6-.1-6.3.5-8 1.8Z"/><path d="M12 6.8v13"/>',
  file: '<path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5Z"/><path d="M14 3.5v5h5"/>',
  'file-edit': '<path d="M13 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h4"/><path d="M13 3.5v5h5"/><path d="m14.5 19.5 5.2-5.2a1.6 1.6 0 0 0-2.3-2.3l-5.2 5.2-.6 2.9Z"/>',
  // A server: two stacked units with a status light each (SSH hosts).
  server: '<rect x="3.8" y="4" width="16.4" height="7" rx="2"/><rect x="3.8" y="13" width="16.4" height="7" rx="2"/><circle cx="7.6" cy="7.5" r="1" fill="currentColor" stroke="none"/><circle cx="7.6" cy="16.5" r="1" fill="currentColor" stroke="none"/><path d="M11.5 7.5h5M11.5 16.5h5"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m7.5 9.5 3 2.5-3 2.5"/><path d="M12.5 15h4"/>',
  // Two lines, and a new one below them.
  'insert-below': '<path d="M4.500 5h15M4.500 9.500h15"/><path d="M12 13.500v6.500M8.750 16.750h6.500"/>',
  list: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle cx="4.8" cy="6.5" r=".9"/><circle cx="4.8" cy="12" r=".9"/><circle cx="4.8" cy="17.5" r=".9"/>',
  'list-checks': '<path d="m3.8 6.6 1.6 1.6 2.8-3"/><path d="m3.8 15.6 1.6 1.6 2.8-3"/><path d="M11.5 7h8.5M11.5 16h8.5"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  'check-circle': '<circle cx="12" cy="12" r="8.5"/><path d="m8.4 12.3 2.5 2.5 4.8-5"/>',
  'x-circle': '<circle cx="12" cy="12" r="8.5"/><path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6"/>',
  ban: '<circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/>',
  circle: '<circle cx="12" cy="12" r="7.5"/>',
  'circle-dot': '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/>',
  blocks: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/><path d="M17 4v6M14 7h6"/>',
  search: '<circle cx="10.8" cy="10.8" r="6.3"/><path d="m15.6 15.6 4.4 4.4"/>',
  'git-branch': '<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="7.5" r="2"/><path d="M6.5 7.5v9M17.5 9.5c0 4-5 3.5-9.6 7.4"/>',
  undo: '<path d="M9 14 4.5 9.5 9 5"/><path d="M4.5 9.5h9.8a5.2 5.2 0 0 1 0 10.4H11"/>',
  history: '<path d="M3.4 11a8.8 8.8 0 1 1 2 6.2"/><path d="M3.2 6.8V11h4.2"/><path d="M12 7.4V12l3.1 1.9"/>',
  shield: '<path d="M12 3.2 5 6v5.6c0 4.3 3 8 7 9.2 4-1.2 7-4.9 7-9.2V6Z"/>',
  'shield-check': '<path d="M12 3.2 5 6v5.6c0 4.3 3 8 7 9.2 4-1.2 7-4.9 7-9.2V6Z"/><path d="m9 12 2.2 2.2 4-4.2"/>',
  'shield-alert': '<path d="M12 3.2 5 6v5.6c0 4.3 3 8 7 9.2 4-1.2 7-4.9 7-9.2V6Z"/><path d="M12 8.5v4M12 15.8h.01"/>',
  hammer: '<path d="m14.5 12.5-8 8a1.8 1.8 0 0 1-2.5-2.5l8-8"/><path d="m17.6 15.1 3.4-3.4-1.6-1.6-.9.9-2.6-2.6.9-.9L13.4 4H10l3.6 3.6-2.8 2.8 2.8 2.8Z"/>',
  compass: '<circle cx="12" cy="12" r="8.5"/><path d="m15.6 8.4-2.2 5-5 2.2 2.2-5Z"/>',
  languages: '<path d="M4 5.5h8M8 3.5v2M10.5 5.5c-.7 3.6-3 6.6-6.5 8.5"/><path d="M6 9.5c1 1.8 2.6 3.2 4.5 4"/><path d="m12.5 20.5 4-9 4 9M13.9 17.5h5.2"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m10.9 12.1 8.6-8.6M16.5 6.5l2 2M14.5 8.5l1.5 1.5"/>',
  plug: '<path d="M9 3.5v4M15 3.5v4"/><path d="M6.5 7.5h11v3.2a5.5 5.5 0 0 1-11 0Z"/><path d="M12 16.2v4.3"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.6-4.4L3.5 9"/><path d="M3.5 4.5V9H8"/><path d="M4 13a8 8 0 0 0 14.6 4.4l1.9-2.4"/><path d="M20.5 19.5V15H16"/>',
  trash: '<path d="M4.5 7h15"/><path d="M9.5 7V4.8h5V7"/><path d="M6.5 7l.9 12a1.8 1.8 0 0 0 1.8 1.6h5.6a1.8 1.8 0 0 0 1.8-1.6l.9-12"/>',
  edit: '<path d="M4 20h4.2L19 9.2a2.1 2.1 0 0 0-3-3L5.2 17 4 20Z"/>',
  pin: '<path d="M9 3.5h6M10 3.5v5.2L7 12.5h10l-3-3.8V3.5M12 12.5v8"/>',
  bell: '<path d="M6.5 9.8a5.5 5.5 0 0 1 11 0c0 5 2 6.7 2 6.7h-15s2-1.7 2-6.7Z"/><path d="M10.3 19.5a1.9 1.9 0 0 0 3.4 0"/>',
  // Keep working: the ∞ toggle, a rest, pause and resume.
  infinity: '<path d="M8.3 8.7c-2 0-3.6 1.5-3.6 3.3s1.6 3.3 3.6 3.3c3.3 0 4.2-6.6 7.4-6.6 2 0 3.6 1.5 3.6 3.3s-1.6 3.3-3.6 3.3c-3.2 0-4.1-6.6-7.4-6.6Z"/>',
  moon: '<path d="M19.2 14.8A7.4 7.4 0 0 1 9.2 4.8a7.4 7.4 0 1 0 10 10Z"/>',
  pause: '<path d="M9.2 6.6v10.8M14.8 6.6v10.8"/>',
  play: '<path d="M8.4 6.6v10.8c0 .5.6.9 1.1.6l8.4-5.4a.7.7 0 0 0 0-1.2L9.5 6c-.5-.3-1.1.1-1.1.6Z"/>',
  film: '<rect x="3.5" y="5.5" width="11.5" height="13" rx="2.5"/><path d="m15 10.6 4-2.5c.6-.4 1.4.1 1.4.8v6.2c0 .7-.8 1.2-1.4.8l-4-2.5"/>',
  star: '<path d="m12 3.8 2.5 5.2 5.6.8-4 4 1 5.6-5.1-2.7-5.1 2.7 1-5.6-4-4 5.6-.8Z"/>',
  palette: '<path d="M12 3.5a8.5 8.5 0 0 0 0 17c1.3 0 1.8-1 1.4-2-.5-1.3.3-2.5 1.7-2.5h1.9a3.5 3.5 0 0 0 3.5-3.5c0-5-3.8-9-8.5-9Z"/><circle cx="7.6" cy="11" r="1.1"/><circle cx="10.4" cy="7.4" r="1.1"/><circle cx="14.8" cy="7.6" r="1.1"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.2M12 7.8h.01"/>',
  bolt: '<path d="M13.2 2.8 4.8 13.4h6.3L10.3 21.2l8.9-10.6h-6.3l.3-7.8Z"/>',
  sparkle: '<path d="M12 3.5c.5 3.9 2.6 6 6.5 6.5-3.9.5-6 2.6-6.5 6.5-.5-3.9-2.6-6-6.5-6.5 3.9-.5 6-2.6 6.5-6.5Z"/><path d="M18.5 15.5c.2 1.6 1 2.4 2.5 2.5-1.6.2-2.4 1-2.5 2.5-.2-1.6-1-2.4-2.5-2.5 1.6-.1 2.4-.9 2.5-2.5Z"/>',
  message: '<path d="M20.5 14.5a2 2 0 0 1-2 2H8l-4.5 4V5.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z"/>',
  'arrow-right': '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  'arrow-left': '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.4 3.5 5.2 3.5 8.5s-1.1 6.1-3.5 8.5c-2.4-2.4-3.5-5.2-3.5-8.5s1.1-6.1 3.5-8.5Z"/>',
  cpu: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3"/>',
  coins: '<ellipse cx="9" cy="7" rx="5.5" ry="2.5"/><path d="M3.5 7v4c0 1.4 2.5 2.5 5.5 2.5S14.5 12.4 14.5 11V7"/><path d="M9.5 15.4c.9.4 2.2.6 3.5.6 3 0 5.5-1.1 5.5-2.5v-4c0-1-.9-1.8-2.4-2.2"/><path d="M3.5 11v4c0 1.4 2.5 2.5 5.5 2.5"/>',
  gauge: '<path d="M4.2 16.5a8.5 8.5 0 1 1 15.6 0"/><path d="m12 13 3.8-4.2"/><circle cx="12" cy="13.5" r="1.3"/>',
  'chevron-up': '<path d="m6 15 6-6 6 6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  'chevron-left': '<path d="m15 6-6 6 6 6"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor" stroke="none"/>',
  'panel-right': '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M14.8 4v16"/>',
  'external': '<path d="M14 4.5h5.5V10"/><path d="m19.5 4.5-8 8"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  eye: '<path d="M2.8 12s3.4-6.2 9.2-6.2 9.2 6.2 9.2 6.2-3.4 6.2-9.2 6.2S2.8 12 2.8 12z"/><circle cx="12" cy="12" r="2.6"/>',
  'eye-off': '<path d="M9.9 6.1a9 9 0 0 1 2.1-.3c5.8 0 9.2 6.2 9.2 6.2a16 16 0 0 1-2.5 3.2M6.2 7.6A15.600 15.600 0 0 0 2.8 12s3.400 6.200 9.200 6.200a9 9 0 0 0 4.400-1.100M10.200 10.200a2.600 2.600 0 0 0 3.600 3.600M4 4l16 16"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  maximize: '<path d="M14.5 4.5h5v5"/><path d="m19.5 4.5-6 6"/><path d="M9.5 19.5h-5v-5"/><path d="m4.5 19.5 6-6"/>',
  minimize: '<path d="M19.5 9.5h-5v-5"/><path d="m14.5 9.5 6-6"/><path d="M4.5 14.5h5v5"/><path d="m9.5 14.5-6 6"/>',
  // The graph of the notes; the four corners of "show all of it".
  graph: '<circle cx="6" cy="17" r="2.6"/><circle cx="18.2" cy="16.4" r="2.6"/><circle cx="12" cy="6" r="2.6"/><path d="m7.3 14.7 3.4-6.4M16.9 14.1l-3.5-5.9M8.6 16.9l7-.4"/>',
  minus: '<path d="M5 12h14"/>',
  fit: '<path d="M4.5 9V6.5a2 2 0 0 1 2-2H9M15 4.5h2.5a2 2 0 0 1 2 2V9M19.5 15v2.5a2 2 0 0 1-2 2H15M9 19.5H6.5a2 2 0 0 1-2-2V15"/>',
  'panel-split': '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12.5 4v16"/><path d="M15.5 9h2.5M15.5 12h2.5M15.5 15h2"/>',
  save: '<path d="M5 4.5h11l3 3V18a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 18Z"/><path d="M8.5 4.5v4h6v-4"/><path d="M8.5 19.5v-5.5h7v5.5"/>',
  // What a model is for: speech, listening, music, vectors, sorting, talking live.
  speaker: '<path d="M4.500 9.800v4.400h3.200l4.300 3.600V6.200L7.700 9.800Z"/><path d="M15.300 9.200a4 4 0 0 1 0 5.600M17.900 6.700a7.500 7.500 0 0 1 0 10.600"/>',
  mic: '<rect x="9" y="3.500" width="6" height="10.500" rx="3"/><path d="M5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v2.500"/>',
  music: '<circle cx="7.200" cy="17.200" r="2.500"/><circle cx="16.800" cy="15.400" r="2.500"/><path d="M9.700 17.200V6.300l9.600-1.800v10.900"/>',
  vector: '<path d="M5 5v14h14"/><path d="m5 19 9.500-9.500"/><path d="M10.500 9.500h4v4"/>',
  sort: '<path d="M5 7h13M5 12h9M5 17h5"/>',
  live: '<path d="M4.500 10.500v3M8.250 7.500v9M12 4.500v15M15.750 7.500v9M19.500 10.500v3"/>',
  'file-code': '<path d="M14 3.5H7.5A2 2 0 0 0 5.5 5.5v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8Z"/><path d="M14 3.5V8h4.5"/><path d="m10 12.5-2 2 2 2M14 12.5l2 2-2 2"/>',
};

/** Returns an html raw() SVG string. */
export function icon(name, size = 14, cls = '') {
  const lib = globalThis.__agAnimatedIcons;
  if (!EXTRA[name] && lib && typeof lib.renderIcon === 'function') {
    try {
      const svg = lib.renderIcon(name, { size, className: cls });
      if (svg) return raw(svg.includes('data-anim-icon=') ? svg : svg.replace('<svg', `<svg data-anim-icon="${name}"`));
    } catch {}
  }
  const body = EXTRA[name] || EXTRA.circle;
  return raw(
    `<svg class="pr-ico ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`,
  );
}

/** Small brand glyph for a model family (used on the model pill / tiles). */
export function modelGlyph(brand, size = 14) {
  const colors = {
    claude: '#e07d5b',
    gemini: '#669df6',
    openai: '#74aa9c',
    deepseek: '#4d6bfe',
    qwen: '#8b6cf6',
    local: '#a3a3ad',
    other: '#78a9ff',
  };
  const c = colors[brand] || colors.other;
  return raw(
    `<svg class="pr-glyph" data-brand="${brand}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><path fill="${c}" d="M12 1.2c.25 0 .47.17.53.41c.21.79.48 1.56.8 2.31c1.23 2.86 3.39 5.02 6.25 6.25c.75.32 1.52.59 2.31.8c.24.06.41.28.41.53s-.17.47-.41.53a16 16 0 0 0-2.31.8c-2.86 1.23-5.02 3.39-6.25 6.25c-.32.75-.59 1.52-.8 2.31a.55.55 0 0 1-.53.41a.55.55 0 0 1-.53-.41a16 16 0 0 0-.8-2.31c-1.23-2.86-3.39-5.02-6.25-6.25a16 16 0 0 0-2.31-.8A.55.55 0 0 1 1.2 12c0-.25.17-.47.41-.53c.79-.21 1.56-.48 2.31-.8c2.86-1.23 5.02-3.39 6.25-6.25c.32-.75.59-1.52.8-2.31c.06-.24.28-.41.53-.41Z"/></svg>`,
  );
}

// ── Model family logos ──────────────────────────────────────────────────────

// Aggregators and hosts (OpenRouter, NVIDIA NIM, Together, Hugging Face…) name
// models "<vendor>/<model>". The vendor is the most reliable signal, so it is
// checked first: "nvidia/llama-3.1-nemotron-70b" is NVIDIA's model even though
// its name contains "llama", and "deepseek-ai/deepseek-r1-distill-qwen-32b" is
// DeepSeek's even though it contains "qwen".
const VENDOR_FAMILY = {
  anthropic: 'claude', openai: 'openai', google: 'gemini', 'x-ai': 'grok', xai: 'grok',
  'meta-llama': 'meta', meta: 'meta', facebook: 'meta', mistralai: 'mistral', mistral: 'mistral',
  qwen: 'qwen', alibaba: 'qwen', 'alibaba-nlp': 'qwen', deepseek: 'deepseek', 'deepseek-ai': 'deepseek',
  moonshotai: 'kimi', moonshot: 'kimi', 'z-ai': 'zhipu', zai: 'zhipu', 'zai-org': 'zhipu', thudm: 'zhipu', zhipuai: 'zhipu',
  minimax: 'minimax', minimaxai: 'minimax', cohere: 'cohere', coherelabs: 'cohere', tencent: 'hunyuan',
  'stepfun-ai': 'stepfun', stepfun: 'stepfun', '01-ai': 'yi', nvidia: 'nvidia', microsoft: 'microsoft',
  ibm: 'ibm', 'ibm-granite': 'ibm', amazon: 'nova', perplexity: 'perplexity', nousresearch: 'nous',
  ai21: 'ai21', ai21labs: 'ai21', baidu: 'ernie', bytedance: 'bytedance', 'bytedance-seed': 'bytedance',
  liquid: 'liquid', liquidai: 'liquid', xiaomi: 'mimo', xiaomimimo: 'mimo', internlm: 'internlm',
  'shanghai-ai-lab': 'internlm', baichuan: 'baichuan', 'baichuan-inc': 'baichuan', upstage: 'upstage',
  openrouter: 'openrouter', huggingfaceh4: 'huggingface', huggingfacetb: 'huggingface', 'arcee-ai': 'arcee',
  rekaai: 'reka', inflection: 'inflection',
};

// Fine-tunes named after their base model: these win over the base's keyword
// ("llama-3.1-nemotron" is NVIDIA's, "hermes-3-llama" is Nous Research's).
const DERIVED_RULES = [
  ['nvidia', /nemotron/],
  ['nous', /hermes/],
  ['perplexity', /sonar/],
];

// Keywords in the model name. When several match, the one that appears first
// in the name wins ("deepseek-r1-distill-qwen" → DeepSeek).
const FAMILY_RULES = [
  ['qwen', /qwen|qwq|qvq/],
  ['deepseek', /deepseek/],
  ['zhipu', /glm|zhipu/],
  ['alibaba', /(^|\/)wan[\d.x-]|wanx|tongyi/],
  ['claude', /claude/],
  ['gemma', /gemma/],
  ['gemini', /gemini/],
  ['openai', /gpt|chatgpt|codex|(^|\/)o\d(-|$)/],
  ['grok', /grok/],
  ['mistral', /mistral|mixtral|codestral|devstral|magistral|ministral|pixtral/],
  ['meta', /llama/],
  ['kimi', /kimi|moonshot/],
  ['minimax', /minimax|abab/],
  ['doubao', /doubao/],
  ['hunyuan', /hunyuan/],
  ['yi', /(^|\/)yi-/],
  ['stepfun', /(^|\/)step-?\d/],
  ['cohere', /command-|cohere|(^|\/)aya-/],
  ['microsoft', /(^|\/)phi-?\d|wizardlm/],
  ['ibm', /granite/],
  ['nova', /(^|\/)nova-/],
  ['ai21', /jamba/],
  ['ernie', /ernie/],
  ['bytedance', /(^|\/)seed-|seed-oss/],
  ['liquid', /(^|\/)lfm/],
  ['mimo', /(^|\/)mimo/],
  ['internlm', /internlm|intern-?s1/],
  ['baichuan', /baichuan/],
  ['upstage', /(^|\/)solar/],
  ['huggingface', /smollm/],
  ['reka', /(^|\/)reka/],
];

export const FAMILY_NAME = {
  qwen: 'Qwen', deepseek: 'DeepSeek', zhipu: 'GLM', alibaba: 'Wan', claude: 'Claude', gemini: 'Gemini', gemma: 'Gemma',
  openai: 'OpenAI', grok: 'Grok', mistral: 'Mistral', meta: 'Llama', kimi: 'Kimi', minimax: 'MiniMax', doubao: 'Doubao',
  hunyuan: 'Hunyuan', yi: 'Yi', stepfun: 'Step', cohere: 'Cohere', nvidia: 'NVIDIA', microsoft: 'Microsoft', ibm: 'IBM',
  nova: 'Amazon Nova', perplexity: 'Perplexity', nous: 'Nous', ai21: 'AI21', ernie: 'ERNIE', bytedance: 'Seed',
  liquid: 'Liquid', mimo: 'MiMo', internlm: 'InternLM', baichuan: 'Baichuan', upstage: 'Upstage', openrouter: 'OpenRouter',
  huggingface: 'Hugging Face', arcee: 'Arcee', reka: 'Reka', inflection: 'Inflection', other: 'Other',
};

/** Names of model makers as they appear before the "/" of an aggregator's ids. */
const VENDOR_NAME = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', 'meta-llama': 'Meta', meta: 'Meta', deepseek: 'DeepSeek', qwen: 'Qwen',
  'z-ai': 'Z.ai', zai: 'Z.ai', 'zai-org': 'Z.ai', thudm: 'Z.ai', 'x-ai': 'xAI', xai: 'xAI', mistralai: 'Mistral', mistral: 'Mistral',
  moonshotai: 'Moonshot AI', minimax: 'MiniMax', amazon: 'Amazon', microsoft: 'Microsoft', nvidia: 'NVIDIA', cohere: 'Cohere',
  'stepfun-ai': 'StepFun', stepfun: 'StepFun', baidu: 'Baidu', tencent: 'Tencent', bytedance: 'ByteDance', 'bytedance-seed': 'ByteDance',
  ibm: 'IBM', 'ibm-granite': 'IBM', liquid: 'Liquid', perplexity: 'Perplexity', nousresearch: 'Nous', ai21: 'AI21', inflection: 'Inflection',
  'arcee-ai': 'Arcee', rekaai: 'Reka', 'shanghai-ai-lab': 'Shanghai AI Lab', internlm: 'InternLM', xiaomi: 'Xiaomi', openrouter: 'OpenRouter',
  huggingfaceh4: 'Hugging Face', 'allenai': 'Ai2', inception: 'Inception', morph: 'Morph',
};

/** `deepseek/deepseek-v4.1-flash` → { vendor: 'deepseek', name: 'deepseek-v4.1-flash' }.
 *  Only the segment before the name is the vendor (routing prefixes such as
 *  `accounts/fireworks/models/` don't count); no "/" → vendor ''. */
export function splitModelId(modelId) {
  const id = String(modelId || '').trim();
  const slash = id.lastIndexOf('/');
  if (slash <= 0) return { vendor: '', name: id };
  return { vendor: id.slice(0, slash).split('/').pop(), name: id.slice(slash + 1) };
}

/** A vendor key as people write it: from the catalog's "DeepSeek: …" name when
 *  there is one, else a known name, else the key itself capitalised. */
export function vendorName(vendor, catalogName) {
  const pre = /^([^:]{2,24}):\s/.exec(String(catalogName || ''));
  if (pre) return pre[1];
  const v = String(vendor || '').toLowerCase();
  return VENDOR_NAME[v] || v.replace(/(^|[-_])([a-z])/g, (_, s, c) => `${s ? ' ' : ''}${c.toUpperCase()}`);
}

/** The model's own name without its maker: "DeepSeek: DeepSeek V4.1 Flash" →
 *  "DeepSeek V4.1 Flash", or `deepseek/deepseek-v4.1-flash` → `deepseek-v4.1-flash`. */
export function shortModelName(modelId, catalogName) {
  const n = String(catalogName || '').trim();
  if (n && n !== modelId) return n.replace(/^[^:/]{2,24}:\s+/, '');
  return splitModelId(modelId).name || String(modelId || '');
}

/** Model family key from a model id (e.g. "qwen4-max" → "qwen",
 *  "nvidia/llama-3.1-nemotron-70b-instruct" → "nvidia"), or "other". */
export function modelFamily(modelId) {
  const id = String(modelId || '').toLowerCase().trim().replace(/^~/, '');
  const slash = id.lastIndexOf('/');
  const name = slash >= 0 ? id.slice(slash + 1) : id;
  // "<vendor>/<model>": the vendor decides when it is a known model maker.
  // Only the segment right before the name counts, so routing prefixes such as
  // "accounts/fireworks/models/" fall through to the name.
  if (slash > 0) {
    const vendor = id.slice(0, slash).split('/').pop();
    const fam = VENDOR_FAMILY[vendor];
    if (fam === 'gemini' && /gemma/.test(name)) return 'gemma';
    if (fam) return fam;
  }
  for (const [fam, re] of DERIVED_RULES) if (re.test(name)) return fam;
  let best = 'other';
  let at = Infinity;
  for (const [fam, re] of FAMILY_RULES) {
    const m = re.exec(name);
    if (m && m.index < at) { best = fam; at = m.index; }
  }
  return best;
}

/** The family's logo as inline SVG, else its maker's; Prism's sparkle when nobody knows it. */
export function modelLogo(provider, modelId, size = 14) {
  const fam = modelFamily(modelId);
  const l = LOGOS[fam];
  if (!l) {
    const logo = makerLogo('model', [modelId], size);
    return logo ? raw(logo) : modelGlyph(modelBrand(provider, modelId), size);
  }
  return raw(
    `<svg class="pr-logo" data-family="${fam}" data-mono="${l.mono}" width="${size}" height="${size}" viewBox="${l.vb}"${l.mono ? ` fill="currentColor"${l.fr}` : ''} aria-hidden="true">${l.body}</svg>`,
  );
}
