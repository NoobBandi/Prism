// Prism's one tooltip (part data: js/tooltip.js) as YunUI's, held open beside
// an anchor of no look put where the control is.

import { Tooltip, TooltipContent, TooltipTrigger } from '@yuhuanowo/yunui';
import { region } from '../lib.jsx';

const Tip = ({ p }) => (
  <Tooltip open={p.shown} delayDuration={0}>
    <TooltipTrigger asChild>
      <span aria-hidden="true" tabIndex={-1} style={{ position: 'fixed', left: p.box.x, top: p.box.y, width: p.box.width, height: p.box.height, pointerEvents: 'none' }} />
    </TooltipTrigger>
    <TooltipContent side={p.side} sideOffset={8} collisionPadding={8} data-testid="theme-tip" style={{ pointerEvents: 'none', maxWidth: 320 }}>
      <div className="font-medium">{p.title}</div>
      {p.desc ? <div className="whitespace-pre-line opacity-70">{p.desc}</div> : null}
      {p.rows.length ? (
        <div className="grid grid-cols-[auto_auto] gap-x-3 opacity-70">
          {p.rows.map(([name, value], i) => <div key={i} className="contents"><span>{name}</span><span className="text-right tabular-nums">{value}</span></div>)}
        </div>
      ) : null}
    </TooltipContent>
  </Tooltip>
);

export default {
  tooltip: region((p) => (p.box && p.shown ? <Tip p={p} /> : null)),
};
