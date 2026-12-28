// Area: shell (the app's frame and the message box). Same shape as controls.mjs.

import { createElement as h, useEffect } from 'react';
import * as Y from '@yuhuanowo/yunui';
import * as C from '@yuhuanowo/yunui/chat';
import * as P from '@yuhuanowo/yunui/patterns';
import * as A from '@yuhuanowo/yunui/ai';

const none = () => {};

// Navigation
const iconBtn = (pressed) => h(Y.IconButton, { icon: 'x', label: 'x', size: 'sm', tooltip: false, pressed });
const button = (variant) => h(Y.Button, { variant, size: 'sm' }, 'x');

// Composer
const composer = (value, more) => h(C.ChatComposer, { value, onChange: none, onSend: none, onStop: none, ...more });
const tray = h(Y.SegmentedTray, { value: 'a', onChange: none, options: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }] });
const attachment = h(C.ChatAttachment, { name: 'x', meta: 'x' });
const steps = h(Y.StepSlider, { label: 'x', value: 'b', onValueChange: none, steps: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }] });

// Menus and popups
const menu = (...children) => h(Y.DropdownMenu, { open: true, modal: false }, h(Y.DropdownMenuTrigger, null, 'x'), h(Y.DropdownMenuContent, null, ...children));
const popover = h(Y.Popover, { open: true }, h(Y.PopoverTrigger, null, 'x'), h(Y.PopoverContent, null, 'x'));
const palette = h(Y.CommandPalette, {
  open: true, onClose: none, query: '', onQueryChange: none,
  items: [{ id: 'a', title: 'a', group: 'g' }, { id: 'b', title: 'b', group: 'g' }],
});
const dialog = h(Y.Dialog, { open: true }, h(Y.DialogContent, null, h(Y.DialogTitle, null, 'x')));
const Toasting = () => {
  useEffect(() => { setTimeout(() => Y.toast.info('x'), 0); }, []);
  return h(Y.Toaster);
};
const progress = h(Y.Progress, { value: 50 });

const menuRows = ':is(.pr-ctx-item, .pr-menu-item, .pr-mini-row, .pr-fm-item, .pr-mrow, .pr-slash-item)';

export default [
  // ── Title bar and small keys ──
  { to: ':is(.pr-icon-btn, .pr-fk-tab):not([data-active="true"], [data-on="true"], [aria-expanded="true"])', from: iconBtn(false), fit: true },
  { to: ':is(.pr-icon-btn, .pr-fk-tab):is([data-active="true"], [data-on="true"], [aria-expanded="true"])', from: iconBtn(true), fit: true },

  // ── Composer ──
  { to: '.pr-composer', from: composer(''), look: true },
  { to: '.pr-composer__input', from: composer(''), pick: 'textarea', look: true },
  { to: '.pr-composer__plus:not([aria-expanded="true"])', from: iconBtn(false), look: true },
  { to: '.pr-composer__plus[aria-expanded="true"]', from: iconBtn(true), look: true },
  { to: '.pr-composer__send:not(.is-running)', from: composer('x'), pick: 'button[data-state="send"]' },
  { to: '.pr-composer__send.is-running', from: composer('', { loading: true }), pick: 'button[data-state="stop"]' },
  { to: '.pr-composer__chip:not(.is-pill)', from: button('ghost'), look: true },
  { to: '.pr-composer__chip.is-pill', from: h(Y.Chip, null, 'x'), look: true },
  // Build / Plan: the tray, its travelling thumb and its two words
  { to: '#composer-dock .pr-mode-seg', from: tray, pick: '[role=tablist]', look: true },
  { to: '.pr-mode-seg .pr-seg-thumb', from: tray, pick: '[data-yunui="tabs-indicator"][class*="duration-"]', look: true },
  { to: '#composer-dock .pr-mode-seg > button[data-active="true"]', from: tray, pick: '[role=tab][data-state=active]', look: true },
  { to: '#composer-dock .pr-mode-seg > button:not([data-active="true"])', from: tray, pick: '[role=tab][data-state=inactive]', look: true },
  // the line under it
  { to: '.pr-folder-chip', from: button('ghost'), look: true },
  { to: '.pr-effort-tag', from: h(Y.Badge, null, 'x'), look: true },
  { to: '.ag-v2-ctx-trigger', from: button('ghost'), look: true },
  { to: '.pr-interject-btn', from: button('secondary'), look: true },
  // attached files
  { to: '.pr-file-chip:not([data-state="error"])', from: attachment, look: true },
  { to: '.pr-img-chip:not([data-state="error"], [data-warn="true"])', from: attachment, look: true },
  { to: '.pr-file-x', from: h(Y.IconButton, { icon: 'x', label: 'x', size: 'xs', tooltip: false }), look: true },
  { to: '.pr-attach-note', from: h(Y.Alert, { variant: 'warning' }, 'x'), look: true },

  // ── Menus (their panels are in controls.mjs) ──
  { to: '.ag-v2-popover', from: popover, pick: '[role=dialog]', fit: true },
  { to: '.pr-slash', from: menu(), pick: '[role=menu]', fit: true },
  { to: menuRows, from: menu(h(Y.DropdownMenuItem, null, 'x')), pick: '[role=menuitem]', fit: true, extra: 'position: relative;' },
  { to: `${menuRows}:is(:focus-visible, [aria-expanded="true"], [aria-selected="true"])`, from: menu(h(Y.DropdownMenuItem, { 'data-highlighted': '' }, 'x')), pick: '[role=menuitem]', look: true },
  // the chosen one of a list: the line at the left, in place of Prism's tick
  { to: '.pr-fm-item[role="menuitemradio"][aria-checked="true"]', from: menu(h(Y.DropdownMenuCheckboxItem, { checked: true }, 'x')), pick: '[role=menuitemcheckbox]', fit: true, extra: 'position: relative;' },
  { to: ':is(.pr-fm, .pr-menu-inner, .pr-fk-list) .ag-v2-glide-bg', from: palette, pick: '[data-command-item][aria-selected=true]', look: true },
  { to: ':is(.pr-menu-label, .pr-mini-label, .pr-fm-label, .pr-fm-card-label, .pr-mgroup-label, .pr-slash-label)', from: menu(h(Y.DropdownMenuLabel, null, 'x')), pick: '[role=menu] > div' },
  { to: ':is(.pr-ctx-sep, .pr-mini-sep, .pr-fm-sep, .pr-fk-sep)', from: h(Y.Separator), fit: true },

  // Model picker
  { to: '.pr-picker-search', from: h(Y.Input), pick: 'input', look: true },
  { to: ':is(.pr-picker-search, .pv-pal-search, .pv-pal-foot, .pr-slash-item) kbd', from: h(Y.Kbd, null, 'x') },
  { to: '.pr-fk-ind', from: h(P.NavStateIndicator, { active: true }), look: true },
  { to: '.pr-fk-caps > span', from: h(Y.Badge, null, 'x'), look: true },
  { to: '.pr-fk-tr', from: progress, look: true },
  { to: '.pr-fk-fill', from: progress, pick: '.yunui-progress > div', look: true },
  // Reasoning effort: StepSlider on the slider Prism carries (--p: no inner glow)
  { to: '.ces-root', from: steps, pick: '.yunui-step', extra: '--p: 0;' },
  { to: '.ces-root .ces-track', from: steps, pick: '.yunui-step-track', look: true },
  { to: '.ces-root .ces-fill', from: steps, pick: '.yunui-step-fill', look: true },
  { to: '.ces-root .ces-knob', from: steps, pick: '.yunui-step-knob', look: true },
  { to: '.ces-root .ces-tick.is-on', from: steps, pick: '.yunui-step-pixels + [data-stop]', look: true },
  { to: '.ces-root .ces-tick:not(.is-on)', from: steps, pick: '[data-stop]:last-child', look: true },
  { to: '.ces-ag-effort-value', from: steps, pick: '.yunui-step-name', look: true },
  // Context popover
  { to: '.ag-v2-sample-badge', from: h(Y.Badge, null, 'x'), look: true },

  // ── ⌘K search ──
  { to: '.pr-search-layer .pr-modal-scrim', from: palette, pick: '[role=dialog][data-state=open]', fit: true },
  { to: '.pv-pal.pr-search', from: palette, pick: '[role=dialog] > div.opacity-100', fit: true },
  { to: '.pr-search .pv-pal-search', from: palette, pick: '[role=dialog] > div > div:first-child', fit: true },
  { to: '.pr-search .pv-pal-row[aria-selected="true"]', from: palette, pick: '[data-command-item][aria-selected=true]', fit: true },
  { to: '.pr-search .pv-pal-row:not([aria-selected="true"])', from: palette, pick: '[data-command-item][aria-selected=false]', fit: true },
  { to: '.pr-search .pv-pal-group', from: palette, pick: '[role=listbox] > div > div:not([data-command-item])', fit: true },

  // ── Dialog scrim, toasts ──
  { to: '.pr-modal-layer:not(.pr-search-layer) .pr-modal-scrim', from: dialog, pick: 'div[data-state=open]:not([role])', fit: true },
  { to: '.pr-toast', from: h(Toasting), pick: '[data-sonner-toast]', fit: true },
  // first-run card
  { to: '.pv-onb-tile', from: h(Y.ChoiceCard, { title: 'x', label: 'x', selected: false, onSelect: none }), look: true },
];
