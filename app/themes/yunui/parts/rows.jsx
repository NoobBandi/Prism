// The quieter rows: web sources, checkpoints, a request that waits for an
// answer, and Keep working's. Buttons spread `data`: Prism's own handlers
// read it (js/parts.js closestOf).

import { ChatMarker, ChatSources } from '@yuhuanowo/yunui/chat';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { AgentTimeline } from '@yuhuanowo/yunui/ai';
import { Badge, Button, Card, IconButton, Input, Kbd, ListItem, Row, Stack, StatusIndicator } from '@yuhuanowo/yunui';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { Alert, part, Svg, BASE } from './lib.jsx';
import { About } from './decide.jsx';

// A source opens in Prism's browser, not in a new window of the webview.
const linkFor = (open) => ({ href, target, rel, onClick, children, ...rest }) => (
  <a href={href} {...rest} onClick={(e) => { e.preventDefault(); open(href); }}>{children}</a>
);

const webSources = (p, act) => (p.single ? (
  <Button size="sm" variant="outline" className="gap-1.5" onClick={() => act.open(p.sources[0].href)}><Svg markup={p.icon} />{p.label}</Button>
) : (
  <YunUIProvider adapters={{ ...BASE, Link: linkFor(act.open) }}>
    {p.sources.length ? <ChatSources sources={p.sources} defaultOpen labels={{ summary: p.label }} /> : <Badge variant="secondary">{p.label}</Badge>}
  </YunUIProvider>
));

const RestoreButton = ({ p, onClick, ...rest }) => (
  <Button size="xs" variant="ghost" className="shrink-0 gap-1" disabled={p.disabled} onClick={onClick} {...rest}>
    <Svg markup={p.restoreIcon || p.icon} />{p.restoreLabel}
  </Button>
);

// (A marker has no disabled restore: that one stays a row.)
const checkpoint = (p, act) => (p.disabled ? (
  <Row gap={2} align="center" className="text-muted-foreground">
    <Svg markup={p.icon} />
    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={p.label}>{p.label} {p.time}</span>
    <RestoreButton p={p} onClick={act.restore} />
  </Row>
) : (
  <ChatMarker kind="checkpoint" label={`${p.label} ${p.time}`} labels={{ restore: p.restoreLabel }} onRestore={() => act.restore()} />
));

const checkpoints = (p, act) => (
  <Stack gap={2}>
    {p.items.map((c, i) => (
      <Card key={c.id} className="p-2">
        <Row gap={2} align="center">
          <StatusIndicator status={i === 0 ? 'online' : 'neutral'} />
          <Stack gap={0} className="min-w-0 flex-1">
            <span className="text-sm break-words">{c.label}</span>
            <span className="text-xs text-muted-foreground">{c.when} · {c.turn} <span className="font-mono whitespace-nowrap">{c.hash}</span></span>
          </Stack>
          <RestoreButton p={p} onClick={() => act.restore(c.id)} />
        </Row>
      </Card>
    ))}
  </Stack>
);

// Allow or deny: YunUI's approval row. Its number keys press its buttons.
function Permission({ p, act }) {
  const [sent, setSent] = useState(false);
  const testid = (id) => ({ 'data-testid': p.choices.find((c) => c.id === id).testid });
  const answer = (id) => () => {
    setSent(true);
    act.choose(id);
  };
  const label = (id) => p.choices.find((c) => c.id === id).label;
  return (
    <Card className="px-1 py-1" data-testid={p.testid || 'kw-request'}>
      <AgentTimeline
        blocks={[{ kind: 'approval', id: 'ask', title: p.title, argsText: p.detail ? undefined : p.code, content: p.detail ? <About p={p} folds={false} /> : undefined, allowLabel: label('approve'), denyLabel: label('deny'), answerAttributes: { allow: testid('approve'), deny: testid('deny') }, keyHints: true, disabled: sent }]}
        labels={{ waiting: p.waiting }}
        onApprove={answer('approve')}
        onReject={answer('deny')}
      />
    </Card>
  );
}

// A question answered with the asker's default or the person's own words. The
// number keys pick, as on Prism's card.
function Request({ p, act }) {
  const [text, setText] = useState('');
  const [sent, setSent] = useState(false);
  const once = (fn) => { setSent(true); fn(); };
  const onKeyDown = (e) => {
    if (!/^[1-9]$/.test(e.key) || e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input, textarea')) return;
    const c = p.choices[+e.key - 1];
    if (!c) return;
    e.preventDefault();
    once(() => act.choose(c.id));
  };
  return (
    <Card className="p-3" data-testid={p.testid || 'kw-request'} onKeyDown={onKeyDown}>
      <Stack gap={3}>
        <Row gap={2} align="center">
          <Svg markup={p.icon} />
          <span className="min-w-0 flex-1 text-sm font-medium">{p.title}</span>
          {p.tag ? <Badge variant="secondary">{p.tag}</Badge> : null}
        </Row>
        {p.text ? <div className="text-sm break-words whitespace-pre-wrap">{p.text}</div> : null}
        <slot name="body" />
        {p.choices.length ? (
          <Stack gap={1} role="group" aria-label={p.choicesLabel}>
            {p.choices.map((c, i) => (
              <ListItem key={c.id} disabled={sent} data-testid={c.testid} onClick={() => once(() => act.choose(c.id))}>
                <Kbd aria-hidden>{i + 1}</Kbd>
                <span className="min-w-0">{c.label}{c.note ? <span className="ml-2 text-xs text-muted-foreground">{c.note}</span> : null}</span>
              </ListItem>
            ))}
          </Stack>
        ) : null}
        {p.input ? (
          <form onSubmit={(e) => { e.preventDefault(); once(() => act.answer(text.trim())); }}>
            {/* Its number stands under those of the choices. */}
            <Row gap={2} align="center" className={p.choices.length ? 'pl-[13px]' : undefined}>
              {p.choices.length ? <Kbd aria-hidden>{p.choices.length + 1}</Kbd> : null}
              <div className="min-w-0 flex-1">
                <Input value={text} autoComplete="off" spellCheck={false} placeholder={p.input.placeholder} aria-label={p.input.placeholder} onChange={(e) => setText(e.target.value)} />
              </div>
              <Button size="sm" variant="primary" type="submit" disabled={sent}>{p.input.send}</Button>
            </Row>
          </form>
        ) : null}
      </Stack>
    </Card>
  );
}

// A wake that unfolds its notes, a run of quiet checks, a rest, a mark.
const keepLine = (p) => (
  <Stack gap={1} data-testid={p.testid}>
    {p.data ? (
      <Button size="sm" variant="ghost" className="w-full justify-center gap-2" aria-expanded={p.open} {...p.data}>
        {p.icon ? <Svg markup={p.icon} /> : <StatusIndicator status={p.live ? 'online' : 'neutral'} pulse={p.live} />}
        <span className="min-w-0 truncate">{p.text}</span>
        {p.meta ? <span className="shrink-0 tabular-nums">{p.meta}</span> : null}
        <ChevronDown aria-hidden className={`size-3.5 ${p.open ? 'rotate-180' : ''}`} />
      </Button>
    ) : (
      <Row justify="center"><Badge variant="secondary" className="max-w-full gap-1.5 whitespace-normal"><Svg markup={p.icon} />{p.text}</Badge></Row>
    )}
    {p.notes ? (
      <Card className="p-2" data-testid="kw-notes">
        {p.notes.map((n, i) => <p key={i} className="text-xs break-words text-muted-foreground">{n}</p>)}
      </Card>
    ) : null}
  </Stack>
);

const keepBlocker = (p) => (
  <Alert variant="warning" title={p.title} icon={<Svg markup={p.icon} />} data-testid="kw-blocker">
    <p className="text-xs">{p.sub}</p>
    {p.facts.map((f) => (
      <Stack key={f.head} gap={0} className="mt-1.5">
        <span className="text-xs font-medium">{f.head}</span>
        {f.lines.map((l, i) => <span key={i} className={`text-xs break-words ${f.mono ? 'font-mono' : ''}`}>{l}</span>)}
      </Stack>
    ))}
  </Alert>
);

const keepAway = (p) => (
  <Alert
    variant="neutral"
    title={p.title}
    meta={p.since}
    data-testid="kw-away"
    actions={(
      <>
        {p.undo ? <Button size="sm" variant="ghost" className="gap-1" data-testid="kw-away-undo" {...p.undo.data}><Svg markup={p.undo.icon} />{p.undo.label}</Button> : null}
        <Button size="sm" variant="primary" data-testid="kw-away-ok" {...p.dismiss.data}>{p.dismiss.label}</Button>
      </>
    )}
  >
    {p.summary}
  </Alert>
);

const keepRow = (p) => (
  <Row gap={3} align="center" data-testid="kw-row" data-state={p.state} className="px-3 py-1.5">
    <span aria-hidden className="shrink-0 text-muted-foreground"><Svg markup={p.icon} /></span>
    <Stack gap={0} className="min-w-0 flex-1">
      <span className="truncate text-sm font-medium" title={p.orderFull}>{p.order}</span>
      <Row gap={2} align="center" className="min-w-0 text-xs text-muted-foreground">
        {p.state === 'working' ? <StatusIndicator status="online" pulse /> : null}
        {p.state === 'needs_you' ? <Badge variant="warning" className="shrink-0" data-kw-text>{p.stateText}</Badge> : <span className="shrink-0" data-kw-text>{p.stateText}</span>}
        {p.verify ? <Badge variant="secondary" className="shrink-0" data-testid="kw-row-verify">{p.verify}</Badge> : null}
        <span className="min-w-0 flex-1 truncate" title={p.next}>{p.next}</span>
        {p.money || p.time ? <span className="shrink-0 tabular-nums" title={p.moneyTip} data-testid="kw-row-meter">{[p.money, p.time].filter(Boolean).join(' · ')}</span> : null}
      </Row>
    </Stack>
    {p.go ? <Button size="sm" variant="outline" className="shrink-0" data-testid={p.go.testid} {...p.go.data}>{p.go.label}</Button> : null}
    {p.toggle ? <IconButton size="sm" label={p.toggle.title} data-testid={p.toggle.testid} {...p.toggle.data} icon={<Svg markup={p.toggle.icon} />} /> : null}
    {p.more ? <IconButton size="sm" label={p.more.title} aria-haspopup="menu" aria-expanded={p.more.open} data-testid="kw-row-more" {...p.more.data} icon={<Svg markup={p.more.icon} />} /> : null}
  </Row>
);

export default {
  webSources: part(webSources),
  checkpoint: part(checkpoint),
  checkpoints: part(checkpoints),
  // (Only a permission has an `approve` choice.)
  request: part((p, act) => (p.choices.some((c) => c.id === 'approve') ? <Permission p={p} act={act} /> : <Request p={p} act={act} />)),
  keepLine: part(keepLine),
  keepBlocker: part(keepBlocker),
  keepAway: part(keepAway),
  keepRow: part(keepRow),
};
