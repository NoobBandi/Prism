// The subscription's cards, and "load earlier messages" above a conversation.

import { Button, Card, CardContent, CardFooter, CardHeader, CardTitle } from '@yuhuanowo/yunui';
import { ArrowUpRight, Check, ChevronUp } from 'lucide-react';
import { part, region, Svg } from '../lib.jsx';

/** A press of Prism's button or link, with what it says. */
function Action({ x, act }) {
  const out = x.data.pv === undefined && x.data.ok === undefined;
  const main = x.data.pv === 'cg-continue' || x.data.ok !== undefined;
  return (
    <Button variant={main ? 'default' : x.data.pv === 'cg-signout' ? 'destructive' : out ? 'link' : 'secondary'} size="sm" disabled={x.disabled} data-pv={x.data.pv} onClick={() => act.press(x.id)}>
      {main && x.icon ? <Svg markup={x.icon} /> : null}{x.text}{out ? <ArrowUpRight size={13} /> : null}
    </Button>
  );
}

const Onboard = ({ p, act }) => {
  const actions = p.items.filter((x) => x.text);
  return (
    <Card className="flex flex-col" data-testid="onboarding-card">
      <CardHeader>
        {p.mark ? <span aria-hidden="true" className="flex [&_svg]:size-9"><Svg markup={p.mark} /></span> : null}
        <CardTitle>{p.heading}</CardTitle>
      </CardHeader>
      {(p.sub || p.points.length > 0 || p.account) && (
        <CardContent className="flex flex-col gap-2 text-sm text-muted-foreground">
          {p.sub ? <p className="m-0">{p.sub}</p> : null}
          {p.points.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {p.points.map((x) => <li key={x} className="flex items-start gap-2"><Check size={14} aria-hidden className="mt-0.5 shrink-0" /><span>{x}</span></li>)}
            </ul>
          )}
          {p.account ? <p className="m-0 text-xs">{p.account}</p> : null}
        </CardContent>
      )}
      <CardFooter className="flex-wrap gap-2">
        {actions.map((x) => <Action key={x.id} x={x} act={act} />)}
        {p.fine ? <p className="m-0 w-full text-xs text-muted-foreground">{p.fine}</p> : null}
      </CardFooter>
    </Card>
  );
};

const earlier = part((p, act) => (
  <Button variant="ghost" size="sm" disabled={p.disabled} data-testid="load-earlier" onClick={() => act.press()}><ChevronUp size={14} />{p.text}</Button>
), { inline: true });

export default {
  'onboarding-card': region((p, act) => <Onboard p={p} act={act} />),
  earlier: { ...earlier, draw(el, props, act) {
    el.style.cssText = 'display:flex;justify-content:center;width:100%';
    earlier.draw(el, props, act);
  } },
};
