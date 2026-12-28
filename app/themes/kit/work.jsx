// What the agent is doing and what it asks: plans, background work, changes,
// approvals, questions, Keep working, and the inspector's panels.

import { useState } from 'react';
import { boxOf, Col, composing, cut, Grow, Icon, lane, Row, row, toneOf, useTyped, useTypedAll } from './shapes.jsx';

export function work(ui, { part, region }, add) {
  const T = ui.Text;
  /** How far in an `Item` begins: what stands in line with its icon begins there too. */
  const INSET = ui.inset || '8px';
  const I = ui.icons;
  const Head = ({ text, aside }) => <Row style={{ justifyContent: 'space-between' }}><T size="xs" weight="medium" tone="muted">{text}</T>{aside != null && aside !== '' ? <T size="xs" tone="muted">{aside}</T> : null}</Row>;
  const Pair = ({ label, value }) => <Row style={{ justifyContent: 'space-between' }}><T tone="muted">{label}</T><span style={{ fontVariantNumeric: 'tabular-nums' }}><T>{value}</T></span></Row>;

  // ── Plans ──
  /** A dot where an icon stands: in the middle of an icon's room. */
  const Spot = ({ tone }) => <span style={{ display: 'grid', placeItems: 'center', width: 16, height: 16 }}><ui.Dot tone={tone} /></span>;
  const STEP = { done: 'done', running: 'active', failed: 'failed', pending: 'pending', paused: 'pending', stopped: 'pending' };
  const Steps = ({ items }) => (
    <ol style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 6 }}>
      {items.map((it, i) => (
        <li key={i} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
          {/* (Beside its first line: as tall as that, by an empty one of the same.) */}
          <span style={{ display: 'inline-flex', alignItems: 'center', flex: 'none' }}><span><T>{'\u200b'}</T></span><ui.Mark state={STEP[it.status] || 'pending'} /></span>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><T tone={it.status === 'pending' ? 'muted' : undefined}>{it.label}</T>{it.note ? <> <T size="xs" tone="muted">{it.note}</T></> : null}</span>
        </li>
      ))}
    </ol>
  );
  const status = (s) => (s === 'live' || s === 'active' ? 'running' : s === 'paused' || s === 'stopped' ? 'cancelled' : 'done');
  add('plan', ['Fold', 'Mark', 'Text'], part((p, act) => (
    <div style={{ maxHeight: 256, overflowY: 'auto' }}>
      <ui.Fold group open={p.open} status={status(p.state)} icon={<I.steps />} label={p.open ? p.labels.title : p.current || p.labels.title} end={p.labels.count} onToggle={() => act.toggle(!p.open)}>{p.open ? <Steps items={p.items} /> : null}</ui.Fold>
    </div>
  )));
  const PlanCard = ({ c, act }) => (
    <ui.Card attrs={{ 'data-state': c.state }}>
      <div style={{ margin: -8 }}><ui.Item icon={c.state === 'live' || c.state === 'active' ? <ui.Spinner /> : <I.steps />} title={c.title} desc={[c.stateLabel, c.summary].filter(Boolean).join(' · ')} end={<>{c.labels.count}{c.pinned ? null : c.open ? <I.up /> : <I.down />}</>} attrs={{ 'aria-expanded': c.open }} onPress={c.pinned ? undefined : () => act.toggle(c.id, !c.open)} /></div>
      {c.open ? <Steps items={c.items} /> : null}
      {c.open && c.jump ? <Row style={{ justifyContent: 'flex-end' }}><ui.Button size="sm" kind="quiet" attrs={{ 'data-plan-jump': c.jump.block }}>{c.jump.label}</ui.Button></Row> : null}
    </ui.Card>
  );
  add('planHistory', ['Tabs', 'Card', 'Item', 'Mark'], part((p, act) => (
    <Col gap={12}>
      <ui.Tabs small value={p.filter} items={p.filters.map((f) => ({ value: f.id, label: f.label, count: f.count ? String(f.count) : undefined, disabled: f.disabled, attrs: { 'data-plan-filter': f.id } }))} onChange={act.filter} />
      {p.groups.map((g) => <Col key={g.label}><Head text={g.label} />{g.cards.map((c) => <PlanCard key={c.id} c={c} act={act} />)}</Col>)}
      {p.none ? <T size="xs" tone="muted">{p.none}</T> : null}
    </Col>
  )));
  add('steps', ['Fold', 'Delta'], part((p, act) => (
    <ui.Fold group open={p.open} status={p.awaiting ? 'waiting' : p.live ? 'running' : p.failed ? 'error' : 'done'} icon={<I.steps />} label={p.label} desc={p.failed || undefined} end={p.added || p.removed ? <ui.Delta added={p.added} removed={p.removed} /> : null} onToggle={() => act.toggle(!p.open)}><slot name="body" /></ui.Fold>
  )));
  add('runStatus', ['Spinner', 'Text'], part((p) => <span role="status" style={row(8)}><ui.Spinner /><T tone="muted">{p.label}{p.elapsed ? ` ${p.elapsed}` : ''}</T></span>));

  // ── Work in the background, changes, checks ──
  const Job = ({ j, act }) => (
    <ui.Card>
      <Row>
        {j.status === 'running' || j.stopping ? <ui.Spinner /> : <ui.Dot tone={toneOf(j.status)} />}
        <span style={{ ...cut, flex: 1 }} title={j.tip}><ui.Button kind="link" attrs={{ 'data-bgact': j.kind === 'agent' ? 'agent' : 'open', 'data-id': j.id }} onPress={() => act.open(j)}>{j.name}</ui.Button></span>
        <T size="xs" tone="muted">{j.stopping ? j.stoppingText : j.text}</T>
        {j.stoppable || j.stopping ? <ui.IconButton size="sm" label={j.stopLabel} title={j.stopLabel} disabled={j.stopping} icon={<ui.Stop />} onPress={() => act.stop(j.id)} /> : null}
      </Row>
      {j.host || j.kindLabel || j.url || j.tail ? (
        <Row wrap>
          {j.host ? <ui.Badge title={j.hostTip}>{j.host}</ui.Badge> : null}{j.kindLabel ? <ui.Badge>{j.kindLabel}</ui.Badge> : null}
          {j.url && !j.host && !j.kindLabel ? <span style={{ width: 14 }} /> : null}{j.url ? <ui.Button kind="link" onPress={() => act.url(j.id)}>{j.urlLabel}</ui.Button> : null}
          {j.tail ? <span style={{ ...cut, flex: 1 }}><T size="xs" mono tone="muted">{j.tail}</T></span> : null}
        </Row>
      ) : null}
    </ui.Card>
  );
  add('backgroundJobs', ['Card', 'Dot', 'Spinner', 'Badge', 'Button', 'IconButton'], part((p, act) => (
    <Col gap={16} data-testid="background-panel">{p.sections.map((s) => <Col key={s.label}><Head text={s.label} aside={s.count} />{s.rows.map((j) => <Job key={j.id} j={j} act={act} />)}</Col>)}</Col>
  )));
  const FEW = 4;
  function Changes({ p, act }) {
    const [all, setAll] = useState(false);
    const files = [...p.files, ...p.others];
    const extra = files.length - FEW > 1;
    return (
      <ui.Card>
        {/* The heading is a row like the files', so their icons and names stand under its own. */}
        <div style={{ margin: '-10px -8px -6px' }}>
        <ui.Item icon={<I.diff />} title={<T weight="semibold">{p.headline}</T>} end={p.total ? <><T size="xs" tone="muted">{p.total.label}</T><ui.Delta added={p.total.added} removed={p.total.removed} /></> : null} />
        <ui.Rows>
          {(all || !extra ? files : files.slice(0, FEW)).map((f, i) => (
            <ui.Item
              key={i} active={!!f.active} icon={<I.file />} title={<><span style={{ opacity: 0.6 }}>{f.dir}</span>{f.base}</>} hint={f.title || undefined} end={<><ui.Delta added={f.added} removed={f.removed} />{f.host ? <ui.Badge>{f.host}</ui.Badge> : null}{f.tag ? <ui.Badge>{f.tag}</ui.Badge> : null}{f.restore === 'done' ? <T size="xs" tone="muted">{p.restoredLabel}</T> : null}</>}
              after={f.restore === 'can' ? <ui.Button size="sm" kind="quiet" icon={<Icon markup={p.restoreIcon} />} attrs={{ 'data-testid': 'restore-remote' }} onPress={() => act.restore(i)}>{p.restoreLabel}</ui.Button> : null}
              onPress={f.disabled ? undefined : () => act.open(i)}
            />
          ))}
        </ui.Rows>
        {extra ? <div><ui.Button size="sm" kind="quiet" onPress={() => setAll(!all)}>{all ? p.less : p.more}</ui.Button></div> : null}
        </div>
      </ui.Card>
    );
  }
  add('changes', ['Card', 'Item', 'Rows', 'Delta', 'Badge', 'Button'], part((p, act) => <Changes p={p} act={act} />));
  add('verification', ['Card', 'Mark'], part((p) => (
    <div data-testid="kw-fin"><ui.Card title={p.title}>
      <Steps items={[...p.checks.map((c) => ({ label: c.name, status: { ok: 'done', bad: 'failed', wait: 'running' }[c.tone] || 'pending', note: c.detail })), ...p.issues.map((x) => ({ label: x, status: 'failed' }))]} />
      {p.review ? <span data-testid="kw-fin-review"><T size="xs" tone={p.reviewed ? 'muted' : 'warning'}>{p.review}</T></span> : null}
      {p.rounds ? <span data-testid="kw-fin-rounds"><T size="xs" tone="muted">{p.rounds}</T></span> : null}
    </ui.Card></div>
  )));

  // ── How much of the context is used ──
  const Usage = ({ used, limit, segments, labels }) => (
    <Col gap={8}>
      <ui.Meter label={labels.context} value={limit ? (100 * used) / limit : 0} text={labels.of.replace('{u}', used.toLocaleString()).replace('{l}', (limit || 0).toLocaleString())} tone={limit && used / limit > 0.8 ? 'warning' : undefined} />
      <Col gap={4}>{segments.map((s) => <Pair key={s.id || s.label} label={s.label} value={(s.tokens ?? s.value ?? 0).toLocaleString()} />)}</Col>
    </Col>
  );
  add('usagePanel', ['Meter', 'Button', 'Text'], part((p) => (
    <Col gap={16}>
      <Usage used={p.used} limit={p.limit} segments={p.segments} labels={p.labels} />
      {p.groups.map((g) => <Col key={g.label} gap={4}><Head text={g.label} aside={g.value} />{g.rows.map((r) => <Pair key={r.label} {...r} />)}</Col>)}
      <ui.Button size="sm" wide disabled={p.compact.disabled} attrs={{ 'data-action': 'compact' }}>{p.compact.label}</ui.Button>
    </Col>
  )));
  add('contextUsage', ['Meter', 'Badge', 'Button', 'Text'], part((p, act) => (
    <Col gap={10} style={{ padding: 14 }}>
      <Row><T weight="medium">{p.provider}</T><ui.Badge>{p.effort}</ui.Badge></Row>
      <T size="xs" tone="muted">{p.model} · {p.speedText} · {p.costText}</T>
      <ui.Meter label={p.contextText} value={p.pct} text={p.usedText} tone={p.warn ? 'warning' : undefined} />
      {p.parts.map((x) => <Pair key={x.label} label={x.label} value={x.text} />)}
      <Head text={p.totalText} aside={p.costOnly} />
      {p.totals.map((x) => <Pair key={x.label} {...x} />)}
      <Row><span style={{ flex: 1 }}><T size="xs" tone="muted">{p.note}</T></span><ui.Button size="sm" disabled={!p.canCompact} onPress={() => act.compact()}>{p.compactText}</ui.Button></Row>
    </Col>
  )));
  add('effort', ['Segmented'], part((p, act) => <ui.Segmented label={p.label} value={String(p.value)} options={p.steps.map((s) => ({ value: String(s.value), label: s.label }))} onChange={(v) => act.change(p.steps.find((s) => String(s.value) === v).value)} />));

  // ── Checkpoints ──
  add('checkpoint', ['Button', 'Text'], part((p, act) => (
    <Row style={lane}><Icon markup={p.icon} /><span style={{ ...cut, flex: 1 }} title={p.label}><T size="xs" tone="muted">{p.label} {p.time}</T></span><ui.Button size="sm" kind="quiet" icon={<Icon markup={p.restoreIcon} />} disabled={p.disabled} onPress={() => act.restore()}>{p.restoreLabel}</ui.Button></Row>
  )));
  add('checkpoints', ['Rows', 'Item', 'Button', 'Dot'], part((p, act) => (
    <ui.Rows>{p.items.map((c, i) => <ui.Item key={c.id} icon={<Spot tone={i ? 'neutral' : 'success'} />} title={c.label} hint={`${c.label}\n${c.hash}`} desc={`${c.when} · ${c.turn}`} after={<ui.Button size="sm" kind="quiet" disabled={p.disabled} onPress={() => act.restore(c.id)}>{p.restoreLabel}</ui.Button>} />)}</ui.Rows>
  )));

  // ── What is asked ──
  // The answers are the theme's buttons. What is being approved stays Prism's own piece (`body`): all of it, as it is.
  add('approval', ['Card', 'Button', 'Badge', 'Kbd'], part((p) => (
    <ui.Card tone={p.prod ? 'danger' : undefined} icon={<Icon markup={p.glyph} />} title={p.title} desc={p.from || undefined} action={p.queue ? <ui.Badge>{p.queue}</ui.Badge> : null}>
      {p.prod ? <ui.Notice tone="error" title={p.prodTitle}>{p.prodNote}</ui.Notice> : null}
      <slot name="body" />
      <div role="group" aria-label={p.choicesLabel} style={{ ...row(8), flexWrap: 'wrap' }}>
        {p.choices.map((o, i) => (
          <ui.Button key={o.decision} size="sm" kind={i === p.selected ? (p.prod ? 'danger' : 'main') : ''} attrs={{ 'data-decision': o.decision, 'data-testid': 'approval-option', 'data-tell': o.tell ? '' : undefined, 'data-stop': o.stop ? '' : undefined, 'data-selected': String(i === p.selected) }}>
            {o.label}{o.note ? ` (${o.note})` : ''} <ui.Kbd>{o.tell ? 'esc' : i === p.selected ? '↵' : i + 1}</ui.Kbd>
          </ui.Button>
        ))}
      </div>
    </ui.Card>
  )));

  function Ask({ p, act }) {
    const it = p.items[p.tab];
    const l = p.labels;
    const last = p.items.length - 1;
    const [shown, type] = useTypedAll({ note: p.note, ...Object.fromEntries(p.items.map((x) => [x.i, x.text])) });
    const write = (k, v, tell) => { type(k, v); tell(v); };
    return (
      <div data-testid="ask-card"><ui.Card
        title={it.question} desc={it.multi ? l.many : undefined} action={<ui.Badge>{it.header}</ui.Badge>}
        foot={(
          <>
            <ui.Button size="sm" kind="quiet" disabled={p.sent} attrs={{ 'data-testid': 'ask-defaults' }} onPress={() => act.defaults()}>{l.defaults}</ui.Button><Grow />
            {p.items.length > 1 ? <T size="xs" tone="muted">{p.tab + 1} / {p.items.length}</T> : null}
            {p.tab > 0 ? <ui.Button size="sm" onPress={() => act.tab(p.tab - 1)}>{l.back}</ui.Button> : null}
            {p.tab < last ? <ui.Button size="sm" kind="main" onPress={() => act.tab(p.tab + 1)}>{l.next}</ui.Button> : <ui.Button size="sm" kind="main" busy={p.sent} onPress={() => act.send()}>{l.send}</ui.Button>}
          </>
        )}
      >
        <Col gap={6} role="group" aria-label={it.question}>
          {it.options.map((o) => {
            const on = it.on.includes(o.value);
            return <ui.Choice key={o.value} multi={it.multi} selected={on} disabled={p.sent} title={<>{o.label}{o.rec ? <> <ui.Badge tone="info">{l.rec}</ui.Badge></> : null}</>} desc={o.description || undefined} onPress={() => (it.multi ? act.check(it.i, o.value, !on) : act.pick(it.i, o.value, true))} />;
          })}
          <ui.Input value={shown(it.i)} label={l.other} placeholder={it.missing ? l.needOther : l.otherPh} onChange={(v) => { if (!it.otherOn && v) { if (it.multi) act.check(it.i, it.otherValue, true); else act.pick(it.i, it.otherValue, true); } write(it.i, v, (x) => act.text(it.i, x)); }} />
          {p.tab === last ? <ui.Input value={shown('note')} label={l.noteLabel} placeholder={l.note} onChange={(v) => write('note', v, act.note)} /> : null}
        </Col>
      </ui.Card></div>
    );
  }
  add('askCard', ['Card', 'Choice', 'Input', 'Button', 'Badge'], part((p, act) => <Ask p={p} act={act} />));
  add('askAnswered', ['Card', 'Badge'], part((p) => (
    <div data-testid="group-answered"><ui.Card title={p.title} action={p.when ? <T size="xs" tone="muted">{p.when}</T> : null}>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr auto', gap: '6px 12px', alignItems: 'center' }}>
        {p.rows.map((r, i) => [<span key={`h${i}`}><T size="xs" tone="muted">{r.head}</T></span>, <span key={`v${i}`} style={{ minWidth: 0, overflowWrap: 'anywhere' }}><T>{r.val}</T></span>, <span key={`m${i}`} style={row(4)}>{r.marks.map((m) => <ui.Badge key={m}>{m}</ui.Badge>)}</span>])}
      </div>
    </ui.Card></div>
  )));
  function Request({ p, act }) {
    const [text, setText] = useState('');
    const [sent, setSent] = useState(false);
    const once = (fn) => { if (!sent) { setSent(true); fn(); } };
    const keys = (e) => {
      if (!/^[1-9]$/.test(e.key) || e.metaKey || e.ctrlKey || e.altKey || e.target.matches('input, textarea')) return;
      const c = p.choices[+e.key - 1];
      if (c) { e.preventDefault(); once(() => act.choose(c.id)); }
    };
    return (
      <div data-testid={p.testid || 'kw-request'} onKeyDown={keys}>
        <ui.Card icon={p.icon ? <Icon markup={p.icon} /> : null} title={p.title} action={p.tag ? <ui.Badge>{p.tag}</ui.Badge> : null}>
          {p.text ? <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><T>{p.text}</T></div> : null}
          <slot name="body" />
          {p.choices.length ? (
            <div role="group" aria-label={p.choicesLabel} style={{ ...row(8), flexWrap: 'wrap' }}>
              {p.choices.map((c, i) => <ui.Button key={c.id} size="sm" kind={c.id === 'approve' ? 'main' : ''} title={c.note || undefined} disabled={sent} attrs={{ 'data-testid': c.testid }} onPress={() => once(() => act.choose(c.id))}>{c.label}{c.note ? ` · ${c.note}` : ''} <ui.Kbd>{i + 1}</ui.Kbd></ui.Button>)}
            </div>
          ) : null}
          {p.input ? (
            <Row>
              <div style={{ flex: 1 }}><ui.Input value={text} label={p.input.placeholder} placeholder={p.input.placeholder} onChange={setText} attrs={{ autoComplete: 'off', onKeyDown: (e) => { if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); once(() => act.answer(text.trim())); } } }} /></div>
              <ui.Button size="sm" kind="main" disabled={sent} onPress={() => once(() => act.answer(text.trim()))}>{p.input.send}</ui.Button>
            </Row>
          ) : null}
        </ui.Card>
      </div>
    );
  }
  add('request', ['Card', 'Button', 'Input', 'Kbd', 'Pre'], part((p, act) => <Request p={p} act={act} />));

  // ── Keep working ──
  const kept = (d) => ({ ...d });
  add('keepLine', ['Button', 'Badge', 'Card'], part((p) => (
    <Col gap={4} data-testid={p.testid}>
      <Row style={{ justifyContent: 'center' }}>
        {p.data ? <ui.Button size="sm" kind="quiet" icon={p.icon ? <Icon markup={p.icon} /> : <ui.Dot tone={p.live ? 'success' : 'neutral'} />} attrs={{ ...kept(p.data), 'aria-expanded': p.open }}>{p.text}{p.meta ? <T size="xs" tone="muted">{p.meta}</T> : null}{p.open ? <I.up /> : <I.down />}</ui.Button> : <ui.Badge><span style={row(5)}><Icon markup={p.icon} />{p.text}</span></ui.Badge>}
      </Row>
      {p.notes ? <div data-testid="kw-notes"><ui.Card>{p.notes.map((n, i) => <T key={i} size="xs" tone="muted">{n}</T>)}</ui.Card></div> : null}
    </Col>
  )));
  add('keepBlocker', ['Notice', 'Text'], part((p) => (
    <div data-testid="kw-blocker"><ui.Notice tone="warning" title={p.title}>
      <Col gap={6}><span>{p.sub}</span>{p.facts.map((f) => <Col key={f.head} gap={2}><T size="xs" weight="medium">{f.head}</T>{f.lines.map((x, i) => <T key={i} size="xs" mono={f.mono}>{x}</T>)}</Col>)}</Col>
    </ui.Notice></div>
  )));
  add('keepAway', ['Notice', 'Button'], part((p) => (
    <div data-testid="kw-away"><ui.Notice tone="info" title={`${p.title}${p.since ? ` · ${p.since}` : ''}`} actions={[p.undo ? <ui.Button key="u" size="sm" kind="quiet" icon={<Icon markup={p.undo.icon} />} attrs={{ ...p.undo.data, 'data-testid': 'kw-away-undo' }}>{p.undo.label}</ui.Button> : null, <ui.Button key="o" size="sm" kind="main" attrs={{ ...p.dismiss.data, 'data-testid': 'kw-away-ok' }}>{p.dismiss.label}</ui.Button>]}>{p.summary}</ui.Notice></div>
  )));
  add('keepRow', ['Text', 'Badge', 'Dot', 'Button', 'IconButton'], part((p) => (
    <div data-testid="kw-row" data-state={p.state}>
      <Row gap={10} style={{ padding: `6px ${ui.foldInset || '8px'}` }}>
        <span style={{ display: 'flex', opacity: 0.7 }}><Icon markup={p.icon} /></span>
        <Col gap={2} style={{ flex: 1 }}>
          <span style={cut} title={p.orderFull}><T weight="medium">{p.order}</T></span>
          {/* What it is doing at the start, what it may cost at the end: the words between give way first. */}
          <Row gap={6}>
            {p.state === 'working' ? <ui.Dot tone="success" /> : null}
            <span data-kw-text="" style={{ flex: 'none' }}>{p.state === 'needs_you' ? <ui.Badge tone="warning">{p.stateText}</ui.Badge> : <T size="xs" tone="muted">{p.stateText}</T>}</span>
            {p.verify ? <span data-testid="kw-row-verify" style={{ flex: 'none', display: 'flex' }}><ui.Badge>{p.verify}</ui.Badge></span> : null}
            <span style={{ ...cut, flex: 1 }} title={p.next}><T size="xs" tone="muted">{p.next}</T></span>
            {p.money || p.time ? <span title={p.moneyTip} data-testid="kw-row-meter" style={{ flex: 'none' }}><T size="xs" tone="muted">{[p.money, p.time].filter(Boolean).join(' · ')}</T></span> : null}
          </Row>
        </Col>
        {p.go ? <ui.Button size="sm" attrs={{ ...p.go.data, 'data-testid': p.go.testid }}>{p.go.label}</ui.Button> : null}
        {p.toggle ? <ui.IconButton size="sm" label={p.toggle.title} title={p.toggle.title} icon={<Icon markup={p.toggle.icon} />} attrs={{ ...p.toggle.data, 'data-testid': p.toggle.testid }} /> : null}
        {p.more ? <ui.IconButton size="sm" label={p.more.title} title={p.more.title} icon={<Icon markup={p.more.icon} />} attrs={{ ...p.more.data, 'aria-haspopup': 'menu', 'aria-expanded': p.more.open, 'data-testid': 'kw-row-more' }} /> : null}
      </Row>
    </div>
  )));
  /** A field of a pop-over whose words are Prism's: typed ones show at once. */
  function Typed({ value, onChange, enter, focus, ...rest }) {
    const [text, type] = useTyped(value, onChange);
    return <ui.Input value={text} onChange={type} {...rest} attrs={{ 'data-kit-focus': focus ? '' : undefined, autoComplete: 'off', spellCheck: false, ...rest.attrs, onKeyDown: (e) => { if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); e.stopPropagation(); enter(text); } } }} />;
  }
  add('keep-popover', ['Input', 'Segmented', 'Button', 'Line', 'Field'], part((p, act) => (
    <Col gap={10} style={{ padding: 4 }} onKeyDown={(e) => { if (e.key === 'Escape' && !composing(e)) { e.stopPropagation(); act.close(); } }}>
      <ui.Field label={p.label}><Typed focus value={p.value} placeholder={p.placeholder} label={p.label} attrs={{ maxLength: 300, 'data-testid': 'kw-done-input' }} onChange={act.type} enter={act.close} /></ui.Field>
      {p.rows.map((r) => (
        <div key={r.id} data-testid={`kw-lim-${r.id}`}><ui.Field group label={r.label}>
          <ui.Segmented small label={r.label} value={String(r.options.find((o) => o.checked)?.value ?? '')} options={r.options.map((o) => ({ value: String(o.value), label: o.label }))} onChange={(v) => act.set(r.id, v)} />
          {r.custom ? <Typed label={r.custom.aria} placeholder={r.custom.label} value={r.custom.value == null ? '' : String(r.custom.value)} attrs={{ inputMode: 'decimal', maxLength: 7, 'data-testid': 'kw-lim-own-in' }} enter={act.custom} /> : null}
        </ui.Field></div>
      ))}
      {[...p.notes, p.hint].filter(Boolean).map((n) => <T key={n} size="xs" tone="muted">{n}</T>)}
      {p.editLabel ? <ui.Button size="sm" kind="quiet" attrs={{ 'data-testid': 'kw-lim-edit' }} onPress={() => act.edit()}>{p.editLabel}</ui.Button> : null}
      <ui.Line />
      <ui.Button size="sm" kind="quiet" attrs={{ 'data-testid': 'kw-pop-off' }} onPress={() => act.off()}>{p.offLabel}</ui.Button>
    </Col>
  ), { inline: true }));
  add('keep-menu', ['Item', 'Dot', 'Line'], part((p, act) => (
    <Col gap={4} style={{ padding: 4 }}>
      <Head text={p.title} aside={p.revised} />
      {p.checks.map((c) => <ui.Item key={c.name + c.what} icon={<Spot tone={toneOf(c.tone)} />} title={c.name} desc={[c.what, c.last].filter(Boolean).join(' · ') || undefined} />)}
      {p.choices.map((c, i) => (c === 'sep' ? <ui.Line key={i} /> : <ui.Item key={c.id} icon={<Icon markup={c.icon} />} title={c.label} attrs={{ 'data-act': c.act || undefined }} onPress={() => act.press(c.id)} />))}
    </Col>
  ), { inline: true }));
  add('keep-chip', ['Button', 'IconButton'], part((p, act) => (p.kind === 'pill'
    ? <ui.Button size="sm" icon={p.icon ? <Icon markup={p.icon} /> : <ui.Dot tone={p.state === 'needs_you' ? 'warning' : 'neutral'} />} attrs={{ 'aria-haspopup': 'menu', 'aria-expanded': p.open, 'data-testid': 'keep-chip' }} onPress={(e) => act.press(undefined, boxOf(e))}>{p.text}</ui.Button>
    : <span style={row(2)}><ui.Button size="sm" title={p.tip} attrs={{ 'data-testid': 'keep-chip' }} onPress={() => act.open()}>{p.label} <span style={{ ...cut, maxWidth: 160, opacity: 0.6 }}>{[p.done, p.limits].filter(Boolean).join(' · ')}</span></ui.Button><ui.IconButton size="sm" label={p.offLabel} title={p.offLabel} icon={<I.close />} onPress={() => act.off()} /></span>), { inline: true }));

  // ── Subagents and hand-offs ──
  const AGENT = { running: 'running', done: 'done', failed: 'error', stopped: 'cancelled', awaiting: 'waiting', asking: 'waiting', queued: 'waiting' };
  const now = (x) => (x ? [x.verb, x.text].filter(Boolean).join(' ') : '');
  const Agent = ({ p, act, icon, label, said }) => (
    <div title={p.tip || undefined}>
      <ui.Fold open={!!p.open} status={AGENT[p.status] || 'done'} icon={icon} label={label} desc={said.filter(Boolean).join(' · ') || undefined} end={<>{p.added || p.removed ? <ui.Delta added={p.added} removed={p.removed} /> : null}{p.time || p.word || p.state}</>} onToggle={() => act.toggle()}><slot name="body" /></ui.Fold>
    </div>
  );
  add('agent-row', ['Fold', 'Delta'], region((p, act) => <Agent p={p} act={act} icon={<I.bot />} label={p.title} said={[...(p.tags || []), now(p.now)]} />, ['body']));
  add('agent-group', ['Fold', 'Delta'], region((p, act) => <Agent p={p} act={act} icon={<I.users />} label={p.title} said={[p.state]} />, ['body']));
  add('handoff-row', ['Fold', 'Delta', 'Avatar'], region((p, act) => (
    <><Agent p={p} act={act} icon={<ui.Avatar size={20} text={p.who.to.name} colour={p.who.to.color} busy={p.who.to.working} />} label={`${p.who.from.name} → ${p.who.to.name}`} said={[...(p.tags || []).slice(1), now(p.now)]} /><slot name="peek" /></>
  ), ['peek', 'body']));

  // ── The inspector's Group tab ──
  const Limit = ({ label, amount, at, warn }) => <div data-testid="group-meter" data-warn={warn}><ui.Meter label={label} value={at} text={amount} tone={warn ? 'warning' : undefined} /></div>;
  add('group-budget', ['Meter'], region((p) => <Col data-testid="group-budget"><Head text={p.heading} aside={p.run} />{p.meters.map((m) => <Limit key={m.label} {...m} />)}</Col>));
  add('group-meter', ['Meter'], region((p) => <Limit label={p.heading} amount={p.amount} at={p.at} warn={p.warn} />));
  add('group-plan', ['Text'], region((p) => <Col data-testid="group-plan"><Head text={p.heading} aside={p.revision} />{p.empty ? <T size="xs" tone="muted">{p.empty}</T> : <slot name="body" />}</Col>, ['body']));
  add('group-tab-head', ['Text', 'Notice'], region((p) => <Col gap={4} data-testid="group-tab-head"><T weight="semibold">{p.heading}</T>{p.desc ? <T size="xs" tone="muted">{p.desc}</T> : null}{p.paused ? <div title={p.why}><ui.Notice tone="warning" title={p.paused} /></div> : null}</Col>));
  add('group-tab-members', ['Item', 'Avatar', 'Badge'], region((p) => (
    <Col gap={4} data-testid="group-tab-members"><Head text={p.heading} aside={p.members.length} />
      {p.members.map((m) => <div key={m.name} data-testid="group-member" data-state={m.at}><ui.Item hint={m.tip} icon={<ui.Avatar size={28} text={m.name} colour={m.color} busy={m.at === 'working'} />} title={<>{m.name}{m.lead ? <> <ui.Badge>{m.lead}</ui.Badge></> : null}</>} desc={m.line} end={m.state} /></div>)}
    </Col>
  )));
  add('inspector-close', ['IconButton'], part((p, act) => <ui.IconButton size="sm" label={p.label} title={p.label} icon={<I.close />} attrs={{ 'data-action': 'close-inspector' }} onPress={() => act.press()} />, { inline: true }));
}
