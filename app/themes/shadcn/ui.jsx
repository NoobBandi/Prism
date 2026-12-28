// Which of shadcn/ui's components each of the kit's is (../kit/README.md).

import { useEffect, useRef, useState } from 'react';
import * as L from 'lucide-react';
import { ArrowUp, ChevronRight, CircleAlert, CircleCheck, Eye, EyeOff, FileText, Info, Plus as PlusIcon, Search as SearchIcon, Square, TriangleAlert, X } from 'lucide-react';
import { memberColour } from '../kit/shapes.jsx';
import { cn } from 'cn';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Avatar as TheAvatar, AvatarBadge, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge as TheBadge } from '@/components/ui/badge';
import { Button as TheButton } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button-group';
import { Card as TheCard, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Command as TheCommand, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from '@/components/ui/command';
import { Dialog as TheDialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Empty as TheEmpty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field as TheField, FieldContent, FieldDescription, FieldLabel, FieldTitle } from '@/components/ui/field';
import { Input as TheInput } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupTextarea } from '@/components/ui/input-group';
import { Item as TheItem, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Kbd } from '@/components/ui/kbd';
import { Popover as ThePopover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Progress } from '@/components/ui/progress';
import { Select as TheSelect, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupAction, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuAction, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarMenuSub, SidebarProvider } from '@/components/ui/sidebar';
import { Spinner as TheSpinner } from '@/components/ui/spinner';
import { Switch as TheSwitch } from '@/components/ui/switch';
import { Table as TheTable, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs as TheTabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

export { glyphs } from './glyphs.js';
export const wrap = (node) => <TooltipProvider>{node}</TooltipProvider>;

const KIND = { main: 'default', danger: 'destructive', quiet: 'ghost', link: 'link', '': 'outline' };
export const Button = ({ kind = '', size, wide, busy, icon, onPress, attrs, children, ...rest }) => (
  <TheButton type="button" variant={KIND[kind]} size={kind === 'link' ? 'sm' : size === 'sm' ? 'sm' : 'default'} className={cn(wide && 'w-full', kind === 'link' && 'h-auto p-0 text-[length:inherit]')} disabled={rest.disabled || busy} onClick={onPress} {...rest} {...attrs}>
    {busy ? <TheSpinner /> : icon}{children}
  </TheButton>
);
export const IconButton = ({ kind = 'quiet', size, label, icon, active, onPress, attrs, ...rest }) => (
  <TheButton type="button" variant={active ? 'secondary' : KIND[kind]} size={size === 'xs' ? 'icon-xs' : 'icon-sm'} aria-label={label} aria-pressed={active} onClick={onPress} {...rest} {...attrs}>{icon}</TheButton>
);

/** Options in the groups they come in. */
const grouped = (options) => {
  const out = [];
  for (const o of options) (out.at(-1)?.label === (o.group || '') ? out.at(-1) : out[out.push({ label: o.group || '', items: [] }) - 1]).items.push(o);
  return out;
};
export const Select = ({ value, options, placeholder, label, disabled, onChange }) => (
  <TheSelect value={value} disabled={disabled} onValueChange={onChange}>
    <SelectTrigger size="sm" aria-label={label} className="w-full"><SelectValue placeholder={placeholder} /></SelectTrigger>
    <SelectContent>
      {grouped(options).map((g) => (
        <SelectGroup key={g.label}>
          {g.label ? <SelectLabel>{g.label}</SelectLabel> : null}
          {g.items.map((o) => <SelectItem key={o.value} value={o.value} disabled={o.disabled}>{o.icon ? <span aria-hidden="true" className="inline-flex" dangerouslySetInnerHTML={{ __html: o.icon }} /> : null}{o.label}</SelectItem>)}
        </SelectGroup>
      ))}
    </SelectContent>
  </TheSelect>
);
export const Segmented = ({ value, options, label, onChange }) => (
  <TheTabs value={value} onValueChange={onChange}><TabsList aria-label={label}>{options.map((o) => <TabsTrigger key={o.value} value={o.value} title={o.desc}>{o.label}</TabsTrigger>)}</TabsList></TheTabs>
);
export const Tabs = ({ value, items, compact, onChange, onClose, closeLabel }) => (
  <TheTabs value={value} onValueChange={onChange}><TabsList>{items.map((x) => <TabsTrigger key={x.value} value={x.value} disabled={x.disabled} title={x.name || x.label} aria-label={x.name || x.label} {...x.attrs}>{x.icon}{compact && x.value !== value ? null : x.label}{x.count ? <span className="text-xs text-muted-foreground">{x.count}</span> : null}{onClose ? <span role="button" aria-label={`${closeLabel} ${x.name}`} className="-mr-1 rounded-sm p-0.5 opacity-60 hover:bg-muted hover:opacity-100" onPointerDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); onClose(x.value); }}><X className="size-3" /></span> : null}</TabsTrigger>)}</TabsList></TheTabs>
);
export const Switch = ({ on, label, disabled, onChange }) => <TheSwitch checked={on} aria-label={label} disabled={disabled} onCheckedChange={onChange} />;
// (`loose`: its text is put into the box by the kit, never by React.)
/** A password that can be looked at. */
const Secret = ({ peek, ...rest }) => {
  const [seen, setSeen] = useState(false);
  return <InputGroup><InputGroupInput type={seen ? 'text' : 'password'} {...rest} /><InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" title={peek?.[+seen]} aria-label={peek?.[+seen]} aria-pressed={seen} onClick={() => setSeen(!seen)}>{seen ? <EyeOff /> : <Eye />}</InputGroupButton></InputGroupAddon></InputGroup>;
};
export const Input = ({ value, onChange, label, area, secret, peek, loose, attrs, ...rest }) => {
  if (secret && !area) return <Secret peek={peek} {...(loose ? {} : { value })} aria-label={label} onChange={(e) => onChange(e.target.value)} {...rest} {...attrs} />;
  const As = area ? Textarea : TheInput;
  return <As {...(loose ? {} : { value })} aria-label={label} onChange={(e) => onChange(e.target.value)} {...rest} {...attrs} />;
};
export const Search = ({ value, label, placeholder, clearLabel, attrs, onChange }) => (
  <InputGroup className="h-8"><InputGroupAddon><SearchIcon /></InputGroupAddon><InputGroupInput value={value} aria-label={label} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} {...attrs} />{value ? <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label={clearLabel} onClick={() => onChange('')}><X /></InputGroupButton></InputGroupAddon> : null}</InputGroup>
);
export const Check = ({ on, label, attrs, onChange }) => <Checkbox checked={on === 'mixed' ? 'indeterminate' : !!on} aria-label={label} onClick={(e) => e.stopPropagation()} onCheckedChange={(v) => onChange(v === true)} {...attrs} />;
export const Field = ({ label, note, hint, group, children }) => (
  <TheField className="gap-2">{label ? (group ? <FieldTitle>{label}{note ? <span className="font-normal text-muted-foreground">{note}</span> : null}</FieldTitle> : <FieldLabel>{label}{note ? <span className="font-normal text-muted-foreground">{note}</span> : null}</FieldLabel>) : null}{children}{hint ? <FieldDescription className="text-xs">{hint}</FieldDescription> : null}</TheField>
);
export const Number = ({ value, min, max, step, label, disabled, placeholder, onChange }) => <TheInput placeholder={placeholder} type="number" className="h-8" defaultValue={value ?? ''} key={value} min={min ?? undefined} max={max ?? undefined} step={step ?? undefined} aria-label={label} disabled={disabled} onBlur={(e) => e.target.value !== '' && onChange(+e.target.value)} />;

const SIZE = { xs: 'text-xs', sm: 'text-sm', md: 'text-base', lg: 'text-lg', '2xl': 'text-2xl tracking-tight' };
const INK = { muted: 'text-muted-foreground', danger: 'text-destructive', warning: 'text-amber-700 dark:text-amber-400', success: 'text-emerald-700 dark:text-emerald-400' };
export const Text = ({ size = 'sm', weight, tone, mono, children }) => <span className={cn(SIZE[size], weight === 'medium' && 'font-medium', weight === 'semibold' && 'font-semibold', INK[tone], mono && 'font-mono')}>{children}</span>;
export const Spinner = () => <TheSpinner className="size-3.5 text-muted-foreground" />;
export const Badge = ({ tone, children, title }) => <TheBadge variant={tone === 'danger' ? 'destructive' : 'outline'} className={cn(tone !== 'danger' && INK[tone])} title={title}>{children}</TheBadge>;
export const Empty = ({ icon, title, body, action }) => <TheEmpty className="border-0 p-6"><EmptyHeader>{icon ? <EmptyMedia variant="icon">{icon}</EmptyMedia> : null}<EmptyTitle className="text-sm">{title}</EmptyTitle>{body ? <EmptyDescription>{body}</EmptyDescription> : null}</EmptyHeader>{action ? <EmptyContent>{action}</EmptyContent> : null}</TheEmpty>;
const LEVEL = { info: <Info />, success: <CircleCheck />, warning: <TriangleAlert />, error: <CircleAlert /> };
export const Notice = ({ tone, title, children, actions }) => <Alert variant={tone === 'error' ? 'destructive' : 'default'}>{LEVEL[tone] || LEVEL.info}<AlertTitle className="line-clamp-none">{title}</AlertTitle><AlertDescription>{children}{actions?.length ? <span className="flex flex-wrap gap-2 pt-1">{actions}</span> : null}</AlertDescription></Alert>;
export const Toast = ({ level, action, onAction, attrs, children }) => (
  <Alert variant={level === 'error' ? 'destructive' : 'default'} className="pointer-events-auto items-center bg-popover shadow-lg [&>svg]:translate-y-0 animate-in fade-in slide-in-from-top-2" {...attrs}>
    {LEVEL[level] || LEVEL.info}<AlertTitle className="flex items-center gap-2"><span className="flex-1">{children}</span>{action ? <TheButton size="xs" variant="outline" onClick={onAction}>{action}</TheButton> : null}</AlertTitle>
  </Alert>
);

// Prism owns Enter and Esc of a question.
export const Dialog = ({ open, alert, title, body, footer, wide, picture, closeText, onClose, children }) => {
  const [Root, Content, Header, Title, Description, Footer] = alert ? [AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter] : [TheDialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter];
  return (
    <Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Content {...(alert ? {} : { showCloseButton: false })} className={cn('max-h-[88vh] overflow-y-auto', wide && 'sm:max-w-2xl', picture && 'w-fit min-w-64 sm:max-w-[min(92vw,64rem)]')} onEscapeKeyDown={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}>
        <Header><Title className={cn('[overflow-wrap:anywhere]', picture && 'line-clamp-2 text-sm font-medium')}>{title}</Title>{body ? <Description asChild><div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{body}</div></Description> : <Description className="sr-only">{typeof title === 'string' ? title : ''}</Description>}</Header>
        {alert ? null : <TheButton type="button" variant="ghost" size="icon-sm" className="absolute top-3 right-3" aria-label={closeText} title={closeText} onClick={onClose}><X /></TheButton>}
        {children}
        {footer ? <Footer className="items-center">{footer}</Footer> : null}
      </Content>
    </Root>
  );
};

const Choices = ({ items, onPick }) => items.map((it, i) => (it === 'sep' ? <DropdownMenuSeparator key={i} /> : (
  <DropdownMenuItem key={it.id} variant={it.danger ? 'destructive' : 'default'} disabled={it.disabled} data-ctx={it.id} className={cn(it.checked && 'bg-accent')} onSelect={() => onPick(it.id)}>
    {it.icon}<span className="flex min-w-0 flex-col"><span className="truncate">{it.label}</span>{it.desc ? <span className="text-xs text-muted-foreground">{it.desc}</span> : null}</span>{it.hint ? <DropdownMenuShortcut className="tracking-normal">{it.hint}</DropdownMenuShortcut> : null}
  </DropdownMenuItem>
)));
export const Menu = ({ open, box, align = 'start', items, onPick, onClose }) => (
  <DropdownMenu open={open} modal={false} onOpenChange={(o) => !o && onClose()}>
    <DropdownMenuTrigger asChild><span aria-hidden="true" tabIndex={-1} style={{ position: 'fixed', left: box.x, top: box.y, width: box.width, height: box.height, pointerEvents: 'none' }} /></DropdownMenuTrigger>
    <DropdownMenuContent align={align} collisionPadding={8} className="min-w-48" onCloseAutoFocus={(e) => e.preventDefault()}><Choices items={items} onPick={onPick} /></DropdownMenuContent>
  </DropdownMenu>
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
    <DropdownMenuTrigger asChild><TheButton type="button" variant="ghost" size="sm" aria-label={`${label}: ${text || ''}`} {...attrs}>{icon}<span className="max-w-40 truncate">{text}</span></TheButton></DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="start" className={cn('max-h-96 min-w-56', groups.reduce((n, g) => n + g.items.length + 1, 0) > 9 && '[scrollbar-gutter:stable] [scrollbar-width:thin]')} onCloseAutoFocus={(e) => e.preventDefault()}>
      {groups.map((g, i) => <DropdownMenuGroup key={g.label || i}>{i ? <DropdownMenuSeparator /> : null}{g.label ? <DropdownMenuLabel className="text-xs text-muted-foreground">{g.label}</DropdownMenuLabel> : null}<Choices items={g.items} onPick={onPick} /></DropdownMenuGroup>)}
    </DropdownMenuContent>
  </DropdownMenu>
  );
};

export const Command = ({ query, placeholder, title, busy, empty, rows, hints, onQuery, onPick, onClose }) => {
  const groups = [];
  rows.forEach((r, i) => (groups.length && groups.at(-1).label === r.group ? groups.at(-1) : groups[groups.push({ label: r.group, items: [] }) - 1]).items.push([r, i]));
  return (
    <CommandDialog open onOpenChange={(o) => !o && onClose()} title={title} description={placeholder}>
      <TheCommand shouldFilter={false}>
        <CommandInput value={query} placeholder={placeholder} onValueChange={onQuery} />
        <CommandList>
          {rows.length ? null : <CommandEmpty>{busy ? <TheSpinner className="mx-auto" /> : empty}</CommandEmpty>}
          {groups.map((g) => <CommandGroup key={g.label || ''} heading={g.label}>{g.items.map(([r, i]) => <CommandItem key={r.key} value={r.key} disabled={r.disabled} onSelect={() => onPick(i)}>{r.icon}<span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{r.title}</span>{r.detail ? <span className="truncate text-xs text-muted-foreground">{r.detail}</span> : null}</span>{r.when ? <CommandShortcut className="tracking-normal">{r.when}</CommandShortcut> : null}</CommandItem>)}</CommandGroup>)}
        </CommandList>
        <div className="flex gap-3 border-t px-3 py-2 text-xs text-muted-foreground">{hints.map(([k, t]) => <span key={k} className="flex items-center gap-1"><Kbd>{k}</Kbd>{t}</span>)}</div>
      </TheCommand>
    </CommandDialog>
  );
};

// ── The sidebar: shadcn's own, standing in Prism's column ──
export const Nav = ({ label, head, foot, children }) => (
  <SidebarProvider className="h-full min-h-0" style={{ '--sidebar-width': '100%' }}>
    <Sidebar collapsible="none" className="w-full bg-transparent" aria-label={label}>
      <SidebarHeader className="px-4 pt-3">{head}</SidebarHeader>
      <SidebarContent className="gap-0">{children}</SidebarContent>
      <SidebarFooter><SidebarMenu>{foot}</SidebarMenu></SidebarFooter>
    </Sidebar>
  </SidebarProvider>
);
/** Rows of the kind a sidebar has, without its frame. */
export const NavList = ({ children }) => <SidebarProvider className="min-h-0" style={{ '--sidebar-width': '100%' }}><Sidebar collapsible="none" className="h-auto w-full bg-transparent">{children}</Sidebar></SidebarProvider>;
/** How far in an Item, a row of the sidebar and a Fold begin (../kit). */
export const inset = '0.45rem', navInset = '0.45rem', foldInset = '0.45rem', headInset = '0.45rem';
export const NavGroup = ({ label, action, children }) => (
  <SidebarGroup className="py-1">
    {label ? <SidebarGroupLabel>{label}</SidebarGroupLabel> : null}
    {action ? <SidebarGroupAction className="top-2.5" title={action.label} aria-label={action.label} onClick={action.onPress}>{action.icon || <PlusIcon />}</SidebarGroupAction> : null}
    <SidebarGroupContent><SidebarMenu>{children}</SidebarMenu></SidebarGroupContent>
  </SidebarGroup>
);
export const NavItem = ({ icon, label, title, active, end, more, checked, attrs, onPress, onContextMenu, children }) => (
  <SidebarMenuItem>
    <div data-nav-row="" className="relative">
    <SidebarMenuButton isActive={active || !!checked} aria-current={active ? 'page' : undefined} title={title} onClick={onPress} onContextMenu={onContextMenu} {...attrs}>{icon}<span>{label}</span></SidebarMenuButton>
    {end ? <SidebarMenuBadge data-nav-end="" className="font-normal text-muted-foreground">{end}</SidebarMenuBadge> : null}
    {more ? <SidebarMenuAction data-nav-more="" title={more.label} aria-label={more.label} onClick={more.onPress} {...more.attrs}>{more.icon}</SidebarMenuAction> : null}
    </div>
    {children ? <SidebarMenuSub className="mr-0 pr-0">{children}</SidebarMenuSub> : null}
  </SidebarMenuItem>
);

// ── The message box: an InputGroup ──
export const Box = ({ dragging, top, files, field, start, end }) => (
  <InputGroup className={cn('h-auto flex-col rounded-xl bg-background shadow-xs', dragging && 'border-ring ring-[3px] ring-ring/50')}>
    {top || files.length ? <InputGroupAddon align="block-start" className="flex-wrap">{top}{files}</InputGroupAddon> : null}
    <InputGroupTextarea className="min-h-12 flex-none px-4 text-sm" {...field} />
    <InputGroupAddon align="block-end" className="flex-wrap gap-1 px-2 pb-2">{start}<span className="ml-auto flex flex-wrap items-center justify-end gap-1">{end}</span></InputGroupAddon>
  </InputGroup>
);
export const File = ({ name, meta, src, icon, busy, error, removeLabel, onOpen, onRemove }) => (
  <TheItem variant="outline" size="sm" className={cn('w-auto max-w-56 gap-2 p-1.5', error && 'border-destructive')}>
    <ItemMedia onClick={onOpen}>{busy ? <TheSpinner /> : src ? <img src={src} alt="" className="size-8 rounded object-cover" /> : icon || <FileText className="size-4" />}</ItemMedia>
    <ItemContent className="min-w-0 gap-0"><ItemTitle className="block max-w-full truncate text-xs">{name}</ItemTitle>{meta ? <ItemDescription className="text-xs">{meta}</ItemDescription> : null}</ItemContent>
    {onRemove ? <TheButton type="button" variant="ghost" size="icon-xs" aria-label={removeLabel} onClick={onRemove}><X /></TheButton> : null}
  </TheItem>
);
export const Suggest = ({ items, at, id, onPick, onPoint }) => {
  const box = useRef(null);
  useEffect(() => box.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }), [at]);
  return (
    <div ref={box} id={id} role="listbox" className="max-h-72 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-md">
      {items.map((x, i) => <div key={x.id} role="option" aria-selected={i === at} className="flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm aria-selected:bg-accent" onPointerMove={() => onPoint(i)} onMouseDown={(e) => { e.preventDefault(); onPick(x); }}>{x.icon}<span>{x.label}</span><span className="truncate text-xs text-muted-foreground">{x.description}</span></div>)}
    </div>
  );
};

// ── Boxes and rows ──
export const Card = ({ icon, title, desc, action, foot, tone, tall, attrs, pressAttrs, onPress, children }) => (
  <TheCard className={cn('gap-3 py-4 shadow-xs', tall && 'h-full', tone === 'danger' && 'border-destructive', onPress && 'relative transition-colors hover:bg-accent/40')} {...attrs}>
    {title ? (
      <CardHeader className="gap-1 px-4">
        <CardTitle className="flex items-center gap-2 text-sm leading-snug [overflow-wrap:anywhere]">{icon}{onPress ? <button type="button" className="text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50" onClick={onPress} {...pressAttrs}>{title}</button> : title}</CardTitle>
        {desc ? <CardDescription>{desc}</CardDescription> : null}
        {action ? <CardAction className="relative z-[1] -my-1.5 flex items-center gap-1 self-center">{action}</CardAction> : null}
      </CardHeader>
    ) : null}
    {children ? <CardContent className={cn('flex flex-col gap-2 px-4', tall && 'flex-1', onPress && 'relative z-[1] pointer-events-none [&_button]:pointer-events-auto')}>{children}</CardContent> : null}
    {foot ? <CardFooter className="relative z-[1] flex-wrap gap-2 px-4">{foot}</CardFooter> : null}
  </TheCard>
);
export const Group = ({ title, desc, action, foot, plain, children }) => (
  <section className="flex flex-col gap-2">
    {title || action ? <div className={cn('flex justify-between gap-3', desc ? 'items-end' : 'items-center')}><div className="flex min-w-0 flex-col"><h3 className="m-0 text-sm font-medium">{title}</h3>{desc ? <p className="m-0 text-xs text-muted-foreground">{desc}</p> : null}</div>{action}</div> : null}
    {plain ? children : <TheCard className="gap-0 px-4 py-1 shadow-xs">{children}</TheCard>}
    {foot ? <p className="m-0 text-xs text-muted-foreground">{foot}</p> : null}
  </section>
);
export const Setting = ({ icon, title, desc, hint, control }) => (
  <TheField orientation="horizontal" className="flex-wrap items-center! justify-between gap-x-6 gap-y-2 py-3" title={hint}><div className="flex min-w-[min(10rem,50%)] flex-1 items-center gap-3">{icon}<FieldContent>{typeof title === 'string' ? <FieldTitle>{title}</FieldTitle> : title}{desc ? <FieldDescription className="text-xs">{desc}</FieldDescription> : null}</FieldContent></div><div className="flex-none">{control}</div></TheField>
);
export const Rows = ({ children }) => <ItemGroup className="gap-0.5">{children}</ItemGroup>;
export const Item = ({ icon, title, desc, hint, end, after, active, onPress, attrs }) => {
  const inside = <>{icon ? <ItemMedia className="[&_svg]:size-4 [&_img]:size-5">{icon}</ItemMedia> : null}<ItemContent className="min-w-0 gap-0.5"><ItemTitle className="block w-full max-w-full truncate">{title}</ItemTitle>{desc ? <ItemDescription className="line-clamp-none block truncate text-xs">{desc}</ItemDescription> : null}</ItemContent>{end ? <ItemActions className="gap-1.5 text-xs text-muted-foreground">{end}</ItemActions> : null}</>;
  const look = cn('w-full min-w-0 flex-1 flex-nowrap gap-2.5 px-2 py-1.5 text-left', active && 'bg-accent text-accent-foreground');
  const main = onPress ? <TheItem asChild size="sm" className={cn(look, 'cursor-pointer hover:bg-accent/60')}><button type="button" title={hint} aria-current={active ? 'true' : undefined} onClick={onPress} {...attrs}>{inside}</button></TheItem> : <TheItem size="sm" className={look} title={hint} {...attrs}>{inside}</TheItem>;
  return after ? <div className="flex min-w-0 items-center gap-1.5">{main}<ItemActions className="shrink-0 gap-1.5">{after}</ItemActions></div> : main;
};
export const Choice = ({ selected, multi, disabled, title, desc, media, attrs, onPress }) => (
  <TheItem asChild variant="outline" size="sm" className={cn('h-full w-full cursor-pointer flex-col items-stretch gap-0 overflow-hidden rounded-lg p-0 text-left shadow-xs hover:bg-accent/50', selected && 'border-primary bg-accent/40 ring-1 ring-primary')}>
    <button type="button" role={multi ? 'checkbox' : 'radio'} aria-checked={!!selected} disabled={disabled} onClick={onPress} {...attrs}>{media}<ItemContent className="gap-0.5 px-3 py-2.5"><ItemTitle className="block max-w-full truncate">{title}</ItemTitle>{desc ? <ItemDescription className="line-clamp-3 text-xs text-wrap">{desc}</ItemDescription> : null}</ItemContent></button>
  </TheItem>
);
const RUN = { running: 'text-foreground', waiting: INK.warning, warning: INK.warning, error: INK.danger };
export const Fold = ({ open, group, status, icon, label, desc, end, attrs, onToggle, children }) => (
  <Collapsible open={!!open} onOpenChange={onToggle} {...attrs}>
    <CollapsibleTrigger className={cn('group/fold flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_svg]:size-4 [&_svg]:shrink-0', group && 'font-medium')}>
      {status === 'running' ? <TheSpinner /> : icon}<span className={cn('min-w-0 truncate', desc ? 'shrink-0 font-medium' : 'flex-1', RUN[status])}>{label}</span>{desc ? <span className="min-w-0 flex-1 truncate font-mono text-xs">{desc}</span> : null}{end ? <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums">{end}</span> : null}<ChevronRight className="opacity-60 transition-transform group-data-[state=open]/fold:rotate-90" />
    </CollapsibleTrigger>
    <CollapsibleContent className={cn('ml-4 border-l pl-3', children && 'py-1')}>{children}</CollapsibleContent>
  </Collapsible>
);
export const Frame = ({ title, meta, actions, children }) => (
  <TheCard className="gap-0 overflow-hidden rounded-lg py-0 shadow-none"><div className="flex h-9 items-center gap-2 border-b bg-muted/50 pr-1 pl-3 text-xs text-muted-foreground"><FileText className="size-3.5" /><span className="flex-1 truncate font-mono">{title}</span>{meta}{actions}</div><div className="p-3 font-mono text-[13px] leading-relaxed">{children}</div></TheCard>
);
export const Pre = ({ children }) => <div className="max-h-80 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</div>;
export const Table = ({ label, head, rows }) => (
  <TheTable aria-label={label}>
    <TableHeader><TableRow>{head.map((h, i) => <TableHead key={i} className={i === 0 ? 'w-8' : i === 1 ? 'w-full' : undefined}>{h}</TableHead>)}</TableRow></TableHeader>
    <TableBody>{rows.map((r) => <TableRow key={r.id} data-state={r.on ? 'selected' : undefined} className={cn(r.group && 'bg-muted/50 font-medium', r.onPress && 'cursor-pointer')} onClick={r.onPress} {...r.attrs}>{r.cells.map((c, i) => <TableCell key={i} className={i === 1 ? 'max-w-0' : undefined}>{c}</TableCell>)}</TableRow>)}</TableBody>
  </TheTable>
);

// ── Small things ──
export const Bubble = ({ quote, bare, children }) => <div className={cn('flex max-w-[80%] flex-col gap-2 text-sm [overflow-wrap:anywhere]', !bare && 'rounded-lg bg-primary px-3 py-2 text-primary-foreground')}>{quote ? <blockquote className="m-0 line-clamp-3 border-l-2 pl-2 text-xs opacity-70">{quote}</blockquote> : null}{children}</div>;
export const Avatar = ({ size = 32, src, text, colour, square, busy }) => (
  <TheAvatar className={cn(square && 'rounded-lg', busy && 'overflow-visible')} style={{ width: size, height: size }}>{src ? <AvatarImage src={src} alt="" className="object-cover" /> : null}<AvatarFallback className={colour ? 'text-white' : undefined} style={{ background: memberColour(colour), fontSize: size * 0.42 }}>{[...(text || '')].slice(0, 1).join('').toUpperCase()}</AvatarFallback>{busy && size > 18 ? <AvatarBadge className="size-2 bg-emerald-500" /> : null}</TheAvatar>
);
const DOT = { success: 'bg-emerald-500', warning: 'bg-amber-500', danger: 'bg-destructive', info: 'bg-primary' };
export const Dot = ({ tone }) => <span aria-hidden="true" className={cn('inline-block size-2 shrink-0 rounded-full', DOT[tone] || 'bg-muted-foreground/40')} />;
export const Mark = ({ state }) => (state === 'active' ? <TheSpinner className="size-4" /> : state === 'done' ? <CircleCheck className="size-4 shrink-0 text-primary" /> : state === 'failed' ? <CircleAlert className="size-4 shrink-0 text-destructive" /> : <L.Circle className="size-4 shrink-0 text-muted-foreground/50" />);
export const Delta = ({ added, removed }) => <span className="inline-flex gap-1 font-mono text-xs tabular-nums"><span className={INK.success}>+{added || 0}</span>{removed ? <span className={INK.danger}>−{removed}</span> : null}</span>;
export const Meter = ({ label, value, text, tone }) => <div className="flex flex-col gap-1.5"><div className="flex justify-between gap-2 text-xs"><span className="text-muted-foreground">{label}</span><span className="tabular-nums">{text}</span></div><Progress value={Math.min(100, value)} aria-label={`${label} ${text}`} className={tone === 'warning' ? '[&>*]:bg-amber-500' : undefined} /></div>;
export const Code = ({ children }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] [overflow-wrap:anywhere]">{children}</code>;
export { Kbd };
export const Line = ({ upright }) => <Separator orientation={upright ? 'vertical' : 'horizontal'} />;
export const Bar = ({ children }) => <ButtonGroup className="rounded-md bg-background shadow-md">{children}</ButtonGroup>;
export const Popover = ({ label, text, title, icon, side, open, onOpenChange, attrs, children }) => (
  <ThePopover open={open} onOpenChange={onOpenChange}>
    <PopoverTrigger asChild><TheButton type="button" variant="ghost" size={text ? 'sm' : 'icon-sm'} aria-label={text ? undefined : label} title={title || label} {...attrs}>{icon}{text ? <span className="flex max-w-60 items-center gap-1.5 truncate">{text}</span> : null}</TheButton></PopoverTrigger>
    <PopoverContent side={side} align="start" collisionPadding={8} className="w-auto p-2.5" onCloseAutoFocus={(e) => e.preventDefault()}>{children}</PopoverContent>
  </ThePopover>
);
const Anchor = ({ box }) => <span aria-hidden="true" style={{ position: 'fixed', left: box.x, top: box.y, width: box.width, height: box.height, pointerEvents: 'none' }} />;
export const Floating = ({ open, box, side, attrs, onClose, children }) => (
  <ThePopover open={open} onOpenChange={(o) => !o && onClose()}><PopoverAnchor asChild>{Anchor({ box })}</PopoverAnchor><PopoverContent side={side} collisionPadding={8} className="w-auto p-1" updatePositionStrategy="always" onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()} {...attrs}>{children}</PopoverContent></ThePopover>
);
export const Tip = ({ box, side, children }) => <Tooltip open><TooltipTrigger asChild>{Anchor({ box })}</TooltipTrigger><TooltipContent side={side} sideOffset={6} collisionPadding={8} className="pointer-events-none max-w-80">{children}</TooltipContent></Tooltip>;

const small = (C) => () => <C className="size-4" />;
export const icons = Object.fromEntries(Object.entries({
  plus: L.Plus, minus: L.Minus, close: L.X, more: L.Ellipsis, check: L.Check, copy: L.Copy, edit: L.Pencil, undo: L.Undo2, redo: L.RefreshCw, download: L.Download, trash: L.Trash2, save: L.Save, search: L.Search, settings: L.Settings, sliders: L.SlidersHorizontal,
  back: L.ArrowLeft, forward: L.ArrowRight, out: L.ArrowUpRight, left: L.ChevronLeft, right: L.ChevronRight, up: L.ChevronUp, down: L.ChevronDown, top: L.ArrowUp, bottom: L.ArrowDown, quote: L.TextQuote, idea: L.Brain, steps: L.ListChecks, diff: L.FileDiff, file: L.FileText, folder: L.Folder,
  branch: L.GitBranch, chat: L.MessageSquare, users: L.Users, bot: L.Bot, skill: L.Sparkles, globe: L.Globe, server: L.Server, history: L.History, pin: L.Pin, star: L.Star, play: L.Play, pause: L.Pause, image: L.ImagePlus, sound: L.Volume2, mute: L.VolumeX, dice: L.Dices, clip: L.Paperclip, keep: L.Infinity, wide: L.Maximize2, narrow: L.Minimize2, hide: L.PanelRightClose,
}).map(([k, n]) => [k, small(n)]));

export const Plus = PlusIcon;
export const Send = ArrowUp;
export const Stop = () => <Square className="fill-current" />;
