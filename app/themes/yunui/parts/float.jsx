// What floats over the app: toasts, ⌘K search, questions and menus.

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ContextMenu,
  Badge, Button, ConfirmModal, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSearch, DropdownMenuSeparator,
  DropdownMenuShortcut, DropdownMenuTrigger, Input, Kbd, Spinner, StatusIndicator, Toaster, toast,
} from '@yuhuanowo/yunui';
import { AlertTriangle, ExternalLink, Info } from 'lucide-react';
import { useAside } from '../../kit/aside.js';
import { Palette, overlay, part, tone, zh, Svg } from './lib.jsx';
import { FloatMenu, Sub } from './menu-shell.jsx';

const row = { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 };
const column = { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 };
const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };

// ── Toasts ──────────────────────────────────────────────────────────────────

const LEVEL = { success: 'success', error: 'error', attention: 'warning', warning: 'warning', info: 'info' };

// Under the title bar, at the right: never over the message box.
const AT = { top: 52, right: 12 };

/** Hands Prism's list to YunUI's toast store. Prism keeps the time, so none closes by itself. */
function Feed({ items, act }) {
  const shown = useRef(new Set());
  useEffect(() => {
    const now = new Set(items.map((x) => x.id));
    for (const x of items) {
      if (shown.current.has(x.id)) continue;
      shown.current.add(x.id);
      toast[LEVEL[x.level] || 'info'](<span data-id={x.id} data-testid={x.testid}>{x.text}</span>, undefined, {
        id: x.id,
        duration: Infinity,
        action: x.open ? { label: x.open, onClick: () => act.open(x.id) } : undefined,
      });
    }
    for (const id of shown.current) {
      if (now.has(id)) continue;
      shown.current.delete(id);
      toast.dismiss(id);
    }
  }, [items]);
  // The store outlives this: nothing of ours stays in it.
  useEffect(() => () => {
    for (const id of shown.current) toast.dismiss(id);
    shown.current.clear();
  }, []);
  return null;
}

function Toasts({ items, act }) {
  // (Only the toasts themselves take the pointer.)
  return (
    <div onPointerOver={() => act.hold(true)} onPointerOut={(e) => !e.currentTarget.contains(e.relatedTarget) && act.hold(false)}>
      {/* (The box it sits in lets the pointer through; the toasts don't.) */}
      <Toaster containerAriaLabel={zh() ? '通知' : 'Notifications'} position="top-right" offset={AT} mobileOffset={AT} visibleToasts={3} theme={tone() || 'light'} toastOptions={{ style: { pointerEvents: 'auto' } }} />
      <Feed items={items} act={act} />
    </div>
  );
}

// ── Search ──────────────────────────────────────────────────────────────────

const snippet = (x, you) => (
  <span data-testid="search-snippet">
    {x.you && <b>{you}</b>}
    {x.before}
    <mark style={{ background: 'transparent', color: 'inherit', fontWeight: 700, textDecoration: 'underline' }}>{x.mark}</mark>
    {x.after}
  </span>
);

function Search({ p, act }) {
  const aside = useAside();
  const items = p.rows.map((x, i) => ({
    id: x.key,
    group: x.group,
    icon: <Svg markup={x.icon} />,
    title: (
      <span style={{ ...row, justifyContent: 'space-between' }} data-testid={x.snippet ? 'search-message-hit' : 'search-row'}>
        <span style={row}>
          <span style={ellipsis}>{x.title}</span>
          {x.tag && <Badge>{x.tag}</Badge>}
        </span>
        {x.when && <span className="text-xs text-muted-foreground" style={{ flex: 'none' }}>{x.when}</span>}
      </span>
    ),
    description: x.snippet ? snippet(x.snippet, p.youText) : x.sub || undefined,
    onSelect: () => act.choose(i),
  }));
  return (
    <Palette
      open={!aside}
      onClose={act.close}
      query={p.query}
      onQueryChange={act.query}
      items={items}
      // With no row yet `emptyText` says so, in the user's language.
      loading={p.busy && items.length > 0}
      empty={p.emptyText}
      initial={p.emptyText}
      labels={p.labels}
      footer={
        <span style={{ ...row, gap: 14 }}>
          <span style={row}><Kbd>↑↓</Kbd>{p.moveText}</span>
          <span style={row}><Kbd>↵</Kbd>{p.openText}</span>
          <span style={row}><Kbd>esc</Kbd>{p.labels.close}</span>
        </span>
      }
    />
  );
}

// ── Questions ───────────────────────────────────────────────────────────────

const wrap = { overflowWrap: 'anywhere' };

/**
 * A yes or no. A dangerous one opens on Cancel, so Enter has to be the focused
 * button's: Prism takes every Enter for a yes.
 */
function Confirm({ p, act }) {
  const aside = useAside();
  useEffect(() => {
    if (!p.open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Enter' && e.composedPath()[0].closest?.('[role="dialog"] button')) e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [p.open]);
  return (
    <ConfirmModal
      isOpen={p.open && !aside}
      variant={p.level || 'info'}
      icon={p.level ? <AlertTriangle /> : <Info />}
      title={p.title}
      message={<p data-testid="confirm-dialog" style={wrap}>{p.body}</p>}
      confirmText={p.confirm}
      cancelText={p.cancel}
      onConfirm={() => act.ok()}
      onClose={act.cancel}
    />
  );
}

/** A choice, or one line to type. Prism owns Enter and Esc (the field's too). */
function Ask({ p, act }) {
  const aside = useAside();
  const [value, setValue] = useState(p.value);
  const first = useRef(null);
  const field = useRef(null);
  const Icon = p.danger ? AlertTriangle : Info;
  const ok = () => act.ok(value);
  return (
    <Dialog open={p.open && !aside} onOpenChange={(o) => !o && act.cancel()}>
      <DialogContent
        closeLabel={p.closeText}
        data-testid={p.kind === 'choice' ? 'choice-dialog' : 'confirm-dialog'}
        {...(p.body ? {} : { 'aria-describedby': undefined })}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          if (field.current) {
            field.current.focus();
            field.current.select();
          } else first.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            <span style={{ display: 'flex', gap: 10, paddingRight: 28 }}>
              <span className={p.danger ? 'text-error' : undefined} style={{ flex: 'none', paddingTop: 4 }}><Icon size={18} /></span>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{p.title}</span>
            </span>
          </DialogTitle>
          {p.body && <DialogDescription style={{ overflowWrap: 'anywhere' }}>{p.body}</DialogDescription>}
          {p.note && <p className="text-xs text-muted-foreground" style={{ marginTop: 8 }}>{p.note}</p>}
        </DialogHeader>
        {p.kind === 'prompt' && (
          <Input
            ref={field}
            type="text"
            value={value}
            placeholder={p.placeholder}
            spellCheck={false}
            aria-label={p.title}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') ok();
              if (e.key === 'Escape') act.cancel();
            }}
          />
        )}
        <DialogFooter>
          <Button variant="secondary" data-close="" onClick={act.cancel}>{p.cancel}</Button>
          {p.kind === 'choice'
            ? p.choices.map((c) => (
              <Button key={c.id} ref={c.focus ? first : undefined} variant={c.primary ? 'default' : 'secondary'} data-choice={c.id} onClick={() => act.choose(c.id)}>{c.label}</Button>
            ))
            : <Button ref={first} variant={p.danger ? 'red' : 'default'} data-ok="" onClick={ok}>{p.confirm}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Menus ───────────────────────────────────────────────────────────────────

const TONE = { success: 'text-success', warning: 'text-warning', danger: 'text-error' };

const MenuRows = ({ p, act }) => p.items.map((it, i) => {
  if (it === 'sep') return <DropdownMenuSeparator key={`sep${i}`} />;
  // A row that can be the chosen one: YunUI marks it with the line at its left.
  const Item = it.checked == null ? DropdownMenuItem : DropdownMenuCheckboxItem;
  return (
    <Item
      key={it.id}
      data-ctx={it.id}
      disabled={it.disabled}
      checked={it.checked ?? undefined}
      className={it.danger ? 'text-error' : undefined}
      onSelect={() => act.pick(it.id)}
    >
      <Svg markup={it.icon} className={TONE[it.tone]} />
      {it.desc
        ? <span style={{ ...column, maxWidth: 280 }}><span>{it.label}</span><span className="text-xs text-muted-foreground">{it.desc}</span></span>
        : <span>{it.label}</span>}
      {it.hint && <DropdownMenuShortcut style={{ paddingLeft: 16 }}>{it.hint}</DropdownMenuShortcut>}
    </Item>
  );
});

const menuProps = (act) => ({
  'data-testid': 'theme-menu',
  onCloseAutoFocus: (e) => e.preventDefault(),
  onKeyDown: (e) => e.key === 'Tab' && act.close(),
});

/** A menu where something was pressed (YunUI's ContextMenu), or under a button (`box` is where it hangs from). */
function Menu({ p, act }) {
  const { x, y, width, height } = p.box;
  const panel = useRef(null);
  useEffect(() => {
    if (!p.open || !p.focus) return;
    const id = requestAnimationFrame(() => panel.current?.querySelector('[role^="menuitem"]:not([data-disabled])')?.focus());
    return () => cancelAnimationFrame(id);
  }, [p.open]);
  if (!width && !p.focus) {
    // (It is drawn in the shadow root it stands in: the one over everything, windows too.)
    return createPortal(<ContextMenu open={p.open} at={{ x, y }} onOpenChange={(o) => !o && act.close()} menu={<MenuRows p={p} act={act} />} contentProps={{ ...menuProps(act), align: p.align, collisionPadding: 8 }} />, overlay());
  }
  return (
    <DropdownMenu open={p.open} modal={false} onOpenChange={(o) => !o && act.close()}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden="true" tabIndex={-1} style={{ position: 'fixed', left: x, top: y, width, height, pointerEvents: 'none' }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        ref={panel}
        align={p.align}
        side="bottom"
        sideOffset={width ? 4 : 0}
        collisionPadding={8}
        {...menuProps(act)}
        onContextMenu={(e) => e.preventDefault()}
        // The selection (and the field's caret) the menu is about stays.
        onMouseDown={(e) => e.preventDefault()}
      >
        <MenuRows p={p} act={act} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ── The composer's + menu ───────────────────────────────────────────────────

const DOT = { ok: 'online', busy: 'away', bad: 'busy', off: 'offline' };
const quiet = 'text-xs text-muted-foreground';

/** One list of switches: a submenu, searched once it is long. */
function PlusSub({ s, p, act }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const list = s.items && s.items.filter((x) => !q || x.find.includes(q));
  return (
    <Sub
      width={300}
      triggerProps={{ 'data-testid': `plus-${s.kind}` }}
      trigger={<><Svg markup={s.icon} /><span>{s.label}</span>{s.note ? <span className={`${quiet} ml-auto pl-3`}>{s.note}</span> : null}</>}
    >
      <div data-testid={`plus-sub-${s.kind}`} className="contents">
        {s.search ? <DropdownMenuSearch value={query} onValueChange={setQuery} labels={{ search: s.search, clear: zh() ? '清除搜尋' : 'Clear search' }} /> : null}
        {s.head ? <DropdownMenuLabel>{s.head}</DropdownMenuLabel> : null}
        <div className="max-h-[min(18rem,50vh)] overflow-y-auto">
          {!list ? <DropdownMenuItem disabled><Spinner size="xs" aria-hidden />{p.loadingText}</DropdownMenuItem>
            : !list.length ? <DropdownMenuItem disabled>{q ? p.noMatchText : s.none}</DropdownMenuItem>
            : list.map((x) => (
              <DropdownMenuCheckboxItem
                key={x.name}
                checked={x.checked}
                title={x.title}
                data-name={x.name}
                data-lines={x.desc ? 2 : undefined}
                data-testid={s.kind === 'hosts' ? 'plus-host' : undefined}
                // (A switch leaves the menu open.)
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={(on) => act.toggle(s.kind, x.name, on)}
              >
                {x.tone === 'busy' ? <Spinner size="xs" aria-hidden /> : x.tone ? <StatusIndicator status={DOT[x.tone]} /> : null}
                <span style={column}>
                  <span style={row}><span style={ellipsis}>{x.label}</span>{x.badge ? <Badge variant="error">{x.badge}</Badge> : null}</span>
                  {x.desc ? <span className={quiet} style={ellipsis}>{x.desc}</span> : null}
                </span>
              </DropdownMenuCheckboxItem>
            ))}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="plus-manage" onSelect={() => act.manage(s.kind)}>{s.manage}<ExternalLink aria-hidden size={13} className="ml-auto" /></DropdownMenuItem>
      </div>
    </Sub>
  );
}

function PlusMenu({ p, act }) {
  return (
    <FloatMenu p={p} act={act} width={260} data-testid="plus-menu">
      <DropdownMenuItem data-testid="plus-attach" onSelect={act.attach}>
        <Svg markup={p.attach.icon} />{p.attach.label}<DropdownMenuShortcut>{p.attach.hint}</DropdownMenuShortcut>
      </DropdownMenuItem>
      {p.keep ? (
        <DropdownMenuCheckboxItem data-testid="plus-keep" title={p.keep.tip || undefined} checked={p.keep.on} onCheckedChange={act.keep}>
          <Svg markup={p.keep.icon} />{p.keep.label}
        </DropdownMenuCheckboxItem>
      ) : null}
      <DropdownMenuSeparator />
      {p.subs.map((s) => <PlusSub key={s.kind} s={s} p={p} act={act} />)}
    </FloatMenu>
  );
}

export default {
  plusMenu: part((p, act) => <PlusMenu p={p} act={act} />),
  toasts: part((p, act) => <Toasts items={p.items} act={act} />),
  search: part((p, act) => <Search p={p} act={act} />),
  dialog: part((p, act) => (p.kind === 'confirm' ? <Confirm p={p} act={act} /> : <Ask p={p} act={act} />)),
  menu: part((p, act) => <Menu p={p} act={act} />),
};
