// Which of HeroUI's components each of the kit's is (../kit/README.md).

import { useEffect, useRef, useState } from 'react';
import * as G from '@gravity-ui/icons';
import { Alert, AlertDialog, Avatar as TheAvatar, Button as TheButton, Card as TheCard, Checkbox, Chip, cn, Description, Disclosure, Dropdown, EmptyState, Header, Input as TheInput, InputGroup, Kbd as TheKbd, Label, ListBox, Meter as TheMeter, Modal, NumberField, Popover as ThePopover, SearchField, Select as TheSelect, Separator, Spinner as TheSpinner, Surface, Switch as TheSwitch, Table as TheTable, Tabs as TheTabs, TextArea, Tooltip } from '@heroui/react';
import { enableShadowDOM } from 'react-stately/private/flags/flags';
import { memberColour } from '../kit/shapes.jsx';

// Its focus and presses count in a shadow root too (React Aria's own switch).
enableShadowDOM();

export { glyphs } from './glyphs.js';
export const wrap = (node) => node;

const KIND = { main: 'primary', danger: 'danger-soft', quiet: 'ghost', link: 'ghost', '': 'tertiary' };
/** What React Aria's button doesn't pass on: a title, a role and its states. */
const also = (title, { role, 'aria-selected': selected, 'aria-current': current, tabIndex } = {}) => (el) => {
  if (!el) return;
  for (const [k, v] of Object.entries({ title, role, 'aria-selected': selected, 'aria-current': current, tabindex: tabIndex })) if (v == null) el.removeAttribute(k); else if (k !== 'tabindex') el.setAttribute(k, v);
};
export const Button = ({ kind = '', size, wide, busy, disabled, icon, title, onPress, attrs, children }) => (
  <TheButton ref={also(title, attrs)} variant={KIND[kind]} size={size === 'sm' ? 'sm' : 'md'} fullWidth={wide} isDisabled={disabled || busy} onPress={onPress} className={cn(kind === 'link' && 'h-auto min-w-0 p-0 text-[length:inherit] text-link underline-offset-4 hover:underline')} data-kit-through={onPress ? undefined : ''} {...attrs}>
    {busy ? <TheSpinner size="sm" color="current" /> : icon}{children}
  </TheButton>
);
export const IconButton = ({ kind = 'quiet', label, title, icon, active, disabled, onPress, attrs }) => (
  <TheButton ref={also(title, attrs)} isIconOnly size="sm" variant={active ? 'secondary' : KIND[kind]} aria-label={label} aria-pressed={active} isDisabled={disabled} onPress={onPress} data-kit-through={onPress ? undefined : ''} {...attrs}>{icon}</TheButton>
);

const Glyph = ({ html }) => (html ? <span aria-hidden="true" className="inline-flex shrink-0" dangerouslySetInnerHTML={{ __html: html }} /> : null);
export const Select = ({ value, options, placeholder, label, disabled, onChange }) => (
  <TheSelect aria-label={label} placeholder={placeholder || ' '} value={value || null} isDisabled={disabled} disabledKeys={options.filter((o) => o.disabled).map((o) => o.value)} onChange={(v) => v != null && onChange(String(v))} className="w-full">
    <TheSelect.Trigger><TheSelect.Value className="flex items-center gap-2" /><TheSelect.Indicator /></TheSelect.Trigger>
    <TheSelect.Popover>
      <ListBox>{options.map((o) => <ListBox.Item key={o.value} id={o.value} textValue={o.label}><Glyph html={o.icon} />{o.label}<ListBox.ItemIndicator /></ListBox.Item>)}</ListBox>
    </TheSelect.Popover>
  </TheSelect>
);
export const Tabs = ({ value, items, compact, small, label, onChange, onClose, closeLabel }) => (
  <TheTabs selectedKey={value} onSelectionChange={(k) => k !== value && onChange(k)} className="w-fit max-w-full">
    <TheTabs.ListContainer>
      <TheTabs.List aria-label={label || ' '}>
        {items.map((x) => <TheTabs.Tab key={x.value} id={x.value} isDisabled={x.disabled} aria-label={x.name || (typeof x.label === 'string' ? x.label : undefined)} className={cn('gap-1.5 whitespace-nowrap', compact && 'px-2.5', small && 'h-6 px-2.5 text-xs')} {...x.attrs}>{x.icon}{compact && x.value !== value ? null : x.label}{x.count ? <span className="ml-1 text-xs text-muted">{x.count}</span> : null}{onClose ? <span role="button" aria-label={`${closeLabel} ${x.name}`} className="ml-1 rounded-full p-0.5 opacity-60 hover:bg-default hover:opacity-100" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); onClose(x.value); }}><G.Xmark className="size-3" /></span> : null}<TheTabs.Indicator /></TheTabs.Tab>)}
      </TheTabs.List>
    </TheTabs.ListContainer>
  </TheTabs>
);
export const Segmented = ({ value, options, label, small, onChange }) => <Tabs small={small} value={value} items={options} label={label} onChange={onChange} />;
export const Switch = ({ on, label, disabled, onChange }) => <TheSwitch size="sm" aria-label={label} isSelected={on} isDisabled={disabled} onChange={onChange}><TheSwitch.Content><TheSwitch.Control><TheSwitch.Thumb /></TheSwitch.Control></TheSwitch.Content></TheSwitch>;
// (`loose`: its text is put into the box by the kit, never by React.)
/** A password that can be looked at. */
const Secret = ({ peek, ...rest }) => {
  const [seen, setSeen] = useState(false);
  return <InputGroup fullWidth variant="secondary"><InputGroup.Input type={seen ? 'text' : 'password'} {...rest} /><InputGroup.Suffix className="pr-1"><IconButton label={peek?.[+seen]} title={peek?.[+seen]} icon={seen ? <G.EyeSlash className="size-4" /> : <G.Eye className="size-4" />} onPress={() => setSeen(!seen)} attrs={{ className: 'size-6 min-w-6' }} /></InputGroup.Suffix></InputGroup>;
};
export const Input = ({ value, onChange, label, placeholder, area, secret, peek, loose, rows, attrs }) => {
  if (secret && !area) return <Secret peek={peek} {...(loose ? {} : { value })} aria-label={label} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} {...attrs} />;
  const As = area ? TextArea : TheInput;
  return <As fullWidth variant="secondary" rows={area ? rows : undefined} {...(loose ? {} : { value })} aria-label={label} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} {...attrs} />;
};
export const Search = ({ value, label, placeholder, attrs, onChange }) => <SearchField fullWidth variant="secondary" aria-label={label} value={value} onChange={onChange}><SearchField.Group><SearchField.SearchIcon /><SearchField.Input placeholder={placeholder} {...attrs} /><SearchField.ClearButton /></SearchField.Group></SearchField>;
export const Check = ({ on, label, attrs, onChange }) => <span onClick={(e) => e.stopPropagation()}><Checkbox slot={null} variant="secondary" aria-label={label} isSelected={on === true} isIndeterminate={on === 'mixed'} onChange={onChange} {...attrs}><Checkbox.Content><Checkbox.Control className={cn(!on && 'ring-1 ring-inset ring-muted/60')}><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content></Checkbox></span>;
export const Field = ({ label, note, hint, group, children }) => { const As = group ? 'div' : 'label'; return <As className="flex min-w-0 flex-col gap-1.5">{label ? <span className="text-sm font-medium">{label}{note ? <span className="ml-1.5 font-normal text-muted">{note}</span> : null}</span> : null}{children}{hint ? <Description>{hint}</Description> : null}</As>; };
export const Number = ({ value, min, max, step, label, disabled, onChange }) => (
  <NumberField aria-label={label} value={value ?? undefined} minValue={min ?? undefined} maxValue={max ?? undefined} step={step ?? undefined} isDisabled={disabled} onChange={(v) => !globalThis.Number.isNaN(v) && onChange(v)}>
    <NumberField.Group><NumberField.DecrementButton /><NumberField.Input className="w-14 text-center" /><NumberField.IncrementButton /></NumberField.Group>
  </NumberField>
);

const SIZE = { xs: 'text-xs', sm: 'text-sm', md: 'text-base', lg: 'text-lg', '2xl': 'text-2xl tracking-tight' };
const INK = { muted: 'text-muted', danger: 'text-danger', warning: 'text-warning-soft-foreground', success: 'text-success-soft-foreground' };
export const Text = ({ size = 'sm', weight, tone, mono, children }) => <span className={cn(SIZE[size], weight === 'medium' && 'font-medium', weight === 'semibold' && 'font-semibold', INK[tone], mono && 'font-mono')}>{children}</span>;
export const Spinner = () => <TheSpinner size="sm" color="current" className="size-3.5 text-muted" />;
const TONE = { danger: 'danger', error: 'danger', warning: 'warning', success: 'success', info: 'accent' };
export const Badge = ({ tone, title, children }) => <Chip size="sm" variant="soft" color={TONE[tone] || 'default'} title={title}><Chip.Label>{children}</Chip.Label></Chip>;
export const Empty = ({ icon, title, body, action }) => <EmptyState className="flex flex-col items-center gap-2 p-6 text-center">{icon ? <Surface variant="secondary" className="mb-1 grid size-11 place-items-center rounded-2xl text-muted">{icon}</Surface> : null}<Text weight="medium">{title}</Text>{body ? <Text tone="muted">{body}</Text> : null}{action ? <div className="pt-1">{action}</div> : null}</EmptyState>;
export const Notice = ({ tone, title, children, actions }) => <Alert status={TONE[tone] || 'default'}><Alert.Indicator /><Alert.Content><Alert.Title>{title}</Alert.Title>{children ? <Alert.Description>{children}</Alert.Description> : null}{actions?.length ? <span className="flex flex-wrap gap-2 pt-2">{actions}</span> : null}</Alert.Content></Alert>;
export const Toast = ({ level, action, onAction, attrs, children }) => (
  <Alert status={TONE[level] || 'default'} className="pointer-events-auto items-center bg-overlay shadow-overlay animate-in fade-in slide-in-from-top-2" {...attrs}><Alert.Indicator /><Alert.Content><Alert.Title>{children}</Alert.Title></Alert.Content>{action ? <TheButton size="sm" variant="secondary" onPress={onAction}>{action}</TheButton> : null}</Alert>
);

// Prism owns Enter and Esc of a question.
export const Dialog = ({ open, alert, title, body, footer, wide, picture, closeText, onClose, children }) => {
  const M = alert ? AlertDialog : Modal;
  return (
    <M.Backdrop isOpen={open} onOpenChange={(o) => !o && onClose()} isKeyboardDismissDisabled>
      <M.Container size={picture || wide ? 'lg' : 'md'}>
        <M.Dialog className={cn(picture && 'w-fit max-w-[92vw]')}>
          <M.Header><M.Heading className={cn('[overflow-wrap:anywhere]', picture && 'line-clamp-2 text-sm font-medium')}>{title}</M.Heading></M.Header>
          <M.Body className="flex flex-col gap-3">{body ? <div className="text-sm whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{body}</div> : null}{children}</M.Body>
          {footer ? <M.Footer className="items-center">{footer}</M.Footer> : null}
          {alert ? null : <M.CloseTrigger aria-label={closeText} />}
        </M.Dialog>
      </M.Container>
    </M.Backdrop>
  );
};

const Items = ({ items }) => items.map((it) => (
  <Dropdown.Item key={it.id} id={it.id} textValue={it.label} variant={it.danger ? 'danger' : 'default'} data-ctx={it.id} className={cn(it.checked && 'bg-default')}>
    {it.icon}<span className="flex min-w-0 flex-1 flex-col"><Label className="truncate">{it.label}</Label>{it.desc ? <span className="text-xs text-muted">{it.desc}</span> : null}</span>{it.hint ? <span className="ml-auto pl-3 text-xs text-muted">{it.hint}</span> : null}
  </Dropdown.Item>
));
const List = ({ groups, onPick }) => (
  <Dropdown.Menu aria-label=" " onAction={(k) => onPick(String(k))} disabledKeys={groups.flatMap((g) => g.items.filter((x) => x.disabled).map((x) => x.id))}>
    {groups.map((g, i) => <Dropdown.Section key={g.label || i} aria-label={g.label || ' '} className={cn(i && 'border-t border-separator pt-1')}>{g.label ? <Header className="px-2.5">{g.label}</Header> : null}<Items items={g.items} /></Dropdown.Section>)}
  </Dropdown.Menu>
);
/** Runs between separators as groups. */
const runs = (items) => items.reduce((out, it) => { it === 'sep' ? out.push({ items: [] }) : out.at(-1).items.push(it); return out; }, [{ items: [] }]).filter((g) => g.items.length);
export const Menu = ({ open, box, align, items, onPick, onClose }) => {
  const at = useRef(null);
  return (
    // (In its root: the parts of it take their looks from there.)
    <Dropdown isOpen={open} onOpenChange={(o) => !o && onClose()}>
      <span ref={at} aria-hidden="true" style={{ position: 'fixed', left: box.x, top: box.y, width: box.width || 1, height: box.height || 1, pointerEvents: 'none' }} />
      <Dropdown.Popover triggerRef={at} placement={align === 'end' ? 'bottom end' : 'bottom start'} className="min-w-48"><List groups={runs(items)} onPick={onPick} /></Dropdown.Popover>
    </Dropdown>
  );
};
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
  <Dropdown isOpen={open} onOpenChange={setOpen}>
    <TheButton size="sm" variant="ghost" aria-label={`${label}: ${text || ''}`} {...attrs}>{icon}<span className="max-w-40 truncate">{text}</span></TheButton>
    <Dropdown.Popover placement="top start" className="max-h-96 min-w-56"><List groups={groups} onPick={onPick} /></Dropdown.Popover>
  </Dropdown>
  );
};

export const Command = ({ query, placeholder, title, busy, empty, rows, hints, onQuery, onPick, onClose }) => {
  const [at, setAt] = useState(0);
  useEffect(() => setAt(0), [query, rows.length]);
  const keys = (e) => {
    if (e.nativeEvent.isComposing) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step && rows.length) setAt((at + step + rows.length) % rows.length);
    else if (e.key === 'Enter' && rows[at]) onPick(at);
    else if (e.key === 'Escape') onClose();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <Modal.Backdrop isOpen isDismissable onOpenChange={(o) => !o && onClose()}>
      <Modal.Container size="md" placement="top">
        <Modal.Dialog aria-label={title} className="gap-2 p-2">
          <div className="flex flex-col gap-2" onKeyDownCapture={keys}>
          <InputGroup fullWidth variant="secondary"><InputGroup.Prefix><G.Magnifier className="size-4 text-muted" /></InputGroup.Prefix><InputGroup.Input autoFocus value={query} placeholder={placeholder} aria-label={placeholder} onChange={(e) => onQuery(e.target.value)} /></InputGroup>
          <div role="listbox" className="max-h-80 overflow-y-auto">
            {rows.length ? null : <div className="p-6 text-center">{busy ? <TheSpinner size="sm" /> : <Text tone="muted">{empty}</Text>}</div>}
            {rows.map((r, i) => (
              <div key={r.key}>
                {r.group !== rows[i - 1]?.group ? <div className="px-3 pt-2 pb-1 text-xs text-muted">{r.group}</div> : null}
                <div role="option" aria-selected={i === at} className="flex cursor-default items-center gap-3 rounded-xl px-3 py-2 text-sm aria-selected:bg-default" onPointerMove={() => setAt(i)} onClick={() => onPick(i)}>{r.icon}<span className="flex min-w-0 flex-1 flex-col"><span className="truncate">{r.title}</span>{r.detail ? <span className="truncate text-xs text-muted">{r.detail}</span> : null}</span><span className="text-xs text-muted">{r.when}</span></div>
              </div>
            ))}
          </div>
          <div className="flex gap-3 px-2 text-xs text-muted">{hints.map(([k, t]) => <span key={k} className="flex items-center gap-1"><Kbd>{k}</Kbd>{t}</span>)}</div>
          </div>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
};

// ── The sidebar: HeroUI has none, so its buttons in a column ──
export const Nav = ({ label, head, foot, children }) => (
  <nav aria-label={label} className="flex h-full min-h-0 flex-col">
    <div className="px-5 pt-3 pb-2">{head}</div>
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3">{children}</div>
    <div className="p-3">{foot}</div>
  </nav>
);
/** Rows of the kind a sidebar has, without its frame. */
export const NavList = ({ children }) => <div className="flex flex-col gap-2">{children}</div>;
/** How far in an Item, a row of the sidebar and a Fold begin (../kit). */
export const inset = '0.675rem', navInset = '0.675rem', foldInset = '0.5625rem', headInset = '0.3375rem';
export const NavGroup = ({ label, action, children }) => (
  <section className="flex flex-col gap-0.5">
    {label ? <div className="flex h-7 items-center justify-between pl-3 text-xs font-medium text-muted">{label}{action ? <IconButton label={action.label} icon={action.icon || <G.Plus className="size-3.5" />} onPress={action.onPress} /> : null}</div> : null}
    {children}
  </section>
);
export const NavItem = ({ icon, label, title, active, end, more, checked, attrs, onPress, onContextMenu, children }) => (
  <div title={title} onContextMenu={onContextMenu}>
    <div data-nav-row="" className="relative">
    <TheButton fullWidth size="sm" variant={active || checked ? 'secondary' : 'ghost'} className={cn('justify-start gap-2.5 font-normal', (active || checked) && 'bg-default font-medium text-foreground')} aria-current={active ? 'page' : undefined} onPress={onPress} data-kit-through={onPress ? undefined : ''} {...attrs}>
      {icon}<span className="min-w-0 flex-1 truncate text-left">{label}</span>{end ? <span data-nav-end="" className="flex text-xs text-muted">{end}</span> : null}
    </TheButton>
    {more ? <span data-nav-more="" className="absolute inset-y-0 right-1 flex items-center"><IconButton label={more.label} title={more.label} icon={more.icon} onPress={more.onPress} attrs={{ className: 'size-6 min-w-6', ...more.attrs }} /></span> : null}
    </div>
    {children ? <div className="ml-5 flex flex-col gap-0.5 border-l border-separator pt-0.5 pl-1.5">{children}</div> : null}
  </div>
);

// ── The message box ──
export const Box = ({ dragging, top, files, field, start, end }) => (
  <Surface className={cn('flex flex-col rounded-3xl bg-surface shadow-surface transition-shadow focus-within:ring-2 focus-within:ring-focus', dragging && 'ring-2 ring-accent')}>
    {top || files.length ? <div className="flex flex-wrap gap-2 px-3 pt-3">{top}{files}</div> : null}
    <textarea className="min-h-11 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-sm text-foreground outline-none placeholder:text-muted" {...field} />
    <div className="flex flex-wrap items-center gap-1 p-2">{start}<span className="ml-auto flex flex-wrap items-center justify-end gap-1">{end}</span></div>
  </Surface>
);
export const File = ({ name, meta, src, icon, busy, error, removeLabel, onOpen, onRemove }) => (
  <Surface variant="secondary" className={cn('flex max-w-56 items-center gap-2 rounded-2xl p-1.5 pr-1', error && 'ring-1 ring-danger')}>
    <span onClick={onOpen}>{busy ? <TheSpinner size="sm" /> : src ? <img src={src} alt="" className="size-8 rounded-lg object-cover" /> : icon || <G.FileText className="size-4" />}</span>
    <span className="flex min-w-0 flex-col text-xs"><span className="truncate">{name}</span>{meta ? <span className="text-muted">{meta}</span> : null}</span>
    {onRemove ? <IconButton label={removeLabel} icon={<G.Xmark className="size-3.5" />} onPress={onRemove} /> : <span className="w-1.5" />}
  </Surface>
);
export const Suggest = ({ items, at, id, onPick, onPoint }) => (
  <Surface id={id} role="listbox" className="max-h-72 overflow-y-auto rounded-2xl bg-overlay p-1.5 shadow-overlay">
    {items.map((x, i) => <div key={x.id} role="option" aria-selected={i === at} className="flex cursor-default items-center gap-2 rounded-xl px-2.5 py-1.5 text-sm aria-selected:bg-default" onPointerMove={() => onPoint(i)} onMouseDown={(e) => { e.preventDefault(); onPick(x); }}>{x.icon}<span>{x.label}</span><span className="truncate text-xs text-muted">{x.description}</span></div>)}
  </Surface>
);
export const Plus = () => <G.Plus className="size-4" />;
export const Send = () => <G.ArrowUp className="size-4" />;
export const Stop = () => <G.StopFill className="size-3.5" />;

// ── Boxes and rows ──
export const Card = ({ icon, title, desc, action, foot, tone, tall, attrs, pressAttrs, onPress, children }) => (
  <TheCard className={cn(tall && 'h-full', tone === 'danger' && 'ring-1 ring-danger', onPress && 'transition-colors hover:bg-surface-secondary')} {...attrs}>
    {title ? (
      <TheCard.Header className={cn('flex-row gap-3', desc ? 'items-start' : 'items-center')}>
        {icon ? <Surface variant="secondary" className="grid size-9 shrink-0 place-items-center rounded-xl">{icon}</Surface> : null}
        <div className="flex min-w-0 flex-1 flex-col"><TheCard.Title className="[overflow-wrap:anywhere]">{onPress ? <button type="button" className="text-left outline-none after:absolute after:inset-0 after:rounded-3xl focus-visible:after:ring-2 focus-visible:after:ring-focus" onClick={onPress} {...pressAttrs}>{title}</button> : title}</TheCard.Title>{desc ? <TheCard.Description>{desc}</TheCard.Description> : null}</div>
        {action ? <div className="relative z-[1] flex shrink-0 items-center gap-1">{action}</div> : null}
      </TheCard.Header>
    ) : null}
    {children ? <TheCard.Content className={cn('gap-2', onPress && 'pointer-events-none relative z-[1] [&_button]:pointer-events-auto')}>{children}</TheCard.Content> : null}
    {foot ? <TheCard.Footer className="relative z-[1] flex-wrap gap-2">{foot}</TheCard.Footer> : null}
  </TheCard>
);
export const Group = ({ title, desc, action, foot, plain, children }) => (
  <section className="flex flex-col gap-2">
    {title || action ? <div className={cn('flex justify-between gap-3', desc ? 'items-end' : 'items-center')}><div className="flex min-w-0 flex-col"><h3 className="m-0 text-sm font-semibold">{title}</h3>{desc ? <Description>{desc}</Description> : null}</div>{action}</div> : null}
    {plain ? children : <TheCard className="gap-0 px-4 py-1">{children}</TheCard>}
    {foot ? <Description>{foot}</Description> : null}
  </section>
);
export const Setting = ({ icon, title, desc, hint, control }) => <div title={hint} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3.5"><div className="flex min-w-[min(10rem,50%)] flex-1 items-center gap-3">{icon}<div className="flex min-w-0 flex-1 flex-col">{typeof title === 'string' ? <Label>{title}</Label> : title}{desc ? <Description>{desc}</Description> : null}</div></div><div className="flex-none">{control}</div></div>;
export const Rows = ({ children }) => <div className="flex flex-col gap-0.5">{children}</div>;
export const Item = ({ icon, title, desc, hint, end, after, active, onPress, attrs }) => {
  const inside = <>{icon ? <span className="flex min-w-[18px] shrink-0 justify-center text-muted [&_img]:size-5 [&_svg]:mx-0">{icon}</span> : null}<span className="flex min-w-0 flex-1 flex-col text-left"><span className="truncate text-sm font-medium">{title}</span>{desc ? <span className="truncate text-xs font-normal text-muted">{desc}</span> : null}</span>{end ? <span className="flex shrink-0 items-center gap-1.5 text-xs font-normal text-muted">{end}</span> : null}</>;
  const look = 'flex h-auto min-h-10 min-w-0 flex-1 items-center justify-start gap-3 rounded-2xl px-3 py-2';
  const main = onPress ? <span className="flex min-w-0 flex-1" onMouseDownCapture={attrs?.onMouseDown}><TheButton ref={also(hint, attrs)} fullWidth variant="ghost" className={cn(look, active && 'bg-accent-soft text-accent-soft-foreground')} onPress={onPress} {...attrs}>{inside}</TheButton></span> : <div className={look} title={hint} {...attrs}>{inside}</div>;
  return after ? <div className="flex min-w-0 items-center gap-1.5">{main}<span className="flex shrink-0 items-center gap-1.5 pr-1">{after}</span></div> : main;
};
export const Choice = ({ selected, multi, disabled, title, desc, media, attrs, onPress }) => (
  <button type="button" role={multi ? 'checkbox' : 'radio'} aria-checked={!!selected} disabled={disabled} onClick={onPress} className={cn('block h-full w-full rounded-3xl text-left outline-none focus-visible:ring-2 focus-visible:ring-focus', selected && 'ring-2 ring-accent')} {...attrs}>
    <TheCard variant={selected ? 'default' : 'secondary'} className={cn('h-full gap-0 overflow-hidden p-0')}>{media}<TheCard.Header className="px-3.5 py-3"><TheCard.Title className="truncate">{title}</TheCard.Title>{desc ? <TheCard.Description className="line-clamp-3 text-xs">{desc}</TheCard.Description> : null}</TheCard.Header></TheCard>
  </button>
);
const RUN = { running: 'text-foreground', waiting: INK.warning, warning: INK.warning, error: INK.danger };
export const Fold = ({ open, group, status, icon, label, desc, end, attrs, onToggle, children }) => (
  <Disclosure isExpanded={!!open} onExpandedChange={onToggle} {...attrs}>
    <Disclosure.Heading className="m-0">
      <Disclosure.Trigger className={cn('flex min-h-8 w-full min-w-0 items-center gap-2 rounded-xl px-2.5 py-1 text-left text-sm text-muted hover:bg-default', group && 'font-medium')}>
        {status === 'running' ? <TheSpinner size="sm" color="current" className="size-4" /> : icon}<span className={cn('min-w-0 truncate', desc ? 'shrink-0 font-medium' : 'flex-1', RUN[status])}>{label}</span>{desc ? <span className="min-w-0 flex-1 truncate font-mono text-xs">{desc}</span> : null}{end ? <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums">{end}</span> : null}<Disclosure.Indicator />
      </Disclosure.Trigger>
    </Disclosure.Heading>
    <Disclosure.Content><Disclosure.Body className="ml-2 px-3 py-1.5">{children}</Disclosure.Body></Disclosure.Content>
  </Disclosure>
);
export const Frame = ({ title, meta, actions, children }) => <TheCard variant="secondary" className="gap-0 overflow-hidden rounded-3xl p-1"><div className="flex h-8 items-center gap-2 pr-1 pl-3 text-xs text-muted"><G.FileCode className="size-3.5" /><span className="flex-1 truncate font-medium">{title}</span>{meta}{actions}</div><Surface className="rounded-[20px] px-4 py-3 font-mono text-[13px] leading-relaxed">{children}</Surface></TheCard>;
export const Pre = ({ children }) => <Surface variant="secondary" className="max-h-80 overflow-auto rounded-2xl px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</Surface>;
export const Table = ({ label, head, rows }) => (
  <TheTable variant="secondary" className="my-2">
    <TheTable.ScrollContainer>
      <TheTable.Content aria-label={label}>
        <TheTable.Header>{head.map((h, i) => <TheTable.Column key={i} id={`c${i}`} isRowHeader={i === 1} className={i === 0 ? 'w-10' : undefined}>{h}</TheTable.Column>)}</TheTable.Header>
        <TheTable.Body>{rows.map((r) => <TheTable.Row key={r.id} id={r.id} className={cn(r.group && 'font-medium', r.onPress && 'cursor-pointer')} onAction={r.onPress} {...r.attrs}>{r.cells.map((c, i) => <TheTable.Cell key={i} className={i === 1 ? 'w-full max-w-0' : 'whitespace-nowrap'}>{c}</TheTable.Cell>)}</TheTable.Row>)}</TheTable.Body>
      </TheTable.Content>
    </TheTable.ScrollContainer>
  </TheTable>
);

// ── Small things ──
export const Bubble = ({ quote, bare, children }) => <div className={cn('flex max-w-[80%] flex-col gap-2 text-sm [overflow-wrap:anywhere]', !bare && 'rounded-3xl rounded-br-lg bg-accent px-4 py-2.5 text-accent-foreground')}>{quote ? <blockquote className="m-0 line-clamp-3 border-l-2 pl-2 text-xs opacity-70">{quote}</blockquote> : null}{children}</div>;
export const Avatar = ({ size = 32, src, text, colour, square, busy }) => <span className="relative inline-flex shrink-0"><TheAvatar variant="soft" className={square ? 'rounded-xl' : undefined} style={{ width: size, height: size }}>{src ? <TheAvatar.Image src={src} alt="" /> : null}<TheAvatar.Fallback style={colour ? { background: `color-mix(in oklab, ${memberColour(colour)} 28%, transparent)`, color: `color-mix(in oklab, ${memberColour(colour)} 70%, var(--foreground))`, fontSize: size * 0.42 } : { fontSize: size * 0.42 }}>{[...(text || '')].slice(0, 1).join('').toUpperCase()}</TheAvatar.Fallback></TheAvatar>{busy && size > 18 ? <span className="absolute right-0 bottom-0 size-2 rounded-full bg-success ring-2 ring-surface" /> : null}</span>;
const DOT = { success: 'bg-success', warning: 'bg-warning', danger: 'bg-danger', info: 'bg-accent' };
export const Dot = ({ tone }) => <span aria-hidden="true" className={cn('inline-block size-2 shrink-0 rounded-full', DOT[tone] || 'bg-muted/40')} />;
export const Mark = ({ state }) => (state === 'active' ? <TheSpinner size="sm" className="size-4" /> : state === 'done' ? <G.CircleCheckFill className="size-4 shrink-0 text-success" /> : state === 'failed' ? <G.CircleXmarkFill className="size-4 shrink-0 text-danger" /> : <G.CircleDashed className="size-4 shrink-0 text-muted" />);
export const Delta = ({ added, removed }) => <span className="inline-flex gap-1 text-xs tabular-nums"><Chip size="sm" variant="soft" color="success"><Chip.Label>+{added || 0}</Chip.Label></Chip>{removed ? <Chip size="sm" variant="soft" color="danger"><Chip.Label>−{removed}</Chip.Label></Chip> : null}</span>;
export const Meter = ({ label, value, text, tone }) => <TheMeter size="sm" color={tone === 'warning' ? 'warning' : 'accent'} value={Math.min(100, value)} valueLabel={text}><Label className="text-xs">{label}</Label><TheMeter.Output className="text-xs" /><TheMeter.Track><TheMeter.Fill /></TheMeter.Track></TheMeter>;
export const Code = ({ children }) => <code className="rounded-lg bg-default px-1.5 py-0.5 font-mono text-[0.9em] [overflow-wrap:anywhere]">{children}</code>;
export const Kbd = ({ children }) => <TheKbd><TheKbd.Content>{children}</TheKbd.Content></TheKbd>;
export const Line = ({ upright }) => <Separator orientation={upright ? 'vertical' : 'horizontal'} />;
export const Bar = ({ children }) => <Surface className="flex items-center rounded-full bg-overlay p-0.5 shadow-overlay">{children}</Surface>;
export const Popover = ({ label, text, title, icon, side = 'top', open, onOpenChange, attrs, children }) => (
  <ThePopover isOpen={open} onOpenChange={onOpenChange}>
    <TheButton ref={also(title || label)} isIconOnly={!text} size="sm" variant="ghost" aria-label={text ? undefined : label} {...attrs}>{icon}{text ? <span className="flex max-w-60 items-center gap-1.5 truncate">{text}</span> : null}</TheButton>
    <ThePopover.Content placement={`${side} start`}><ThePopover.Dialog aria-label={label} className="p-3">{children}</ThePopover.Dialog></ThePopover.Content>
  </ThePopover>
);
/** Something of no look where Prism says it is, for what hangs from it. */
const useSpot = (box) => {
  const at = useRef(null);
  return [at, <span key="spot" ref={at} aria-hidden="true" style={{ position: 'fixed', left: box.x, top: box.y, width: box.width || 1, height: box.height || 1, pointerEvents: 'none' }} />];
};
export const Floating = ({ open, box, side, label, quiet, attrs, onClose, children }) => {
  const [at, spot] = useSpot(box);
  // (`quiet`: the focus stays where it is. It is the library's Dialog that takes it.)
  if (quiet) return <ThePopover isOpen={open} onOpenChange={(o) => !o && onClose()}>{spot}<ThePopover.Content isNonModal triggerRef={at} placement={side}><div className="p-1.5" {...attrs}>{children}</div></ThePopover.Content></ThePopover>;
  return <ThePopover isOpen={open} onOpenChange={(o) => !o && onClose()}>{spot}<ThePopover.Content isNonModal triggerRef={at} placement={side}><ThePopover.Dialog aria-label={label || ' '} className="p-1.5"><div {...attrs}>{children}</div></ThePopover.Dialog></ThePopover.Content></ThePopover>;
};
export const Tip = ({ box, side, children }) => {
  const [at, spot] = useSpot(box);
  return <>{spot}<Tooltip.Content isOpen triggerRef={at} placement={side} className="pointer-events-none max-w-80">{children}</Tooltip.Content></>;
};

const small = (C) => () => <C className="size-4" />;
export const icons = Object.fromEntries(Object.entries({
  plus: G.Plus, minus: G.Minus, close: G.Xmark, more: G.Ellipsis, check: G.Check, copy: G.Copy, edit: G.Pencil, undo: G.ArrowUturnCcwLeft, redo: G.ArrowsRotateRight, download: G.ArrowDownToLine, trash: G.TrashBin, save: G.FloppyDisk, search: G.Magnifier, settings: G.Gear, sliders: G.Sliders,
  back: G.ArrowLeft, forward: G.ArrowRight, out: G.ArrowUpRight, left: G.ChevronLeft, right: G.ChevronRight, up: G.ChevronUp, down: G.ChevronDown, top: G.ArrowUp, bottom: G.ArrowDown, quote: G.QuoteOpen, idea: G.Bulb, steps: G.ListCheck, diff: G.CodeCompare, file: G.FileText, folder: G.Folder,
  branch: G.BranchesRight, chat: G.Comment, users: G.Persons, bot: G.FaceRobot, skill: G.Sparkles, globe: G.Globe, server: G.Server, history: G.ClockArrowRotateLeft, pin: G.Pin, star: G.Star, play: G.Play, pause: G.Pause, image: G.Picture, sound: G.VolumeFill, mute: G.VolumeXmark, dice: G.Dice3, clip: G.Paperclip, keep: G.ArrowsRotateRight, wide: G.ChevronsExpandUpRight, narrow: G.ChevronsCollapseUpRight, hide: G.LayoutSideContentRight,
}).map(([k, n]) => [k, small(n)]));
