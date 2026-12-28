// Keep working (js/keep-chip.js, groups-view.js): its status in a group's header
// (part `keep-chip`; in a box the composer draws its own), and the pop-overs
// (`keep-popover`, `keep-menu`), whose frame is Prism's.

import { useTyped } from '../../../kit/shapes.jsx';
import { Button, IconButton, Input, ListItem, Segmented, Separator, StatusIndicator } from '@yuhuanowo/yunui';
import { StatusPill } from '@yuhuanowo/yunui/patterns';
import { Infinity as Forever, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { part, Svg } from '../lib.jsx';

const composing = (e) => e.nativeEvent.isComposing || e.keyCode === 229;
const quiet = 'text-xs text-muted-foreground';
const Label = ({ children }) => <div className={`${quiet} px-1`}>{children}</div>;

/** A place's part fills Prism's pop-over. */
const place = (view) => {
  const base = part(view, { inline: true });
  return {
    ...base,
    draw(el, props, act) {
      base.draw(el, props, act);
      el.partBody.style.cssText = 'display:block;width:100%';
    },
  };
};

/** A field whose words are Prism's: typed ones show at once, Enter is `enter`'s. */
function Field({ value, onChange, enter, esc, focus, ...props }) {
  const [typed, type] = useTyped(value, onChange);
  const field = useRef(null);
  // Prism focuses its own field, which is not shown: after it has been put up.
  useEffect(() => {
    if (!focus) return undefined;
    const id = requestAnimationFrame(() => {
      field.current?.focus({ preventScroll: true });
      field.current?.setSelectionRange(field.current.value.length, field.current.value.length);
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <Input
      ref={field}
      value={typed}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => type(e.target.value)}
      onKeyDown={(e) => {
        if (composing(e)) return e.stopPropagation();
        const run = e.key === 'Enter' ? enter : e.key === 'Escape' ? esc : null;
        if (!run) return;
        e.preventDefault();
        e.stopPropagation();
        run(e.currentTarget.value);
      }}
      {...props}
    />
  );
}

function Popover({ p, act }) {
  return (
    <div className="flex flex-col gap-2.5 p-1" onKeyDown={(e) => { if (e.key === 'Escape' && !composing(e)) { e.stopPropagation(); act.close(); } }}>
      <label className="flex flex-col gap-1.5">
        <Label>{p.label}</Label>
        <Field focus maxLength={300} placeholder={p.placeholder} value={p.value} data-testid="kw-done-input" onChange={act.type} enter={act.close} esc={act.close} />
      </label>
      {p.rows.map((r) => {
        const now = r.options.find((o) => o.checked);
        return (
          <div key={r.id} className="flex flex-col gap-1" data-testid={`kw-lim-${r.id}`}>
            <Label>{r.label}</Label>
            <Segmented wrap aria-label={r.label} value={now ? String(now.value) : ''} options={r.options.map((o) => ({ value: String(o.value), label: o.label }))} onChange={(v) => act.set(r.id, v)} />
            {r.custom ? (
              <Field inputMode="decimal" maxLength={7} aria-label={r.custom.aria} placeholder={r.custom.label} value={r.custom.value == null ? '' : String(r.custom.value)} data-testid="kw-lim-own-in" enter={(v) => act.custom(v)} onBlur={(e) => e.target.value && +e.target.value !== r.custom.value && act.custom(e.target.value)} />
            ) : null}
          </div>
        );
      })}
      {p.notes.map((n) => <p key={n} className={`${quiet} px-1`}>{n}</p>)}
      {p.hint ? <p className={`${quiet} px-1`}>{p.hint}</p> : null}
      {p.editLabel ? <Button size="sm" variant="ghost" data-testid="kw-lim-edit" onClick={() => act.edit()}>{p.editLabel}</Button> : null}
      <Separator />
      <Button size="sm" variant="ghost" data-testid="kw-pop-off" onClick={() => act.off()}>{p.offLabel}</Button>
    </div>
  );
}

const TONE = { ok: 'online', bad: 'busy', wait: 'away', idle: 'offline' };

const Choice = ({ c, act }) => (
  <ListItem data-act={c.act || undefined} onClick={() => act.press(c.id)}>
    {c.icon ? <Svg markup={c.icon} /> : null}
    <span className="min-w-0 flex-1">{c.label}</span>
  </ListItem>
);

/** What a finish is checked against, and what can be done. */
const Finish = ({ p, act }) => (
  <div className="flex flex-col gap-1 p-1">
    <div className="flex items-baseline justify-between gap-3 px-1">
      <span className="text-ui font-medium">{p.title}</span>
      {p.revised ? <span className={quiet}>{p.revised}</span> : null}
    </div>
    {p.checks.map((c) => (
      <div key={c.name + c.what} className="flex items-start gap-2 px-1 text-xs">
        <StatusIndicator className="mt-1.5" status={TONE[c.tone] || 'offline'} />
        <span className="flex min-w-0 flex-1 flex-col [overflow-wrap:anywhere]">
          <span>{c.name}</span>
          {c.what ? <span className="font-mono text-muted-foreground">{c.what}</span> : null}
          {c.last ? <span className="text-muted-foreground">{c.last}</span> : null}
        </span>
      </div>
    ))}
    {p.choices.map((c, i) => (c === 'sep' ? <Separator key={`sep${i}`} /> : <Choice key={c.id} c={c} act={act} />))}
  </div>
);

export default {
  'keep-popover': place((p, act) => <Popover p={p} act={act} />),
  'keep-menu': place((p, act) => <Finish p={p} act={act} />),
  'keep-chip': part((p, act) => (p.kind === 'pill' ? (
    <StatusPill asChild label={p.text} tone={p.state === 'needs_you' ? 'warning' : p.state === 'working' ? 'info' : 'neutral'} icon={p.icon ? <Svg markup={p.icon} /> : undefined}>
      <button type="button" aria-haspopup="menu" aria-expanded={p.open} data-testid="keep-chip" onClick={(e) => act.press(undefined, e.currentTarget.getBoundingClientRect())} />
    </StatusPill>
  ) : (
    <span className="flex min-w-0 items-center">
      <Button size="sm" variant="secondary" title={p.tip} data-testid="keep-chip" className="min-w-0 gap-1.5" onClick={() => act.open()}>
        <Forever aria-hidden className="size-3.5 shrink-0" />
        <span>{p.label}</span>
        <span className="max-w-40 truncate text-muted-foreground">{[p.done, p.limits].filter(Boolean).join(' · ')}</span>
      </Button>
      <IconButton size="sm" label={p.offLabel} icon={<X />} onClick={() => act.off()} />
    </span>
  )), { inline: true }),
};
