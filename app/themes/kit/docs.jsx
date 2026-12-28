// The Documents place: its list, tabs and tools, and what stands beside a note and under it. What is pressed carries
// Prism's own `data-dv` (…): clicks, keys, menus and dragging stay the page's (js/docs-view.js). The note itself is
// Prism's editor in every theme.

import { fill, zh } from './host.jsx';
import { Col, composing, cut, Grow, Icon, Row, row } from './shapes.jsx';

export function docs(ui, { part, region }, add, Strip) {
  const T = ui.Text;
  const I = ui.icons;
  const dv = (x) => ({ 'data-dv': x.dv, 'data-path': x.path || undefined, 'data-testid': x.id || undefined, 'aria-haspopup': x.menu ? 'menu' : undefined });
  const Tools = ({ items }) => items.map((x) => <ui.IconButton key={x.dv} size="sm" label={x.label} title={x.label} active={x.pressed || undefined} icon={<Icon markup={x.icon} />} attrs={dv(x)} />);
  /** As high as the bar it stands in. */
  const bar = (view) => { const base = region(view, [], 'width:100%;height:100%;min-width:0'); return { ...base, draw(el, p, act) { base.draw(el, p, act); fill(el); } }; };
  /** Words, with what was looked for in them. */
  const Marked = ({ of }) => of.map((x, i) => (x.on ? <mark key={i} style={{ background: 'none', color: 'inherit', fontWeight: 600 }}>{x.text}</mark> : x.text));

  add('docs-start', ['Choice', 'Text'], region((p) => (
    <Col gap={20} style={{ width: '100%', maxWidth: 480, margin: 'auto' }}>
      <Col gap={8}><h1 style={{ margin: 0 }}><T size="2xl" weight="semibold">{p.heading}</T></h1><T size="sm" tone="muted">{p.body}</T></Col>
      <Col gap={8}>{p.choices.map((x) => <ui.Choice key={x.dv} title={<span style={row(8)}><Icon markup={x.icon} />{x.label}</span>} desc={x.desc || undefined} attrs={{ 'data-dv': x.dv, role: 'button', 'aria-checked': undefined }} />)}</Col>
    </Col>
  )));
  add('docs-head', ['IconButton', 'Text'], bar((p) => <Row gap={2} style={{ height: '100%' }}><span style={{ ...cut, flex: 1 }}><T size="md" weight="semibold">{p.heading}</T></span><Tools items={p.tools} /></Row>));
  add('docs-search', ['Search'], region((p, act) => (
    <Row gap={8}>
      <div style={{ flex: 1, minWidth: 0 }}><ui.Search value={p.query} label={p.placeholder} placeholder={p.placeholder} clearLabel={p.clear} attrs={{ ...(act.type ? { onKeyDown: (e) => { if (!composing(e) && ['Enter', 'Escape'].includes(e.key) && act.key(e.nativeEvent || e)) { e.preventDefault(); e.stopPropagation(); } } } : { 'data-dv-q': '' }), spellCheck: false }} onChange={act.type || ((v) => v === '' && act.clear())} /></div>
      {p.note ? <T size="xs" tone="muted">{p.note}</T> : null}
    </Row>
  )));

  const Line = ({ x, more }) => {
    const label = x.titleParts ? <Marked of={x.titleParts} /> : x.title;
    // How deep it lies; a note stands under its folder's name, not under the arrow.
    const pad = 16 * x.depth + (x.key.startsWith('f-') && x.kind !== 'dir' ? 16 : 0);
    if (x.kind === 'more') return <div style={{ paddingInlineStart: pad }}><ui.NavItem label={x.title} attrs={{ 'data-dv': 'more-rows', 'data-path': x.path }} /></div>;
    return (
      <div className="dv-row" data-key={x.key} data-path={x.path} data-kind={x.kind} style={{ position: 'relative', paddingInlineStart: pad }}>
        <ui.NavItem
          active={x.current} title={x.tip}
          icon={x.kind === 'dir' ? <span style={row(4)}><span style={{ display: 'inline-flex', transition: 'transform .15s', transform: x.open ? 'rotate(90deg)' : undefined }}><I.right /></span><Icon markup={x.icon} /></span> : <Icon markup={x.icon} />}
          label={x.snippet ? <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><span style={cut}>{label}</span></span> : label}
          end={x.count || x.sub || null}
          attrs={{ 'data-dv-hit': '', 'data-dv': x.kind === 'dir' ? 'toggle' : 'open', 'data-path': x.path, 'data-line': x.line || undefined, 'aria-expanded': x.kind === 'dir' ? !!x.open : undefined }}
          more={{ label: more, icon: <I.more />, attrs: { 'data-dv': 'menu', 'data-path': x.path, 'aria-haspopup': 'menu', tabIndex: -1 } }}
        />
        {x.snippet ? <div data-dv="open" data-path={x.path} data-line={x.line || undefined} style={{ cursor: 'pointer', padding: `0 ${ui.navInset || '8px'} 6px calc(${ui.navInset || '8px'} + 24px)`, overflow: 'hidden', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2 }}><T size="xs" tone="muted"><Marked of={x.snippet} /></T></div> : null}
      </div>
    );
  };
  add('docs-rows', ['NavList', 'NavGroup', 'NavItem'], region((p) => (
    <ui.NavList>
      {p.none ? <div style={{ padding: '16px 8px' }}><T size="sm" tone="muted">{p.none}</T></div> : null}
      {p.groups.map((g) => <ui.NavGroup key={g.id} label={g.label || undefined}>{g.rows.map((x) => <Line key={x.key} x={x} more={p.moreLabel} />)}</ui.NavGroup>)}
    </ui.NavList>
  )));

  add('docs-bar', ['Tabs', 'IconButton', 'Text'], bar((p, act) => {
    const now = p.tabs.find((x) => x.active)?.id || '';
    return (
      <Row gap={4} style={{ height: '100%', width: '100%' }}>
        <Strip at={now}>
          <Row gap={2}>
            <ui.Tabs label={p.label} value={now} onChange={act.tab} onClose={act.close} closeLabel={zh() ? '關閉' : 'Close'} items={p.tabs.map((x) => ({ value: x.id, name: x.name, icon: <Icon markup={x.icon} />, attrs: { 'data-tab': x.id, title: x.title || undefined }, label: <span style={{ ...row(6), maxWidth: 190 }}><span style={cut}>{x.name}</span>{x.where ? <span style={{ ...cut, opacity: 0.6, maxWidth: 80 }}>{x.where}</span> : null}{x.unsaved && ui.Dot ? <ui.Dot tone="warning" /> : null}</span> }))} />
            <ui.IconButton size="sm" label={p.newTab} title={p.newTab} icon={<I.plus />} attrs={{ 'data-dv': 'tab-new', 'data-testid': 'docs-tab-new' }} />
          </Row>
        </Strip>
        {p.state ? <span role="status" style={{ flex: 'none', paddingInline: 6 }}><T size="xs" tone={p.warn ? 'warning' : 'muted'}>{p.state}</T></span> : null}
        <Tools items={p.tools} />
      </Row>
    );
  }));

  add('docs-empty', ['Empty', 'Button'], region((p) => <ui.Empty icon={<Icon markup={p.icon} />} title={p.body} action={<ui.Button size="sm" kind="main" icon={<I.plus />} attrs={{ 'data-dv': 'new' }}>{p.action}</ui.Button>} />));
  add('docs-alert', ['Notice', 'Button'], region((p) => <ui.Notice tone="warning" title={p.heading} actions={p.acts.map((x) => <ui.Button key={x.dv} size="sm" kind={x.main ? 'main' : ''} attrs={{ 'data-dv': x.dv }}>{x.label}</ui.Button>)}>{p.body || null}</ui.Notice>));

  const Back = ({ rows }) => <ui.Rows>{rows.map((x, i) => <ui.Item key={i} icon={x.title ? <I.file /> : <span style={{ width: 16 }} />} title={x.title || <Marked of={x.snippet} />} desc={x.title ? <Marked of={x.snippet} /> : undefined} hint={x.path} attrs={{ 'data-dv': 'open', 'data-path': x.path, 'data-line': x.line }} />)}</ui.Rows>;
  add('docs-links', ['Rows', 'Item', 'Line', 'Button'], region((p) => (
    <Col gap={12} style={{ paddingTop: 48 }}>
      <ui.Line />
      {p.back ? <Col gap={6}><T size="xs" weight="medium" tone="muted">{p.back.label}</T><Back rows={p.back.rows} /></Col> : null}
      {p.named ? <Col gap={6}><div style={{ marginInlineStart: -8 }}><ui.Button size="sm" kind="quiet" icon={p.named.open ? <I.down /> : <I.right />} attrs={{ 'data-dv': 'named', 'aria-expanded': p.named.open }}>{p.named.label}</ui.Button></div>{p.named.open ? <Back rows={p.named.rows} /> : null}</Col> : null}
    </Col>
  )));

  // ── Beside a note ──
  add('docs-side-tabs', ['Segmented'], bar((p, act) => <Row style={{ height: '100%' }}><ui.Segmented small value={p.value} options={p.options} onChange={act.choose} /></Row>));
  add('docs-outline', ['NavList', 'NavItem', 'Text'], region((p) => (p.none ? <div style={{ padding: 8 }}><T size="sm" tone="muted">{p.none}</T></div> : (
    <ui.NavList><ui.NavGroup>{p.rows.map((x) => <div key={x.i} style={{ paddingInlineStart: 14 * x.depth }}><ui.NavItem label={x.text} title={x.text} active={x.current} attrs={{ 'data-i': x.i, 'aria-current': x.current || undefined }} /></div>)}</ui.NavGroup></ui.NavList>
  ))));
  add('docs-near', ['Segmented', 'Button', 'Text'], bar((p, act) => <Row gap={8} style={{ height: '100%' }}><T size="xs" tone="muted">{p.label}</T><ui.Segmented small label={p.about} value={String(p.value)} options={[1, 2, 3].map((n) => ({ value: String(n), label: String(n) }))} onChange={(v) => act.far(+v)} /><Grow /><ui.Button size="sm" kind="quiet" onPress={() => act.map()}>{p.map}</ui.Button></Row>));
  add('docs-map-foot', ['Button', 'IconButton', 'Text'], region((p, act) => (
    <Row gap={6} style={{ width: '100%', minHeight: 47 }}>
      <Row gap={2} wrap style={{ flex: 1, paddingBlock: 6 }}>{p.groups.map((g) => <span key={g.id} onPointerEnter={() => act.point(g.id)} onPointerLeave={() => act.point(null)} style={{ opacity: g.on ? 1 : 0.5 }}><ui.Button size="sm" kind="quiet" title={p.hint} attrs={{ 'aria-pressed': g.on, 'data-group': g.id }} icon={<span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: '50%', boxSizing: 'border-box', ...(g.ring ? { border: `1.4px solid ${g.colour}` } : { background: g.colour }) }} />} onPress={() => act.toggle(g.id)}><span style={{ textDecoration: g.on ? undefined : 'line-through' }}>{g.label}</span><T size="xs" tone="muted">{g.count}</T></ui.Button></span>)}</Row>
      <T size="xs" tone="muted">{p.count}</T>
      {p.zooms.map((x) => <ui.IconButton key={x.id} size="sm" label={x.label} title={x.label} icon={<Icon markup={x.icon} />} onPress={() => act.zoom(x.id)} />)}
    </Row>
  )));
}
