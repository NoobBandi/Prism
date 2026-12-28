// Which of Once UI's components each of the kit's is (../kit/README.md).

import { useEffect, useId, useRef, useState } from 'react';
import { Accordion, Avatar as TheAvatar, Button as TheButton, Card as TheCard, ChatMessage, Checkbox, Column, Dialog as TheDialog, Dropdown, EmptyState, Feedback, Field as TheField, Icon, IconButton as TheIconButton, InlineCode, Input as TheInput, Kbd as TheKbd, LayoutProvider, Line as TheLine, NavItem as TheNavItem, NumberInput, Option, ProgressBar, Row, SegmentedControl, Select as TheSelect, Spinner as TheSpinner, StatusIndicator, Switch as TheSwitch, Table as TheTable, Tag, Text as TheText, Textarea, Toast as TheToast, ToggleButton, Tooltip } from '@once-ui-system/core';
import { memberColour, scrolls } from '../kit/shapes.jsx';

import { SidebarRight } from './glyphs.jsx';
export { glyphs } from './glyphs.jsx';
export const wrap = (node) => <LayoutProvider>{node}</LayoutProvider>;

const KIND = { main: 'primary', danger: 'primary', quiet: 'ghost', link: 'link', '': 'secondary' };
export const Button = ({ kind = '', size, wide, busy, disabled, icon, title, onPress, attrs, children }) => (
  <TheButton type="button" variant={KIND[kind]} tone={kind === 'danger' ? 'danger' : undefined} size={size === 'sm' || kind === 'link' ? 's' : 'm'} fillWidth={wide} loading={busy} disabled={disabled} title={title} onClick={onPress} style={kind === 'link' ? { padding: 0, height: 'auto', minHeight: 0, marginInline: -4 } : undefined} {...attrs}><Row gap="8" vertical="center">{busy ? null : icon}{children}</Row></TheButton>
);
export const IconButton = ({ kind = 'quiet', label, title, icon, active, disabled, onPress, attrs }) => (
  <TheIconButton type="button" size="s" variant={active ? 'secondary' : KIND[kind]} aria-label={label} title={title} aria-pressed={active} disabled={disabled} onClick={onPress} {...attrs}>{icon}</TheIconButton>
);

const Glyph = ({ html }) => (html ? <span aria-hidden="true" style={{ display: 'inline-flex' }} dangerouslySetInnerHTML={{ __html: html }} /> : null);
export const Select = ({ value, options, placeholder, label, disabled, onChange }) => (
  <TheSelect id={useId()} size="xs" aria-label={label} placeholder={placeholder || label} disabled={disabled} value={value} prefix={(() => { const now = options.find((o) => o.value === value); return now?.icon ? <Glyph html={now.icon} /> : undefined; })()} onValueChange={(v) => v !== value && onChange(v)} options={options.map((o) => ({ value: o.value, label: o.label, description: o.desc, disabled: o.disabled, prefix: o.icon ? <Glyph html={o.icon} /> : undefined }))} />
);
export const Segmented = ({ value, options, label, onChange }) => <SegmentedControl compact fillWidth={false} semantics="radio" aria-label={label} value={value} onValueChange={(v) => v !== value && onChange(v)} buttons={options.map((o) => ({ value: o.value, label: o.label, size: 's' }))} />;
export const Tabs = ({ value, items, compact, small, label, onChange, onClose, closeLabel }) => (
  <Row role="tablist" aria-label={label || ' '} gap={small ? '0' : '4'} vertical="center">
    {items.map((x) => (
      <Row key={x.value} vertical="center">
        <ToggleButton role="tab" size="s" disabled={x.disabled} aria-selected={x.value === value} selected={x.value === value} title={x.name || x.label} aria-label={x.name || (typeof x.label === 'string' ? x.label : undefined)} onClick={() => x.value !== value && onChange(x.value)} {...x.attrs}><Row gap={small ? '4' : '8'} vertical="center" style={{ whiteSpace: 'nowrap' }}>{x.icon}{compact && x.value !== value ? null : x.label}{x.count ? <TheText variant="label-default-xs" style={{ opacity: 0.75 }}>{x.count}</TheText> : null}</Row></ToggleButton>
        {onClose ? <TheIconButton size="s" variant="ghost" icon="close" aria-label={`${closeLabel} ${x.name}`} onClick={() => onClose(x.value)} /> : null}
      </Row>
    ))}
  </Row>
);
export const Switch = ({ on, label, disabled, onChange }) => <TheSwitch aria-label={label} checked={!!on} disabled={disabled} onCheckedChange={(v) => onChange(v)} />;
// (`loose`: its text is put into the box by the kit, never by React.)
export const Input = ({ value, onChange, label, placeholder, area, secret, peek, loose, rows, attrs }) => {
  const own = { id: useId(), size: 'xs', 'aria-label': label, placeholder, onChange: (e) => onChange(e.target.value), ...(loose ? {} : { value }), ...attrs };
  return area ? <Textarea lines={rows || 3} resize="vertical" {...own} /> : <TheInput type={secret ? 'password' : 'text'} {...own} />;
};
export const Search = ({ value, label, placeholder, clearLabel, attrs, onChange }) => <TheInput id={useId()} size="xs" aria-label={label} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} prefix={<Icon name="search" size="xs" onBackground="neutral-weak" />} suffix={value ? <TheIconButton size="s" variant="ghost" icon="close" aria-label={clearLabel} onClick={() => onChange('')} /> : undefined} {...attrs} />;
export const Number = ({ value, min, max, step, label, disabled, placeholder, onChange }) => <NumberInput id={useId()} size="xs" aria-label={label} placeholder={placeholder} value={value ?? undefined} min={min ?? undefined} max={max ?? undefined} step={step ?? undefined} disabled={disabled} onValueChange={(v) => globalThis.Number.isFinite(v) && v !== value && onChange(v)} />;
export const Check = ({ on, label, attrs, onChange }) => <span onClick={(e) => e.stopPropagation()}><Checkbox aria-label={label} checked={on === true} indeterminate={on === 'mixed'} onCheckedChange={(v) => onChange(v)} {...attrs} /></span>;
/** Begins where the field does (it would begin a little further in). */
const flush = { marginInlineStart: 'calc(-1 * var(--static-space-4, 4px))' };
export const Field = ({ label, note, hint, children }) => <TheField label={label ? <span style={flush}>{label}{note ? <Text tone="muted"> {note}</Text> : null}</span> : undefined} hint={hint ? <Column gap="2" style={flush}>{hint}</Column> : undefined}><Column fillWidth gap="8">{children}</Column></TheField>;

const SIZE = { xs: 'xs', sm: 's', md: 'm', lg: 'l' };
const INK = { muted: 'neutral-weak', danger: 'danger-weak', warning: 'warning-weak', success: 'success-weak' };
export const Text = ({ size = 'sm', weight, tone, mono, children }) => <TheText variant={size === '2xl' ? 'heading-strong-l' : `${mono ? 'code' : size === 'lg' ? 'heading' : 'body'}-${weight ? 'strong' : 'default'}-${SIZE[size]}`} onBackground={INK[tone]}>{children}</TheText>;
export const Spinner = () => <TheSpinner size="xs" />;
const TONE = { danger: 'danger', error: 'danger', warning: 'warning', attention: 'warning', success: 'success', info: 'info' };
export const Badge = ({ tone, title, children }) => <span style={{ display: 'inline-flex', verticalAlign: 'middle' }}><Tag size="s" dot={false} tone={TONE[tone] || 'neutral'} title={title}>{children}</Tag></span>;
export const Empty = ({ icon, title, body, action }) => <EmptyState size="s" paddingX="16" visual={icon} title={title} description={body} action={action} />;
export const Notice = ({ tone, title, children, actions }) => <Feedback tone={TONE[tone] || 'neutral'}><Column fillWidth gap="4"><Text weight="medium">{title}</Text>{children ? <Text tone="muted">{children}</Text> : null}{actions?.length ? <Row gap="8" paddingTop="4" vertical="center" wrap>{actions}</Row> : null}</Column></Feedback>;
export const Toast = ({ level, action, onAction, attrs, children }) => <div style={{ pointerEvents: 'auto' }} {...attrs}><TheToast tone={TONE[level] || 'info'} action={action ? <TheButton size="s" variant="secondary" onClick={onAction}>{action}</TheButton> : undefined}>{children}</TheToast></div>;

// Prism owns Enter and Esc of a question.
export const Dialog = ({ open, title, body, footer, wide, picture, onClose, closeText, children }) => (
  <TheDialog open={open} onClose={onClose} title={picture ? <Text weight="medium">{title}</Text> : title} description={body || undefined} footer={footer ? <Row fillWidth paddingX="12" gap="8" vertical="center" horizontal="end">{footer}</Row> : undefined} closeLabel={closeText} maxWidth={picture ? '60rem' : wide ? '44rem' : '30rem'} fillWidth={!picture} {...(picture && { style: { width: 'fit-content', minWidth: '16rem' } })}>{children}</TheDialog>
);

const under = { position: 'fixed', pointerEvents: 'none' };
/** Where Prism says what hangs from it is: the trigger's own box, of no look. */
const spot = (box) => ({ ...under, left: box.x, top: box.y, width: box.width || 1, height: box.height || 1 });
const Items = ({ items, onPick }) => items.map((it, i) => (it === 'sep' ? <TheLine key={i} marginY="4" style={{ flex: 'none', height: 1, minHeight: 1 }} /> : (
  <Option key={it.id} value={it.id} role="menuitem" data-ctx={it.id} danger={it.danger} disabled={it.disabled} style={it.disabled ? { background: 'transparent', opacity: 0.45 } : undefined} selected={!!it.checked} prefix={it.icon} label={it.label} description={it.desc} suffix={it.hint ? <Text size="xs" tone="muted">{it.hint}</Text> : undefined} onClick={() => onPick(it.id)} />
)));
export const Menu = ({ open, box, align, items, onPick, onClose }) => {
  // (After the press that asked for it: Once UI would take that one for a press outside.)
  const [here, setHere] = useState(false);
  useEffect(() => { const id = setTimeout(() => setHere(open)); return () => clearTimeout(id); }, [open]);
  if (!here) return null;
  return <Dropdown open={open} onOpenChange={(o) => !o && onClose()} disableTriggerClick placement={align === 'end' ? 'bottom-end' : 'bottom-start'} minWidth="12rem" style={spot(box)} trigger={<span aria-hidden="true" style={{ display: 'block', width: '100%', height: '100%' }} />}><Column role="menu" padding="4" gap="2"><Items items={items} onPick={onPick} /></Column></Dropdown>;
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
    <Dropdown open={open} onOpenChange={setOpen} placement="top-start" minWidth="14rem" trigger={<TheButton type="button" size="s" variant="ghost" aria-label={`${label}: ${text || ''}`} {...attrs}><Row gap="8" vertical="center">{icon}<span style={cut}>{text}</span></Row></TheButton>}>
      <Column role="menu" padding="4" gap="2" style={{ ...scrolls(), maxHeight: 380 }}>{groups.map((g, i) => <Column key={g.label || i} gap="2">{i ? <TheLine marginY="4" style={{ flex: 'none', height: 1, minHeight: 1 }} /> : null}{g.label ? <Row paddingX="8" paddingY="4"><Text size="xs" tone="muted">{g.label}</Text></Row> : null}<Items items={g.items} onPick={(id) => { setOpen(false); onPick(id); }} /></Column>)}</Column>
    </Dropdown>
  );
};
/** What stands at the end of a row, on one line. */
const End = ({ children }) => <TheText variant="body-default-xs" onBackground="neutral-weak" style={{ display: 'inline-flex', gap: 8, alignItems: 'center', whiteSpace: 'nowrap', flex: 'none' }}>{children}</TheText>;
const cut = { maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
export const Popover = ({ label, text, title, icon, side = 'top', open, onOpenChange, attrs, children }) => (
  <Dropdown open={open} onOpenChange={onOpenChange} placement={`${side}-start`} closeAfterClick={false} handleArrowNavigation={false} trigger={text ? <TheButton type="button" size="s" variant="ghost" title={title || label} {...attrs}><Row gap="8" vertical="center">{icon}<span style={{ ...cut, display: 'flex', gap: 6, alignItems: 'center', maxWidth: 240 }}>{text}</span></Row></TheButton> : <TheIconButton type="button" size="s" variant="ghost" aria-label={label} title={title || label} {...attrs}>{icon}</TheIconButton>}><Column padding="12">{children}</Column></Dropdown>
);
/** A bar that leaves the focus where it is: a Dropdown always takes it. */
const Quiet = ({ box, attrs, children }) => <div style={{ position: 'fixed', zIndex: 10, left: Math.min(innerWidth - 120, Math.max(120, box.x + box.width / 2)), ...(box.y > 56 ? { top: box.y - 8, transform: 'translate(-50%, -100%)' } : { top: box.y + box.height + 8, transform: 'translateX(-50%)' }) }} {...attrs}><Bar>{children}</Bar></div>;
export const Floating = ({ open, box, side = 'top', quiet, attrs, onClose, children }) => quiet ? (open ? <Quiet box={box} attrs={attrs}>{children}</Quiet> : null) : <Dropdown open={open} onOpenChange={(o) => !o && onClose()} disableTriggerClick placement={side} closeAfterClick={false} handleArrowNavigation={false} style={spot(box)} trigger={<span aria-hidden="true" style={{ display: 'block', width: '100%', height: '100%' }} />}><Row padding="4" {...attrs}>{children}</Row></Dropdown>;
export const Tip = ({ box, side = 'top', children }) => {
  const at = { top: { left: box.x + box.width / 2, top: box.y - 8, transform: 'translate(-50%, -100%)' }, bottom: { left: box.x + box.width / 2, top: box.y + box.height + 8, transform: 'translateX(-50%)' }, left: { left: box.x - 8, top: box.y + box.height / 2, transform: 'translate(-100%, -50%)' }, right: { left: box.x + box.width + 8, top: box.y + box.height / 2, transform: 'translateY(-50%)' } }[side];
  const own = useRef(null);
  // (Not off the window's edge.)
  useEffect(() => { const r = own.current.getBoundingClientRect(); const by = r.left < 8 ? 8 - r.left : r.right > innerWidth - 8 ? innerWidth - 8 - r.right : 0; own.current.style.marginLeft = `${by}px`; });
  return <div ref={own} style={{ ...under, ...at, width: 'max-content', maxWidth: 320 }}><Tooltip label={children} /></div>;
};

export const Command = ({ query, placeholder, title, busy, empty, rows, hints, onQuery, onPick, onClose }) => {
  const [at, setAt] = useState(0);
  const list = useRef(null);
  const id = useId();
  useEffect(() => setAt(0), [query, rows.length]);
  useEffect(() => list.current?.querySelector('[data-at="true"]')?.scrollIntoView({ block: 'nearest' }), [at]);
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
    <TheDialog open onClose={onClose} title={title} maxWidth="40rem" fillWidth footer={<Row paddingX="12" gap="16">{hints.map(([k, t]) => <Row key={k} gap="4" vertical="center"><TheKbd>{k}</TheKbd><Text size="xs" tone="muted">{t}</Text></Row>)}</Row>}>
      <Column fillWidth gap="8" onKeyDownCapture={keys}>
        <TheInput id={id} autoFocus size="s" aria-label={placeholder} placeholder={placeholder} value={query} onChange={(e) => onQuery(e.target.value)} prefix={<Icon name="search" size="xs" />} />
        <Column ref={list} role="listbox" gap="2" style={{ ...scrolls(), minHeight: 72, maxHeight: 320 }}>
          {rows.length ? null : <Row fillWidth padding="24" horizontal="center">{busy ? <TheSpinner size="s" /> : <Text tone="muted">{empty}</Text>}</Row>}
          {rows.map((r, i) => <Column key={r.key} data-at={i === at} gap="2">{r.group && r.group !== rows[i - 1]?.group ? <Row paddingX="8" paddingTop="8"><Text size="xs" tone="muted">{r.group}</Text></Row> : null}<Option value={r.key} highlighted={i === at} disabled={r.disabled} prefix={r.icon} label={r.title} description={r.detail || undefined} suffix={r.when ? <End>{r.when}</End> : undefined} onClick={() => onPick(i)} /></Column>)}
        </Column>
      </Column>
    </TheDialog>
  );
};

// ── The sidebar ──
export const Nav = ({ label, head, foot, children }) => (
  <Column as="nav" aria-label={label} fill>
    <Column paddingX="20" paddingTop="12" paddingBottom="8">{head}</Column>
    <Column flex={1} minHeight={0} paddingX="8" gap="12" style={{ overflowY: 'auto' }}>{children}</Column>
    {foot ? <Column padding="8">{foot}</Column> : null}
  </Column>
);
/** Rows of the kind a sidebar has, without its frame. */
export const NavList = ({ children }) => <Column fillWidth gap="8">{children}</Column>;
/** How far in an Item, a row of the sidebar and a Fold begin (../kit). */
export const inset = '0.62rem', navInset = '0.675rem', foldInset = '0.7rem', headInset = '0.675rem';
export const NavGroup = ({ label, action, children }) => (
  <Column fillWidth gap="2">
    {label ? <Row paddingLeft="12" minHeight="32" vertical="center" horizontal="between"><TheText variant="label-default-xs" onBackground="neutral-weak">{label}</TheText>{action ? <TheIconButton size="s" variant="ghost" icon={action.icon ? undefined : 'plus'} aria-label={action.label} onClick={action.onPress}>{action.icon}</TheIconButton> : null}</Row> : null}
    {children}
  </Column>
);
export const NavItem = ({ icon, label, title, active, end, more, checked, attrs, onPress, onContextMenu, children }) => (
  <Column fillWidth gap="2" title={title} onContextMenu={onContextMenu}>
    <div data-nav-row="" style={{ position: 'relative' }}>
    <TheNavItem size="s" label={label} prefix={icon ? <span style={{ display: 'inline-flex', flex: 'none', minWidth: 16, justifyContent: 'center' }}>{icon}</span> : undefined} suffix={end ? <span data-nav-end=""><Text size="xs" tone="muted">{end}</Text></span> : undefined} selected={active || !!checked} truncate onClick={onPress} style={{ minHeight: 31, height: 31, ...(attrs?.['aria-expanded'] && !active && { background: 'none' }) }} {...attrs} />
    {more ? <span data-nav-more="" style={{ position: 'absolute', insetBlock: 0, right: 2, display: 'flex', alignItems: 'center' }}><TheIconButton size="s" variant="ghost" aria-label={more.label} title={more.label} onClick={more.onPress} {...more.attrs}>{more.icon}</TheIconButton></span> : null}
    </div>
    {children ? <Column paddingLeft="20" gap="2">{children}</Column> : null}
  </Column>
);

// ── The message box ──
export const Box = ({ dragging, top, files, field: { ref, rows, ...field }, start, end }) => (
  <Column fillWidth background="surface" border={dragging ? 'brand-strong' : 'neutral-alpha-medium'} radius="l" shadow="s">
    {top || files.length ? <Row wrap gap="8" padding="12" paddingBottom="0">{top}{files}</Row> : null}
    <Textarea ref={ref} id={useId()} variant="ghost" lines={rows} resize="none" focusRing={false} {...field} />
    <Row wrap gap="4" padding="8" vertical="center">{start}<Row wrap gap="4" vertical="center" horizontal="end" style={{ marginInlineStart: 'auto' }}>{end}</Row></Row>
  </Column>
);
export const File = ({ name, meta, src, icon, busy, error, removeLabel, onOpen, onRemove }) => (
  <Row gap="8" padding="4" paddingRight={onRemove ? '4' : '12'} radius="m" border={error ? 'danger-medium' : 'neutral-alpha-medium'} background="neutral-alpha-weak" vertical="center" style={{ maxWidth: 300 }}>
    <Row onClick={onOpen} width="32" height="32" center radius="s" overflow="hidden">{busy ? <TheSpinner size="xs" /> : src ? <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : icon || <Icon name="document" size="s" />}</Row>
    <Column minWidth={0}><span style={cut}><Text size="xs">{name}</Text></span>{meta ? <span style={{ ...cut, maxWidth: 230 }}><Text size="xs" tone="muted">{meta}</Text></span> : null}</Column>
    {onRemove ? <TheIconButton size="s" variant="ghost" icon="close" aria-label={removeLabel} onClick={onRemove} /> : null}
  </Row>
);
export const Suggest = ({ items, at, id, onPick, onPoint }) => (
  <Column id={id} role="listbox" background="surface" border="neutral-alpha-medium" radius="l" shadow="l" padding="4" gap="2" style={{ ...scrolls(), maxHeight: 288 }}>
    {items.map((x, i) => <div key={x.id} onPointerMove={() => onPoint(i)} onMouseDown={(e) => { e.preventDefault(); onPick(x); }}><Option value={x.id} role="option" aria-selected={i === at} highlighted={i === at} prefix={x.icon} label={x.label} suffix={<End>{x.description}</End>} /></div>)}
  </Column>
);

// ── Boxes and rows ──
export const Card = ({ icon, title, desc, action, foot, tone, tall, attrs, pressAttrs, onPress, children }) => (
  <Column fillWidth fillHeight={tall} padding="16" gap="12" radius="l" background="surface" border={tone === 'danger' ? 'danger-strong' : 'neutral-alpha-medium'} {...attrs}>
    {title ? <Row fillWidth gap="12" vertical={desc ? 'start' : 'center'}>{icon ? <Row paddingTop={desc ? '2' : undefined}>{icon}</Row> : null}<Column flex={1} minWidth={0} gap="2">{onPress ? <div><TheButton type="button" variant="link" size="s" style={{ padding: 0, height: 'auto', minHeight: 0, marginInline: -4 }} onClick={onPress} {...pressAttrs}><TheText variant="heading-strong-xs" onBackground="neutral-strong">{title}</TheText></TheButton></div> : <TheText variant="heading-strong-xs" onBackground="neutral-strong" style={{ overflowWrap: 'anywhere' }}>{title}</TheText>}{desc ? <Text tone="muted">{desc}</Text> : null}</Column>{action ? <Row gap="4" vertical="center">{action}</Row> : null}</Row> : null}
    {children ? <Column fillWidth gap="8" flex={tall ? 1 : undefined}>{children}</Column> : null}
    {foot ? <Row fillWidth wrap gap="8" vertical="center">{foot}</Row> : null}
  </Column>
);
export const Group = ({ title, desc, action, foot, plain, children }) => (
  <Column as="section" fillWidth gap="8">
    {title || action ? <Row fillWidth horizontal="between" vertical={desc ? 'end' : 'center'}><Column><TheText variant="heading-strong-xs">{title}</TheText>{desc ? <Text size="xs" tone="muted">{desc}</Text> : null}</Column>{action}</Row> : null}
    {plain ? children : <Column fillWidth paddingX="16" paddingY="4" radius="l" background="surface" border="neutral-alpha-medium">{children}</Column>}
    {foot ? <Row><Text size="xs" tone="muted">{foot}</Text></Row> : null}
  </Column>
);
export const Setting = ({ icon, title, desc, hint, control }) => <Row fillWidth wrap paddingY="12" gap="12" vertical="center" title={hint}>{icon}<Column flex={1} style={{ minWidth: 'min(160px, 50%)' }} gap="2">{typeof title === 'string' ? <TheText variant="label-default-s" onBackground="neutral-strong">{title}</TheText> : title}{desc ? <Text size="xs" tone="muted">{desc}</Text> : null}</Column>{control}</Row>;
export const Rows = ({ children }) => <Column fillWidth gap="2">{children}</Column>;
export const Item = ({ icon, title, desc, hint, end, after, active, onPress, attrs }) => {
  const inside = <Row flex={1} minWidth={0} gap="12" vertical="center">{icon ? <span style={{ display: 'inline-flex', justifyContent: 'center', flex: 'none', minWidth: '1.25rem' }}>{icon}</span> : null}<Column flex={1} minWidth={0} horizontal="start"><span style={{ ...wide, maxWidth: '100%', lineHeight: '1.25rem' }}><Text>{title}</Text></span>{desc ? <span style={{ ...wide, maxWidth: '100%', fontSize: 0, lineHeight: '1.125rem' }}><Text size="xs" tone="muted">{desc}</Text></span> : null}</Column>{end ? <End>{end}</End> : null}</Row>;
  const main = onPress ? <ToggleButton type="button" fillWidth horizontal="start" aria-pressed={undefined} selected={!!active} title={hint} style={{ height: 'auto', paddingBlock: 6, textAlign: 'start' }} onClick={onPress} {...attrs}>{inside}</ToggleButton> : <Row fillWidth paddingY="8" title={hint} {...attrs} style={{ paddingInline: inset }}>{inside}</Row>;
  return after ? <Row fillWidth gap="8" vertical="center"><Row flex={1} minWidth={0}>{main}</Row><Row gap="8" vertical="center">{after}</Row></Row> : main;
};
const wide = { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };
export const Choice = ({ selected, multi, disabled, title, desc, media, attrs, onPress }) => (
  <TheCard direction="column" fillWidth fillHeight radius="l" overflow="hidden" selected={!!selected} border={selected ? 'brand-strong' : 'neutral-alpha-medium'} background={selected ? 'brand-alpha-weak' : 'surface'} onClick={disabled ? undefined : onPress} role={multi ? 'checkbox' : 'radio'} aria-checked={!!selected} {...attrs}>{media ? <div style={{ width: '100%' }}>{media}</div> : null}<Column fillWidth paddingX="12" paddingY="12" gap="2"><span style={wide}><Text weight="medium">{title}</Text></span>{desc ? <Text size="xs" tone="muted">{desc}</Text> : null}</Column></TheCard>
);
const RUN = { waiting: 'warning-weak', warning: 'warning-weak', error: 'danger-weak', running: 'brand-weak' };
export const Fold = ({ open, group, status, icon, label, desc, end, attrs, onToggle, children }) => (
  <div {...attrs}><Accordion
    size="s" radius="m" open={!!open} onOpenChange={(o) => o !== !!open && onToggle()}
    title={<Row fillWidth gap="8" vertical="center" minWidth={0}>{status === 'running' ? <TheSpinner size="xs" /> : <Row onBackground={RUN[status] || 'neutral-weak'}>{icon}</Row>}<TheText variant={`label-${group || desc ? 'strong' : 'default'}-s`} onBackground={RUN[status] || 'neutral-medium'} style={{ ...wide, flex: desc ? 'none' : 1 }}>{label}</TheText>{desc ? <TheText variant="code-default-xs" onBackground="neutral-weak" style={{ ...wide, flex: 1 }}>{desc}</TheText> : null}{end ? <Row paddingRight="8"><End>{end}</End></Row> : null}</Row>}
  ><Column fillWidth gap="4">{children}</Column></Accordion></div>
);
export const Frame = ({ title, meta, actions, children }) => <Column fillWidth radius="l" border="neutral-alpha-medium" background="surface" overflow="hidden"><Row fillWidth paddingLeft="16" paddingRight="4" paddingY="4" gap="8" vertical="center" borderBottom="neutral-alpha-medium"><Icon name="code" size="xs" onBackground="brand-weak" /><Row flex={1}><TheText variant="label-default-xs" onBackground="neutral-weak">{title}</TheText></Row><Text size="xs" tone="muted">{meta}</Text>{actions}</Row><Column fillWidth padding="16"><TheText as="div" variant="code-default-s">{children}</TheText></Column></Column>;
export const Pre = ({ children }) => <Column fillWidth radius="m" background="neutral-alpha-weak" padding="12" style={{ maxHeight: 320, overflow: 'auto' }}><TheText as="div" variant="code-default-xs" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{children}</TheText></Column>;
export const Table = ({ label, head, rows }) => <TheTable aria-label={label} marginY="8" columns={head.map((h, i) => ({ key: `c${i}`, header: h, width: i === 0 ? '44px' : i === 1 ? '100%' : undefined, cell: (r) => <div style={{ fontSize: '0.8125rem' }}>{r.cells[i]}</div> }))} rows={rows} onRowClick={(r) => r.onPress?.()} />;

// ── Small things ──
export const Bubble = ({ quote, bare, children }) => (bare ? <Column style={{ maxWidth: '80%' }}>{children}</Column> : <ChatMessage from="self" style={{ maxWidth: '80%' }}><Column gap="8">{quote ? <Row paddingLeft="8" borderLeft="neutral-alpha-strong"><TheText variant="body-default-xs" style={{ opacity: 0.7 }}>{quote}</TheText></Row> : null}{children}</Column></ChatMessage>);
// (The library's own mark of a person at work is as large as a small face.)
export const Avatar = ({ busy, ...face }) => (busy && (face.size || 32) > 18 ? <span style={{ position: 'relative', display: 'inline-flex', flex: 'none' }}><Face {...face} /><span style={{ position: 'absolute', right: -1, bottom: -1, display: 'flex' }}><Dot tone="success" /></span></span> : <Face {...face} />);
const Face = ({ size = 32, src, text, colour, square }) => <TheAvatar className={colour ? 'kit-face' : undefined} size={`${size}px`} src={src} value={[...(text || ' ')].slice(0, 1).join('').toUpperCase()} style={{ background: memberColour(colour), color: colour ? '#fff' : undefined, borderRadius: square ? 10 : undefined, flexShrink: 0, minWidth: size, width: size, height: size, fontSize: size * 0.42 }} />;
export const Dot = ({ tone }) => <StatusIndicator size="m" tone={TONE[tone] || 'neutral'} />;
export const Mark = ({ state }) => <Row vertical="center">{state === 'active' ? <TheSpinner size="xs" /> : <Icon size="xs" name={state === 'done' ? 'checkCircle' : state === 'failed' ? 'danger' : 'minus'} onBackground={state === 'done' ? 'success-weak' : state === 'failed' ? 'danger-weak' : 'neutral-weak'} />}</Row>;
export const Delta = ({ added, removed }) => <Row gap="4"><Text size="xs" mono tone="success">+{added || 0}</Text>{removed ? <Text size="xs" mono tone="danger">−{removed}</Text> : null}</Row>;
export const Meter = ({ label, value, text, tone }) => <Column fillWidth gap="8"><Row fillWidth horizontal="between" gap="8"><Text size="xs" tone="muted">{label}</Text><Text size="xs">{text}</Text></Row><ProgressBar size="s" value={Math.min(100, value)} showLabel={false} aria-label={`${label} ${text}`} barBackground={tone === 'warning' ? 'warning-strong' : 'brand-strong'} /></Column>;
export const Code = ({ children }) => <InlineCode>{children}</InlineCode>;
export const Kbd = ({ children }) => <TheKbd>{children}</TheKbd>;
export const Line = ({ upright }) => <TheLine vert={upright} background="neutral-alpha-medium" />;
export const Bar = ({ children }) => <Row background="surface" border="neutral-alpha-medium" radius="full" shadow="m" padding="2">{children}</Row>;

const small = (name) => () => <Icon name={name} size="s" />;
/** It has no branch: Prism's own, in its line. */
const Branch = () => <svg viewBox="0 0 24 24" width="1rem" height="1rem" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6.5" cy="5.5" r="2" /><circle cx="6.5" cy="18.5" r="2" /><circle cx="17.5" cy="7.5" r="2" /><path d="M6.5 7.5v9M17.5 9.5c0 4-5 3.5-9.6 7.4" /></svg>;
/** Its pin is a map's: Prism's own, in its line. */
const Pin = () => <svg viewBox="0 0 24 24" width="1rem" height="1rem" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 3.5h6M10 3.5v5.2L7 12.5h10l-3-3.8V3.5M12 12.5v8" /></svg>;
export const icons = { ...Object.fromEntries(Object.entries({
  plus: 'plus', minus: 'minus', close: 'close', more: 'moreHorizontal', check: 'check', copy: 'copy', edit: 'edit', undo: 'undo', redo: 'refresh', download: 'download', trash: 'trash', save: 'store', search: 'search', settings: 'settings', sliders: 'adjustments',
  back: 'arrowLeft', forward: 'arrowRight', out: 'arrowUpRight', left: 'chevronLeft', right: 'chevronRight', up: 'chevronUp', down: 'chevronDown', top: 'arrowUp', bottom: 'arrowDown', quote: 'message', idea: 'lightbulb', steps: 'list', diff: 'code', file: 'document', folder: 'folder',
  chat: 'chat', users: 'person', bot: 'robot', skill: 'sparkle', globe: 'globe', server: 'cpu', history: 'time', star: 'star', play: 'play', pause: 'pause', image: 'image', sound: 'volume', mute: 'volumeOff', dice: 'cube', clip: 'paperclip', keep: 'refresh', wide: 'maximize', narrow: 'minimize',
}).map(([k, n]) => [k, small(n)])), branch: Branch, pin: Pin, hide: () => <SidebarRight size="1.25rem" /> };
export const Plus = icons.plus;
export const Send = icons.top;
export const Stop = () => <span style={{ width: 11, height: 11, borderRadius: 2, background: 'currentColor' }} />;
