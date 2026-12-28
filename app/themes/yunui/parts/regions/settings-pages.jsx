// Pieces of Settings' pages: the themes and the approval policies as YunUI's
// ChoiceCards, a skill as a row like those offered for adding.

import { ChoiceCard, IconButton, Switch } from '@yuhuanowo/yunui';
import { IconTile } from '@yuhuanowo/yunui/patterns';
import { Ellipsis, Sparkles } from 'lucide-react';
import { part, region, Svg } from '../lib.jsx';

/** A theme's preview: its page, panels and accent. The colours are the content. */
const Preview = ({ p }) => (
  <span aria-hidden="true" className="flex h-14 items-center gap-1.5 px-3" style={{ background: p.page }}>
    {p.colours.map((c, i) => <span key={i} className="h-6 flex-1 rounded-md ring-1 ring-edge ring-inset" style={{ background: c }} />)}
  </span>
);

/** A colour style: its colours and its name, on one line. */
const Style = ({ p }) => (
  <span className="flex min-w-0 items-center gap-2">
    <span aria-hidden="true" className="flex shrink-0 gap-1">
      {p.colours.map((c, i) => <span key={i} className="size-3.5 rounded-full ring-1 ring-edge ring-inset" style={{ background: c }} />)}
    </span>
    <span className="truncate">{p.heading}</span>
  </span>
);

const TONE = { always_ask: 'text-success', dangerous_only: 'text-warning', never_ask: 'text-error' };

const card = (view) => {
  const base = part(view, { inline: true });
  return { ...base, draw(el, props, act) {
    el.style.cssText = 'display:block;min-width:0';
    base.draw(el, props, act);
    el.partBody.style.height = '100%';
    el.partBody.shadowRoot.firstElementChild.style.height = '100%';
  } };
};

export default {
  'theme-card': card((p, act) => (
    <ChoiceCard selected={p.checked} data-value={p.data.value} data-testid="theme-card" title={p.page ? p.heading : <Style p={p} />} media={p.page ? <Preview p={p} /> : undefined} onClick={() => act.press()} />
  )),
  'policy-card': card((p, act) => (
    <ChoiceCard
      selected={p.checked}
      data-value={p.data.value}
      data-testid="policy-card"
      title={<span className="flex items-center gap-2"><span className={`flex ${TONE[p.tone] || ''}`}><Svg markup={p.icon} /></span>{p.heading}</span>}
      description={p.desc}
      onClick={() => act.press()}
    />
  )),
  'skill-row': region((p, act) => {
    const more = p.items.find((x) => x.data.skact === 'more');
    const toggle = p.items.find((x) => x.data.skact === 'toggle');
    return (
      <div className="flex items-center gap-3 py-2.5">
        <IconTile size="sm"><Sparkles aria-hidden /></IconTile>
        <div className="min-w-0 flex-1">
          <div className="truncate text-ui font-medium">{p.heading}</div>
          {p.desc && <div className="line-clamp-2 text-xs text-muted-foreground" title={p.desc}>{p.desc}</div>}
        </div>
        <span className="flex shrink-0 items-center gap-2">
        {more && <IconButton size="sm" label={more.label} data-testid="skill-more" icon={<Ellipsis />} onClick={(e) => {
          // Prism hangs the menu from its own button, which this box hides.
          act.press(more.id, e.currentTarget.getBoundingClientRect());
        }} />}
        {toggle && <Switch checked={toggle.data.on === 'true'} label={p.heading} onCheckedChange={() => act.press(toggle.id)} />}
        </span>
      </div>
    );
  }),
};
