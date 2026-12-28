// What the agent is doing: its plan, the status line, the background work and
// the files it changed.

import { AgentJobCard, AgentPlan, AgentRunStatus, ArtifactCard, ContextBreakdown, ToolCallGroup } from '@yuhuanowo/yunui/ai';
import { Badge, Button, Card, Row, Stack, StateMessage, Tabs, TabsList, TabsTrigger } from '@yuhuanowo/yunui';
import { part, Svg } from './lib.jsx';

// A step in Prism's words → AgentPlan's; why one paused or stopped is its note.
const STEP = { done: 'done', running: 'active', pending: 'pending', paused: 'pending', stopped: 'pending' };

// A step is never cut.
const steps = (items) => items.map((it, i) => ({
  id: String(i),
  label: it.label,
  status: STEP[it.status],
  note: it.note || undefined,
  wrap: true,
}));

const RUN = { live: 'running', active: 'running', paused: 'stopped', stopped: 'stopped', done: 'done' };

const planLabels = (l, title) => ({
  title,
  count: () => l.count,
  pending: l.pending,
  active: l.running,
  done: l.done,
  status: { running: l.running, done: l.done },
  stoppedAfter: () => l.stoppedAfter,
  finished: (time) => (time ? l.finishedIn.replace('{d}', time) : l.done),
  steps: () => l.steps,
});

// Folded, the head names the step being worked on.
const plan = (p, act) => (
  <div className="max-h-64 overflow-y-auto">
  <AgentPlan
    items={steps(p.items)}
    status={RUN[p.state]}
    elapsedMs={p.elapsedMs ?? undefined}
    open={p.open}
    onOpenChange={act.toggle}
    labels={planLabels(p.labels, p.open ? p.labels.title : p.current || p.labels.title)}
  />
  </div>
);

const PlanCard = ({ c, act }) => (
  <Card className="py-1 pr-1" data-state={c.state}>
    <AgentPlan
      items={steps(c.items)}
      status={RUN[c.state]}
      elapsedMs={c.elapsedMs ?? undefined}
      // In a list of plans, a finished one keeps its title.
      collapseWhenDone={false}
      open={c.open}
      // The pinned (current) plan doesn't fold.
      onOpenChange={c.pinned ? undefined : (open) => act.toggle(c.id, open)}
      labels={planLabels(c.labels, c.title)}
    />
    <Row gap={2} align="center" wrap className="px-3 pb-1 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1">{c.summary}</span>
      {c.open && c.jump ? <Button size="xs" variant="ghost" data-plan-jump={c.jump.block}>{c.jump.label}</Button> : null}
    </Row>
  </Card>
);

const Label = ({ children }) => <div className="px-1 text-xs font-medium text-muted-foreground">{children}</div>;

const planHistory = (p, act) => (
  <Stack gap={3}>
    <Tabs value={p.filter} onValueChange={act.filter}>
      <TabsList className="flex w-full">
        {p.filters.map((f) => (
          <TabsTrigger key={f.id} value={f.id} disabled={f.disabled} data-plan-filter={f.id} className="flex-1 gap-1">
            {f.label}{f.count ? <span className="tabular-nums text-muted-foreground">{f.count}</span> : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
    {p.groups.map((g) => (
      <Stack key={g.label} gap={2}>
        <Label>{g.label}</Label>
        {g.cards.map((c) => <PlanCard key={c.id} c={c} act={act} />)}
      </Stack>
    ))}
    {p.none ? <Label>{p.none}</Label> : null}
  </Stack>
);

// What ToolCallGroup reads from its calls is only their status. Its rows are
// Prism's (each one the theme's `tool` or `reasoning` part), shown in its list.
const Rows = () => <slot name="body" />;
const Failed = () => null;

const stepGroup = (p, act) => (
  <ToolCallGroup
    open={p.open}
    onOpenChange={act.toggle}
    autoCollapse={false}
    labels={{ used: () => p.label, using: () => p.label, waiting: p.label, failed: () => p.failed }}
    duration={p.added || p.removed ? (
      <span className="flex gap-1 font-mono">
        {p.added ? <span className="text-(--success)">+{p.added}</span> : null}
        {p.removed ? <span className="text-(--error)">−{p.removed}</span> : null}
      </span>
    ) : undefined}
  >
    <Rows key="rows" status={p.awaiting ? 'approval' : p.live ? 'running' : 'success'} />
    {p.failed ? <Failed key="failed" status="error" /> : null}
  </ToolCallGroup>
);

const runStatus = (p) => <AgentRunStatus label={p.label} phase={p.phase} elapsed={p.elapsed} />;

// One background process or subagent. The title opens it.
const Job = ({ j, act }) => (
  <AgentJobCard
    status={j.stopping ? 'stopping' : j.status}
    icon={j.icon ? <Svg markup={j.icon} /> : undefined}
    title={(
      <Button variant="link" className="block max-w-full truncate text-left font-mono text-xs" title={j.tip} data-bgact={j.kind === 'agent' ? 'agent' : 'open'} data-id={j.id} onClick={() => act.open(j)}>
        {j.name}
      </Button>
    )}
    statusText={j.stopping ? j.stoppingText : j.text}
    onCancel={j.stoppable || j.stopping ? () => act.stop(j.id) : undefined}
    labels={{ cancel: j.stopLabel }}
    result={j.host || j.kindLabel || j.url || j.tail ? (
      <Row gap={2} align="center" wrap className="px-3 pb-1">
        {j.host ? <Badge variant="outline" title={j.hostTip}>{j.host}</Badge> : null}
        {j.kindLabel ? <Badge variant="secondary">{j.kindLabel}</Badge> : null}
        {j.url ? <Button variant="link" className="min-w-0 truncate text-xs" onClick={() => act.url(j.id)}>{j.urlLabel}</Button> : null}
        {j.tail ? <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">{j.tail}</span> : null}
      </Row>
    ) : undefined}
  />
);

const backgroundJobs = (p, act) => (
  <Stack gap={4} data-testid="background-panel">
    {p.sections.map((s) => (
      <Stack key={s.label} gap={2}>
        <Row justify="between" className="px-1 text-xs font-medium text-muted-foreground"><span>{s.label}</span><span>{s.count}</span></Row>
        {s.rows.map((j) => <Job key={j.id} j={j} act={act} />)}
      </Stack>
    ))}
  </Stack>
);

// A turn's files: YunUI's card of changes, the first few shown. A remote file can be put back from its row.
const changes = (p, act) => (
  <ArtifactCard
    kind="diff"
    active={p.active}
    title={p.headline}
    meta={p.total?.label}
    maxFiles={p.files.length}
    changeLabels={{ moreFiles: () => p.more, fewerFiles: p.less }}
    changes={[...p.files, ...p.others].map((f, i) => ({
      name: `${f.dir}${f.base}`,
      status: f.kind === 'created' ? 'added' : f.kind,
      added: f.added,
      removed: f.removed,
      tag: [f.host, f.tag, f.restore === 'done' ? p.restoredLabel : ''].filter(Boolean).join(' · ') || undefined,
      hint: f.title || undefined,
      onOpen: f.disabled ? undefined : () => act.open(i),
      actions: f.restore === 'can'
        ? <Button size="xs" variant="ghost" className="gap-1" data-testid="restore-remote" onClick={() => act.restore(i)}><Svg markup={p.restoreIcon} />{p.restoreLabel}</Button>
        : undefined,
    }))}
  />
);

// A finished run's checks: the same list as a plan's, each passed or not.
const CHECK = { ok: 'done', bad: 'failed', wait: 'active', idle: 'pending' };

const verification = (p) => (
  <Card className="py-1 pr-1" data-testid="kw-fin">
    <AgentPlan
      items={[
        ...p.checks.map((c, i) => ({ id: `c${i}`, label: c.name, status: CHECK[c.tone], note: c.detail ? <span className="font-mono">{c.detail}</span> : undefined, wrap: true })),
        ...p.issues.map((x, i) => ({ id: `i${i}`, label: x, status: 'failed', wrap: true })),
      ]}
      collapseWhenDone={false}
      labels={{ title: p.title, count: (done, total) => `${done}/${total}`, pending: p.labels.pending, done: p.labels.done, failed: p.labels.failed }}
    />
    <Stack gap={0} className="px-3 pb-1 text-xs text-muted-foreground">
      {p.review ? <span className={p.reviewed ? '' : 'text-(--warning)'} data-testid="kw-fin-review">{p.review}</span> : null}
      {p.rounds ? <span data-testid="kw-fin-rounds">{p.rounds}</span> : null}
    </Stack>
  </Card>
);

// The inspector's tabs: the chosen one says its name, the others their mark.
const inspectorTabs = (p, act) => (
  <Tabs value={p.value} onValueChange={act.tab}>
    <TabsList className="flex">
      {p.items.map((x) => (
        <TabsTrigger key={x.id} value={x.id} title={x.label} aria-label={x.label} data-testid={`insp-tab-${x.id}`} className="gap-1">
          <Svg markup={x.icon} />
          {x.id === p.value ? <span>{x.label}</span> : null}
          {x.count ? <span className="tabular-nums text-muted-foreground">{x.count}</span> : null}
        </TabsTrigger>
      ))}
    </TabsList>
  </Tabs>
);

const usagePanel = (p) => (
  <Stack gap={4}>
    <ContextBreakdown
      used={p.used}
      limit={p.limit}
      segments={p.segments}
      labels={{ context: p.labels.context, of: (used, limit) => p.labels.of.replace('{u}', used).replace('{l}', limit), left: (n) => p.labels.left.replace('{n}', n), contextUsed: (x) => `${p.labels.used} ${x}`, freeSpace: p.labels.free }}
    />
    {p.groups.map((g) => (
      <Stack key={g.label} gap={1}>
        <Row justify="between" className="text-xs font-medium text-muted-foreground"><span>{g.label}</span><span className="tabular-nums">{g.value}</span></Row>
        {g.rows.map((r) => <Row key={r.label} justify="between" className="text-ui"><span className="text-muted-foreground">{r.label}</span><span className="tabular-nums">{r.value}</span></Row>)}
      </Stack>
    ))}
    <Button variant="outline" size="sm" className="w-full" disabled={p.compact.disabled} data-action="compact">{p.compact.label}</Button>
  </Stack>
);

const emptyState = (p) => <StateMessage size="panel" icon={<Svg markup={p.icon} />} title={p.title} description={p.hint} />;

export default {
  emptyState: part(emptyState),
  verification: part(verification),
  inspectorTabs: part(inspectorTabs),
  usagePanel: part(usagePanel),
  plan: part(plan),
  steps: part(stepGroup),
  planHistory: part(planHistory),
  runStatus: part(runStatus),
  backgroundJobs: part(backgroundJobs),
  changes: part(changes),
};
