// Area: places — Groups, Keep working, Projects, Images, the workbench and the
// inspector. Same shape as controls.mjs.
//
// Not yet YunUI's: faces and face stacks, hand-off rows, the line diff, the
// pictures' action pill and viewer, the range slider.

import { createElement as h } from 'react';
import * as Y from '@yuhuanowo/yunui';
import * as C from '@yuhuanowo/yunui/chat';
import * as P from '@yuhuanowo/yunui/patterns';

const none = () => {};
const btn = (variant, size = 'sm') => h(Y.Button, { variant, size }, 'x');
const badge = (variant) => h(Y.Badge, { variant }, 'x');
const chip = (pressed) => h(Y.Chip, { pressed }, 'x');
const iconBtn = (size, pressed) => h(Y.IconButton, { icon: 'x', label: 'x', size, pressed, tooltip: false });
const tabs = h(Y.Tabs, { defaultValue: 'a' }, h(Y.TabsList, null, h(Y.TabsTrigger, { value: 'a' }, 'a'), h(Y.TabsTrigger, { value: 'b' }, 'b')));
const tray = h(Y.SegmentedTray, { options: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }], value: 'a', onChange: none });
const card = h(Y.Card);
const input = h(Y.Input);
const area = h(Y.Textarea);
const listItem = h(Y.ListItem, null, 'x');
const choice = (selected) => h(Y.ChoiceCard, { title: 'x', selected });
const alert = (variant) => h(Y.Alert, { variant }, 'x');
const bubble = h(C.ChatMessage, { role: 'user' }, 'x');
const menu = h(Y.DropdownMenu, { open: true, modal: false }, h(Y.DropdownMenuTrigger, null, 'x'), h(Y.DropdownMenuContent, null, h(Y.DropdownMenuItem, null, 'x')));
const popover = h(Y.Popover, { open: true }, h(Y.PopoverTrigger, null, 'x'), h(Y.PopoverContent, null, 'x'));
const section = h(P.SectionRow, { title: 'x' });
const header = h(P.PageHeader, { title: 'x', description: 'x' });
const empty = h(Y.EmptyState, { title: 'x', description: 'x', icon: 'x' });
const progress = h(Y.Progress, { value: 40 });
const pill = (tone) => h(P.StatusPill, { label: 'x', tone });
// The framed text field: its ring follows the field inside it (focus-within).
const fieldGroup = h(Y.NumberInput, { value: 1, onChange: none });

const BUBBLE = '.bg-muted';

export default [
  // ── Buttons ──
  { to: '.pp-ink', from: btn('primary'), fit: true },
  { to: '.pp-ghost', from: btn('outline'), fit: true },
  { to: '.pp-link', from: btn('link'), fit: true },
  { to: ':is(.gp-kw-row-go, .pr-bgp-stop, .pr-wb-job-btn, .pr-wb-empty-btn)', from: btn('outline', 'xs'), fit: true },
  { to: ':is(.gp-icon-btn, .pr-wb-tool)', from: iconBtn('sm'), fit: true },

  // ── Fields ──
  { to: ':is(input.pp-input, .pr-ask-input, .pr-ask-otext, .pr-kw-pop-in, .pv-pal .pv-input.pp-folder)', from: input, pick: 'input', fit: true },
  { to: 'textarea.pp-input', from: area, pick: 'textarea', fit: true },
  { to: 'select.gp-select', from: input, pick: 'input', fit: true },
  { to: ':is(.pp-search, .pr-br-addr, .pr-kw-lim-own)', from: fieldGroup, pick: '.field-focus-within', fit: true },

  // ── Chips, segmented controls, badges ──
  { to: ':is(.gp-team-chip, .pr-gh-file)', from: chip(false), fit: true },
  { to: '.pr-kw-chip', from: chip(false), fit: true },
  { to: ':is(.pr-kw-lim-b, .gp-kw-seg-b, .ig-menu .ig-opts button):not([aria-checked="true"], [aria-pressed="true"])', from: chip(false), fit: true },
  { to: ':is(.pr-kw-lim-b, .gp-kw-seg-b)[aria-checked="true"]', from: chip(true), fit: true },
  { to: '.ig-menu .ig-opts button[aria-pressed="true"]', from: chip(true), fit: true },
  { to: ':is(.gp-seg, .pr-pfilter)', from: tray, pick: '[role=tablist]', fit: true },
  // The tray paints its choice with a sliding highlight under it: the text from
  // the tab, the fill and ring from the highlight.
  ...[['.gp-seg-opt', '[data-on="true"]'], ['.pr-ask-tab', '[aria-selected="true"]'], ['.pr-pfilter button', '[aria-checked="true"]']].flatMap(([to, on]) => [
    { to: `${to}${on}`, from: tray, pick: '[data-state=active]', fit: true },
    { to: `${to}${on}`, from: tray, pick: '[data-yunui=tabs-indicator]', look: true },
    { to: `${to}:not(${on})`, from: tray, pick: '[data-state=inactive]', fit: true },
  ]),
  { to: ':is(.pr-ask-chip, .pr-wb-badge, .gp-day > span, .pr-insp-tabs em, .pr-pcard-badge)', from: badge('default'), fit: true },
  { to: ':is(.pr-gt-mname em, .ig-home .pr-home-badge)', from: badge('outline'), fit: true },
  { to: '.gp-kw-pill:not([data-state="needs_you"])', from: pill('neutral'), fit: true },
  { to: '.gp-kw-pill[data-state="needs_you"]', from: pill('warning'), fit: true },

  // ── Tabs ──
  { to: '.pr-insp-tabs button[data-active="true"]', from: tabs, pick: '[role=tab][data-state=active]', fit: true },
  { to: '.pr-insp-tabs button:not([data-active="true"])', from: tabs, pick: '[role=tab][data-state=inactive]', fit: true },

  // ── Cards ──
  { to: ':is(.pp-box, .pp-chats-empty)', from: card, fit: true },
  { to: ':is(.gp-asks .pr-ask, .gp-answered, .gp-kw-notes, .gp-kw-away, .gp-kw-fin, .pr-pcard, .pr-wb-content, .ig-card)', from: card, fit: true },
  { to: '.gp-from[data-on="true"]', from: choice(true), look: true },
  { to: '.gp-from:not([data-on="true"])', from: choice(false), look: true },

  // ── Alerts ──
  { to: '.pp-error', from: alert('error'), fit: true },
  { to: '.ig-error:not([data-calm="true"])', from: alert('error'), fit: true },
  { to: '.ig-error[data-calm="true"]', from: alert('neutral'), fit: true },
  { to: ':is(.pr-gt-paused, .pr-wb-bar, .gp-kw-blocker)', from: alert('warning'), fit: true },

  // ── Lists ──
  { to: ':is(.pr-bgp-row, .pr-qo-row)', from: listItem, fit: true },
  { to: ':is(.pr-kw-lim-head, .pr-kw-pop-off)', from: menu, pick: '[role=menuitem]', fit: true },

  // ── The conversation in a room, the image's prompt ──
  { to: ':is(.gp-bubble, .gp-me-bubble, .ig-prompt)', from: bubble, pick: BUBBLE, fit: true },

  // ── Image menus and starters ──
  { to: '.ig-menu:not(.ig-pop)', from: menu, pick: '[role=menu]', fit: true },
  { to: '.ig-menu:not(.ig-pop) button:not(.pr-btn)', from: menu, pick: '[role=menuitem]', fit: true },
  { to: '.ig-pop', from: popover, pick: '[data-side]', fit: true },
  { to: '.ig-ref-add', from: h(Y.FileDropzone, { onFiles: none }), fit: true },

  // ── Titles and empty places ──
  { to: ':is(.pp-title, .pr-home-greet)', from: header, pick: 'h1' },
  { to: ':is(.pp-sub, .pr-home-sub)', from: header, pick: 'p' },
  { to: '.pr-panel-title', from: section, pick: 'h2', fit: true },
  { to: ':is(.pp-h2, .pr-insp-sec-head, .pr-bgp-head)', from: section, pick: 'h2', fit: true },
  { to: ':is(.pp-empty b, .gp-pick-title, .pr-wb-empty-title)', from: empty, pick: 'h3' },
  { to: ':is(.pp-empty p, .gp-pick-sub, .pr-wb-empty-desc, .pr-insp-empty)', from: empty, pick: 'p', fit: true },

  // ── Meters and timeline ──
  { to: ':is(.pr-gt-bar, .pr-ctx-bar, .pr-pcard-bar, .ig-bar, .pr-br-progress)', from: progress, fit: true },
  { to: ':is(.pr-gt-meter:not([data-warn="true"]) .pr-gt-bar i, .pr-pcard-bar i, .ig-bar i)', from: progress, pick: '[role=progressbar] > div', fit: true },
];
