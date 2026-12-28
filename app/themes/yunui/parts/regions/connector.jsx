// A connector's own page (part data: js/connectors-page.js).

import { Button, IconTile, InlineCode, Switch } from '@yuhuanowo/yunui';
import { SettingRow, SettingsGroup } from '@yuhuanowo/yunui/patterns';
import { ArrowLeft } from 'lucide-react';
import { Alert, region, Svg } from '../lib.jsx';

const Page = ({ p, act }) => (
  <div className="flex flex-col gap-5" data-testid="theme-connector">
    <div><Button variant="ghost" size="sm" data-cnact="back" onClick={() => act.press('back')}><ArrowLeft size={14} />{p.back}</Button></div>
    <div className="flex flex-wrap items-center gap-3">
      <IconTile size={40} aria-hidden="true"><span className="flex [&_svg]:size-6 [&_img]:size-6"><Svg markup={p.logo} /></span></IconTile>
      <div className="min-w-0 flex-1 basis-48">
        <h3 className="m-0 truncate text-base font-semibold">{p.heading}</h3>
        <p className="m-0 text-xs text-muted-foreground">{p.desc}</p>
      </div>
      <Button variant="secondary" size="sm" data-cnact="disconnect" onClick={() => act.press('disconnect')}>{p.disconnect}</Button>
      <Switch checked={p.on} label={p.useLabel} onCheckedChange={() => act.press('toggle')} />
    </div>
    <slot name="problem" />
    {p.access ? (
      <Alert variant="info" actions={p.access.actions.map((a) => <Button key={a.do} size="sm" variant={a.main ? 'secondary' : 'ghost'} data-cnact={a.do} onClick={() => act.press(a.do)}>{a.label}</Button>)}>
        {p.access.text}{p.access.code ? <> <InlineCode className="select-all text-base">{p.access.code}</InlineCode></> : null}
      </Alert>
    ) : null}
    {p.paused ? <Alert variant="neutral">{p.paused}</Alert> : null}
    {p.sections.map((s) => (
      <SettingsGroup key={s.title} title={s.title} footer={s.desc}>
        {s.tools.map((x) => (
          <SettingRow
            key={x.name}
            title={<span title={x.name}>{x.said}</span>}
            description={x.desc ? <span className="line-clamp-2" title={x.desc}>{x.desc}</span> : null}
            control={<Switch checked={x.on} label={x.said} onCheckedChange={() => act.press('tool', x.name)} />}
          />
        ))}
      </SettingsGroup>
    ))}
  </div>
);

export default {
  'connector-page': region((p, act) => (p.sections ? <Page p={p} act={act} /> : null), ['problem']),
};
