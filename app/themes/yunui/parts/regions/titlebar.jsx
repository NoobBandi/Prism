// The band across the top (part `title-bar`, js/app.js): YunUI's buttons and
// pills. It drags the window where it has no control.

import { Badge, Button, IconButton } from '@yuhuanowo/yunui';
import { StatusPill } from '@yuhuanowo/yunui/patterns';
import { fill, part, Svg } from '../lib.jsx';

const drag = { 'data-tauri-drag-region': true };

/** A panel's toggle; in a narrow window only its glyph (its name stays readable). */
const Toggle = ({ b, onClick, testid, children }) => (
  <Button variant={b.active ? 'secondary' : 'ghost'} size="sm" title={b.tip || b.label} aria-pressed={b.active} data-testid={testid} onClick={onClick}>
    <Svg markup={b.icon} />
    <span className="max-[999px]:sr-only">{b.label}</span>
    {children}
  </Button>
);

function Bar({ p, act }) {
  // The macOS traffic lights stand in the band's first 84 px.
  const native = document.documentElement.dataset.shell === 'tauri';
  const lead = p.collapsed ? (native ? 152 : 96) : 'max(var(--pr-side-w), var(--pr-lead-min))';
  return (
    <div className="relative flex h-full w-full min-w-0 items-center">
      <div {...drag} className="flex h-full shrink-0 items-center gap-1" style={{ width: lead, paddingLeft: native ? 84 : 14 }}>
        {p.toggleSidebar && <IconButton size="sm" data-testid="sidebar-toggle" label={p.toggleSidebar.label} icon={<Svg markup={p.toggleSidebar.icon} />} onClick={() => act.toggleSidebar()} />}
        {p.search && <IconButton size="sm" data-testid="search-open" label={`${p.search.tip || p.search.label}`} icon={<Svg markup={p.search.icon} />} onClick={() => act.search()} />}
      </div>
      <span {...drag} className="h-full flex-1" />
      {/* Over the page's middle, whatever stands at its sides. */}
      <div {...drag} className="pointer-events-none absolute inset-y-0 right-0 flex min-w-0 items-center justify-center gap-2 px-[min(340px,30%)] [&>button]:pointer-events-auto" style={{ left: 'var(--pr-side-col, 0px)' }}>
        {p.project && (
          <>
            <Button variant="ghost" size="xs" className="-mr-2 max-w-48 shrink" title={p.project.tip} data-testid="title-project" onClick={() => act.project()}>
              <Svg markup={p.project.icon} />
              <span className="min-w-0 truncate">{p.project.label}</span>
            </Button>
            <span aria-hidden="true" className="text-muted-foreground">/</span>
          </>
        )}
        <span {...drag} className="min-w-0 truncate text-ui font-medium" title={p.title}>{p.title}</span>
        {p.running && <StatusPill asChild tone="info" label={p.running}><span data-testid="title-running" className="shrink-0" /></StatusPill>}
      </div>
      <div {...drag} className="mr-3 flex shrink-0 items-center gap-1.5">
        {p.pills.map((x) => <StatusPill key={x.text} asChild tone={x.level} label={x.text} help={x.tip || undefined}><span /></StatusPill>)}
        {p.panels && (
          <>
            {p.cost && <Button variant="ghost" size="sm" data-testid="title-cost" onClick={() => act.usage()}><Svg markup={p.cost.icon} /><span className="tabular-nums">{p.cost.text}</span></Button>}
            {p.workbench && <Toggle b={p.workbench} testid="workbench-toggle" onClick={() => act.workbench()} />}
            {p.inspector && (
              <Toggle b={p.inspector} testid="inspector-toggle" onClick={() => act.inspector()}>
                {p.inspector.badge && <Badge data-testid="background-count">{p.inspector.badge}</Badge>}
              </Toggle>
            )}
          </>
        )}
      </div>
    </div>
  );
}

const base = part((p, act) => <Bar p={p} act={act} />, { inline: true });

export default {
  'title-bar': {
    ...base,
    draw(el, props, act) {
      base.draw(el, props, act);
      // The band is Prism's grid: all of its columns.
      el.partBody.style.cssText = 'grid-column:1/-1;grid-row:1;min-width:0;align-self:stretch';
      fill(el);
    },
  },
};
