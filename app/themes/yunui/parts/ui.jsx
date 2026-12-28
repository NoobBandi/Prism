// Which of YunUI's components each of the kit's is (../../kit/README.md). YunUI's own parts, in the files beside this
// one, come first (index.jsx); this draws what they don't: a part that is new in the kit is here at once.

import { useEffect, useRef, useState } from 'react';
import {
  Badge as TheBadge, Button as TheButton, Card as TheCard, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Checkbox, ChoiceCard, Collapsible, CollapsibleContent, CollapsibleTrigger,
  Dialog as TheDialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
  EmptyState, IconButton as TheIconButton, InlineCode, Input as TheInput, Kbd as TheKbd, ListItem, NavItem as TheNavItem, NavTabs, NumberInput, PasswordInput, Picker, Popover as ThePopover, PopoverAnchor, PopoverContent, PopoverTrigger, Progress,
  SearchInput, Segmented as TheSegmented, Select as TheSelect, SelectContent, SelectItem, SelectTrigger, SelectValue, Separator, Spinner as TheSpinner, StatusIndicator, Switch as TheSwitch, Table as TheTable, TableBody, TableCell, TableHead, TableHeader, TableRow, Tabs as TheTabs, TabsList, TabsTrigger, Textarea, Tooltip, TooltipContent, TooltipTrigger,
} from '@yuhuanowo/yunui';
import { GroupLabel, SettingRow, SettingsGroup } from '@yuhuanowo/yunui/patterns';
import * as L from 'lucide-react';
import { Alert, Face, Svg, zh } from './lib.jsx';

const KIND = { main: 'default', danger: 'destructive', quiet: 'ghost', link: 'link', '': 'secondary' };
export const Button = ({ kind = '', size, wide, busy, icon, onPress, attrs, children, ...rest }) => <TheButton variant={KIND[kind]} size={kind === 'link' ? 'xs' : size === 'sm' ? 'sm' : undefined} className={wide ? 'w-full' : undefined} loading={busy} onClick={onPress} {...rest} {...attrs}>{busy ? null : icon}{children}</TheButton>;
export const IconButton = ({ kind = 'quiet', label, title, icon, active, onPress, attrs, size: _size, ...rest }) => <TheIconButton size="sm" tooltip={!title || title === label} variant={kind === 'main' ? 'default' : undefined} label={label} title={title === label ? undefined : title} pressed={active} icon={icon} onClick={onPress} {...rest} {...attrs} />;
const WORDS = () => (zh() ? { placeholder: '請選擇', search: '搜尋', noResults: '沒有符合的項目', clearSearch: '清除搜尋' } : { placeholder: 'Select…', search: 'Search', noResults: 'No matches', clearSearch: 'Clear search' });
/** A few choices that are only words: YunUI's Select (a button until it is touched). More than that: its Picker. */
export const plain = (options) => options.length > 0 && options.length <= 8 && options.every((o) => o.value !== '' && !o.desc && !o.detail && !o.icon && !o.group);
export const Short = ({ value, options, placeholder, label, disabled, onChange, className }) => (
  <TheSelect value={value || undefined} disabled={disabled} onValueChange={onChange}>
    <SelectTrigger aria-label={label} className={className}><SelectValue placeholder={placeholder || WORDS().placeholder} /></SelectTrigger>
    <SelectContent>{options.map((o) => <SelectItem key={o.value} value={o.value} disabled={o.disabled}>{o.label}</SelectItem>)}</SelectContent>
  </TheSelect>
);
export const Select = ({ value, options, placeholder, label, disabled, onChange }) => (plain(options) ? <Short value={value} options={options} placeholder={placeholder} label={label} disabled={disabled} onChange={onChange} /> : <Picker aria-label={label} value={value} disabled={disabled} searchable={options.length > 8} tooltip={options.some((o) => o.desc)} panelWidth="anchor" labels={placeholder ? { ...WORDS(), placeholder } : WORDS()} options={options.map((o) => ({ value: o.value, label: o.label, description: o.desc, group: o.group || undefined, disabled: o.disabled, icon: o.icon ? <Svg markup={o.icon} /> : undefined }))} onChange={onChange} />);
export const Segmented = ({ value, options, label, onChange }) => <TheSegmented aria-label={label} value={value} options={options.map((o) => ({ value: o.value, label: o.label }))} onChange={onChange} />;
export const Tabs = ({ value, items, compact, label, onChange, onClose, closeLabel }) => (onClose ? <NavTabs ariaLabel={label} activeKey={value} onChange={onChange} onClose={onClose} closeLabel={(k) => `${closeLabel} ${items.find((x) => x.value === k)?.name || ''}`} tabs={items.map((x) => ({ key: x.value, label: <span className="flex items-center gap-1.5" {...x.attrs}>{x.icon}{x.label}</span> }))} /> : <TheTabs value={value} onValueChange={onChange}><TabsList>{items.map((x) => <TabsTrigger key={x.value} value={x.value} disabled={x.disabled} title={x.name || x.label} aria-label={x.name || (typeof x.label === 'string' ? x.label : undefined)} className="gap-1" {...x.attrs}>{x.icon}{compact && x.value !== value ? null : x.label}{x.count ? <span className="tabular-nums text-muted-foreground">{x.count}</span> : null}</TabsTrigger>)}</TabsList></TheTabs>);
export const Switch = ({ on, label, disabled, onChange }) => <TheSwitch checked={!!on} label={label} disabled={disabled} onCheckedChange={onChange} />;
// (`loose`: its text is put into the box by the kit, never by React.)
export const Input = ({ value, onChange, label, area, secret, loose, attrs, ...rest }) => {
  const As = area ? Textarea : secret ? PasswordInput : TheInput;
  return <As {...(As === PasswordInput ? { labels: zh() ? { show: '顯示', hide: '隱藏' } : { show: 'Show', hide: 'Hide' } } : {})} {...(loose ? {} : { value })} aria-label={label} onChange={(e) => onChange(e.target.value)} {...rest} {...attrs} />;
};
export const Search = ({ value, label, placeholder, clearLabel, attrs, onChange }) => <SearchInput size="sm" value={value} aria-label={label} placeholder={placeholder} clearLabel={clearLabel} onChange={onChange} {...attrs} />;
export const Number = ({ value, min, max, step, label, disabled, placeholder, onChange }) => <NumberInput value={value ?? undefined} min={min ?? undefined} max={max ?? undefined} step={step ?? 1} disabled={disabled} placeholder={placeholder} aria-label={label} labels={zh() ? { increment: '增加', decrement: '減少' } : undefined} onChange={onChange} />;
export const Check = ({ on, label, attrs, onChange }) => <Checkbox checked={on === 'mixed' ? 'indeterminate' : !!on} aria-label={label} onClick={(e) => e.stopPropagation()} onCheckedChange={(v) => onChange(v === true)} {...attrs} />;
export const Field = ({ label, note, hint, group, children }) => { const As = group ? 'div' : 'label'; return <As className="flex min-w-0 flex-col gap-1.5">{label ? <span className="text-xs font-medium">{label}{note ? <span className="ml-1.5 font-normal text-muted-foreground">{note}</span> : null}</span> : null}{children}{hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}</As>; };

const SIZE = { xs: 'text-xs', sm: 'text-ui', md: 'text-base', lg: 'text-base', '2xl': 'text-xl' };
const INK = { muted: 'text-muted-foreground', danger: 'text-error', warning: 'text-warning', success: 'text-success' };
export const Text = ({ size = 'sm', weight, tone, mono, children }) => <span className={[SIZE[size], weight === 'medium' && 'font-medium', weight === 'semibold' && 'font-semibold', INK[tone], mono && 'font-mono'].filter(Boolean).join(' ')}>{children}</span>;
export const Spinner = () => <TheSpinner size="sm" aria-hidden />;
const TONE = { danger: 'error', error: 'error', warning: 'warning', success: 'success', info: 'info' };
export const Badge = ({ tone, title, children }) => <TheBadge variant={TONE[tone]} title={title}>{children}</TheBadge>;
export const NavList = ({ children }) => <div className="flex flex-col gap-2">{children}</div>;
export const NavGroup = ({ label, children }) => <section className="flex flex-col gap-0.5">{label ? <div className="nav-section pl-(--row-x)! pr-1! pt-2! pb-1!"><span className="min-w-0 truncate">{label}</span></div> : null}{children}</section>;
// The kit's icons have an element around them, which `.nav-item > .lucide` doesn't reach: its colours, on that element.
const RowGlyph = ({ children }) => <span aria-hidden="true" className="inline-flex shrink-0 text-(--text-tertiary) [.nav-item:hover_&]:text-foreground [.nav-item.active_&]:text-foreground">{children}</span>;
export const NavItem = ({ icon, label, title, active, end, more, attrs, onPress }) => <TheNavItem label={label} icon={icon ? <RowGlyph>{icon}</RowGlyph> : undefined} title={title} active={active} chevron={end ? <span className="max-w-24 truncate text-2xs font-normal text-muted-foreground">{end}</span> : undefined} onClick={onPress} action={more ? <TheIconButton size="sm" label={more.label} icon={more.icon} onClick={more.onPress} {...more.attrs} /> : undefined} {...attrs} />;
export const Empty = ({ icon, title, body, action }) => <EmptyState icon={icon || undefined} title={title} description={body} action={action} />;
export const Notice = ({ tone, title, children, actions }) => <Alert variant={TONE[tone] || 'neutral'} title={title} actions={actions?.length ? <>{actions}</> : undefined}>{children}</Alert>;
export const Dialog = ({ open, title, body, footer, wide, closeText, onClose, children }) => (
  <TheDialog open={open} onOpenChange={(o) => !o && onClose()}><DialogContent className={wide ? 'max-w-2xl' : undefined} closeLabel={closeText} onEscapeKeyDown={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}><DialogHeader><DialogTitle>{title}</DialogTitle>{body ? <DialogDescription asChild><div>{body}</div></DialogDescription> : null}</DialogHeader>{children}<DialogFooter>{footer}</DialogFooter></DialogContent></TheDialog>
);
/** Open or not, and opened when `asked` (a count) goes up. */
const useAsked = (asked) => {
  const [open, setOpen] = useState(false);
  const seen = useRef(asked);
  useEffect(() => { if (asked !== seen.current) setOpen(true); seen.current = asked; }, [asked]);
  return [open, setOpen];
};
export const MenuButton = ({ label, text, icon, groups, attrs, asked, onPick }) => {
  const [open, setOpen] = useAsked(asked);
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild><TheButton variant="ghost" size="sm" aria-label={`${label}: ${text || ''}`} {...attrs}>{icon}<span className="max-w-40 truncate">{text}</span></TheButton></DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="max-h-96 overflow-y-auto" onCloseAutoFocus={(e) => e.preventDefault()}>{groups.map((g, i) => <div key={g.label || i}>{i ? <DropdownMenuSeparator /> : null}{g.label ? <DropdownMenuLabel>{g.label}</DropdownMenuLabel> : null}{g.items.map((it) => <DropdownMenuItem key={it.id} disabled={it.disabled} aria-current={it.checked || undefined} onSelect={() => onPick(it.id)}>{it.icon}{it.label}</DropdownMenuItem>)}</div>)}</DropdownMenuContent>
    </DropdownMenu>
  );
};

// ── Boxes and rows ──
export const Card = ({ icon, title, desc, action, foot, tone, tall, attrs, pressAttrs, onPress, children }) => (
  <TheCard hover={!!onPress} className={`relative flex flex-col ${tall ? 'h-full' : ''} ${tone === 'danger' ? 'border-(--error)' : ''}`} {...attrs}>
    {title ? <CardHeader><div className="flex items-start gap-2">{icon}<CardTitle className="min-w-0 flex-1 break-words">{onPress ? <button type="button" className="text-left after:absolute after:inset-0 after:rounded-[inherit] focus-visible:underline" onClick={onPress} {...pressAttrs}>{title}</button> : title}</CardTitle>{action ? <span className="relative flex items-center gap-1">{action}</span> : null}</div>{desc ? <CardDescription>{desc}</CardDescription> : null}</CardHeader> : null}
    {children ? <CardContent className="relative flex flex-1 flex-col gap-2">{children}</CardContent> : null}
    {foot ? <CardFooter className="relative flex-wrap gap-2">{foot}</CardFooter> : null}
  </TheCard>
);
export const Group = ({ title, desc, action, foot, plain, children }) => (plain ? <section><GroupLabel title={title} description={desc} action={action} />{children}</section> : <SettingsGroup title={title || undefined} action={action || (desc ? <span className="text-xs text-muted-foreground">{desc}</span> : undefined)} footer={foot || undefined}>{children}</SettingsGroup>);
export const Setting = ({ icon, title, desc, hint, control }) => <div title={hint}><SettingRow title={icon ? <span className="flex items-center gap-2">{icon}{title}</span> : title} description={desc} control={control} /></div>;
export const Rows = ({ children }) => <div className="flex flex-col gap-0.5">{children}</div>;
export const Item = ({ icon, title, desc, hint, end, after, active, onPress, attrs }) => {
  const inside = <>{icon ? <span className="flex shrink-0 text-muted-foreground [&_svg]:size-4 [&_img]:size-5">{icon}</span> : null}<span className="flex min-w-0 flex-1 flex-col"><span className="truncate text-ui font-medium">{title}</span>{desc ? <span className="truncate text-2xs text-muted-foreground">{desc}</span> : null}</span>{end ? <span className="flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">{end}</span> : null}</>;
  const main = onPress ? <ListItem data-lines={desc ? '2' : undefined} className={active ? 'active' : undefined} aria-current={active || undefined} title={hint} onClick={onPress} {...attrs}>{inside}</ListItem> : <div className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2" title={hint} {...attrs}>{inside}</div>;
  return after ? <div className="flex min-w-0 items-center gap-2"><div className="min-w-0 flex-1">{main}</div><span className="flex shrink-0 items-center gap-1.5">{after}</span></div> : main;
};
export const Choice = ({ selected, title, desc, media, attrs, onPress, disabled }) => <ChoiceCard selected={selected} disabled={disabled} title={title} description={desc} media={media || undefined} onClick={onPress} {...attrs} />;
export const Fold = ({ open, status, icon, label, desc, end, attrs, onToggle, children }) => (
  <Collapsible open={!!open} onOpenChange={onToggle} {...attrs}>
    <CollapsibleTrigger asChild><TheButton variant="ghost" size="sm" className="w-full justify-start gap-2">{status === 'running' ? <TheSpinner size="sm" aria-hidden /> : icon}<span className={`min-w-0 truncate ${desc ? 'shrink-0' : 'flex-1 text-left'} ${status === 'error' ? 'text-error' : status === 'waiting' ? 'text-warning' : ''}`}>{label}</span>{desc ? <span className="min-w-0 flex-1 truncate text-left font-mono text-xs text-muted-foreground">{desc}</span> : null}{end ? <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">{end}</span> : null}<L.ChevronDown size={14} className={open ? 'rotate-180' : ''} /></TheButton></CollapsibleTrigger>
    <CollapsibleContent className="pl-6">{children}</CollapsibleContent>
  </Collapsible>
);
export const Frame = ({ title, meta, actions, children }) => <TheCard className="overflow-hidden"><div className="flex h-9 items-center gap-2 border-b border-hairline pr-1 pl-3 text-xs text-muted-foreground"><span className="flex-1 truncate font-mono">{title}</span>{meta}{actions}</div><div className="p-3 font-mono text-xs leading-relaxed">{children}</div></TheCard>;
export const Pre = ({ children }) => <div className="max-h-80 overflow-auto rounded-lg bg-tile px-3 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</div>;
export const Table = ({ label, head, rows }) => <TheTable scrollLabel={label}><TableHeader><TableRow>{head.map((h, i) => <TableHead key={i} className={i === 1 ? 'w-full' : undefined}>{h}</TableHead>)}</TableRow></TableHeader><TableBody>{rows.map((r) => <TableRow key={r.id} data-state={r.on ? 'selected' : undefined} className={r.onPress ? 'cursor-pointer' : undefined} onClick={r.onPress} {...r.attrs}>{r.cells.map((c, i) => <TableCell key={i} className={i === 1 ? 'max-w-0' : undefined}>{c}</TableCell>)}</TableRow>)}</TableBody></TheTable>;

// ── Over the page ──
const Spot = ({ box }) => <span aria-hidden="true" tabIndex={-1} style={{ position: 'fixed', left: box.x, top: box.y, width: box.width, height: box.height, pointerEvents: 'none' }} />;
export const Popover = ({ label, text, title, icon, side, open, onOpenChange, attrs, children }) => <ThePopover open={open} onOpenChange={onOpenChange}><PopoverTrigger asChild>{text ? <TheButton variant="ghost" size="sm" title={title || label} {...attrs}>{icon}{text}</TheButton> : <TheIconButton size="sm" tooltip={!title || title === label} label={label} title={title === label ? undefined : title} icon={icon} {...attrs} />}</PopoverTrigger><PopoverContent side={side} align="start" collisionPadding={8} className="w-auto p-3" onCloseAutoFocus={(e) => e.preventDefault()}>{children}</PopoverContent></ThePopover>;
export const Floating = ({ open, box, side, attrs, onClose, children }) => <ThePopover open={open} onOpenChange={(o) => !o && onClose()}><PopoverAnchor asChild>{Spot({ box })}</PopoverAnchor><PopoverContent side={side} collisionPadding={8} updatePositionStrategy="always" className="w-auto p-1" onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()} {...attrs}>{children}</PopoverContent></ThePopover>;
export const Tip = ({ box, side, children }) => <Tooltip open delayDuration={0}><TooltipTrigger asChild>{Spot({ box })}</TooltipTrigger><TooltipContent side={side} sideOffset={8} collisionPadding={8}>{children}</TooltipContent></Tooltip>;

// ── Small things ──
export const Avatar = ({ size = 32, src, text, colour, busy }) => (src ? <img src={src} alt="" className="shrink-0 rounded-xl object-cover" style={{ width: size, height: size }} /> : <Face id={text || '?'} color={colour} size={size} state={busy ? 'working' : 'idle'} />);
const DOT = { success: 'online', warning: 'away', danger: 'busy', info: 'online' };
export const Dot = ({ tone }) => <StatusIndicator status={DOT[tone] || 'neutral'} />;
export const Mark = ({ state }) => (state === 'active' ? <TheSpinner size="sm" aria-hidden /> : state === 'done' ? <L.CircleCheck size={16} className="shrink-0 text-success" /> : state === 'failed' ? <L.CircleX size={16} className="shrink-0 text-error" /> : <L.Circle size={16} className="shrink-0 text-muted-foreground" />);
export const Delta = ({ added, removed }) => <span className="inline-flex gap-1 font-mono text-xs tabular-nums"><span className="text-success">+{added || 0}</span><span className="text-error">−{removed || 0}</span></span>;
export const Meter = ({ label, value, text, tone }) => <div className="flex flex-col gap-1"><div className="flex justify-between gap-2 text-xs"><span className="text-muted-foreground">{label}</span><span className={`tabular-nums ${tone === 'warning' ? 'text-warning' : ''}`}>{text}</span></div><Progress value={Math.min(100, value)} aria-label={`${label} ${text}`} /></div>;
export const Bubble = ({ quote, children }) => <div className="flex max-w-[80%] flex-col gap-2 rounded-2xl bg-tile px-3.5 py-2 text-ui">{quote ? <blockquote className="m-0 border-l-2 border-hairline pl-2 text-xs text-muted-foreground">{quote}</blockquote> : null}{children}</div>;
export const Code = InlineCode;
export const Kbd = TheKbd;
export const Line = ({ upright }) => <Separator orientation={upright ? 'vertical' : 'horizontal'} />;
export const Bar = ({ children }) => <TheCard className="flex items-center rounded-full px-px">{children}</TheCard>;
export const Stop = () => <L.Square size={12} fill="currentColor" />;

const small = (C) => () => <C size={14} />;
export const icons = Object.fromEntries(Object.entries({
  plus: L.Plus, minus: L.Minus, close: L.X, more: L.Ellipsis, check: L.Check, copy: L.Copy, edit: L.Pencil, undo: L.Undo2, redo: L.RefreshCw, download: L.Download, trash: L.Trash2, save: L.Save, search: L.Search, settings: L.Settings, sliders: L.SlidersHorizontal,
  back: L.ArrowLeft, forward: L.ArrowRight, out: L.ArrowUpRight, left: L.ChevronLeft, right: L.ChevronRight, up: L.ChevronUp, down: L.ChevronDown, top: L.ArrowUp, bottom: L.ArrowDown, quote: L.TextQuote, idea: L.Brain, steps: L.ListChecks, diff: L.FileDiff, file: L.FileText, folder: L.Folder,
  branch: L.GitBranch, chat: L.MessageSquare, users: L.Users, bot: L.Bot, skill: L.Sparkles, globe: L.Globe, server: L.Server, history: L.History, pin: L.Pin, star: L.Star, play: L.Play, pause: L.Pause, image: L.ImagePlus, sound: L.Volume2, mute: L.VolumeX, dice: L.Dices, clip: L.Paperclip, keep: L.Infinity, wide: L.Maximize2, narrow: L.Minimize2, hide: L.PanelRightClose,
}).map(([k, C]) => [k, small(C)]));
