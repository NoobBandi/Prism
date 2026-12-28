// Settings › Provider, the chosen provider's page (part data: js/providers/page.js).

import { useState } from 'react';
import { Badge, Button, Checkbox, Collapsible, CollapsibleContent, CollapsibleTrigger, IconTile, InlineCode, Input, PasswordInput, Picker, Segmented, Skeleton, Spinner, StateMessage, StatusIndicator, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Textarea } from '@yuhuanowo/yunui';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { ModelEntity } from '@yuhuanowo/yunui/model';
import { CapabilityBadge, DisclosureCard, SettingRow, SettingsGroup } from '@yuhuanowo/yunui/patterns';
import { ArrowUpRight, Check, ChevronDown, RefreshCw, Trash2, X } from 'lucide-react';
import { composing } from '../menu-shell.jsx';
import { Field } from '../field.jsx';
import { SearchBox, Alert, region, Svg, zh } from '../lib.jsx';

const TONE = { ok: 'online', warn: 'away', busy: 'away', off: 'offline', idle: 'offline' };

/** Words with `code` marked in backticks. */
const Words = ({ text }) => String(text).split('`').map((s, i) => (i % 2 ? <InlineCode key={i}>{s}</InlineCode> : s));

const PICKER = {
  'zh-TW': { placeholder: '請選擇', search: '搜尋', noResults: '沒有符合的項目', clearSearch: '清除搜尋' },
  en: { placeholder: 'Select…', search: 'Search', noResults: 'No matches', clearSearch: 'Clear search' },
};

const Head = ({ p, act }) => (
  <header className="flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="provider-head">
    {p.logo.includes('data-logo') ? <Svg markup={p.logo} size={40} /> : <IconTile size={40} aria-hidden="true"><Svg markup={p.logo} /></IconTile>}
    <div className="min-w-0 flex-1 basis-56">
      <h1 className="m-0 truncate text-base font-semibold" data-testid="provider-title">{p.title}</h1>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
        {p.tone === 'busy' ? <Spinner size="sm" label={p.status} /> : <StatusIndicator status={TONE[p.tone] || 'neutral'} />}
        <span>{p.status}</span>
        {p.bits.map((b) => <span key={b}>· {b}</span>)}
        {p.badges.map((b) => <Badge key={b.label} variant={b.ok ? 'success' : 'error'} icon={b.ok ? <Check /> : <X />}>{b.label}</Badge>)}
        {p.model && <span className="font-mono text-2xs">{p.model}</span>}
      </div>
    </div>
    <div className="flex shrink-0 items-center gap-2">
      <Button variant="secondary" size="sm" disabled={p.checking} data-pv="refresh" onClick={() => act.click('refresh')}><RefreshCw size={14} />{p.labels.refresh}</Button>
      <Button variant="secondary" size="sm" disabled={p.checking} data-pv="full" title={p.labels.fullTip} onClick={() => act.click('full')}>{p.labels.full}</Button>
    </div>
  </header>
);

/** A setting's value takes the row's right side, or its own line where the page is narrow. */
const Control = ({ children }) => <div className="flex w-full min-w-0 flex-col gap-1.5 @sm:w-[min(420px,60cqi)]">{children}</div>;
const Note = ({ children, tone = 'text-muted-foreground', ...rest }) => <p className={`m-0 text-xs break-words ${tone}`} {...rest}>{children}</p>;

const Warnings = ({ list }) => list.map((w) => <Note key={w.code} tone="text-warning" data-code={w.code}><Words text={w.text} /></Note>);
const UrlResult = ({ p }) => (
  <>
    {p.urlError ? <Note tone="text-error" data-code={p.urlError.code}>{p.urlError.title} <Words text={p.urlError.hint} /></Note> : null}
    {p.url ? <Note><span className="font-mono text-2xs break-all">→ {p.url}</span></Note> : null}
    <Warnings list={p.warnings} />
  </>
);

function Key({ k, labels, act }) {
  const [text, setText] = useState('');
  if (k.fromEnv) return <Note><Words text={k.fromEnv} /></Note>;
  const save = () => {
    act.saveKey(text);
    setText('');
  };
  return (
    <>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <PasswordInput
            value={text}
            placeholder={k.placeholder}
            autoComplete="off"
            spellCheck={false}
            aria-label={labels.key}
            data-testid="provider-key"
            labels={{ show: labels.show, hide: labels.hide }}
            onChange={(e) => {
              const v = e.target.value;
              // A pasted key is verified right away.
              if (e.nativeEvent.inputType === 'insertFromPaste' && v.trim().length > 8) {
                act.saveKey(v);
                setText('');
              } else setText(v);
            }}
            onKeyDown={(e) => e.key === 'Enter' && !composing(e) && text.trim() && save()}
          />
        </div>
        <Button variant="secondary" size="sm" disabled={k.busy} data-testid="provider-key-save" onClick={() => text.trim() && save()}>{k.busy ? <Spinner size="sm" label={k.verify} /> : null}{k.verify}</Button>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {k.stored ? <><span>{k.stored}</span><Button variant="ghost" size="xs" data-testid="provider-key-remove" onClick={() => act.click('remove-key')}>{k.remove}</Button></> : null}
        {k.url ? <Button variant="link" size="xs" onClick={() => act.open(k.url)}>{k.get}<ArrowUpRight size={12} /></Button> : null}
      </div>
      {k.envMissing ? <Note tone="text-warning"><Words text={k.envMissing} /></Note> : null}
    </>
  );
}

function Connection({ p, act }) {
  const w = PICKER[zh() ? 'zh-TW' : 'en'];
  const l = p.labels;
  const pick = (field, x, label) => (
    <Picker aria-label={label} data-testid={`provider-${field}`} value={x.value} options={x.options} searchable={false} labels={w} onChange={(v) => act.change(field, v)} />
  );
  const row = (title, children) => <SettingRow title={title} control={<Control>{children}</Control>} />;
  return (
    <div className="@container" data-testid="provider-connection">
      <SettingsGroup>
        {p.self ? (
          <>
            {p.location && row(l.location, <Segmented aria-label={l.location} value={p.location.value} options={p.location.options} onChange={(v) => act.click('loc', { loc: v })} />)}
            {row(l.host, (
              <>
                {p.host.cloud
                  ? <Input className="font-mono" value={p.host.cloud} readOnly aria-label={l.host} />
                  : (
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1"><Field className="font-mono" data-testid="provider-host" aria-label={l.host} value={p.host.host} placeholder={p.host.placeholder} readOnly={p.host.readOnly} spellCheck={false} autoComplete="off" onInput={(v) => act.input('host', v)} onCommit={(v) => act.change('host', v)} /></div>
                      <div className="w-24 shrink-0"><Field className="font-mono" data-testid="provider-port" aria-label={l.port} value={p.host.port} placeholder={l.port} inputMode="numeric" onInput={(v) => act.input('port', v)} onCommit={(v) => act.change('port', v)} /></div>
                      {p.host.canApply && <Button variant="secondary" size="sm" onClick={() => act.click('apply-host')}>{l.apply}</Button>}
                    </div>
                  )}
                <UrlResult p={p} />
                {p.help ? <Note><Words text={p.help} /></Note> : null}
              </>
            ))}
            {row(l.key, p.key ? <Key k={p.key} labels={l} act={act} /> : <Note>{l.noKey}</Note>)}
          </>
        ) : (
          <>
            {p.format && row(l.format, pick('format', p.format, l.format))}
            {p.baseUrl != null && row(l.baseUrl, (
              <>
                <Field className="font-mono" data-testid="provider-url" aria-label={l.baseUrl} value={p.baseUrl} spellCheck={false} autoComplete="off" onInput={(v) => act.input('url', v)} onCommit={(v) => act.change('url', v)} />
                <UrlResult p={p} />
              </>
            ))}
            {p.variant && row(l.variant, pick('variant', p.variant, l.variant))}
            {p.endpoint ? row(l.endpoint, <><Note><span className="font-mono text-2xs break-all">{p.endpoint}</span></Note><Warnings list={p.warnings} /></>) : null}
            {p.key && row(l.key, <Key k={p.key} labels={l} act={act} />)}
          </>
        )}
      </SettingsGroup>
    </div>
  );
}

function Failure({ e, act, actions }) {
  const [open, setOpen] = useState(false);
  return (
    <Alert variant={['connection_refused', 'timeout', 'network', 'dns_failed'].includes(e.code) ? 'neutral' : 'warning'} title={e.title} data-code={e.code} data-testid="provider-error">
      {e.hint ? <div><Words text={e.hint} /></div> : null}
      {e.link ? <Button variant="link" size="xs" onClick={() => act.open(e.link.href)}>{e.link.label}<ArrowUpRight size={12} /></Button> : null}
      {e.detail ? (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger asChild><Button variant="ghost" size="xs" className="-ml-2">{e.details}<ChevronDown size={12} className={open ? 'rotate-180' : ''} /></Button></CollapsibleTrigger>
          <CollapsibleContent><pre className="m-0 mt-1 max-h-48 overflow-auto font-mono text-2xs whitespace-pre-wrap break-words text-muted-foreground">{e.detail}</pre></CollapsibleContent>
        </Collapsible>
      ) : null}
      {actions}
    </Alert>
  );
}

const CAPS = [['tools', 'function_calling'], ['vision', 'vision'], ['reasoning', 'thinking']];

function Caps({ caps, labels }) {
  return (
    <YunUIProvider adapters={{ useT: () => (key) => ({ functionCalling: labels.tools, vision: labels.vision, thinking: labels.reasoning })[key] || key }}>
      {CAPS.filter(([k]) => caps[k]).map(([k, cap]) => <CapabilityBadge key={k} capability={cap} />)}
    </YunUIProvider>
  );
}

function Sync({ s, p, act }) {
  if (s.busy) return <StateMessage status="loading" size="line" title={s.busy} />;
  if (s.error) return <Failure e={s.error} act={act} actions={<div className="mt-2"><Button variant="secondary" size="sm" onClick={() => act.click('sync-cancel')}>{s.close}</Button></div>} />;
  return (
    <div className="flex flex-col gap-2 border-b border-hairline py-3" data-testid="sync-preview">
      <div className="flex flex-wrap items-baseline gap-x-2"><h4 className="m-0 text-ui font-medium">{s.title}</h4><span className="text-xs text-muted-foreground">{s.summary}</span></div>
      {s.nothing ? <Note>{s.nothing}</Note> : null}
      {s.added.length ? (
        <>
          <Note>{s.addedTitle}</Note>
          <ul className="m-0 flex max-h-64 list-none flex-col gap-1 overflow-y-auto p-0">
            {s.added.map((m) => (
              <li key={m.id}>
                <label className="flex min-h-7 cursor-pointer items-center gap-2">
                  <Checkbox checked={m.picked} data-model={m.id} onCheckedChange={() => act.click('sync-pick', { model: m.id })} />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{m.id}</span>
                  <span className="font-mono text-2xs text-muted-foreground">{m.ctx}</span>
                  <span className="flex shrink-0 gap-1"><Caps caps={m.caps} labels={p.capLabels} /></span>
                </label>
              </li>
            ))}
          </ul>
          {s.more ? <Note>{s.more}</Note> : null}
        </>
      ) : null}
      {s.removed.length ? (
        <>
          <Note>{s.removedTitle}</Note>
          <ul className="m-0 flex max-h-32 list-none flex-col gap-1 overflow-y-auto p-0">{s.removed.map((id) => <li key={id} className="truncate font-mono text-xs text-muted-foreground">− {id}</li>)}</ul>
        </>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => act.click('sync-cancel')}>{s.cancel}</Button>
        <Button variant="secondary" size="sm" disabled={!s.canApply} data-testid="sync-apply" onClick={() => act.click('sync-apply')}>{s.apply}</Button>
      </div>
    </div>
  );
}

const box = (c) => (c.state === 'mixed' ? 'indeterminate' : c.state === 'true');

function Models({ p, act }) {
  const empty = p.empty;
  return (
    <div className="@container" data-testid="provider-models">
      <SettingsGroup title={p.title}>
        <div className="flex flex-wrap items-center gap-2 py-3">
          {p.loading
            ? <span className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner size="sm" label={p.loading} />{p.loading}</span>
            : <Segmented aria-label={p.title} value={p.filter.value} options={p.filter.options} onChange={(v) => act.click('mfilter', { filter: v })} />}
          <span className="flex-1" />
          <div className="w-44 max-w-full"><SearchBox size="sm" value={p.query} placeholder={p.search} clearLabel={p.clear} data-testid="provider-model-search" onChange={act.search} /></div>
          <Button variant="secondary" size="sm" disabled={p.syncBusy} title={p.syncTip} data-testid="provider-sync" onClick={() => act.click('sync')}><RefreshCw size={14} />{p.sync}</Button>
        </div>
        {p.preview ? <Sync s={p.preview} p={p} act={act} /> : null}
        {p.groups.length ? (
          <Table scrollLabel={p.title} className="mb-2">
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">{p.check ? <Checkbox checked={box(p.check)} aria-label={p.check.tip} title={p.check.tip} data-testid="provider-check-all" onCheckedChange={() => act.click('toggle-all')} /> : null}</TableHead>
                <TableHead className="w-full">{p.columns[0]}</TableHead>
                <TableHead className="@max-lg:hidden">{p.columns[1]}</TableHead>
                <TableHead className="@max-lg:hidden">{p.columns[2]}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {p.groups.flatMap((g) => [
                g.vendor == null ? null : (
                  <TableRow key={`g-${g.vendor}`} data-group={g.vendor}>
                    <TableCell><Checkbox checked={box(g.check)} aria-label={`${g.name} · ${g.check.tip}`} title={g.check.tip} onCheckedChange={() => act.click('toggle-all', { vendor: g.vendor })} /></TableCell>
                    <TableCell colSpan={3}>
                      <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground"><Svg markup={g.logo} />{g.name}<span>{g.count}</span></span>
                    </TableCell>
                  </TableRow>
                ),
                ...g.rows.map((m) => (
                  <TableRow key={m.id} data-model={m.id} data-state={m.enabled ? 'selected' : undefined} className="cursor-pointer" onClick={() => act.click('toggle-model', { model: m.id })}>
                    <TableCell onClick={(e) => e.stopPropagation()}><Checkbox checked={m.enabled} aria-label={m.id} onCheckedChange={() => act.click('toggle-model', { model: m.id })} /></TableCell>
                    <TableCell className="max-w-0" title={m.title}>
                      <ModelEntity
                        name={m.pretty || m.name}
                        id={m.pretty ? m.name : undefined}
                        icon={<Svg markup={m.logo} size={28} />}
                        badges={m.loaded ? <StatusIndicator status="online" title={m.loadedTip} /> : undefined}
                      />
                      <span className="hidden flex-wrap items-center gap-1 pt-1 @max-lg:flex">
                        <span className={`font-mono text-2xs ${m.low ? 'text-warning' : 'text-muted-foreground'}`} title={m.ctxTip}>{m.ctx}</span>
                        <Caps caps={m.caps} labels={p.capLabels} />
                      </span>
                    </TableCell>
                    <TableCell className={`font-mono text-xs whitespace-nowrap @max-lg:hidden ${m.low ? 'text-warning' : ''}`} title={m.ctxTip}>{m.ctx}</TableCell>
                    <TableCell className="@max-lg:hidden">
                      <span className="flex gap-1">
                        <Caps caps={m.caps} labels={p.capLabels} />
                        {m.unverified ? <Badge variant="warning" title={p.unverifiedTip}>{p.unverified}</Badge> : null}
                        {m.note ? <span className="text-2xs text-muted-foreground">{m.note}</span> : null}
                      </span>
                    </TableCell>
                  </TableRow>
                )),
              ])}
            </TableBody>
          </Table>
        ) : null}
        {p.showAll ? <div className="flex justify-center py-2"><Button variant="ghost" size="sm" data-testid="provider-show-all" onClick={() => act.click('show-all')}>{p.showAll}</Button></div> : null}
        {empty?.loading ? <div className="flex flex-col gap-3 py-3" aria-hidden="true">{[62, 48, 70, 54].map((n) => <Skeleton key={n} className="h-4" style={{ width: `${n}%` }} />)}</div> : null}
        {empty && !empty.loading ? (
          <StateMessage
            className="py-6"
            status={empty.error ? 'error' : 'empty'}
            title={empty.title}
            description={empty.sub}
            action={empty.action ? <Button variant="secondary" size="sm" data-pv={empty.pv} onClick={() => act.click(empty.pv, empty.filter ? { filter: empty.filter } : {})}>{empty.action}</Button> : null}
          />
        ) : null}
      </SettingsGroup>
      {p.low ? <Alert variant="warning" className="mt-2"><Words text={p.low} /></Alert> : null}
    </div>
  );
}

function Sampling({ m, s, act }) {
  const extra = { model: m };
  return (
    <div className="flex flex-col gap-3 pt-2" data-testid="samp-panel">
      <div className="grid grid-cols-1 gap-3 @md:grid-cols-2 @2xl:grid-cols-3">
        {s.fields.map((f) => (
          <label key={f.key} className="flex min-w-0 flex-col gap-1" data-field={f.key}>
            <span className="text-xs font-medium">{f.label} <span className="font-mono text-2xs text-muted-foreground">{f.key}</span></span>
            <Field value={f.value} inputMode={f.inputMode} placeholder={f.placeholder} autoComplete="off" spellCheck={false} onCommit={(v) => act.change('samp', v, { ...extra, key: f.key })} />
            <span className="text-2xs text-muted-foreground">{f.desc}</span>
          </label>
        ))}
      </div>
      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium">{s.prompt.label}</span>
        <Field as={Textarea} rows={2} value={s.prompt.value} placeholder={s.prompt.placeholder} spellCheck={false} onCommit={(v) => act.change('samp-prompt', v, extra)} />
        <span className="text-2xs text-muted-foreground">{s.prompt.desc}</span>
      </label>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Note>{s.note}</Note>
        {s.clear ? <Button variant="ghost" size="xs" onClick={() => act.click('samp-clear', extra)}>{s.clear}</Button> : null}
      </div>
    </div>
  );
}

function Advanced({ p, act }) {
  const o = p.overrides;
  const row = (title, x, field, As) => (
    <SettingRow
      title={title}
      control={(
        <Control>
          <Field as={As} rows={As ? 2 : undefined} className="font-mono" data-testid={`provider-${field}`} aria-label={x.label} value={x.value} placeholder={x.placeholder} spellCheck={false} autoCapitalize="off" onCommit={(v) => act.change(field, v)} />
          {x.help ? <Note>{x.help}</Note> : null}
        </Control>
      )}
    />
  );
  return (
    <div className="@container">
      <DisclosureCard title={p.title} summary={p.sub} open={p.open} onOpenChange={() => act.click('adv')}>
        <div data-testid="provider-advanced">
          {row(p.display.label, p.display, 'name')}
          {row(p.headers.label, p.headers, 'headers', Textarea)}
          {p.webTools && row(p.webTools.label, p.webTools, 'web-tools')}
          {p.env && row(p.env.label, p.env, 'env')}
          <div className="flex flex-col gap-2 border-b border-hairline py-3">
            <div className="text-ui font-medium">{o.label}</div>
            {o.rows.length ? (
              <>
                {o.rows.map((r) => (
                  <Collapsible key={r.id} open={r.sampling.open} onOpenChange={() => act.click('samp-toggle', { model: r.id })} data-override={r.id}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 basis-40 truncate font-mono text-xs" title={r.id}>{r.id}</span>
                      <div className="w-24"><Field className="font-mono" value={r.context} placeholder={r.placeholder} title={o.ctxTip} aria-label={`${r.id} ${o.ctxTip}`} onCommit={(v) => act.change('ov-ctx', v, { model: r.id })} /></div>
                      {r.caps.map((c) => (
                        <Button key={c.cap} variant={c.on === 'auto' ? 'ghost' : 'secondary'} size="sm" title={o.capTip} data-cap={c.cap} data-state={c.on} onClick={() => act.click('ov-cap', { model: r.id, cap: c.cap })}>{c.label} {c.text}</Button>
                      ))}
                      <CollapsibleTrigger asChild>
                        <Button variant="ghost" size="sm" title={r.sampling.tip} data-testid="samp-toggle">{r.sampling.label}{r.sampling.count ? <Badge>{r.sampling.count}</Badge> : null}<ChevronDown size={14} className={r.sampling.open ? 'rotate-180' : ''} /></Button>
                      </CollapsibleTrigger>
                    </div>
                    <CollapsibleContent><Sampling m={r.id} s={r.sampling} act={act} /></CollapsibleContent>
                  </Collapsible>
                ))}
                <Note>{o.help}</Note>
              </>
            ) : <Note>{o.none}</Note>}
          </div>
          <SettingRow title={p.remove.label} description={p.remove.help} divider={false} control={<Button variant="destructive" size="sm" data-pv="delete" onClick={() => act.click('delete')}><Trash2 size={14} />{p.remove.label}</Button>} />
        </div>
      </DisclosureCard>
    </div>
  );
}

/** Nothing to draw yet (the provider is gone). */
const when = (view) => (p, act) => (p.pid ? view(p, act) : null);
const draw = (view) => region(when(view));

export default {
  'provider-head': draw((p, act) => <Head p={p} act={act} />),
  'provider-connection': draw((p, act) => <Connection p={p} act={act} />),
  'provider-alert': draw((p, act) => <Failure e={p} act={act} />),
  'provider-models': draw((p, act) => <Models p={p} act={act} />),
  'provider-advanced': draw((p, act) => <Advanced p={p} act={act} />),
};
