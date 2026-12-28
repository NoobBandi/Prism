// Area: settings (the Settings dialog, its pages, and the dialogs they open).
// Same shape as controls.mjs.

import { createElement as h } from 'react';
import * as Y from '@yuhuanowo/yunui';
import * as P from '@yuhuanowo/yunui/patterns';
import { status } from './controls.mjs';

const none = () => {};
const ico = () => h('svg');
// (An attribute selector: index.html has this class, and `npm run check` only searches the scripts.)
const set = '[class~="pr-set-layer"]';

// SettingsShell: its section list, for a list that picks what is shown.
const shell = h(P.SettingsShell, { header: 'x', value: 'a', onValueChange: none, groups: [{ key: 'g', label: 'x', items: [{ key: 'a', label: 'a' }, { key: 'b', label: 'b' }] }] }, 'x');
const nav = 'button.nav-item:not(.active)';
const navOn = 'button.nav-item.active';
const sidebar = h(P.Sidebar, { appName: 'x', sections: [{ title: 'S', items: [{ label: 'x', href: '/a', icon: () => null }] }], currentPath: '/a' });
const label = h(P.GroupLabel, { title: 'x' });
// SettingsGroup with one SettingRow.
const group = h(P.SettingsGroup, { title: 'x', footer: 'x' }, h(P.SettingRow, { title: 'x', description: 'x', control: 'x' }), h(P.SettingRow, { title: 'y' }));
const row = 'div[data-stack]';
const groupBox = 'section > div.rounded-2xl';
const rowTitle = 'div[data-stack] > div:first-child > div:first-child';
const rowDesc = 'div[data-stack] > div:first-child > div:nth-child(2)';
const dialog = h(Y.Dialog, { open: true }, h(Y.DialogContent, null, h(Y.DialogHeader, null, h(Y.DialogTitle, null, 'x'), h(Y.DialogDescription, null, 'x'))));
const palette = h(Y.CommandPalette, { open: true, onClose: none, query: '', onQueryChange: none, footer: 'x', items: [{ id: 'a', title: 'a', group: 'g' }, { id: 'b', title: 'b', description: 'd', group: 'g' }] });
// (The palette is read once its opening transition has begun, or its classes differ by run.)
const opened = '[data-state=open]';
const confirm = h(Y.ConfirmModal, { isOpen: true, title: 'x', message: 'x', onClose: none, onConfirm: none, confirmText: 'x', cancelText: 'x' });
const btn = (variant, size = 'sm') => h(Y.Button, { variant, size }, 'x');
const fieldFrame = h(Y.PasswordInput);
const fieldPick = 'div > div.flex';
const input = h(Y.Input);
const select = h(Y.CustomSelect, { value: 'a', onChange: none, options: [{ value: 'a', label: 'a' }] });
const tray = h(Y.SegmentedTray, { value: 'a', onChange: none, options: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }] });
const choice = (selected) => h(Y.ChoiceCard, { selected, title: 'x', description: 'x' });
const alert = (variant) => h(Y.Alert, { variant, title: 'x' }, 'x');
const badge = (variant) => h(Y.Badge, { variant }, 'x');
const disclosure = h(P.DisclosureCard, { title: 'x', summary: 'x', open: false, onOpenChange: none }, 'x');
const empty = h(Y.EmptyState, { size: 'compact', icon: h(ico), title: 'x', description: 'x' });
const tile = h(P.IconTile, { icon: h(ico), size: 'sm' });
const account = h(P.ConnectedAccountRow, { icon: h(ico), name: 'x', connected: false });
const table = h(Y.Table, null, h(Y.TableHeader, null, h(Y.TableRow, null, h(Y.TableHead, null, 'x'))), h(Y.TableBody, null, h(Y.TableRow, null, h(Y.TableCell, null, 'x')), h(Y.TableRow, null, h(Y.TableCell, null, 'y'))));
const menu = h(Y.DropdownMenu, { open: true, modal: false }, h(Y.DropdownMenuTrigger, null, 'x'), h(Y.DropdownMenuContent, null, h(Y.DropdownMenuItem, null, 'x')));
const dot = (status) => h(Y.StatusIndicator, { status });
const dotPick = 'span > span > span';

/** One entry: all of it; the kind that keeps its place (most of them); and paint only. */
const full = (to, from, pick, extra) => ({ to, from, pick, extra });
const fit = (to, from, pick, extra) => ({ to, from, pick, extra, fit: true });
// (A ChoiceCard pads inside itself: on Prism's one box the whole of it loses the padding.)
const paint = (to, from, pick) => ({ to, from, pick, look: true });

// Prism draws a select's arrow as two gradients, which the base rule would clear.
const arrow = 'background-image: linear-gradient(45deg, transparent 50%, var(--muted-foreground) 50%), linear-gradient(135deg, var(--muted-foreground) 50%, transparent 50%); background-position: calc(100% - 15px) 50%, calc(100% - 10px) 50%; background-size: 5px 5px; background-repeat: no-repeat;';

export default [
  // ── Dialogs ──
  fit('.pv-x', dialog, '[role=dialog] > button[aria-label="Close"]'),
  fit(':is(.pr-set-scrim, .pr-modal-scrim)', dialog, '[class~="inset-0"]'),
  // Prism's search box is a frame round a bare input: PasswordInput's frame is YunUI's
  // field of that shape, with the focus ring on the frame (SearchInput's is on its input).
  fit('.pv-search', fieldFrame, fieldPick),

  // ── A row's words (the rows and cards themselves: parts/regions/settings-frame.jsx) ──
  full(`${set} .pr-set-label`, group, rowTitle),
  full(`${set} :is(.pr-set-desc, .ft-lead)`, group, rowDesc),

  // A control across a card, without words of its own: with a row's room round it.
  // (The next row draws the line between them.)
  fit(`${set} .pr-set-wide`, group, row, 'border-bottom: 0;'),
  fit(`${set} .pr-set-wide > .pr-seg.is-wide`, tray, '[role=tablist]', 'margin-bottom: 0;'),

  // ── Choices: ChoiceCard (themes, approval policy) ──
  paint(':is(.pr-theme-card, .pr-policy-card):not([data-selected="true"])', choice(false), undefined),
  paint(':is(.pr-theme-card, .pr-policy-card)[data-selected="true"]', choice(true), undefined),
  fit(':is(.pr-theme-name, .pr-policy-title)', choice(false), 'span > span:first-child'),
  fit('.pr-policy-desc', choice(false), 'span > span:nth-child(2)'),

  // ── Buttons ──
  fit('.pv-btn:not(.is-ink, .is-danger, .is-quiet)', btn('secondary'), undefined),
  fit('.pv-btn.is-ink', btn('primary'), undefined),
  fit('.pv-btn.is-danger', btn('destructive'), undefined),
  fit('.pv-btn.is-quiet', btn('ghost'), undefined),
  fit(`${set} .pr-btn.is-danger-ghost`, btn('destructive'), undefined),
  fit('.pv-add', btn('outline'), undefined),
  fit(`:is(${set} .pr-btn-ghost, .pr-host-showall, .pr-kv-add)`, btn('ghost'), undefined),
  fit(':is(.pr-host-access:not([data-access-now="production"]), .pr-mcp-count)', btn('ghost', 'xs'), undefined),
  fit(':is(.pv-link, .pv-linkbtn, .pr-mcp-link, .pr-ab-ext)', btn('link'), undefined),
  fit(`:is(.pv-icon-btn, .pr-host-menu, .pr-host-x, .pr-secret-eye, .pr-kv-x, ${set} .pr-icon-btn:not(.pr-prompt-del))`, h(Y.IconButton, { icon: h(ico), label: 'x', size: 'sm', tooltip: false }), 'button'),
  // Tri-state overrides: a small outline button, a Badge once it says yes or no.
  fit('.pv-tri:not([data-state="on"], [data-state="off"])', btn('secondary', 'xs'), undefined),
  ...status('.pv-tri[data-state="on"]', 'success'),
  ...status('.pv-tri[data-state="off"]', 'error'),

  // ── Fields ──
  fit('.pv-input:not(.pv-select, textarea)', input, 'input'),
  fit('textarea.pv-input, textarea.pr-input-field', h(Y.Textarea), 'textarea'),
  fit(`:is(.pv-select, ${set} .pr-select)`, select, 'button', arrow),

  // ── Segmented control: SegmentedTray ──
  fit('.pv-seg', tray, '[role=tablist]'),
  fit('.pv-seg button[aria-pressed="true"]', tray, '[role=tab][data-state=active]'),
  fit('.pv-seg button:not([aria-pressed="true"])', tray, '[role=tab][data-state=inactive]'),
  // The tray marks the chosen one with a pill of its own (tabs-indicator): its paint on that button.
  paint('.pv-seg button[aria-pressed="true"]', tray, '[data-yunui="tabs-indicator"]'),

  // ── Provider list: the same nav items and group labels as SettingsShell ──
  // (Paint only: NavItem's own padding would cut the host off each row's second line.)
  fit('.pv-row:not([aria-current="true"])', shell, nav),
  fit('.pv-row[aria-current="true"]', shell, navOn),
  // (and the sidebar's pill under it, over Prism's tinted fill)
  paint('.pv-row[aria-current="true"]', sidebar, '.yunui-slider-pill.is-nav-bg'),
  full('.pv-row[aria-current="true"]::before', shell, `${navOn} > .nav-state-indicator`, 'content: "";'),
  full('.pv-group', shell, 'nav section > div:first-child', 'display: flex;'),

  // ── Cards and lists ──
  fit(':is(.pr-host-box:not(.is-empty), .pv-sync:not(.is-err), .pv-samp, .pr-mcp-many, .pr-host-box.is-empty)', group, groupBox),
  fit(':is(.pr-host-box:not(.is-empty) > *, .pr-mcp-pick + .pr-mcp-pick, .pr-host-audit-list li, .pv-ov-row, .pv-sync-item)', group, row),
  full(':is(.pr-host-name, .pr-cn-toolname, .pv-mstate-title)', group, rowTitle),
  fit(':is(.pr-host-line, .pr-host-about, .pr-skill-desc, .pr-cn-tooldesc, .pr-cn-desc)', group, rowDesc),
  // Every heading over a group: GroupLabel, as over a SettingsGroup.
  full(':is(.pr-host-h:not(.is-page), .pr-look-head, .pr-skill-grouphead)', label, 'h3', 'display: flex;'),
  fit(':is(.pr-mcp-pick, .pv-sync-item:not(.is-removed))', h(Y.ListItem, null, 'x'), undefined),
  // Connectors: a Card each, the ones that open are ChoiceCards.
  fit('.pr-cn-card:not(:has(.pr-cn-hit))', h(Y.Card), undefined),
  paint('.pr-cn-card:has(.pr-cn-hit)', choice(false), undefined),
  // Row glyphs: IconTile.
  { ...fit('.pr-host-row .pr-host-tile', tile), also: ['width', 'height'] },
  fit('.pr-host-box.is-empty .pr-host-tile', tile),
  // Model table: Table.
  fit('.pv-mrow:not(.is-head)', table, 'tbody tr'),
  fit('.pv-mrow.is-head', table, 'thead th'),
  // Disclosures (進階, details): DisclosureCard.
  fit('.pv-adv', disclosure, '[data-yunui="disclosure-card"]'),
  fit('.pv-adv-head', disclosure, 'button'),
  fit(':is(.pv-adv-head .pv-ctitle, .pv-details summary, .pr-host-details summary, .pr-mcp-more > summary)', disclosure, 'button > span:first-child'),
  fit('.pv-adv-head .pv-muted', disclosure, 'button > [data-slot="summary"]'),
  // Subscriptions: ConnectedAccountRow. Its sign-in: the OAuth button's frame.
  fit(':is(.cg-card, .cg-wait, [class~="pr-set-layer"] .pr-prompt)', account, '.border'),
  full(':is(.cg-card-title, .cg-wait-title)', group, rowTitle),

  // ── Banners and notes: Alert ──
  fit(':is(.pv-note:not([data-tone="warn"]), .pv-alert[data-tone="off"], .pr-host-note, .pr-cn-access, .pr-host-test.is-busy)', alert('neutral'), '[role]'),
  fit(':is(.pv-note[data-tone="warn"], .pv-alert:not([data-tone="off"]), .pv-form-err, .pr-host-err:not([data-code="host_key_changed"]))', alert('warning'), '[role]'),
  fit('.pr-host-err[data-code="host_key_changed"]', alert('error'), '[role]'),
  fit('.pr-host-test.is-ok', alert('success'), '[role]'),
  fit(':is(.pv-alert:not([data-tone="off"]) .pv-alert-title, .pv-alert:not([data-tone="off"]) .pv-alert-ico)', alert('warning'), '[role] p'),
  fit('.pr-host-err[data-code="host_key_changed"] .pr-host-err-title', alert('error'), '[role] p'),

  // ── Badges, dots, keys, code ──
  // (These have a mark of their own: it takes the dot's place, in the status' colour.)
  ...['true', 'false'].flatMap((ok) => {
    const from = h(Y.Badge, { variant: ok === 'true' ? 'success' : 'error', icon: h(ico) }, 'x');
    return [fit(`.pv-badge[data-ok="${ok}"]`, from, undefined, 'background: none; border: 0; padding-inline: 0;'), full(`.pv-badge[data-ok="${ok}"] svg`, from, 'span[aria-hidden]')];
  }),
  fit('[class~="pr-set-layer"] .pr-mtag', badge('default'), undefined),
  ...status('.pr-host-prod', 'error'),
  fit('.pr-ab-chip', badge('outline'), undefined),
  fit(':is(.pv-dot[data-tone="ok"], .pr-cn-state i[data-tone="on"], .pr-ab-status[data-tone="ok"] i, [class~="pr-set-layer"] .pr-mcp-dot[data-tone="ok"])', dot('online'), dotPick),
  fit(':is(.pv-dot[data-tone="warn"], .pr-cn-state i[data-tone="bad"], .pr-ab-status[data-tone="warn"] i)', dot('away'), dotPick),
  full(':is(.pv-pal kbd, .pv-add kbd, .pr-sp-foot kbd)', h(Y.Kbd, null, 'x'), undefined),
  full(':is(.pv-help, .pv-alert-hint, .pv-note, .pv-warn, .pv-url, .pv-keyenv) code', h(Y.InlineCode, null, 'x'), undefined),
  fit(':is(.pr-sp-fp, .pr-sp-raw, .pv-details pre, .pr-host-details pre)', h(P.CodeBlock, { code: 'x', language: 'text' }), 'div.overflow-hidden'),
  fit('.pr-sp-cmd', h(Y.InlineCode, null, 'x'), undefined),

  // ── Empty states: EmptyState ──
  full(':is(.pv-empty h2, .pr-host-box.is-empty .pr-host-name)', empty, 'h3'),
  fit(':is(.pv-empty p, .pv-list-empty, .pr-prompts-empty, .pr-host-audit-empty, .pv-pal-empty)', empty, 'p'),
  paint(':is(.pv-vtile, .pv-onb-tile)', choice(false), undefined),

  // ── ⌘K palette: CommandPalette ──
  fit('.pv-pal:not(.pr-search, [data-step="form"])', palette, opened + ' > div'),
  fit('.pv-pal:not(.pr-search) .pv-pal-search', palette, opened + ' > div > div:first-child'),
  fit('.pv-pal:not(.pr-search) .pv-pal-search input', palette, opened + ' input[role=combobox]'),
  fit('.pv-pal:not(.pr-search) .pv-pal-group', palette, opened + ' [role=listbox] .text-2xs'),
  fit('.pv-pal:not(.pr-search) .pv-pal-row:not([data-kb="true"])', palette, opened + ' [role=option][aria-selected=false]', 'position: relative;'),
  fit('.pv-pal:not(.pr-search) .pv-pal-row[data-kb="true"]', palette, opened + ' [role=option][aria-selected=true]', 'position: relative;'),
  fit('.pv-pal:not(.pr-search) .pv-pal-foot', palette, opened + ' > div > div:last-child'),

  // ── Forms and prompts: Dialog, ConfirmModal ──
  fit('.pv-pal[data-step="form"], .pr-modal.pr-sp', dialog, '[role=dialog]'),
  full(':is(.pv-form-head h2, .pr-sp-title, .pv-head-copy h1, .pv-list-head h2, .pr-host-h.is-page, .pr-cn-title)', dialog, '[role=dialog] h2'),
  fit(':is(.pv-form-sub, .pr-sp-lead)', dialog, '[role=dialog] p'),
  fit('.pr-modal.pr-confirm', confirm, '[role=dialog] > .bg-popover'),
  full('.pr-confirm-title', confirm, '#confirm-modal-title'),
  fit('.pr-confirm-body', confirm, '#confirm-modal-description'),
  // The ssh config suggestions under the host field: a menu.
  fit('.pr-host-sug', menu, '[role=menu]'),
  fit('.pr-host-sugrow', menu, '[role=menuitem]'),
];
