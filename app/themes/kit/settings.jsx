// Settings: its frame, its cards and rows, and what the pages are made of.

import { useEffect, useRef, useState } from 'react';
import { fill } from './host.jsx';
import { boxOf, Col, commits, composing, cut, Grow, Icon, Row, row, toneOf, useTyped, words } from './shapes.jsx';

export function settings(ui, { part, region }, add) {
  /** A fold that nothing but the reader opens. */
  const Opens = ({ open, title, children }) => {
    const [shown, show] = useState(open);
    return <ui.Fold group open={shown} label={title} onToggle={() => show(!shown)}>{shown ? <Col gap={6}>{children}</Col> : null}</ui.Fold>;
  };
  const T = ui.Text;
  const I = ui.icons;
  /** A place that is a box of its own in a grid takes all of it. */
  const whole = (view, slots, inner = true) => {
    const base = slots ? region(view, slots, 'width:100%;height:100%;min-width:0') : part(view, { inline: true });
    return { ...base, draw(el, p, act) {
      // (Only a card of a grid: in a list each row would ask for all of it.)
      el.style.cssText = `display:block;min-width:0;width:100%${slots ? ';height:100%' : ''}`;
      base.draw(el, p, act);
      if (inner) fill(el);
    } };
  };

  function Frame({ p, act }) {
    const { nav } = p;
    const at = useRef(null);
    useEffect(() => {
      if (!p.open) return undefined;
      const id = requestAnimationFrame(() => at.current?.querySelector('input')?.focus({ preventScroll: true }));
      return () => cancelAnimationFrame(id);
    }, [p.open]);
    // Esc empties a search first; Prism hears the keys from the page, too late.
    useEffect(() => {
      const onKey = (e) => {
        const box = e.composedPath()[0];
        if (e.key !== 'Escape' || composing(e) || box.getAttribute?.('data-testid') !== 'settings-search' || !box.value) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        act.search('');
      };
      window.addEventListener('keydown', onKey, true);
      return () => window.removeEventListener('keydown', onKey, true);
    }, []);
    return (
      <div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
        <div ref={at} style={{ width: 232, flex: 'none', height: '100%', minHeight: 0 }}>
          <ui.Nav label={p.title} foot={nav.links.map((x) => <ui.NavItem key={x.url} icon={<I.out />} label={x.label} onPress={() => act.link(x.url)} />)} head={<Col><T size="lg" weight="semibold">{p.title}</T><div style={{ marginInline: `calc(-1 * ${ui.headInset || '0px'})` }}><ui.Search value={nav.query} label={nav.labels.search} placeholder={nav.labels.search} clearLabel={p.clearLabel} attrs={{ 'data-testid': 'settings-search', spellCheck: false, onKeyDown: (e) => !composing(e) && e.key === 'Enter' && act.first() }} onChange={act.search} /></div></Col>}>
            {nav.groups.map((g, i) => <ui.NavGroup key={i}>{g.map((x) => <ui.NavItem key={x.id} icon={<Icon markup={x.icon} />} label={x.label} active={x.id === p.tab} attrs={{ 'data-key': x.id }} onPress={() => act.select(x.id)} />)}</ui.NavGroup>)}
            {nav.empty ? <ui.NavGroup label={nav.empty} /> : null}
          </ui.Nav>
        </div>
        <ui.Line upright />
        <div style={{ position: 'relative', flex: 1, minWidth: 0, height: '100%', overflowY: 'auto' }}>
          <div style={{ position: 'absolute', top: 12, right: 12, zIndex: 2 }}><ui.IconButton label={p.closeLabel} title={p.closeLabel} icon={<I.close />} onPress={() => act.close()} /></div>
          <slot name="body" />
        </div>
      </div>
    );
  }
  const frame = region((p, act) => <Frame p={p} act={act} />, ['body'], 'flex:1 1 auto;min-height:0');
  add('settings-dialog', ['Nav', 'NavGroup', 'NavItem', 'Search', 'IconButton', 'Line'], { ...frame, draw(el, p, act) { frame.draw(el, p, act); fill(el); } });

  add('settings-card', ['Group'], region((p) => {
    const choices = p.items.some((x) => x.ui === 'theme-card' || x.ui === 'policy-card');
    // Prism's own title is written by the theme: its piece goes where nothing shows.
    return <><span hidden><slot name="title" /></span><ui.Group plain={choices} title={p.label ? <span data-testid="settings-card-title" style={p.hit ? { textDecoration: 'underline' } : undefined}>{p.label}</span> : null} desc={p.sub || undefined}><slot name="rest" /></ui.Group></>;
  }, ['title', ''], 'width:100%;min-width:0'));
  add('settings-row', ['Setting'], region((p) => (
    <ui.Setting icon={p.icon || p.items.some((x) => x.id && x.ui === 'icon') ? <slot name="icon" /> : null} title={p.plain ? p.label : <slot name="copy" />} desc={p.plain ? p.desc || undefined : undefined} control={<slot name="control" />} />
  ), ['icon', 'copy', 'control'], 'flex:1 1 auto;min-width:0'));

  const heading = { margin: 0, font: 'inherit' };
  add('page-heading', ['Text'], region((p) => (p.plain
    ? <Col gap={2}>{p.page ? <h3 style={heading}><T size="lg" weight="semibold">{p.heading}</T></h3> : <h3 style={heading}><T weight="semibold">{p.heading}</T></h3>}{p.desc ? <T size="xs" tone="muted">{p.desc}</T> : null}</Col>
    : <slot name="rest" />), ['']));
  add('list-label', ['Text'], region((p) => <Row gap={6}><Icon markup={p.icon} /><T size="xs" weight="medium" tone="muted">{p.heading}</T>{p.sub ? <T size="xs" mono tone="muted">{p.sub}</T> : null}</Row>));
  add('badge', ['Badge'], region((p) => (p.text ? <ui.Badge tone={p.tone || undefined} title={p.title || undefined}>{p.icon ? <><Icon markup={p.icon} /> </> : null}{p.text}</ui.Badge> : null), [], 'display:inline-flex;vertical-align:middle'));
  add('spinner', ['Spinner'], region(() => <ui.Spinner />, [], 'display:inline-flex;vertical-align:middle'));
  add('page-note', ['Text'], region((p) => <T size="xs" tone="muted">{p.plain ? p.words : <span style={{ display: 'block' }}><slot name="rest" /></span>}</T>, ['']));

  add('notice', ['Notice', 'Button'], region((p, act) => (p.rich ? <slot name="rest" /> : (
    <ui.Notice tone={p.level === 'attention' ? 'warning' : p.level} title={p.title} actions={p.items.filter((x) => x.text).map((x) => <ui.Button key={x.id} size="sm" kind={x.tag === 'A' ? 'link' : ''} disabled={x.disabled} onPress={() => act.press(x.id)}>{x.text}</ui.Button>)}>{p.lines.length ? p.lines.map((l, i) => <div key={i}>{l}</div>) : null}</ui.Notice>
  )), ['']));
  /** The accent colour: the theme's own, one of those offered, or any at all. */
  add('swatches', ['Button', 'IconButton'], part((p, act) => {
    const dot = (c) => <span aria-hidden="true" style={{ width: 16, height: 16, borderRadius: 99, background: c }} />;
    const other = p.value && !p.items.some((x) => x.id === p.value);
    return (
      <div role="group" aria-label={p.label} style={{ ...row(4), flexWrap: 'wrap' }}>
        <ui.Button size="sm" kind={p.value ? 'quiet' : ''} icon={dot(p.own)} attrs={{ 'aria-pressed': !p.value }} onPress={() => act.pick(null)}>{p.defaultLabel}</ui.Button>
        {p.items.map((x) => <ui.IconButton key={x.id} size="sm" label={x.name} title={x.name} active={x.id === p.value} icon={dot(x.color)} onPress={() => act.pick(x.id)} />)}
        {p.custom ? (
          <span style={{ position: 'relative', display: 'inline-flex' }}>
            <ui.IconButton size="sm" label={p.custom.label} title={p.custom.label} active={!!other} icon={other ? dot(p.value) : <I.plus />} attrs={{ tabIndex: -1, 'aria-hidden': true }} onPress={() => {}} />
            <input type="color" aria-label={p.custom.label} title={p.custom.label} value={other ? p.value : p.own?.startsWith('#') ? p.own : '#808080'} onChange={(e) => act.pick(e.target.value)} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, cursor: 'pointer' }} />
          </span>
        ) : null}
      </div>
    );
  }));

  // ── Choices ──
  const Colours = ({ list, tall }) => <span aria-hidden="true" style={{ display: 'flex', gap: tall ? 6 : 4, flex: 'none' }}>{list.map((c, i) => <span key={i} style={{ background: c, width: tall ? undefined : 14, flex: tall ? 1 : 'none', height: tall ? 24 : 14, borderRadius: tall ? 6 : 99, boxShadow: 'inset 0 0 0 1px rgb(128 128 128 / 0.3)' }} />)}</span>;
  add('theme-card', ['Choice'], whole((p, act) => (
    <ui.Choice
      selected={p.checked} attrs={{ 'data-value': p.data.value, 'data-testid': 'theme-card' }} onPress={() => act.press()}
      title={p.page ? p.heading : <span style={row(8)}><Colours list={p.colours} /><span style={cut}>{p.heading}</span></span>}
      media={p.page ? <div style={{ background: p.page, padding: '16px 12px' }}><Colours tall list={p.colours} /></div> : null}
    />
  )));
  add('policy-card', ['Choice'], whole((p, act) => <ui.Choice selected={p.checked} attrs={{ 'data-value': p.data.value, 'data-testid': 'policy-card' }} title={<span style={row(8)}><T tone={{ always_ask: 'success', dangerous_only: 'warning', never_ask: 'danger' }[p.tone]}><span style={{ display: 'flex' }}><Icon markup={p.icon} /></span></T>{p.heading}</span>} desc={<span style={{ display: 'block', paddingInlineStart: 24 }}>{p.desc}</span>} onPress={() => act.press()} />));

  // ── Rows of a page ──
  add('skill-roots', ['Fold', 'Button', 'Text'], region((p, act) => {
    const show = p.items.find((x) => x.data.skact === 'reveal');
    return (
      <div data-testid="skill-roots"><Opens open={p.open} title={p.title}>
        {p.roots.map((r) => <Row key={r.path}><span style={{ ...cut, flex: 1 }}><T size="xs" mono>{r.path}</T></span><T size="xs" tone="muted">{r.scope}</T></Row>)}
        <T size="xs" tone="muted">{p.desc}</T>
        {show ? <Row><ui.Button size="sm" disabled={show.disabled} onPress={() => act.press(show.id)}>{show.text}</ui.Button></Row> : null}
      </Opens></div>
    );
  }));
  add('skill-row', ['Item', 'Switch', 'IconButton'], region((p, act) => {
    const by = (k) => p.items.find((x) => x.data.skact === k);
    const [more, toggle] = [by('more'), by('toggle')];
    return <ui.Item icon={<I.skill />} title={p.heading} desc={p.desc || undefined} after={<>{more ? <ui.IconButton size="sm" label={more.label} title={more.label} icon={<I.more />} attrs={{ 'data-testid': 'skill-more' }} onPress={(e) => act.press(more.id, boxOf(e))} /> : null}{toggle ? <ui.Switch on={toggle.data.on === 'true'} label={p.heading} onChange={() => act.press(toggle.id)} /> : null}</>} />;
  }));
  /** An SSH host or an MCP server. What hangs under it (errors, a server's tools) stays Prism's. */
  const Host = ({ p, act }) => {
    const key = p.items.some((x) => x.data.hostact != null) ? 'hostact' : 'mcpact';
    const head = p.items.find((x) => x.ui === 'host-row');
    const mine = p.items.filter((x) => x.data[key] != null && x.parent === head?.id);
    const by = (k) => mine.find((x) => x.data[key] === k);
    const [expand, access, more, toggle] = ['expand', 'access', 'more', 'toggle'].map(by);
    const go = mine.filter((x) => /^(connect|disconnect|signin|signin-code|signin-copy|signin-cancel|token|restart)$/.test(x.data[key]));
    const press = (x) => (e) => act.press(x.id, boxOf(e));
    return (
      <>
        <span hidden><slot name="head" /></span>
        <div data-testid="settings-host"><ui.Item
          icon={<Icon markup={p.mark} />} title={p.heading} hint={p.about || p.target}
          desc={<span style={row(6)}>{p.busy ? <ui.Spinner /> : <ui.Dot tone={toneOf(p.tone)} />}<span style={{ flex: 'none' }}>{expand ? expand.label : p.state}</span><span style={cut} title={p.target}>· {p.target}</span>{p.about ? <span style={cut} title={p.about}>· {p.about}</span> : null}</span>}
          after={(
            <>
              {expand ? <ui.IconButton size="sm" label={expand.label} title={expand.label} icon={expand.open ? <I.up /> : <I.down />} attrs={{ 'aria-expanded': expand.open }} onPress={press(expand)} /> : null}
              {access ? <ui.Button size="sm" kind="quiet" title={access.title} attrs={{ 'data-testid': 'host-access-now', 'aria-label': access.label }} onPress={press(access)}>{access.text}<I.down /></ui.Button> : null}
              {go.map((x) => <ui.Button key={x.id} size="sm" kind={/^signin(-code)?$/.test(x.data[key]) ? 'main' : ''} disabled={x.disabled} attrs={{ 'data-act': x.data[key] }} onPress={press(x)}>{x.text}</ui.Button>)}
              {more ? <ui.IconButton size="sm" label={more.label} title={more.label} icon={<I.more />} attrs={{ 'data-testid': 'host-more' }} onPress={press(more)} /> : null}
              {toggle ? <ui.Switch on={toggle.data.on === 'true'} label={p.heading} onChange={() => act.press(toggle.id)} /> : null}
            </>
          )}
        /></div>
        <slot name="rest" />
      </>
    );
  };
  const HOST = ['Item', 'Dot', 'Switch', 'Button', 'IconButton', 'Spinner'];
  add('mcp-card', HOST, region((p, act) => <Host p={p} act={act} />, ['head', '']));
  add('host-card', HOST, region((p, act) => <Host p={p} act={act} />, ['head', '']));
  add('host-row', ['Item', 'Button'], region((p, act) => {
    if (!p.offer) return <slot name="rest" />;
    const link = p.items.find((x) => x.tag === 'A');
    const buttons = p.items.filter((x) => x !== link && (x.ui === 'button' || ['mcpact', 'hostact', 'skact', 'action'].some((k) => x.data[k] != null)));
    return (
      <ui.Item
        icon={p.mark ? <Icon markup={p.mark} /> : null} title={p.path || <>{p.heading}{p.from ? <> <ui.Badge>{p.from}</ui.Badge></> : null}</>} hint={p.path || p.line}
        desc={<>{p.line}{p.notes.map((n) => <span key={n} style={{ display: 'block' }}>{n}</span>)}</>}
        after={<>{link ? <ui.Button kind="link" onPress={() => act.press(link.id)}>{link.text}</ui.Button> : null}{buttons.map((x) => <ui.Button key={x.id} size="sm" disabled={x.disabled} onPress={(e) => act.press(x.id, boxOf(e))}>{x.text}</ui.Button>)}</>}
      />
    );
  }, ['']));
  add('connector-card', ['Card', 'Button', 'Dot', 'Spinner'], whole((p, act) => {
    const open = p.items.find((x) => x.data.cnact === 'open');
    const buttons = p.items.filter((x) => x.data.cnact != null && x.data.cnact !== 'open' && x.text);
    return (
      <ui.Card
        tall icon={<Icon markup={p.logo} />} title={p.heading} pressAttrs={{ 'data-testid': 'connector-open' }} onPress={open ? () => act.press(open.id) : undefined}
        foot={p.state || buttons.length ? <>{p.state ? <span style={row(6)}>{p.busy ? <ui.Spinner /> : <ui.Dot tone={toneOf(p.at)} />}<T size="xs" tone="muted">{p.state}</T></span> : null}<Grow />{buttons.map((x, i) => <ui.Button key={x.id} size="sm" kind={i ? 'quiet' : ''} disabled={x.disabled} onPress={(e) => act.press(x.id, boxOf(e))}>{x.text}</ui.Button>)}</> : null}
      ><T size="xs" tone="muted"><slot name="desc" /></T></ui.Card>
    );
  }, ['desc']));
  add('connector-page', ['Group', 'Setting', 'Switch', 'Button', 'Notice'], region((p, act) => (p.sections ? (
    <Col gap={20} data-testid="theme-connector">
      <div><ui.Button size="sm" kind="quiet" icon={<I.back />} attrs={{ 'data-cnact': 'back' }} onPress={() => act.press('back')}>{p.back}</ui.Button></div>
      <ui.Item icon={<Icon markup={p.logo} />} title={p.heading} desc={p.desc} after={<><ui.Button size="sm" attrs={{ 'data-cnact': 'disconnect' }} onPress={() => act.press('disconnect')}>{p.disconnect}</ui.Button><ui.Switch on={p.on} label={p.useLabel} onChange={() => act.press('toggle')} /></>} />
      <slot name="problem" />
      {p.access ? <ui.Notice tone="info" title={p.access.text} actions={p.access.actions.map((a) => <ui.Button key={a.do} size="sm" kind={a.main ? 'main' : 'quiet'} attrs={{ 'data-cnact': a.do }} onPress={() => act.press(a.do)}>{a.label}</ui.Button>)}>{p.access.code ? <ui.Code>{p.access.code}</ui.Code> : null}</ui.Notice> : null}
      {p.paused ? <ui.Notice tone="info" title={p.paused} /> : null}
      {p.sections.map((s) => <ui.Group key={s.title} title={s.title} foot={s.desc}>{s.tools.map((x) => <ui.Setting key={x.name} title={x.said} hint={x.name} desc={x.desc} control={<ui.Switch on={x.on} label={x.said} onChange={() => act.press('tool', x.name)} />} />)}</ui.Group>)}
    </Col>
  ) : null), ['problem']));
  add('about-hero', ['Badge', 'Button', 'Dot', 'Text'], region((p, act) => (p.app ? (
    <Row gap={20} wrap data-testid="about-hero">
      <div style={{ width: 96, height: 96, flex: 'none', display: 'flex' }} className="kit-logo"><Icon markup={p.logo} /></div>
      <Col>
        <T size="lg" weight="semibold">{p.app}</T><T tone="muted">{p.tagline}</T>
        <Row wrap><ui.Badge>{p.version}</ui.Badge>{p.status ? <span style={row(6)}>{p.status.tone === 'busy' ? <ui.Spinner /> : <ui.Dot tone={{ ok: 'success', new: 'info', warn: 'danger' }[p.status.tone]} />}<T size="xs" tone="muted">{p.status.text}</T></span> : null}</Row>
        <Row wrap>{p.update ? <ui.Button size="sm" kind={p.update.install ? 'main' : ''} busy={p.update.busy} icon={p.update.install ? <I.download /> : <I.redo />} attrs={{ 'data-testid': 'about-update' }} onPress={() => act.update()}>{p.update.label}</ui.Button> : null}<span style={{ marginInlineStart: p.update ? 0 : -10 }}><ui.Button size="sm" kind="quiet" onPress={() => act.releases()}>{p.releases}<I.out /></ui.Button></span></Row>
      </Col>
    </Row>
  ) : null)));

  // ── Providers ──
  add('provider-row', ['Item', 'Dot', 'Spinner'], whole((p, act) => <ui.Item active={!!p.active} hint={p.title} icon={<Icon markup={p.logo} />} title={p.heading} desc={<T size="xs" tone={{ warn: 'warning', bad: 'danger', err: 'danger' }[p.tone] || 'muted'}>{p.line}</T>} end={p.busy ? <ui.Spinner /> : p.tone ? <ui.Dot tone={toneOf(p.tone)} /> : null} attrs={{ 'data-pid': p.data.pid }} onPress={() => act.press()} />, null, false));
  add('provider-list-head', ['Text', 'IconButton'], region((p, act) => {
    const b = p.items.find((x) => x.data.pv === 'add');
    return <Row style={{ paddingInlineStart: 8 }}><span style={{ ...cut, flex: 1 }}><T size="lg" weight="semibold">{p.text}</T></span>{b ? <ui.IconButton size="sm" label={b.label} title={b.label} icon={<I.plus />} onPress={() => act.press(b.id)} /> : null}</Row>;
  }));
  function Find({ p, act }) {
    return <ui.Search value={p.value} label={p.placeholder} placeholder={p.placeholder} clearLabel={p.clear} onChange={act.change} />;
  }
  add('provider-search', ['Search'], whole((p, act) => <Find p={p} act={act} />, null, false));
  add('provider-add', ['Button', 'Kbd'], whole((p, act) => <ui.Button size="sm" wide icon={<I.plus />} attrs={{ 'data-testid': 'provider-add' }} onPress={() => act.press()}>{p.text.replace(/\s*⌘K$/, '')} <ui.Kbd>⌘K</ui.Kbd></ui.Button>, null, false));

  const when = (view) => region((p, act) => (p.pid ? view(p, act) : null));
  const Note = ({ tone = 'muted', children, ...rest }) => <span style={{ overflowWrap: 'anywhere' }} {...rest}><T size="xs" tone={tone}>{children}</T></span>;
  const Wide = ({ children }) => <Col gap={6} style={{ width: 'min(380px, 48vw)' }}>{children}</Col>;
  /** A field that keeps what is typed until it is left. */
  function Kept({ value, onCommit, onInput, ...rest }) {
    const [text, type] = useTyped(value, onInput);
    return <ui.Input value={text} onChange={type} {...rest} attrs={{ autoComplete: 'off', spellCheck: false, ...commits(value, onCommit), ...rest.attrs }} />;
  }
  add('provider-head', ['Item', 'Dot', 'Badge', 'Button', 'Spinner'], when((p, act) => (
    <div data-testid="provider-head"><ui.Item
      icon={<Icon markup={p.logo} />} title={<span data-testid="provider-title">{p.title}</span>}
      desc={<span style={{ ...row(6), flexWrap: 'wrap' }}>{p.tone === 'busy' ? <ui.Spinner /> : <ui.Dot tone={toneOf(p.tone)} />}<span>{[p.status, ...p.bits].join(' · ')}</span>{p.badges.map((b) => <ui.Badge key={b.label} tone={b.ok ? 'success' : 'danger'}>{b.label}</ui.Badge>)}{p.model}</span>}
      after={<><ui.Button size="sm" icon={<I.redo />} disabled={p.checking} attrs={{ 'data-pv': 'refresh' }} onPress={() => act.click('refresh')}>{p.labels.refresh}</ui.Button><ui.Button size="sm" disabled={p.checking} title={p.labels.fullTip} attrs={{ 'data-pv': 'full' }} onPress={() => act.click('full')}>{p.labels.full}</ui.Button></>}
    /></div>
  )));
  function Key({ k, labels, act }) {
    const [text, setText] = useState('');
    if (k.fromEnv) return <Note>{words(ui, k.fromEnv)}</Note>;
    const save = (v = text) => { if (v.trim()) { act.saveKey(v); setText(''); } };
    return (
      <>
        <Row><div style={{ flex: 1, minWidth: 0 }}><ui.Input secret peek={[labels.show, labels.hide]} value={text} label={labels.key} placeholder={k.placeholder} onChange={setText} attrs={{ autoComplete: 'off', spellCheck: false, 'data-testid': 'provider-key', onKeyDown: (e) => e.key === 'Enter' && !composing(e) && save(), onPaste: (e) => { const v = e.clipboardData.getData('text'); if (v.trim().length > 8) { e.preventDefault(); save(v); } } }} /></div><ui.Button size="sm" busy={k.busy} attrs={{ 'data-testid': 'provider-key-save' }} onPress={() => save()}>{k.verify}</ui.Button></Row>
        <Row wrap>{k.stored ? <><Note>{k.stored}</Note><ui.Button size="sm" kind="quiet" attrs={{ 'data-testid': 'provider-key-remove' }} onPress={() => act.click('remove-key')}>{k.remove}</ui.Button></> : null}{k.url ? <ui.Button kind="link" onPress={() => act.open(k.url)}>{k.get}</ui.Button> : null}</Row>
        {k.envMissing ? <Note tone="warning">{words(ui, k.envMissing)}</Note> : null}
      </>
    );
  }
  add('provider-connection', ['Group', 'Setting', 'Input', 'Select', 'Segmented', 'Button'], when((p, act) => {
    const l = p.labels;
    const line = (title, children) => <ui.Setting title={title} control={<Wide>{children}</Wide>} />;
    const pick = (field, x, label) => <ui.Select label={label} value={x.value} options={x.options} onChange={(v) => act.change(field, v)} />;
    const warnings = p.warnings?.map((w) => <Note key={w.code} tone="warning" data-code={w.code}>{words(ui, w.text)}</Note>);
    const result = <>{p.urlError ? <Note tone="danger" data-code={p.urlError.code}>{p.urlError.title} {words(ui, p.urlError.hint)}</Note> : null}{p.url ? <Note>→ {p.url}</Note> : null}{warnings}</>;
    return (
      <div data-testid="provider-connection"><ui.Group>
        {p.self ? (
          <>
            {p.location ? line(l.location, <ui.Segmented label={l.location} value={p.location.value} options={p.location.options} onChange={(v) => act.click('loc', { loc: v })} />) : null}
            {line(l.host, <>{p.host.cloud ? <ui.Input value={p.host.cloud} label={l.host} onChange={() => {}} attrs={{ readOnly: true }} /> : <Row><div style={{ flex: 1, minWidth: 0 }}><Kept value={p.host.host} label={l.host} placeholder={p.host.placeholder} attrs={{ readOnly: p.host.readOnly, 'data-testid': 'provider-host' }} onInput={(v) => act.input('host', v)} onCommit={(v) => act.change('host', v)} /></div><div style={{ width: 84, flex: 'none' }}><Kept value={p.host.port} label={l.port} placeholder={l.port} attrs={{ inputMode: 'numeric', 'data-testid': 'provider-port' }} onInput={(v) => act.input('port', v)} onCommit={(v) => act.change('port', v)} /></div>{p.host.canApply ? <ui.Button size="sm" onPress={() => act.click('apply-host')}>{l.apply}</ui.Button> : null}</Row>}{result}{p.help ? <Note>{words(ui, p.help)}</Note> : null}</>)}
            {line(l.key, p.key ? <Key k={p.key} labels={l} act={act} /> : <Note>{l.noKey}</Note>)}
          </>
        ) : (
          <>
            {p.format ? line(l.format, pick('format', p.format, l.format)) : null}
            {p.baseUrl != null ? line(l.baseUrl, <><Kept value={p.baseUrl} label={l.baseUrl} attrs={{ 'data-testid': 'provider-url' }} onInput={(v) => act.input('url', v)} onCommit={(v) => act.change('url', v)} />{result}</>) : null}
            {p.variant ? line(l.variant, pick('variant', p.variant, l.variant)) : null}
            {p.endpoint ? line(l.endpoint, <><Note>{p.endpoint}</Note>{warnings}</>) : null}
            {p.key ? line(l.key, <Key k={p.key} labels={l} act={act} />) : null}
          </>
        )}
      </ui.Group></div>
    );
  }));
  function Failure({ e, act, actions }) {
    const [open, setOpen] = useState(false);
    return (
      <div data-testid="provider-error" data-code={e.code}><ui.Notice tone="warning" title={e.title} actions={[e.link ? <ui.Button key="l" size="sm" onPress={() => act.open(e.link.href)}>{e.link.label}</ui.Button> : null, e.detail ? <ui.Button key="d" size="sm" kind="quiet" attrs={{ 'aria-expanded': open }} onPress={() => setOpen(!open)}>{e.details}</ui.Button> : null, actions].filter(Boolean)}>
        {e.hint ? <div>{words(ui, e.hint)}</div> : null}{open ? <ui.Pre>{e.detail}</ui.Pre> : null}
      </ui.Notice></div>
    );
  }
  add('provider-alert', ['Notice', 'Button', 'Pre'], when((p, act) => <Failure e={p} act={act} />));
  const CAPS = ['tools', 'vision', 'reasoning'];
  const Caps = ({ caps, labels }) => <span style={{ ...row(4), flexWrap: 'wrap' }}>{CAPS.filter((k) => caps[k]).map((k) => <ui.Badge key={k}>{labels[k]}</ui.Badge>)}</span>;
  const state = (c) => (c.state === 'mixed' ? 'mixed' : c.state === 'true');
  function Sync({ s, p, act }) {
    if (s.busy) return <Row><ui.Spinner /><Note>{s.busy}</Note></Row>;
    if (s.error) return <Failure e={s.error} act={act} actions={<ui.Button key="c" size="sm" onPress={() => act.click('sync-cancel')}>{s.close}</ui.Button>} />;
    return (
      <div data-testid="sync-preview"><ui.Card title={s.title} desc={s.summary} foot={<><Grow /><ui.Button size="sm" kind="quiet" onPress={() => act.click('sync-cancel')}>{s.cancel}</ui.Button><ui.Button size="sm" kind="main" disabled={!s.canApply} attrs={{ 'data-testid': 'sync-apply' }} onPress={() => act.click('sync-apply')}>{s.apply}</ui.Button></>}>
        {s.nothing ? <Note>{s.nothing}</Note> : null}
        {s.added.length ? <><Note>{s.addedTitle}</Note><Col gap={4} style={{ maxHeight: 256, overflowY: 'auto' }}>{s.added.map((m) => <Row key={m.id}><ui.Check on={m.picked} label={m.id} attrs={{ 'data-model': m.id }} onChange={() => act.click('sync-pick', { model: m.id })} /><span style={{ ...cut, flex: 1 }}><T size="xs" mono>{m.id}</T></span><Note>{m.ctx}</Note><Caps caps={m.caps} labels={p.capLabels} /></Row>)}</Col>{s.more ? <Note>{s.more}</Note> : null}</> : null}
        {s.removed.length ? <><Note>{s.removedTitle}</Note>{s.removed.map((id) => <Note key={id}>− {id}</Note>)}</> : null}
      </ui.Card></div>
    );
  }
  add('provider-models', ['Group', 'Table', 'Check', 'Search', 'Segmented', 'Badge', 'Empty', 'Card'], when((p, act) => {
    const e = p.empty;
    const rows = p.groups.flatMap((g) => [
      ...(g.vendor == null ? [] : [{ id: `g-${g.vendor}`, group: true, cells: [<ui.Check on={state(g.check)} label={`${g.name} · ${g.check.tip}`} onChange={() => act.click('toggle-all', { vendor: g.vendor })} />, <span style={row(8)}><Icon markup={g.logo} />{g.name} {g.count}</span>, '', ''] }]),
      ...g.rows.map((m) => ({
        id: m.id, on: m.enabled, onPress: () => act.click('toggle-model', { model: m.id }), attrs: { 'data-model': m.id },
        cells: [
          <ui.Check on={m.enabled} label={m.id} onChange={() => act.click('toggle-model', { model: m.id })} />,
          <span style={row(8)} title={m.title}><Icon markup={m.logo} /><span style={col0}><span style={cut}>{m.pretty || m.name}</span>{m.pretty ? <T size="xs" mono tone="muted">{m.name}</T> : null}</span>{m.loaded ? <span title={m.loadedTip}><ui.Dot tone="success" /></span> : null}</span>,
          <span title={m.ctxTip}><T size="xs" mono tone={m.low ? 'warning' : undefined}>{m.ctx}</T></span>,
          <span style={{ ...row(4), width: 'max-content' }}><Caps caps={m.caps} labels={p.capLabels} />{m.unverified ? <ui.Badge tone="warning" title={p.unverifiedTip}>{p.unverified}</ui.Badge> : null}{m.note ? <Note>{m.note}</Note> : null}</span>,
        ],
      })),
    ]);
    return (
      <Col data-testid="provider-models">
        <ui.Group title={p.title}>
          <Row wrap style={{ paddingBlock: 10 }}>
            {p.loading ? <><ui.Spinner /><Note>{p.loading}</Note></> : <ui.Segmented small label={p.title} value={p.filter.value} options={p.filter.options} onChange={(v) => act.click('mfilter', { filter: v })} />}
            <Grow /><div style={{ width: 176 }}><ui.Search value={p.query} label={p.search} placeholder={p.search} clearLabel={p.clear} attrs={{ 'data-testid': 'provider-model-search' }} onChange={act.search} /></div>
            <ui.Button size="sm" icon={<I.redo />} disabled={p.syncBusy} title={p.syncTip} attrs={{ 'data-testid': 'provider-sync' }} onPress={() => act.click('sync')}>{p.sync}</ui.Button>
          </Row>
          {p.preview ? <Sync s={p.preview} p={p} act={act} /> : null}
          {rows.length ? <ui.Table label={p.title} head={[p.check ? <ui.Check on={state(p.check)} label={p.check.tip} attrs={{ 'data-testid': 'provider-check-all' }} onChange={() => act.click('toggle-all')} /> : '', ...p.columns]} rows={rows} /> : null}
          {p.showAll ? <Row style={{ justifyContent: 'center', paddingBlock: 8 }}><ui.Button size="sm" kind="quiet" attrs={{ 'data-testid': 'provider-show-all' }} onPress={() => act.click('show-all')}>{p.showAll}</ui.Button></Row> : null}
          {e?.loading ? <Row style={{ justifyContent: 'center', padding: 24 }}><ui.Spinner /></Row> : null}
          {e && !e.loading ? <ui.Empty title={e.title} body={e.sub} action={e.action ? <ui.Button size="sm" attrs={{ 'data-pv': e.pv }} onPress={() => act.click(e.pv, e.filter ? { filter: e.filter } : {})}>{e.action}</ui.Button> : null} /> : null}
        </ui.Group>
        {p.low ? <ui.Notice tone="warning" title={words(ui, p.low)} /> : null}
      </Col>
    );
  }));
  const Sampling = ({ m, s, act }) => (
    <Col gap={12} data-testid="samp-panel" style={{ paddingBlock: 8 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
        {s.fields.map((f) => <div key={f.key} data-field={f.key}><ui.Field label={f.label} note={f.key} hint={f.desc}><Kept value={f.value} label={f.label} placeholder={f.placeholder} attrs={{ inputMode: f.inputMode }} onCommit={(v) => act.change('samp', v, { model: m, key: f.key })} /></ui.Field></div>)}
      </div>
      <ui.Field label={s.prompt.label} hint={s.prompt.desc}><Kept area rows={2} value={s.prompt.value} label={s.prompt.label} placeholder={s.prompt.placeholder} onCommit={(v) => act.change('samp-prompt', v, { model: m })} /></ui.Field>
      <Row style={{ justifyContent: 'space-between' }}><Note>{s.note}</Note>{s.clear ? <ui.Button size="sm" kind="quiet" onPress={() => act.click('samp-clear', { model: m })}>{s.clear}</ui.Button> : null}</Row>
    </Col>
  );
  add('provider-advanced', ['Fold', 'Group', 'Setting', 'Input', 'Field', 'Badge', 'Button'], when((p, act) => {
    const o = p.overrides;
    const line = (x, field, area) => <ui.Setting title={x.label} control={<Wide><Kept area={area} rows={area ? 2 : undefined} value={x.value} label={x.label} placeholder={x.placeholder} attrs={{ 'data-testid': `provider-${field}` }} onCommit={(v) => act.change(field, v)} />{x.help ? <Note>{x.help}</Note> : null}</Wide>} />;
    return (
      <ui.Fold group open={p.open} icon={<I.settings />} label={p.title} desc={p.sub} onToggle={() => act.click('adv')}>
        {p.open ? (
          <div data-testid="provider-advanced"><Col gap={12}>
            <ui.Group>{line(p.display, 'name')}{line(p.headers, 'headers', true)}{p.webTools ? line(p.webTools, 'web-tools') : null}{p.env ? line(p.env, 'env') : null}</ui.Group>
            <ui.Group title={o.label} foot={o.rows.length ? o.help : undefined}>
              {o.rows.length ? o.rows.map((r) => (
                <div key={r.id} data-override={r.id} style={{ paddingBlock: 8 }}>
                  <Row wrap>
                    <span style={{ ...cut, flex: '1 1 160px' }} title={r.id}><T size="xs" mono>{r.id}</T></span>
                    <div style={{ width: 96 }}><Kept value={r.context} label={`${r.id} ${o.ctxTip}`} placeholder={r.placeholder} onCommit={(v) => act.change('ov-ctx', v, { model: r.id })} /></div>
                    {r.caps.map((c) => <ui.Button key={c.cap} size="sm" kind={c.on === 'auto' ? 'quiet' : ''} title={o.capTip} attrs={{ 'data-cap': c.cap, 'data-state': c.on }} onPress={() => act.click('ov-cap', { model: r.id, cap: c.cap })}>{c.label} {c.text}</ui.Button>)}
                    <ui.Button size="sm" kind="quiet" title={r.sampling.tip} attrs={{ 'data-testid': 'samp-toggle', 'aria-expanded': r.sampling.open }} onPress={() => act.click('samp-toggle', { model: r.id })}>{r.sampling.label}{r.sampling.count ? <ui.Badge>{r.sampling.count}</ui.Badge> : null}{r.sampling.open ? <I.up /> : <I.down />}</ui.Button>
                  </Row>
                  {r.sampling.open ? <Sampling m={r.id} s={r.sampling} act={act} /> : null}
                </div>
              )) : <div style={{ paddingBlock: 10 }}><Note>{o.none}</Note></div>}
            </ui.Group>
            <ui.Group><ui.Setting title={p.remove.label} desc={p.remove.help} control={<ui.Button size="sm" kind="danger" icon={<I.trash />} attrs={{ 'data-pv': 'delete' }} onPress={() => act.click('delete')}>{p.remove.label}</ui.Button>} /></ui.Group>
          </Col></div>
        ) : null}
      </ui.Fold>
    );
  }));
  add('onboarding-card', ['Card', 'Button'], region((p, act) => (
    <div data-testid="onboarding-card"><ui.Card
      icon={p.mark ? <Icon markup={p.mark} /> : null} title={p.heading} desc={p.sub || undefined}
      foot={<Col><Row wrap>{p.items.filter((x) => x.text).map((x) => {
        const out = x.data.pv === undefined && x.data.ok === undefined;
        return <ui.Button key={x.id} size="sm" kind={x.data.pv === 'cg-continue' || x.data.ok !== undefined ? 'main' : x.data.pv === 'cg-signout' ? 'danger' : out ? 'link' : ''} disabled={x.disabled} attrs={{ 'data-pv': x.data.pv }} onPress={() => act.press(x.id)}>{x.text}</ui.Button>;
      })}</Row>{p.fine ? <Note>{p.fine}</Note> : null}</Col>}
    >
      {p.points.map((x) => <Row key={x}><ui.Mark state="done" /><T>{x}</T></Row>)}
      {p.account ? <Note>{p.account}</Note> : null}
    </ui.Card></div>
  )));
}
const col0 = { display: 'flex', flexDirection: 'column', minWidth: 0 };
