// The cards and rows of Settings' pages (and two small pieces of Groups): SSH
// hosts, MCP servers, connectors and providers. Every button of Prism's is one
// here; what hangs under a row (errors, a server's tools) stays Prism's.

import { Badge, Button, Card, CardContent, CardFooter, CardHeader, CardTitle, EmptyState, IconButton, ListItem, Spinner, StatusIndicator, Switch } from '@yuhuanowo/yunui';
import { DisclosureCard, IconTile } from '@yuhuanowo/yunui/patterns';
import { ChevronDown, ChevronRight, Ellipsis, Users } from 'lucide-react';
import { useState } from 'react';
import { fill } from '../../../kit/host.jsx';
import { part, region, Svg } from '../lib.jsx';
import { GroupSteps } from './group-forms.jsx';

/** Prism's tone words as StatusIndicator's. */
const TONE = { ok: 'online', on: 'online', warn: 'away', paused: 'neutral', bad: 'busy', err: 'busy', busy: 'away', off: 'offline', idle: 'offline' };

/** A press of one of Prism's buttons, for a menu it hangs from where ours is. */
const press = (act, x) => (e) => act.press(x.id, e.currentTarget.getBoundingClientRect());

/** An SSH host or an MCP server: what it is and how it is, its buttons at the end. */
function HostCard({ p, act }) {
  const key = p.items.some((x) => x.data.hostact != null) ? 'hostact' : 'mcpact';
  // The first row's own buttons (an error box under it has its own, left to Prism).
  const head = p.items.find((x) => x.ui === 'host-row');
  const mine = p.items.filter((x) => x.data[key] != null && x.parent === head?.id);
  const expand = mine.find((x) => x.data[key] === 'expand');
  const access = mine.find((x) => x.data[key] === 'access');
  const more = mine.find((x) => x.data[key] === 'more');
  const toggle = mine.find((x) => x.data[key] === 'toggle');
  const gos = mine.filter((x) => /^(connect|disconnect|signin|signin-code|signin-copy|signin-cancel|token|restart)$/.test(x.data[key]));
  return (
    <div className="flex flex-col">
      <span hidden><slot name="head" /></span>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3" data-testid="settings-host">
        <IconTile size="sm"><Svg markup={p.mark} /></IconTile>
        <div className="min-w-0 flex-1 basis-48">
          <div className="truncate text-ui font-medium">{p.heading}</div>
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {p.busy ? <Spinner aria-hidden size="sm" /> : <StatusIndicator status={TONE[p.tone] || 'neutral'} />}
            {expand
              ? <Button variant="ghost" size="xs" className="-mx-2" aria-expanded={expand.open} onClick={() => act.press(expand.id)}>{expand.label}<ChevronDown size={12} className={expand.open ? 'rotate-180' : ''} /></Button>
              : <span className="shrink-0">{p.state}</span>}
            <span aria-hidden="true">·</span>
            <span className="min-w-0 truncate font-mono text-2xs" title={p.target}>{p.target}</span>
            {p.about ? <><span aria-hidden="true">·</span><span className="min-w-0 truncate font-mono text-2xs" title={p.about}>{p.about}</span></> : null}
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {access && <Button variant="ghost" size="xs" aria-label={access.label} title={access.title} data-testid="host-access-now" onClick={press(act, access)}>{access.text}<ChevronDown size={12} /></Button>}
          {gos.map((x) => <Button key={x.id} aria-label={x.label} variant={/^signin(-code)?$/.test(x.data[key]) ? 'default' : x.data[key] === 'signin-copy' ? 'ghost' : 'secondary'} size="sm" disabled={x.disabled} data-act={x.data[key]} onClick={press(act, x)}>{x.text}</Button>)}
          {more && <IconButton size="sm" label={more.label} data-testid="host-more" icon={<Ellipsis />} onClick={press(act, more)} />}
          {toggle && <Switch checked={toggle.data.on === 'true'} label={p.heading} onCheckedChange={() => act.press(toggle.id)} />}
        </div>
      </div>
      <slot name="rest" />
    </div>
  );
}

/** Found on this computer, or recommended: added with one press. A skill that can't load: its file and why. */
function Offer({ p, act }) {
  if (!p.offer) return <slot name="rest" />;
  // An installed theme's homepage.
  const link = p.items.find((x) => x.tag === 'A');
  const buttons = p.items.filter((x) => x !== link && (x.ui === 'button' || x.data.mcpact != null || x.data.hostact != null || x.data.skact != null || x.data.action != null));
  return (
    <div className="flex items-center gap-3 py-2.5">
      {p.mark ? <IconTile size="sm"><Svg markup={p.mark} /></IconTile> : null}
      <div className="min-w-0 flex-1">
        {p.path
          ? <div className="truncate font-mono text-2xs" title={p.path}>{p.path}</div>
          : <div className="flex min-w-0 items-center gap-2"><span className="truncate text-ui font-medium">{p.heading}</span>{p.from ? <Badge>{p.from}</Badge> : null}</div>}
        {p.path
          ? <div className="text-xs break-words text-muted-foreground">{p.line}</div>
          : <div className={`text-muted-foreground ${p.mono ? 'truncate font-mono text-2xs' : 'line-clamp-2 text-xs'}`} title={p.line}>{p.line}</div>}
        {link ? <Button variant="link" size="xs" onClick={() => act.press(link.id)}>{link.text}</Button> : null}
        {p.notes.map((n) => <div key={n} className="text-xs break-words text-muted-foreground">{n}</div>)}
      </div>
      {buttons.map((x) => <Button key={x.id} variant="secondary" size="sm" disabled={x.disabled} onClick={press(act, x)}>{x.text}</Button>)}
    </div>
  );
}

function Connector({ p, act }) {
  const open = p.items.find((x) => x.data.cnact === 'open');
  const buttons = p.items.filter((x) => x.data.cnact != null && x.data.cnact !== 'open' && x.text);
  return (
    <Card hover={!!open} className="relative flex h-full flex-col">
      <CardHeader>
        <div className="flex items-center gap-2">
        <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center [&_svg]:size-5 [&_img]:size-5"><Svg markup={p.logo} /></span>
        <CardTitle className="min-w-0 flex-1 truncate">
          {open ? <button type="button" className="after:absolute after:inset-0 after:rounded-[inherit] focus-visible:underline" data-testid="connector-open" onClick={() => act.press(open.id)}>{p.heading}</button> : p.heading}
        </CardTitle>
        {open && <ChevronRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />}
        </div>
      </CardHeader>
      <CardContent className="flex-1 text-xs text-muted-foreground"><slot name="desc" /></CardContent>
      {(p.state || buttons.length > 0) && (
        <CardFooter className="flex-wrap">
          {p.state && (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              {p.busy ? <Spinner aria-hidden size="sm" /> : <StatusIndicator status={TONE[p.at] || 'neutral'} />}
              {p.state}
            </span>
          )}
          {buttons.map((x, i) => <Button key={x.id} variant={i ? 'ghost' : 'secondary'} size="sm" className="relative" disabled={x.disabled} onClick={press(act, x)}>{x.text}</Button>)}
        </CardFooter>
      )}
    </Card>
  );
}

/** Where skills are looked for: a section read now and then. */
function Roots({ p, act }) {
  const [open, setOpen] = useState(p.open);
  const show = p.items.find((x) => x.data.skact === 'reveal');
  return (
    <div data-testid="skill-roots">
      <DisclosureCard title={p.title} open={open} onOpenChange={setOpen}>
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {p.roots.map((r) => <li key={r.path} className="flex items-baseline gap-3"><span className="min-w-0 flex-1 truncate font-mono text-xs" title={r.path}>{r.path}</span><span className="shrink-0 text-xs text-muted-foreground">{r.scope}</span></li>)}
        </ul>
        <p className="m-0 mt-2 text-xs text-muted-foreground">{p.desc}</p>
        {show ? <Button variant="secondary" size="sm" className="mt-2" disabled={show.disabled} onClick={() => act.press(show.id)}>{show.text}</Button> : null}
      </DisclosureCard>
    </div>
  );
}

const ProviderRow = ({ p, act }) => (
  <ListItem data-lines="2" className={p.active ? 'active' : undefined} aria-current={p.active ? 'true' : undefined} data-pid={p.data.pid} title={p.title} onClick={() => act.press()}>
    <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center [&_svg]:size-[18px]"><Svg markup={p.logo} /></span>
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate text-ui font-medium">{p.heading}</span>
      <span className={`truncate text-2xs ${p.tone === 'warn' ? 'text-warning' : p.tone === 'bad' || p.tone === 'err' ? 'text-error' : 'text-muted-foreground'}`}>{p.line}</span>
    </span>
    {p.busy ? <Spinner aria-hidden size="sm" /> : p.tone && <StatusIndicator status={TONE[p.tone] || 'neutral'} />}
  </ListItem>
);

const Pick = ({ p, act }) => (
  <EmptyState
    className="m-auto"
    icon={<Users />}
    title={p.heading}
    description={p.sub}
    action={p.items.filter((x) => x.ui === 'button' || x.data.gp != null).map((x) => <Button key={x.id} variant="secondary" data-testid="group-pick-new" onClick={() => act.press(x.id)}>{x.text}</Button>)}
  />
);

const Step2 = ({ p, act }) => (
  <Card className="mx-auto my-3 flex w-full max-w-[820px] items-center gap-4 p-4" data-testid="group-step2">
    <div className="min-w-0 flex-1">
      <GroupSteps p={p} className="-mx-1.5 mb-1.5 max-w-80" />
      <p className="m-0 text-xs text-muted-foreground">{p.sub}</p>
    </div>
    {p.items.filter((x) => x.data.gp != null).map((x) => <Button key={x.id} size="sm" data-testid="group-step2-done" onClick={() => act.press(x.id)}>{x.text}</Button>)}
  </Card>
);

export default {
  'skill-roots': region((p, act) => <Roots p={p} act={act} />),
  'mcp-card': region((p, act) => <HostCard p={p} act={act} />, ['head', '']),
  'host-card': region((p, act) => <HostCard p={p} act={act} />, ['head', '']),
  'host-row': region((p, act) => <Offer p={p} act={act} />, ['']),
  'connector-card': (() => {
    const base = region((p, act) => <Connector p={p} act={act} />, ['desc'], 'width:100%;min-width:0');
    return { ...base, draw(el, props, act) { base.draw(el, props, act); fill(el); } };
  })(),
  'provider-row': (() => {
    const base = part((p, act) => <ProviderRow p={p} act={act} />, { inline: true });
    return { ...base, draw(el, props, act) { el.style.cssText = 'display:block;width:100%'; base.draw(el, props, act); } };
  })(),
  'group-pick': region((p, act) => <Pick p={p} act={act} />, [], 'margin:auto;min-width:0'),
  'group-step2': region((p, act) => <Step2 p={p} act={act} />),
};
