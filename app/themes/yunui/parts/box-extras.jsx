// What stands around the composer: the folder, branch and hosts line, the
// notice above the box, and Keep working's chip with its pop-over.

import { useEffect, useRef, useState } from 'react';
import { Badge, Button, CustomSelect, DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Input, Popover, PopoverContent, PopoverTrigger, StatusIndicator } from '@yuhuanowo/yunui';
import { Alert } from './lib.jsx';
import { Check, ChevronDown, Copy, Folder, FolderPlus, GitBranch, History, Infinity as Forever, MessageSquare, Plug, Server, SlidersHorizontal, Star, Unplug, X } from 'lucide-react';

const ICONS = { folder: Folder, scratch: MessageSquare, history: History, open: FolderPlus, project: Star };
const DOT = { ok: 'online', busy: 'away', bad: 'busy', off: 'offline', missing: 'busy' };
const muted = 'text-xs text-muted-foreground';
const line = 'flex min-w-0 flex-col items-start';
export const composing = (e) => e.nativeEvent.isComposing || e.keyCode === 229;

/** Opens when `asked` (a count that only goes up) does. */
export function useAsked(asked, open) {
  const seen = useRef(asked);
  useEffect(() => {
    if (asked !== seen.current) open();
    seen.current = asked;
  }, [asked]);
}

function FolderKey({ f, act }) {
  const [open, setOpen] = useState(false);
  useAsked(f.asked, () => setOpen(true));
  const [copied, setCopied] = useState(false);
  const Icon = ICONS[f.icon];
  const key = (
    <Button size="sm" variant="ghost" title={f.title} data-testid="composer-folder" className="min-w-0 gap-1.5">
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{f.label}</span>
      {!f.locked && <ChevronDown aria-hidden className="size-3 shrink-0" />}
    </Button>
  );
  if (f.locked) {
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{key}</PopoverTrigger>
        <PopoverContent side="top" align="start" className="w-80 p-3">
          <p className={muted}>{f.locked.label}</p>
          <p className="my-1 font-mono text-xs [overflow-wrap:anywhere]">{f.locked.path}</p>
          <div className="flex items-center gap-2">
            <p className={`${muted} min-w-0 flex-1`}>{f.locked.hint}</p>
            <Button size="sm" variant="ghost" onClick={() => { act.copyPath(f.locked.path); setCopied(true); setTimeout(() => setCopied(false), 1300); }}>
              {copied ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}{copied ? f.locked.copied : f.locked.copy}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    );
  }
  const row = (x) => {
    const I = ICONS[x.icon];
    return (
      <DropdownMenuRadioItem key={x.id + x.path} value={x.id + x.path} data-lines={x.sub ? 2 : undefined} className="gap-2" data-folder={x.id} title={x.path || undefined} onSelect={() => act.folder(x.id, x.path)}>
        <I aria-hidden className="size-3.5 shrink-0" />
        <span className={line}>
          <span className="max-w-full truncate">{x.name}</span>
          {x.sub && <span className={`${muted} max-w-full truncate`}>{x.sub}</span>}
        </span>
      </DropdownMenuRadioItem>
    );
  };
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>{key}</DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="max-h-[60vh] w-72 overflow-y-auto">
        <DropdownMenuRadioGroup value={f.groups.flatMap((g) => g.items).filter((x) => x.current).map((x) => x.id + x.path)[0] || ''}>
        {f.groups.map((g, i) => (
          <div key={g.id}>
            {i > 0 && <DropdownMenuSeparator />}
            {g.label && <DropdownMenuLabel>{g.label}</DropdownMenuLabel>}
            {g.items.map(row)}
          </div>
        ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function HostKey({ h, act }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" title={h.title} data-testid="host-chip" className="min-w-0 gap-1.5">
          <Server aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{h.label}</span>
          <StatusIndicator status={DOT[h.tone] || 'offline'} pulse={h.tone === 'busy'} />
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="flex w-80 flex-col gap-1.5 p-3" data-testid="host-card">
        <div className="flex items-center gap-2">
          <StatusIndicator status={DOT[h.tone] || 'offline'} />
          <span className="min-w-0 truncate text-sm font-medium">{h.label}</span>
          {h.badge && <Badge variant="error">{h.badge}</Badge>}
        </div>
        {h.target && <p className="font-mono text-xs [overflow-wrap:anywhere]">{h.target}</p>}
        <p className={muted}>{h.state}</p>
        {h.error && <Alert variant="error">{h.error}</Alert>}
        {h.note && <p className={muted}>{h.note}</p>}
        <div className="flex flex-wrap items-center justify-end gap-1">
          {h.actions.map((a) => {
            const I = { connect: Plug, disconnect: Unplug, settings: SlidersHorizontal, detach: X }[a.id];
            return a.id === 'settings'
              ? <IconButton key={a.id} size="sm" className="mr-auto" icon={<I />} label={a.label} onClick={() => { setOpen(false); act.host(a.id, h.id); }} />
              : <Button key={a.id} size="sm" variant="secondary" disabled={a.disabled} onClick={() => { if (a.id === 'detach') setOpen(false); act.host(a.id, h.id); }}><I aria-hidden className="size-3.5" />{a.label}</Button>;
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function Line({ l, act }) {
  if (!l) return null;
  return (
    <div className="flex min-w-0 items-center gap-1 px-1.5 pt-1">
      {l.folder && <FolderKey f={l.folder} act={act} />}
      {l.branch && (
        <span className={`${muted} flex min-w-0 items-center gap-1.5 px-2`} title={l.branch.title} data-testid="composer-branch">
          <GitBranch aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{l.branch.name}</span>
        </span>
      )}
      {l.hosts.map((h) => <HostKey key={h.id} h={h} act={act} />)}
      {l.more && <span className={muted} title={l.more.title}>+{l.more.n}</span>}
    </div>
  );
}

export function Note({ n, act }) {
  if (!n) return null;
  return (
    <Alert
      variant="warning"
      title={n.title}
      className="mb-1.5"
      data-testid="attach-note"
      actions={n.actions.map((a) => <Button key={a.id} size="sm" variant={a.primary ? 'primary' : 'ghost'} data-vision={a.id} onClick={() => act.note(a.id)}>{a.label}</Button>)}
    >
      {n.text}
    </Alert>
  );
}

const Row = ({ label, children }) => (
  <div className="flex items-center justify-between gap-3">
    <span className={muted}>{label}</span>
    <div className="w-36 shrink-0">{children}</div>
  </div>
);

/** The dollars: the amounts, no limit, or one typed (Enter or leaving keeps it). */
function Money({ k, act }) {
  const [own, setOwn] = useState(null);
  const commit = () => {
    if (own !== null) act.keepMoney(own);
    setOwn(null);
  };
  return (
    <>
      <Row label={k.money.label}>
        <CustomSelect value={own !== null ? 'own' : k.money.value} options={k.money.options} onChange={(v) => (v === 'own' ? setOwn('') : (setOwn(null), act.keepMoney(v)))} />
      </Row>
      {own !== null && (
        <Input
          autoFocus
          inputMode="decimal"
          maxLength={7}
          aria-label={k.money.ownLabel}
          value={own}
          data-testid="kw-lim-own-in"
          onChange={(e) => setOwn(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (composing(e)) return;
            if (e.key === 'Enter') { e.preventDefault(); commit(); }
          }}
        />
      )}
    </>
  );
}

export function KeepChip({ k, act }) {
  const [open, setOpen] = useState(false);
  useAsked(k.asked, () => setOpen(true));
  const said = [k.done.replace(/\s+/g, ' ').trim(), k.limitText].filter(Boolean).join(' · ');
  return (
    <span className="flex min-w-0 items-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button size="sm" variant="secondary" title={said ? `${k.name} · ${said}` : k.tip} data-testid="kw-chip" className="min-w-0 gap-1.5">
            <Forever aria-hidden className="size-3.5 shrink-0" />
            <span>{k.name}</span>
            {said && <span className="max-w-40 truncate text-muted-foreground">{said}</span>}
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="flex w-72 flex-col gap-2.5 p-3" data-testid="kw-done-pop" onCloseAutoFocus={(e) => { e.preventDefault(); act.focus(); }}>
          <label className="flex flex-col gap-1.5">
            <span className={muted}>{k.doneLabel}</span>
            <Input
              autoFocus
              maxLength={300}
              spellCheck={false}
              autoComplete="off"
              placeholder={k.donePlaceholder}
              value={k.done}
              data-testid="kw-done-input"
              onChange={(e) => act.keepDone(e.target.value)}
              // Enter closes; it never sends. While an IME composes, it is the IME's.
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); setOpen(false); }
              }}
            />
          </label>
          {k.money && <Money k={k} act={act} />}
          {k.time && <Row label={k.time.label}><CustomSelect value={k.time.value} options={k.time.options} onChange={act.keepHours} /></Row>}
          {k.notes.map((x) => <p key={x} className={muted}>{x}</p>)}
          {k.edit && <Button size="sm" variant="ghost" onClick={() => { setOpen(false); act.keepEdit(); }}>{k.edit}</Button>}
          <DropdownMenuSeparator />
          <Button size="sm" variant="ghost" data-testid="kw-pop-off" onClick={() => { setOpen(false); act.keepOff(); }}>{k.off}</Button>
        </PopoverContent>
      </Popover>
      <IconButton size="sm" icon={<X />} label={k.off} data-testid="kw-chip-off" onClick={act.keepOff} />
    </span>
  );
}
