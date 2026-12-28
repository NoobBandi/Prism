// The controls every part of Prism shares, and the YunUI component each looks
// like. (The other files in this folder: one area of the app each, same shape.)
//
//   to     Prism's selector (inside the themed window)
//   from   the real YunUI element it takes its styles from
//   pick   the element to read inside `from` (a CSS selector; default: its root)
//   fit    true: its look, shape, height, padding and type; where it stands and
//          how wide it is stay Prism's
//   look   true: only how it looks (colours, border, corners, shadow, focus
//          ring), where `fit` would break Prism's markup
//   also   with `fit` or `look`: these properties too (['width', 'height'])
//   extra  what Prism's own markup needs besides
//
// Not in this list: the control keeps Prism's shape, in YunUI's colours
// (app/ui/themes/yunui/tokens.css).

import { createElement as h } from 'react';
import * as Y from '@yuhuanowo/yunui';

const none = () => {};
const btn = (variant, size = 'sm') => h(Y.Button, { variant, size }, 'x');
const badge = (variant) => h(Y.Badge, { variant }, 'x');
const toggle = (checked) => h(Y.Switch, { checked, onCheckedChange: none });
const tray = h(Y.SegmentedTray, { value: 'a', onChange: none, options: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }] });
const menu = h(Y.DropdownMenu, { open: true, modal: false }, h(Y.DropdownMenuTrigger, null, 'x'), h(Y.DropdownMenuContent, null, h(Y.DropdownMenuItem, null, 'x')));
const dialog = h(Y.Dialog, { open: true }, h(Y.DialogContent, null, h(Y.DialogTitle, null, 'x')));
const tip = h(Y.TooltipProvider, null, h(Y.Tooltip, { open: true }, h(Y.TooltipTrigger, null, 'x'), h(Y.TooltipContent, null, 'x')));
const knob = 'position: static; transform: none; width: 10px; height: 10px;';

/** A status Badge is a dot and plain words, with no ground of its own: the words' element, and Badge's dot before them.
 *  (`inline`: Prism's element is no flex box, so the dot brings its own gap.) */
export const status = (to, variant, { inline = false } = {}) => [
  { to, from: badge(variant), fit: true, extra: 'background: none; border: 0; padding-inline: 0; letter-spacing: 0; font-family: var(--font-sans);' },
  { to: `${to}::before`, from: badge(variant), pick: 'span[aria-hidden]', extra: `content: ""; display: inline-block;${inline ? ' vertical-align: middle; margin-inline-end: 6px;' : ''}` },
];
export default [
  // Buttons
  { to: '.pr-btn:not(.is-primary, .is-danger, .is-danger-ghost)', from: btn('secondary'), extra: 'height: auto;' },
  { to: '.pr-btn.is-primary', from: btn('primary'), extra: 'height: auto;' },
  { to: '.pr-btn.is-danger', from: btn('destructive'), extra: 'height: auto;' },
  { to: '.pr-mini-btn', from: btn('secondary', 'xs'), fit: true },
  // Fields
  { to: '.pr-input-field', from: h(Y.Input), pick: 'input', fit: true },
  { to: '.pr-select', from: h(Y.Input), pick: 'input', fit: true },
  // Switches and checkboxes (Prism draws the knob as ::after)
  { to: '.ag-v2-switch:not([data-on="true"])', from: toggle(false) },
  { to: '.ag-v2-switch[data-on="true"]', from: toggle(true) },
  { to: '.ag-v2-switch:not([data-on="true"])::after', from: toggle(false), pick: 'span', extra: knob },
  { to: '.ag-v2-switch[data-on="true"]::after', from: toggle(true), pick: 'span', extra: knob },
  { to: '.pv-check[aria-checked="true"]', from: h(Y.Checkbox, { checked: true, onCheckedChange: none }), fit: true },
  { to: '.pv-check[aria-checked="mixed"]', from: h(Y.Checkbox, { checked: true, onCheckedChange: none }), fit: true },
  { to: '.pv-check[aria-checked="false"]', from: h(Y.Checkbox, { checked: false, onCheckedChange: none }), fit: true },
  // Tabs (Build / Plan has a thumb of its own that travels: only its frame)
  { to: '.pr-seg:not(#composer-dock *)', from: tray, pick: '[role=tablist]', fit: true },
  { to: '.pr-seg:not(.pr-mode-seg) > button[data-active="true"]', from: tray, pick: '[role=tab][data-state=active]', fit: true },
  { to: '.pr-seg:not(.pr-mode-seg) > button:not([data-active="true"])', from: tray, pick: '[role=tab][data-state=inactive]', fit: true },
  { to: '.pr-seg:not(.pr-mode-seg) > button[data-active="true"]', from: tray, pick: '[data-yunui="tabs-indicator"]', look: true }, // YunUI's pill lies behind the button; Prism's is the button
  // Surfaces
  { to: '.pv-card', from: h(Y.Card), fit: true },
  { to: '.pr-modal', from: dialog, pick: '[role=dialog]', fit: true },
  { to: '.pr-set-dialog', from: dialog, pick: '[role=dialog]', look: true }, // its panes reach the edges
  { to: ':is(.pr-fm, .pr-fm-card, .pr-ctx)', from: menu, pick: '[role=menu]', fit: true },
  { to: '.pr-tip', from: tip, pick: '[data-side]', fit: true },
  // Pills
  { to: '.pr-pill:not(.is-warn, .is-danger, .is-primary)', from: badge('default'), fit: true },
  ...status('.pr-pill.is-warn', 'warning'),
  ...status('.pr-pill.is-danger', 'error'),
];
