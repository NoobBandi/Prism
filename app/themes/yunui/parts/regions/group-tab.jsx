// The inspector's Group tab: the group's name and its members.

import { Badge, IconButton, Progress } from '@yuhuanowo/yunui';
import { X } from 'lucide-react';
import { Alert, Face, part, region } from '../lib.jsx';

/** A limit and how much of it is used. */
const Meter = ({ label, amount, at, warn }) => (
  <div className="flex flex-col gap-1" data-testid="group-meter" data-warn={warn}>
    <div className="flex items-baseline justify-between gap-2 text-xs"><span className="text-muted-foreground">{label}</span><span className={`tabular-nums ${warn ? 'text-warning' : ''}`}>{amount}</span></div>
    <Progress value={at} aria-label={`${label} ${amount}`} />
  </div>
);
const Heading = ({ text, aside }) => <h4 className="m-0 flex items-baseline gap-2 text-xs font-medium text-muted-foreground"><span className="flex-1">{text}</span>{aside ? <span className="tabular-nums">{aside}</span> : null}</h4>;

export default {
  'group-budget': region((p) => (
    <div className="flex flex-col gap-2" data-testid="group-budget">
      <Heading text={p.heading} aside={p.run} />
      {p.meters.map((m) => <Meter key={m.label} {...m} />)}
    </div>
  )),
  'group-plan': region((p) => (
    <div className="flex flex-col gap-2" data-testid="group-plan">
      <Heading text={p.heading} aside={p.revision} />
      {p.empty ? <p className="m-0 text-xs text-muted-foreground">{p.empty}</p> : <slot name="body" />}
    </div>
  ), ['body']),
  'group-tab-head': region((p) => (
    <div className="flex flex-col gap-1.5" data-testid="group-tab-head">
      <h3 className="m-0 truncate text-ui font-semibold">{p.heading}</h3>
      {p.desc ? <p className="m-0 text-xs text-muted-foreground">{p.desc}</p> : null}
      {p.paused ? <div title={p.why}><Alert variant="warning">{p.paused}</Alert></div> : null}
    </div>
  )),
  'group-meter': region((p) => <Meter label={p.heading} amount={p.amount} at={p.at} warn={p.warn} />),
  'inspector-close': part((p, act) => <IconButton size="sm" label={p.label} title={p.label} data-action="close-inspector" icon={<X />} onClick={() => act.press()} />, { inline: true }),
  'group-tab-members': region((p) => (
    <div className="flex flex-col gap-1" data-testid="group-tab-members">
      <h4 className="m-0 flex items-baseline gap-2 text-xs font-medium text-muted-foreground"><span className="flex-1">{p.heading}</span><span>{p.members.length}</span></h4>
      {p.members.map((m) => (
        <div key={m.name} className="flex items-center gap-2.5 py-1.5" data-testid="group-member" data-state={m.at} title={m.tip}>
          <Face id={m.id || m.name} color={m.color} size={28} state={m.at === 'working' ? 'working' : 'idle'} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1.5"><span className="truncate text-ui font-medium">{m.name}</span>{m.lead ? <Badge>{m.lead}</Badge> : null}</span>
            <span className="truncate text-2xs text-muted-foreground">{m.line}</span>
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground">{m.state}</span>
        </div>
      ))}
    </div>
  )),
};
