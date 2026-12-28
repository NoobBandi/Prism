// The message box, in a chat and in a group's room.

import { useEffect, useRef, useState } from 'react';
import { Col, composing, cut, Icon, Row, row, scrolls, toneOf, useTall } from './shapes.jsx';

export function box(ui, { part }, add) {
  const T = ui.Text;
  const I = ui.icons;

  /** A pop-over of the box's row. `asked`: a count that opens it when it goes up. `children(close)`. */
  function Pop({ asked, children, ...rest }) {
    const [open, setOpen] = useState(false);
    const seen = useRef(asked);
    useEffect(() => { if (asked !== seen.current) setOpen(true); seen.current = asked; }, [asked]);
    return <ui.Popover side="top" open={open} onOpenChange={setOpen} {...rest}>{open ? children(() => setOpen(false)) : null}</ui.Popover>;
  }

  /** Everything a message can be given: files, tools, skills, services and hosts. */
  const Add = ({ p, act, attach }) => (
    <Pop label={p.labels.tools} icon={<ui.Plus />} attrs={{ 'data-testid': 'composer-add' }}>
      {(close) => (
        <Col gap={2} style={{ ...scrolls(272), maxHeight: 'min(62vh, 480px)' }}>
          <ui.Item icon={<I.clip />} title={p.labels.attach} onPress={() => { close(); attach(); }} />
          {p.tools.filter((x) => !(p.modeSwitch && x.id === 'plan')).map((x) => <ui.Item key={x.id} icon={x.id === 'keep' ? <I.keep /> : <I.steps />} title={x.label} active={x.active} end={x.description} onPress={() => { close(); act.tool(x.id); }} />)}
          {p.commands?.some((c) => c.id === 'skills') ? <ui.Item icon={<I.skill />} title={p.labels.toolLists} attrs={{ 'data-testid': 'composer-tool-lists' }} onPress={() => { close(); setTimeout(() => act.command('skills')); }} /> : null}
          {p.connectors.length ? <><ui.Line /><div style={{ padding: `4px ${ui.inset || '8px'}` }}><T size="xs" weight="medium" tone="muted">{p.labels.connectors}</T></div></> : null}
          {p.connectors.map((c) => (
            <ui.Item key={c.id} icon={<Icon markup={c.icon} />} title={c.label} desc={c.description} after={c.status === 'failed' ? <ui.Button size="sm" onPress={() => act.connect(c.id)}>{p.labels.reconnect}</ui.Button> : <ui.Switch on={c.enabled} label={c.label} onChange={(on) => act.connector(c.id, on)} />} />
          ))}
          {p.connectors.length ? <ui.Item icon={<I.settings />} title={p.labels.manageConnectors} onPress={() => { close(); act.manage(); }} /> : null}
        </Col>
      )}
    </Pop>
  );

  /** Keep working's chip and what it may use. */
  function Keep({ k, act }) {
    const [own, setOwn] = useState(null);
    const said = [k.done.replace(/\s+/g, ' ').trim(), k.limitText].filter(Boolean).join(' · ');
    const commit = () => { if (own) act.keepMoney(own); setOwn(null); };
    return (
      <span style={row(0)}>
        <Pop asked={k.asked} label={k.name} text={<>{k.name}{said ? <span style={{ ...cut, maxWidth: 140, opacity: 0.6 }}>{said}</span> : null}</>} title={said || k.tip} icon={<I.keep />} attrs={{ 'data-testid': 'kw-chip' }}>
          {(close) => (
            <div data-testid="kw-done-pop" style={{ width: 264 }}><Col gap={10}>
              <ui.Field label={k.doneLabel}><ui.Input value={k.done} label={k.doneLabel} placeholder={k.donePlaceholder} onChange={act.keepDone} attrs={{ autoFocus: true, maxLength: 300, autoComplete: 'off', spellCheck: false, 'data-testid': 'kw-done-input', onKeyDown: (e) => { if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); close(); } } }} /></ui.Field>
              {k.money ? <ui.Field group label={k.money.label}><ui.Select label={k.money.label} value={own !== null ? 'own' : k.money.value} options={k.money.options} onChange={(v) => (v === 'own' ? setOwn('') : (setOwn(null), act.keepMoney(v)))} />{own !== null ? <ui.Input value={own} label={k.money.ownLabel} onChange={setOwn} attrs={{ autoFocus: true, inputMode: 'decimal', maxLength: 7, 'data-testid': 'kw-lim-own-in', onBlur: commit, onKeyDown: (e) => { if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); commit(); } } }} /> : null}</ui.Field> : null}
              {k.time ? <ui.Field group label={k.time.label}><ui.Select label={k.time.label} value={k.time.value} options={k.time.options} onChange={act.keepHours} /></ui.Field> : null}
              {k.notes.map((x) => <T key={x} size="xs" tone="muted">{x}</T>)}
              {k.edit ? <ui.Button size="sm" onPress={() => { close(); act.keepEdit(); }}>{k.edit}</ui.Button> : null}
              <ui.Button size="sm" kind="quiet" attrs={{ 'data-testid': 'kw-pop-off' }} onPress={() => { close(); act.keepOff(); }}>{k.off}</ui.Button>
            </Col></div>
          )}
        </Pop>
        <ui.IconButton size="sm" label={k.off} title={k.off} icon={<I.close />} attrs={{ 'data-testid': 'kw-chip-off' }} onPress={act.keepOff} />
      </span>
    );
  }

  /** How full the context is, and what it is made of. */
  function Used({ p, act }) {
    const { meter: m, labels: l } = p;
    const u = l.usage;
    const pct = m.limit ? Math.round((100 * m.used) / m.limit) : 0;
    const n = (x) => (x || 0).toLocaleString();
    const Pair = ({ label, value }) => <Row style={{ justifyContent: 'space-between' }}><T size="xs" tone="muted">{label}</T><T size="xs">{value}</T></Row>;
    return (
      <Pop asked={p.showUsage} label={`${u.context} ${pct}%`} text={m.limit ? `${pct}%` : n(m.used)} attrs={{ 'data-testid': 'context-meter' }}>
        {(close) => (
          <Col gap={8} style={{ width: 264 }}>
            <ui.Meter label={u.context} value={pct} text={m.limit ? l.usageText.of.replace('{a}', n(m.used)).replace('{b}', n(m.limit)) : n(m.used)} tone={m.full ? 'warning' : undefined} />
            {m.segments.map((s) => <Pair key={s.id} label={s.label} value={n(s.tokens)} />)}
            {m.totals ? <><ui.Line /><T size="xs" weight="medium">{u.total}</T>{['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning'].filter((k) => m.totals[k]).map((k) => <Pair key={k} label={u[k]} value={n(m.totals[k])} />)}{m.totals.cost != null ? <Pair label={u.cost} value={`$${m.totals.cost.toFixed(4)}`} /> : null}</> : null}
            {p.canCompact ? <ui.Button size="sm" attrs={{ 'data-composer-compact': '' }} onPress={() => { close(); act.compact(); }}>{l.compact}</ui.Button> : null}
          </Col>
        )}
      </Pop>
    );
  }

  /** The folder, the branch and the hosts under the box. */
  function Under({ x, act }) {
    const f = x.folder;
    const ICON = { folder: <I.folder />, scratch: <I.chat />, history: <I.history />, open: <I.plus />, project: <I.star /> };
    return (
      <Row gap={4} style={{ paddingInline: 4, opacity: 0.75 }}>
        {f && !f.locked ? (
          <ui.MenuButton
            label={f.title || f.label} text={f.label} icon={ICON[f.icon]} attrs={{ 'data-testid': 'composer-folder' }} asked={f.asked}
            groups={f.groups.map((g) => ({ label: g.label, items: g.items.map((i) => ({ id: `${i.id}\n${i.path || ''}`, label: i.name, desc: i.sub, icon: ICON[i.icon], checked: i.current })) }))}
            onPick={(v) => { const [id, path] = v.split('\n'); act.folder(id, path || undefined); }}
          />
        ) : null}
        {f?.locked ? (
          <Pop asked={f.asked} label={f.title || f.label} text={f.label} icon={ICON[f.icon]} attrs={{ 'data-testid': 'composer-folder' }}>
            {(close) => <Col gap={6} style={{ width: 280 }}><T size="xs" tone="muted">{f.locked.label}</T><span style={{ overflowWrap: 'anywhere' }}><T size="xs" mono>{f.locked.path}</T></span><T size="xs" tone="muted">{f.locked.hint}</T><ui.Button size="sm" icon={<I.copy />} onPress={() => { act.copyPath(f.locked.path); close(); }}>{f.locked.copy}</ui.Button></Col>}
          </Pop>
        ) : null}
        {x.branch ? <span title={x.branch.title} data-testid="composer-branch" style={{ ...row(4), paddingInline: 6 }}><I.branch /><span style={cut}><T size="sm" weight="medium">{x.branch.name}</T></span></span> : null}
        {(x.hosts || []).map((h) => (
          <Pop key={h.id} label={h.title || h.label} text={<>{h.label} <ui.Dot tone={toneOf(h.tone)} /></>} icon={<I.server />} attrs={{ 'data-testid': 'host-chip' }}>
            {(close) => (
              <Col style={{ width: 280 }} data-testid="host-card">
                <Row><ui.Dot tone={toneOf(h.tone)} /><T weight="medium">{h.label}</T>{h.badge ? <ui.Badge tone="danger">{h.badge}</ui.Badge> : null}</Row>
                {h.target ? <T size="xs" mono>{h.target}</T> : null}<T size="xs" tone="muted">{h.state}</T>
                {h.error ? <ui.Notice tone="error" title={h.error} /> : null}{h.note ? <T size="xs" tone="muted">{h.note}</T> : null}
                <Row wrap style={{ justifyContent: 'flex-end' }}>{h.actions.map((a) => <ui.Button key={a.id} size="sm" kind={a.id === 'settings' ? 'quiet' : ''} disabled={a.disabled} onPress={() => { if (a.id === 'settings' || a.id === 'detach') close(); act.host(a.id, h.id); }}>{a.label}</ui.Button>)}</Row>
              </Col>
            )}
          </Pop>
        ))}
        {x.more ? <span title={x.more.title}><T size="xs" tone="muted">+{x.more.n}</T></span> : null}
      </Row>
    );
  }

  /** All the models, by who makes or serves them. */
  function Models({ p, act }) {
    const at = useRef(null);
    const [kb, setKb] = useState(p.query ? 0 : -1);
    const rows = p.sections.flatMap((s) => s.rows);
    useEffect(() => {
      const id = requestAnimationFrame(() => { at.current?.querySelector('input')?.focus(); at.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' }); });
      return () => cancelAnimationFrame(id);
    }, []);
    const keys = (e) => {
      if (composing(e)) return e.stopPropagation();
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step && rows.length) { const n = (kb + step + rows.length) % rows.length; setKb(n); at.current.querySelectorAll('[data-key]')[n]?.scrollIntoView({ block: 'nearest' }); } else if (e.key === 'Enter' && rows.length) act.choose(rows[Math.max(0, kb)].key);
      else return undefined;
      return e.preventDefault();
    };
    let n = -1;
    return (
      <div ref={at}><Col style={{ width: 'min(420px, 90vw)', padding: 8, boxSizing: 'border-box' }}>
        <ui.Search value={p.query} label={p.texts.search} placeholder={p.texts.search} clearLabel={p.texts.clear} attrs={{ onKeyDown: keys, spellCheck: false }} onChange={act.query} />
        <div style={{ display: 'flex', gap: 2, overflowX: 'auto', flex: 'none' }} role="tablist">{p.tabs.map((x) => <ui.IconButton key={x.key} size="sm" label={x.label} title={x.label} active={p.tab === x.key && !p.query} icon={<Icon markup={x.icon} />} attrs={{ 'data-tab': x.key, role: 'tab', 'aria-selected': p.tab === x.key && !p.query }} onPress={() => act.tab(x.key)} />)}</div>
        <Col gap={2} style={{ ...scrolls(), height: 300 }}>
          {p.empty ? <ui.Empty title={p.empty} /> : null}
          {p.sections.map((s) => (
            <Col key={s.key} gap={2} style={{ flex: 'none' }}>
              <div style={{ padding: '6px 8px 2px' }}><T size="xs" weight="medium" tone="muted">{s.label} {s.sub}</T></div>
              {s.note ? <div style={{ padding: '2px 8px' }}><T size="xs" tone={s.note.error ? 'warning' : 'muted'}>{s.note.text}</T></div> : null}
              {s.rows.map((m) => {
                n += 1;
                return <ui.Item key={m.key} active={m.selected || n === kb} icon={<Icon markup={m.icon} />} title={m.name} hint={m.title} desc={m.conn} end={m.ctx} attrs={{ 'data-key': m.key, 'data-selected': m.selected }} onPress={() => act.choose(m.key)} after={<ui.IconButton size="sm" label={m.fav ? p.texts.unfav : p.texts.fav} title={m.fav ? p.texts.unfav : p.texts.fav} active={m.fav} icon={<I.star />} attrs={{ 'data-star': m.key }} onPress={() => act.star(m.key)} />} />;
              })}
            </Col>
          ))}
          {p.more ? <ui.Item title={p.more.label} icon={p.more.open ? <I.up /> : <I.down />} onPress={act.other} /> : null}
          {p.loadingText ? <Row style={{ padding: 8 }}><ui.Spinner /><T size="xs" tone="muted">{p.loadingText}</T></Row> : null}
          {p.errors.map((e) => <div key={e.key} title={e.full}><ui.Notice tone="warning" title={e.text} /></div>)}
        </Col>
        {p.effort && !p.effort.fixed ? <><ui.Line /><T size="xs" tone="muted">{p.effort.label}</T><ui.Segmented small label={p.effort.label} value={String(p.effort.value)} options={p.effort.steps.map((s) => ({ value: String(s.value), label: s.label }))} onChange={(v) => act.effort(p.effort.steps.find((s) => String(s.value) === v).value)} /></> : null}
      </Col></div>
    );
  }
  add('modelPicker', ['Search', 'Item', 'IconButton', 'Segmented', 'Empty', 'Notice'], part((p, act) => <Models p={p} act={act} />));

  function Box({ p, act }) {
    const l = p.labels;
    const field = useRef(null);
    const files = useRef(null);
    const key = useRef(null);
    const ready = !p.sendDisabled && (p.value.trim() || p.allowSendEmpty);
    const [at, setAt] = useState(0);
    const [shut, setShut] = useState('');
    const slash = p.commands && /^\/(\S*)$/.exec(p.value);
    const mention = p.sources && /(?:^|\s)@(\S*)$/.exec(p.value);
    const found = slash ? p.commands : mention ? p.sources : null;
    const word = (slash || mention)?.[1]?.toLowerCase() || '';
    const list = found && shut !== p.value ? found.filter((x) => `${x.id} ${x.label} ${x.description || ''}`.toLowerCase().includes(word)).slice(0, 8) : [];
    const pick = (x) => {
      if (slash) act.command(x.id);
      // (A note is a link, in the place of what was typed.)
      else act.type(x.note ? `${p.value.slice(0, p.value.length - word.length - 1)}${x.id} ` : `${p.value.slice(0, p.value.length - word.length)}${x.label} `);
      setAt(0);
    };
    useEffect(() => { setAt(0); }, [word, !!found]);
    useTall(field);
    const keys = (e) => {
      if (composing(e)) return;
      if (!list.length) {
        if (e.key === 'Enter' && !e.shiftKey) { if (ready) act.send(); }
        else if (e.key === 'ArrowUp' && !p.value) act.recall();
        else return;
        e.preventDefault();
        return;
      }
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step) setAt((at + step + list.length) % list.length);
      else if (e.key === 'Enter' || e.key === 'Tab') pick(list[at]);
      else if (e.key === 'Escape') setShut(p.value);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    const model = p.models?.find((m) => m.id === p.model);
    const groups = [];
    for (const m of p.models || []) (groups.find((g) => g.label === m.groupLabel) || groups[groups.push({ label: m.groupLabel, items: [] }) - 1]).items.push({ id: m.id, label: m.label, icon: <Icon markup={m.icon} />, checked: m.id === p.model, hint: m.meta });
    const mode = p.modes?.options.find((o) => o.value === p.modes.value);
    return (
      <Col
        gap={6}
        // (Pasted files are the theme's to take: Prism leaves them to its box.)
        onPaste={(e) => { const files = [...e.clipboardData.files]; if (files.length) { e.preventDefault(); act.files(files); } }}
      >
        {p.note ? <ui.Notice tone="warning" title={p.note.title} actions={p.note.actions.map((a) => <ui.Button key={a.id} size="sm" kind={a.primary ? 'main' : 'quiet'} attrs={{ 'data-vision': a.id }} onPress={() => act.note(a.id)}>{a.label}</ui.Button>)}>{p.note.text}</ui.Notice> : null}
        {list.length ? <ui.Suggest items={list.map((x) => ({ ...x, icon: <Icon markup={x.icon} /> }))} at={at} id="kit-suggest" onPick={pick} onPoint={setAt} /> : null}
        <input ref={files} type="file" multiple hidden onChange={(e) => { act.files([...e.target.files]); e.target.value = ''; }} />
        <ui.Box
          busy={p.running} dragging={p.dragging}
          top={p.quote ? <span style={{ ...row(6), width: '100%' }}><I.quote /><span style={{ ...cut, flex: 1 }}><T size="xs" tone="muted">{p.quote}</T></span><ui.IconButton size="sm" label={l.remove} title={l.remove} icon={<I.close />} onPress={act.unquote} /></span> : null}
          files={p.attachments.map((a) => <ui.File key={a.id} name={a.name} meta={a.meta} src={a.src} busy={a.status === 'loading'} error={a.status === 'error'} removeLabel={l.remove} onOpen={a.src ? () => act.open(a.id) : a.pasted ? () => act.inline(a.id) : undefined} onRemove={() => act.remove(a.id)} />)}
          field={{ ref: field, value: p.value, placeholder: p.placeholder, rows: 1, 'aria-label': l.prompt, 'aria-controls': list.length ? 'kit-suggest' : undefined, onChange: (e) => act.type(e.target.value), onFocus: act.focus, onKeyDown: keys }}
          start={(
            <>
              <Add p={p} act={act} attach={() => files.current.click()} />
              {p.modeSwitch ? <ui.Segmented small value={p.modeSwitch.value} options={p.modeSwitch.options} label={p.modeSwitch.label} onChange={(v) => v !== p.modeSwitch.value && act.tool('plan')} /> : null}
              {p.modes ? <ui.MenuButton label={p.modes.label} text={mode?.label} icon={<Icon markup={mode?.icon} />} groups={[{ items: p.modes.options.map((o) => ({ id: o.value, label: o.label, desc: o.description, icon: o.caution ? <ui.Text tone="warning"><Icon markup={o.icon} /></ui.Text> : <Icon markup={o.icon} />, checked: o.value === p.modes.value })) }]} onPick={act.policy} /> : null}
              {p.keep ? <Keep k={p.keep} act={act} /> : null}
            </>
          )}
          end={(
            <>
              {p.meter ? <Used p={p} act={act} /> : null}
              {p.models ? <span ref={key} data-composer-model=""><ui.MenuButton label={l.model} text={model?.label || l.model} icon={<Icon markup={model?.icon} />} groups={[...groups, ...(p.modelMore?.length ? [{ items: p.modelMore.map((m) => ({ id: m.id, label: m.label })) }] : [])]} onPick={act.model} /></span> : null}
              {p.effort ? <ui.MenuButton label={p.effort.label} text={p.effort.options.find((o) => o.value === p.effort.value)?.label} groups={[{ items: p.effort.options.map((o) => ({ id: o.value, label: o.label, checked: o.value === p.effort.value })) }]} onPick={act.effort} /> : null}
              {p.running ? <ui.IconButton kind={p.interject ? '' : 'main'} label={l.stop} title={l.stop} icon={<ui.Stop />} onPress={act.stop} /> : null}
              {!p.running || p.interject ? <ui.IconButton kind="main" label={l.send} title={l.send} disabled={!ready} icon={<ui.Send />} onPress={act.send} /> : null}
            </>
          )}
        />
        {p.line ? <Under x={p.line} act={act} /> : null}
        {p.hint ? <span data-testid="composer-hint" style={{ paddingInline: 12 }}><T size="xs" tone="muted">{p.hint}</T></span> : null}
        {p.picker && key.current ? <ui.Floating open box={key.current.getBoundingClientRect()} side="top" label={l.model} onClose={act.pickerClose} attrs={{ 'data-testid': 'model-selector-panel' }}><Models p={p.picker} act={act.picker} /></ui.Floating> : null}
      </Col>
    );
  }
  add('composer', ['Box', 'File', 'IconButton', 'Segmented', 'MenuButton', 'Popover', 'Floating', 'Suggest', 'Plus', 'Send', 'Stop', 'Text', 'Button'], part((p, act) => <Box p={p} act={act} />));
}
