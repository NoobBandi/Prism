// The top of Settings › About (part data: js/settings.js).

import { Badge, Button, Spinner, StatusIndicator } from '@yuhuanowo/yunui';
import { ArrowUpRight, Download, RefreshCw } from 'lucide-react';
import { region, Svg } from '../lib.jsx';

const TONE = { ok: 'online', new: 'away', warn: 'busy', busy: 'away' };

export default {
  'about-hero': region((p, act) => (p.app ? (
    <div className="flex flex-wrap items-center gap-5 py-2" data-testid="about-hero">
      <span aria-hidden="true" className="shrink-0 overflow-hidden rounded-2xl [&_img]:block [&_img]:size-24"><Svg markup={p.logo} /></span>
      <div className="flex min-w-0 flex-col items-start gap-2">
        <div>
          <h3 className="m-0 text-xl font-semibold">{p.app}</h3>
          <p className="m-0 text-sm text-muted-foreground">{p.tagline}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge className="font-mono">{p.version}</Badge>
          {p.status ? (
            <span className="flex min-w-0 items-center gap-1.5" title={p.status.text}>
              {p.status.tone === 'busy' ? <Spinner size="sm" label={p.status.text} /> : <StatusIndicator status={TONE[p.status.tone] || 'neutral'} />}
              <span className="break-words">{p.status.text}</span>
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {p.update ? (
            <Button size="sm" variant={p.update.install ? 'default' : 'secondary'} disabled={p.update.busy} data-testid="about-update" onClick={() => act.update()}>
              {p.update.busy ? <Spinner size="sm" label={p.update.label} /> : p.update.install ? <Download size={14} /> : <RefreshCw size={14} />}{p.update.label}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" className="-ml-3" onClick={() => act.releases()}>{p.releases}<ArrowUpRight size={14} /></Button>
        </div>
      </div>
    </div>
  ) : null)),
};
