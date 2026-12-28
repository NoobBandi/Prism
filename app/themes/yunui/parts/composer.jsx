// The composer's controls: Build / Plan, reasoning effort and the context pop-over.

import { Badge, Button, Gauge, SegmentedBar, SegmentedTray, StepSlider } from '@yuhuanowo/yunui';
import { DetailList, DetailRow } from '@yuhuanowo/yunui/patterns';
import { Compass, Hammer, Layers } from 'lucide-react';
import { part } from './lib.jsx';

const ICONS = { build: Hammer, plan: Compass };
const row = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 };
const column = { display: 'flex', flexDirection: 'column', gap: 10 };
const Caption = ({ left, right }) => (
  <div style={row}>
    <span className="text-xs text-muted-foreground">{left}</span>
    <span className="text-xs tabular-nums">{right}</span>
  </div>
);

/** Build / Plan, each saying what it does when pointed at. */
export const ModeSwitch = ({ p, onChange }) => (
  <div title={p.hint} className="shrink-0">
    <SegmentedTray
      aria-label={p.label}
      value={p.value}
      onChange={onChange}
      options={p.options.map((o) => ({
        value: o.value,
        icon: ICONS[o.value],
        // Narrow: the icon alone, the name for screen readers and the tooltip.
        label: <span title={o.desc} aria-label={o.label}>{p.compact ? '' : o.label}</span>,
      }))}
    />
  </div>
);

export default {
  modeSwitch: part((p, act) => <ModeSwitch p={p} onChange={act.change} />),
  effort: part((p, act) => <StepSlider label={p.label} steps={p.steps} value={p.value} onValueChange={act.change} />),
  contextUsage: part((p, act) => (
    <div style={{ ...column, padding: 14, width: '100%', boxSizing: 'border-box' }}>
      <div style={row}>
        <div style={{ minWidth: 0 }}>
          <div style={{ ...row, justifyContent: 'flex-start' }}>
            <span className="text-sm font-medium">{p.provider}</span>
            <Badge>{p.effort}</Badge>
          </div>
          <div className="text-xs text-muted-foreground" style={{ overflowWrap: 'anywhere' }}>{p.model}</div>
          <div className="text-xs text-muted-foreground tabular-nums">{p.speedText} · {p.costText}</div>
        </div>
        <Gauge value={p.pct} size={64} tone={p.warn ? 'warning' : 'accent'} label={p.pctText} />
      </div>
      <Caption left={p.contextText} right={p.usedText} />
      <SegmentedBar
        legend
        total={p.total}
        label={`${p.contextText} ${p.pctText}`}
        formatValue={(v) => p.parts.find((x) => x.value === v)?.text}
        segments={p.parts.map((x, i) => ({ value: x.value, label: x.label, tone: (p.warn ? ['warning', 'error', 'neutral'] : ['info', 'accent', 'success'])[i] }))}
      />
      <Caption left={p.totalText} right={p.costOnly} />
      <DetailList ariaLabel={p.totalText}>
        {p.totals.map((x) => <DetailRow key={x.label} label={x.label} value={x.value} />)}
      </DetailList>
      <div style={{ ...row, justifyContent: 'flex-end' }}>
        {p.note && <span className="text-xs text-muted-foreground" style={{ marginRight: 'auto' }}>{p.note}</span>}
        <Button size="sm" variant="secondary" disabled={!p.canCompact} onClick={act.compact}><Layers size={13} />{p.compactText}</Button>
      </div>
    </div>
  )),
};
