// The model picker: the compact menu with its flyouts, and the full one.

import { useEffect, useRef, useState } from 'react';
import { Badge, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, IconButton, ListItem, SegmentedBar, Spinner, StatusIndicator, StepSlider } from '@yuhuanowo/yunui';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { CapabilityBadge } from '@yuhuanowo/yunui/patterns';
import { Check, ChevronDown, ChevronRight, ChevronUp, Gauge as GaugeIcon, List, MessageSquare, SlidersHorizontal, Star } from 'lucide-react';
import { SearchBox, Alert, part, Svg } from './lib.jsx';
import { FloatMenu, Sub, composing } from './menu-shell.jsx';

const row = { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 };
const column = { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 };
const grow = { flex: 1, minWidth: 0 };
const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };
const muted = 'text-xs text-muted-foreground';
// ── Compact menu ────────────────────────────────────────────────────────────

const Choice = ({ name, desc, ...rest }) => (
  <DropdownMenuRadioItem data-lines={2} {...rest}>
    <span style={{ ...column, gap: 2 }}>
      <span>{name}</span>
      <span className={muted}>{desc}</span>
    </span>
  </DropdownMenuRadioItem>
);

const Nav = ({ icon, label, value }) => (
  <span style={{ ...row, ...grow }}>
    {icon}
    <span style={{ flex: 'none' }}>{label}</span>
    <span className={muted} style={{ ...ellipsis, marginLeft: 'auto', paddingLeft: 8 }}>{value}</span>
  </span>
);

function ModelMenu({ p, act }) {
  // Typing searches: the full picker, with what was typed.
  const keys = (e) => {
    const nav = e.target.closest('[data-more]');
    if (e.key === 'ArrowRight' && nav) act.more();
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && /\S/.test(e.key)) act.more(e.key);
    else return;
    e.preventDefault();
  };
  const { effort, prompt } = p;
  return (
    <FloatMenu p={p} act={act} align="end" width={300} focus='[data-selected="true"], [role^="menuitem"]' onKeyDown={keys} data-testid="model-menu">
      {p.groups.map((g) => (
        <div key={g.label}>
          <DropdownMenuLabel>{g.label}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={g.rows.find((m) => m.checked)?.key || ''}>
            {g.rows.map((m) => (
              <DropdownMenuRadioItem key={m.key} value={m.key} data-selected={m.checked} data-key={m.key} onSelect={() => act.choose(m.key)}>
                <Svg markup={m.icon} />
                <span style={ellipsis}>{m.name}</span>
                <span style={{ ...row, marginLeft: 'auto', flex: 'none', maxWidth: '45%' }}>
                  {m.caption && <span className={muted} style={ellipsis}>{m.caption}</span>}
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </div>
      ))}
      {p.groups.length === 0 && (
        <DropdownMenuItem disabled>{p.loading && <Spinner size="xs" aria-hidden />}{p.empty}</DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      {effort && (effort.fixed
        ? <DropdownMenuItem disabled><Nav icon={<GaugeIcon size={15} />} label={effort.label} value={effort.value} /></DropdownMenuItem>
        : (
          <Sub width={260} triggerProps={{ 'data-mini': 'effort' }} trigger={<Nav icon={<GaugeIcon size={15} style={{ marginRight: 8 }} />} label={effort.label} value={effort.value} />}>
            <DropdownMenuLabel>{effort.label}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={String(effort.levels.find((l) => l.checked)?.value ?? '')}>
              {effort.levels.map((l) => <Choice key={l.value} value={String(l.value)} data-level={l.value} name={l.label} desc={l.desc} onSelect={() => act.effort(l.value)} />)}
            </DropdownMenuRadioGroup>
          </Sub>
        ))}
      <Sub width={280} triggerProps={{ 'data-testid': 'prompt-row' }} trigger={<Nav icon={<MessageSquare size={15} style={{ marginRight: 8 }} />} label={prompt.label} value={prompt.value} />}>
        <DropdownMenuLabel>{prompt.label}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={String(prompt.items.find((i) => i.checked)?.value ?? '')}>
          {prompt.items.map((i) => <Choice key={i.value} value={String(i.value)} data-prompt={i.value} name={i.label} desc={i.desc} onSelect={() => act.prompt(i.value)} />)}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={act.manage}><SlidersHorizontal size={15} />{prompt.manage}</DropdownMenuItem>
      </Sub>
      <DropdownMenuItem data-more="" aria-haspopup="dialog" onSelect={() => act.more()}>
        <List size={15} />{p.moreText}<ChevronRight size={15} style={{ marginLeft: 'auto' }} />
      </DropdownMenuItem>
      {p.plan && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem data-testid="plan-in-use" onSelect={act.usage}>
            <Svg markup={p.plan.icon} />
            <span className={muted} style={ellipsis}>{p.plan.text}</span>
            <span className="text-xs text-link" style={{ marginLeft: 'auto', flex: 'none' }}>{p.plan.link}</span>
          </DropdownMenuItem>
        </>
      )}
    </FloatMenu>
  );
}

// ── Full picker ─────────────────────────────────────────────────────────────

// YunUI's capability badge says it in Prism's words.
const WORD = { thinking: 'thinking', function_calling: 'functionCalling', vision: 'vision' };
const Cap = ({ cap, label, tone }) => (cap
  ? (
    <YunUIProvider adapters={{ useT: () => (key) => (key === WORD[cap] ? label : key) }}>
      <CapabilityBadge capability={cap} />
    </YunUIProvider>
  )
  : <Badge variant={tone}>{label}</Badge>);

/** The hovered model against the one in use: a bar each, the tick is the current one. */
function Sheet({ m, p }) {
  if (!m) return <p className={muted} style={{ padding: 12 }}>{p.texts.hover}</p>;
  const cur = p.current;
  const isCur = cur?.key === m.key;
  return (
    <div style={{ ...column, gap: 8, padding: '4px 4px 4px 12px', overflowY: 'auto' }}>
      <div style={row}><Svg markup={m.icon} /><span className="text-sm font-semibold" style={ellipsis}>{m.name}</span></div>
      <div className={muted} style={{ overflowWrap: 'anywhere' }}>{m.from}</div>
      <div className="text-xs">{m.desc}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{m.caps.map((c) => <Cap key={c.label} {...c} />)}</div>
      {m.meters.map((v, i) => {
        const { label, higher } = p.meterLabels[i];
        const base = !isCur && cur?.meters[i];
        const r = base && v.value && base.value ? v.value / base.value : null;
        const good = r != null && (higher ? r >= 1 : r <= 1);
        return (
          <div key={label} style={{ ...column, gap: 3 }}>
            <div style={{ ...row, justifyContent: 'space-between' }}>
              <span className={muted}>{label}</span>
              <span style={{ ...row, gap: 4 }}>
                <span className="text-xs tabular-nums">{v.text}</span>
                {r != null && Math.abs(r - 1) > 0.005 && <span className={`text-xs tabular-nums ${good ? 'text-success' : 'text-error'}`}>×{r >= 10 ? r.toFixed(0) : r.toFixed(2)}</span>}
              </span>
            </div>
            <SegmentedBar height={4} total={1} label={`${label} ${v.text}`} segments={[{ value: v.pos }]} marks={base && base.value ? [{ value: base.pos }] : undefined} />
          </div>
        );
      })}
      <div className={muted} style={{ ...row, gap: 4, marginTop: 'auto' }}>{isCur && <Check size={12} />}{isCur ? p.texts.inUse : p.texts.versus}</div>
    </div>
  );
}

export function Picker({ p, act }) {
  const [hover, setHover] = useState(null);
  const [kb, setKb] = useState(p.query ? 0 : -1);
  const list = useRef(null);
  const input = useRef(null);
  const rows = p.sections.flatMap((s) => s.rows);
  const at = kb < 0 ? null : rows[kb % rows.length];
  const shown = rows.find((m) => m.key === hover) || p.current;
  const wide = window.innerWidth > 640;

  const first = useRef(true);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      input.current?.focus();
      list.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(id);
  }, []);
  // Another list: the keyboard starts at its top.
  useEffect(() => {
    if (first.current) first.current = false;
    else {
      setKb(0);
      setHover(null);
    }
  }, [p.tab, p.query]);

  const move = (i) => {
    if (!rows.length) return;
    const n = (i + rows.length) % rows.length;
    setKb(n);
    setHover(rows[n].key);
    list.current?.querySelectorAll('[data-key]')[n]?.scrollIntoView({ block: 'nearest' });
  };
  const keys = (e) => {
    if (composing(e.nativeEvent)) {
      e.stopPropagation();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      move(kb < 0 ? (step > 0 ? 0 : -1) : kb + step);
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !p.query) {
      e.preventDefault();
      const i = p.tabs.findIndex((x) => x.key === p.tab);
      act.tab(p.tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + p.tabs.length) % p.tabs.length].key);
    } else if (e.key === 'Enter') {
      const m = rows[kb < 0 ? 0 : kb];
      if (m) {
        e.preventDefault();
        act.choose(m.key);
      }
    }
  };
  return (
    <div style={{ ...column, padding: 8, gap: 8 }}>
      <div style={{ display: 'grid', gridTemplateColumns: wide ? '40px minmax(0, 290px) minmax(0, 1fr)' : '40px minmax(0, 1fr)', gridTemplateRows: '340px', gap: 8 }}>
        <div role="tablist" aria-orientation="vertical" style={{ ...column, alignItems: 'center', gap: 2, overflowY: 'auto' }}>
          {p.tabs.map((x, i) => (
            <div key={x.key} style={{ ...column, alignItems: 'center', flex: 'none' }}>
              {x.family && !p.tabs[i - 1]?.family && <Rule />}
              <IconButton
                size="sm"
                role="tab"
                data-tab={x.key}
                aria-selected={p.tab === x.key && !p.query}
                aria-current={x.current || undefined}
                pressed={p.tab === x.key && !p.query}
                label={x.label}
                icon={<Svg markup={x.icon} />}
                onClick={() => {
                  act.tab(x.key);
                  input.current?.focus();
                }}
              />
              {x.current && <StatusIndicator status="neutral" />}
            </div>
          ))}
        </div>
        <div style={{ ...column, gap: 6 }}>
          <SearchBox ref={input} size="sm" value={p.query} onChange={act.query} placeholder={p.texts.search} clearLabel={p.texts.clear} spellCheck={false} autoComplete="off" onKeyDown={keys} />
          <div ref={list} style={{ ...column, gap: 2, flex: 1, overflowY: 'auto' }}>
            {p.empty && <p className={muted} style={{ padding: 12, textAlign: 'center' }}>{p.empty}</p>}
            {p.sections.map((s) => (
              <div key={s.key} style={{ ...column, flex: 'none' }}>
                <div className="text-xs font-semibold text-muted-foreground" style={{ ...row, padding: '6px 8px 2px' }}>
                  <span style={ellipsis}>{s.label}</span>
                  {s.sub && <span className={muted} style={ellipsis}>{s.sub}</span>}
                </div>
                {s.note && (s.note.error
                  ? <Alert variant="warning">{s.note.text}</Alert>
                  : <p className={muted} style={{ padding: '4px 8px' }}>{s.note.text}</p>)}
                {s.rows.map((m) => (
                  <div key={m.key} style={{ ...row, gap: 2 }} onMouseEnter={() => setHover(m.key)}>
                    <ListItem
                      selected={m.selected}
                      style={grow}
                      data-highlighted={at?.key === m.key || undefined}
                      title={m.title}
                      data-key={m.key}
                      data-selected={m.selected}
                      data-kb={at?.key === m.key || undefined}
                      onFocus={() => setHover(m.key)}
                      onClick={() => act.choose(m.key)}
                    >
                      <span style={{ ...row, width: '100%' }}>
                        <Svg markup={m.icon} />
                        <span style={{ ...column, flex: '0 1 auto' }}>
                          <span className="text-sm" style={ellipsis}>{m.name}</span>
                          {m.conn && <span className={muted} style={ellipsis}>{m.conn}</span>}
                        </span>
                        {m.unverified && <span title={m.unverified} style={{ flex: 'none' }}><StatusIndicator status="away" /></span>}
                        <span className={`${muted} tabular-nums`} style={{ marginLeft: 'auto', flex: 'none' }}>{m.ctx}</span>
                      </span>
                    </ListItem>
                    <IconButton size="sm" data-star={m.key} pressed={m.fav} label={m.fav ? p.texts.unfav : p.texts.fav} icon={<Star size={13} fill={m.fav ? 'currentColor' : 'none'} />} onClick={() => act.star(m.key)} />
                  </div>
                ))}
              </div>
            ))}
            {p.more && (
              <ListItem className={muted} data-more="" onClick={act.other}>
                {p.more.open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}{p.more.label}
              </ListItem>
            )}
            {p.loadingText && <p className={muted} style={{ ...row, padding: 8 }}><Spinner size="xs" aria-hidden />{p.loadingText}</p>}
            {p.errors.map((e) => <div key={e.key} title={e.full} style={{ flex: 'none' }}><Alert variant="warning">{e.text}</Alert></div>)}
          </div>
        </div>
        {wide && <Sheet m={shown} p={p} />}
      </div>
      {p.effort && (
        <div className="border-t border-border" style={{ ...column, gap: 6, padding: '10px 4px 2px' }}>
          {p.effort.fixed
            ? <div style={{ ...row, justifyContent: 'space-between' }}><span className="text-sm">{p.effort.label}</span><span className={muted}>{p.effort.valueText}</span></div>
            : <StepSlider label={p.effort.label} steps={p.effort.steps} value={p.effort.value} onValueChange={act.effort} />}
          <p className={muted}>{p.effort.desc}</p>
        </div>
      )}
    </div>
  );
}

const Rule = () => <span aria-hidden="true" className="bg-border" style={{ width: 20, height: 1, margin: '4px 0' }} />;

export default {
  modelMenu: part((p, act) => <ModelMenu p={p} act={act} />),
  modelPicker: part((p, act) => <Picker p={p} act={act} />),
};
