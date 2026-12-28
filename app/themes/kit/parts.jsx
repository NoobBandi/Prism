// Prism's parts, written once over a small set of components (`ui`, see
// README.md): a theme says which of its own components each of them is. A part
// whose components a theme hasn't got is left out, and Prism draws it.

import { useEffect, useRef, useState } from 'react';
import { fill } from './host.jsx';
import { useAside } from './aside.js';
import { box } from './box.jsx';
import { forms } from './forms.jsx';
import { lines } from './lines.jsx';
import { pages } from './pages.jsx';
import { panels } from './panels.jsx';
import { settings } from './settings.jsx';
import { ago, boxOf, composing, cut, drag, Icon, row, useTyped } from './shapes.jsx';
import { talk } from './talk.jsx';
import { work } from './work.jsx';

export { Icon };

/** The theme's components, with what every part needs of them seen to once. */
function ready(ui) {
  const { Command, Search, Select } = ui;
  const NONE = '\u2060'; // (libraries take an empty value for nothing chosen)
  const out = (v) => (v === '' ? NONE : v);
  return {
    ...ui,
    Command: Command && function Typed({ query, onQuery, ...rest }) {
      const [text, type] = useTyped(query, onQuery);
      return <Command {...rest} query={text} onQuery={type} />;
    },
    Search: Search && function Typed({ value, onChange, ...rest }) {
      const [text, type] = useTyped(value, onChange);
      return <Search {...rest} value={text} onChange={type} />;
    },
    Select: Select && (({ value, options, onChange, ...rest }) => (options.some((o) => o.value === '')
      ? <Select {...rest} value={out(value)} options={options.map((o) => ({ ...o, value: out(o.value) }))} onChange={(v) => onChange(v === NONE ? '' : v)} />
      : <Select {...rest} value={value} options={options} onChange={onChange} />)),
  };
}

export function parts(theme, { part, region }) {
  const ui = ready(theme);
  const out = {};
  /** `needs`: the components without which the theme has no such part. */
  const add = (name, needs, made) => { if (needs.every((n) => ui[n])) out[name] = made; };

  // ── The controls of a page ──
  add('select', ['Select'], part((p, act) => <ui.Select {...p} onChange={act.change} />));
  add('segmented', ['Segmented'], part((p, act) => <ui.Segmented {...p} onChange={act.change} />));
  add('toggle', ['Switch'], part((p, act) => <ui.Switch on={p.on} disabled={p.disabled} label={p.label} onChange={act.toggle} />));
  add('number', ['Number'], part((p, act) => <ui.Number {...p} onChange={act.change} />));
  add('press', ['Button'], part((p, act) => (
    <ui.Button kind={p.kind === 'person' ? '' : p.kind} size="sm" wide={p.wide} busy={p.busy} disabled={p.disabled} title={p.title || undefined} icon={!p.iconLast && !p.busy && p.icon ? <Icon markup={p.icon} /> : null} onPress={act.press}>
      {p.label}
      {p.note ? <span style={{ opacity: 0.6 }}>{p.note}</span> : null}
      {p.iconLast ? <Icon markup={p.icon} /> : null}
    </ui.Button>
  )));

  // ── What floats ──
  add('menu', ['Menu'], part((p, act) => (
    <ui.Menu open={p.open} box={p.box} align={p.align} focus={p.focus} items={p.items.map((it) => (it === 'sep' ? it : { ...it, desc: it.desc ? <span style={{ display: 'block', maxWidth: 280, whiteSpace: 'normal' }}>{it.desc}</span> : undefined, icon: <Icon markup={it.icon} /> }))} onPick={act.pick} onClose={act.close} />
  )));
  function Ask({ p, act }) {
    const aside = useAside();
    const [text, setText] = useState(p.value || '');
    useEffect(() => { if (p.open) setText(p.value || ''); }, [p.open]);
    // The field has the focus, whatever the library's dialog gives it to (over another dialog too).
    const field = useRef(null);
    useEffect(() => {
      if (!p.open || p.kind !== 'prompt') return;
      let id = requestAnimationFrame(() => { id = requestAnimationFrame(() => { const el = field.current?.querySelector('input'); el?.focus(); el?.select(); }); });
      return () => cancelAnimationFrame(id);
    }, [p.open]);
    const buttons = p.kind === 'choice'
      ? [<ui.Button key="no" kind="quiet" attrs={{ 'data-close': '' }} onPress={act.cancel}>{p.cancel}</ui.Button>, ...p.choices.map((c) => <ui.Button key={c.id} kind={c.primary ? 'main' : ''} attrs={{ 'data-choice': c.id, autoFocus: c.focus || undefined }} onPress={() => act.choose(c.id)}>{c.label}</ui.Button>)]
      : [
        <ui.Button key="no" attrs={{ 'data-close': '' }} onPress={act.cancel}>{p.cancel}</ui.Button>,
        <ui.Button key="ok" kind={p.danger ? 'danger' : 'main'} attrs={{ 'data-ok': '' }} onPress={() => act.ok(text)}>{p.confirm}</ui.Button>,
      ];
    return (
      <ui.Dialog open={p.open && !aside} alert={p.kind === 'confirm'} title={p.title} body={p.body} closeText={p.closeText} footer={buttons} onClose={act.cancel}>
        {p.note ? <ui.Text tone="muted" size="sm">{p.note}</ui.Text> : null}
        {p.kind === 'prompt' ? <div ref={field}><ui.Input value={text} placeholder={p.placeholder} label={p.title} attrs={{ autoFocus: true, 'data-testid': 'prompt-input', onKeyDown: (e) => { if (composing(e)) return; if (e.key === 'Enter') { e.preventDefault(); act.ok(text); } if (e.key === 'Escape') act.cancel(); } }} onChange={setText} /></div> : null}
      </ui.Dialog>
    );
  }
  add('dialog', ['Dialog', 'Button', 'Input', 'Text'], part((p, act) => <Ask p={p} act={act} />));
  add('toasts', ['Toast'], part((p, act) => (
    <div role="status" aria-live="polite" style={{ display: 'flex', flexDirection: 'column', gap: 8, width: 356, maxWidth: 'calc(100vw - 32px)' }} onPointerEnter={() => act.hold(true)} onPointerLeave={() => act.hold(false)}>
      {p.items.map((x) => <ui.Toast key={x.id} level={x.level === 'attention' ? 'warning' : x.level} attrs={{ 'data-testid': x.testid, 'data-id': x.id }} action={x.open || null} onAction={() => act.open(x.id)}>{x.text}</ui.Toast>)}
    </div>
  )));
  add('search', ['Command'], part((p, act) => (
    <ui.Command
      query={p.query} placeholder={p.labels.placeholder} title={p.labels.title} busy={p.busy} empty={p.emptyText} hints={[['↑↓', p.moveText], ['↵', p.openText]]}
      rows={p.rows.map((r) => ({ ...r, icon: <Icon markup={r.icon} />, detail: r.snippet ? <>{r.snippet.you ? `${p.youText} ` : ''}{r.snippet.before}<b>{r.snippet.mark}</b>{r.snippet.after}</> : r.sub }))}
      onQuery={act.query} onPick={act.choose} onClose={act.close}
    />
  )));

  // ── The frame ──
  const bar = (c, icon, run, id) => c && <span style={row(0)}><ui.IconButton label={c.label} title={c.tip || c.label} active={!!c.active} icon={<Icon markup={icon || c.icon} />} attrs={{ 'data-testid': id }} onPress={run} />{c.badge ? <ui.Text size="xs" tone="muted">{c.badge}</ui.Text> : null}</span>;
  add('title-bar', ['IconButton', 'Button'], region((p, act) => (
    <div {...drag} style={{ ...row(4), position: 'relative', height: 'var(--pr-top-h, 44px)', padding: '0 12px 0 14px' }}>
      <span style={{ ...row(2), flex: 'none', paddingLeft: document.documentElement.dataset.shell === 'tauri' ? 70 : 0 }}>
        {bar(p.toggleSidebar, '', act.toggleSidebar, 'sidebar-toggle')}
        {bar(p.search, '', act.search, 'titlebar-search')}
      </span>
      {/* Over the page's middle, not the window's: the panel at its side doesn't count. */}
      <div {...drag} style={{ ...row(8), position: 'absolute', insetBlock: 0, left: 'var(--pr-side-col, 0px)', right: 0, justifyContent: 'center', paddingInline: 'min(340px, 28%)', pointerEvents: 'none' }}>
        {p.project ? <span style={{ pointerEvents: 'auto' }}><ui.Button kind="quiet" size="sm" title={p.project.tip} icon={<Icon markup={p.project.icon} />} onPress={act.project}>{p.project.label}</ui.Button></span> : null}
        {p.project ? <span aria-hidden="true" style={{ opacity: 0.4 }}>/</span> : null}
        <span {...drag} style={cut}><ui.Text size="sm" weight="medium">{p.title}</ui.Text></span>
        {p.running && ui.Badge ? <ui.Badge tone="info">{p.running}</ui.Badge> : null}
      </div>
      <span {...drag} style={{ flex: 1 }} />
      {ui.Badge ? p.pills.map((x) => <ui.Badge key={x.text} tone={x.level} title={x.tip}>{x.text}</ui.Badge>) : null}
      {p.cost ? <ui.Button kind="quiet" size="sm" icon={<Icon markup={p.cost.icon} />} onPress={act.usage}>{p.cost.text}</ui.Button> : null}
      {p.panels ? <>{bar(p.workbench, '', act.workbench, 'workbench-toggle')}{bar(p.inspector, '', act.inspector, 'inspector-toggle')}</> : null}
    </div>
  ), [], 'grid-column:1/-1;width:100%;height:100%;min-width:0'));

  function Chats({ rows, p, act, ask }) {
    const l = p.labels;
    if (p.select && ui.Check) {
      return rows.map((r) => (
        <div key={r.id} title={r.running ? p.labels.running : r.tip || r.title} style={{ ...row(8), minHeight: 29, padding: `0 ${ui.navInset || '8px'}`, opacity: r.running ? 0.5 : 1, cursor: 'default' }} onClick={r.running ? undefined : () => act.select(r.id)}>
          <ui.Check on={!!r.selected} label={r.title} attrs={{ disabled: r.running || undefined }} onChange={() => act.select(r.id)} />
          <span style={{ ...cut, flex: 1 }}><ui.Text size="sm">{r.title}</ui.Text></span>
        </div>
      ));
    }
    return rows.map((r) => (
      <ui.NavItem
        key={r.id} active={r.active} title={r.tip || r.title} attrs={{ 'data-testid': 'conversation-row-sidebar', 'data-id': r.id }}
        end={r.running ? <ui.Spinner /> : r.kw ? <span title={r.kw.label} aria-label={r.kw.label}><Icon markup={r.kw.icon} /></span> : ago(r.time)} label={r.title}
        onPress={(e) => (p.select || e?.metaKey ? act.select(r.id) : r.kind === 'image' ? act.openImage(r.id) : act.open(r.id))}
        onContextMenu={(e) => {
          // (Prism's own menu of the page is not to see it too.)
          e.preventDefault();
          e.stopPropagation();
          if (r.kind === 'image') { if (!r.fresh) ask(at(e.clientX, e.clientY), [{ id: 'delete', label: l.deleteImage, icon: ui.icons?.trash?.(), danger: true, run: () => act.removeImage(r.id) }]); } else act.menu(r.id, e.clientX, e.clientY);
        }}
        more={r.kind === 'image'
          ? (r.fresh ? null : { label: l.deleteImage, icon: ui.icons?.trash?.(), onPress: () => act.removeImage(r.id) })
          : { label: l.more, icon: ui.icons?.more?.(), onPress: (e) => { const b = boxOf(e); act.menu(r.id, b.left, b.bottom + 4); } }}
        checked={p.select ? !!r.selected : null}
      />
    ));
  }
  const at = (x, y) => ({ x, y, width: 0, height: 0 });
  function Side({ p, act }) {
    const l = p.labels;
    const [menu, setMenu] = useState({ open: false, box: at(0, 0), items: [] });
    const ask = (box, items) => setMenu({ open: true, box, items });
    const close = () => setMenu((m) => ({ ...m, open: false }));
    const I = ui.icons || {};
    const ofProject = (x) => [
      { id: 'chat', label: l.newProjectChat, icon: I.edit?.(), run: () => act.projectChat(x.id) },
      { id: 'page', label: l.openProject, icon: I.out?.(), run: () => act.projectPage(x.id) },
      { id: 'edit', label: l.editProject, icon: I.sliders?.(), run: () => act.editProject(x.id) },
      'sep',
      { id: 'remove', label: l.removeProject, icon: I.trash?.(), danger: true, run: () => act.removeProject(x.id) },
    ];
    const choose = { label: l.select, icon: I.steps?.(), onPress: () => act.select(null) };
    // What can be chosen among some conversations; all of them, or none again.
    const free = (rows) => rows.filter((r) => !r.running);
    const all = (rows, name) => (free(rows).length && act.selectMany ? { label: `${free(rows).every((r) => r.selected) ? l.selectNone : l.selectAll}${name ? ` · ${name}` : ''}`, icon: I.check?.(), onPress: () => act.selectMany(free(rows).map((r) => r.id)) } : null);
    const head = [{ id: '', ...p.newChat, run: act.newChat }, ...p.places.map((x) => ({ ...x, run: () => act.place(x.id) }))];
    if (p.collapsed) {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, height: '100%', padding: '8px 0' }}>
          {head.map((x) => <ui.IconButton key={x.id} label={x.label} title={x.label} active={!!x.active} icon={<Icon markup={x.icon} />} onPress={x.run} />)}
          <span style={{ flex: 1 }} />
          <ui.IconButton label={p.settings.label} title={p.settings.label} icon={<Icon markup={p.settings.icon} />} attrs={{ 'data-testid': 'settings-button' }} onPress={act.settings} />
        </div>
      );
    }
    return (
      <ui.Nav
        label={p.title}
        head={<ui.Text size="lg" weight="semibold">{p.title}</ui.Text>}
        // (While conversations are chosen: what to do with them, in the place of Settings, as in Prism's own.)
        foot={p.select
          ? <div style={{ ...row(6), paddingInline: 4 }}><span style={{ ...cut, flex: 1 }}><ui.Text size="xs" tone="muted">{(l.selected || '{n}').replace('{n}', p.select.count)}</ui.Text></span><ui.Button size="sm" kind="danger" disabled={!p.select.count} attrs={{ 'data-testid': 'select-delete' }} onPress={act.selectDelete}>{l.selectDelete}</ui.Button><ui.Button size="sm" onPress={act.selectDone}>{l.done}</ui.Button></div>
          : <ui.NavItem icon={<Icon markup={p.settings.icon} />} label={p.settings.label} active={p.settings.active} end={p.settings.kbd} attrs={{ 'data-testid': 'settings-button' }} onPress={act.settings} />}
      >
        <ui.NavGroup>
          {head.map((x) => <ui.NavItem key={x.id} icon={<Icon markup={x.icon} />} label={x.label} active={!!x.active} end={x.kbd || (x.live ? <ui.Spinner /> : null)} onPress={x.run} />)}
        </ui.NavGroup>
        {p.pinned?.length ? <ui.NavGroup label={l.pinned} action={p.select ? all(p.pinned) : null}><Chats rows={p.pinned} p={p} act={act} ask={ask} /></ui.NavGroup> : null}
        {p.projects.length ? (
          <ui.NavGroup label={l.projects} action={{ label: l.newProject, onPress: act.newProject }}>
            {p.projects.map((x) => (
              <ui.NavItem key={x.id} icon={<Icon markup={x.icon || p.places.find((q) => q.id === 'projects')?.icon} />} label={x.name} title={x.tip} open={x.open} end={x.running ? <ui.Spinner /> : x.rows.length || ''} onPress={() => act.toggleProject(x.id)}
                onContextMenu={(e) => { if (p.select || !ui.Menu || e.defaultPrevented) return; e.preventDefault(); e.stopPropagation(); ask(at(e.clientX, e.clientY), ofProject(x)); }}
                more={p.select ? all(x.rows, x.name) : ui.Menu ? { label: l.more, icon: I.more?.(), onPress: (e) => { const b = boxOf(e); ask({ x: b.left, y: b.top, width: b.width, height: b.height }, ofProject(x)); } } : null}
              >
                {!x.open ? null : x.rows.length ? (
                  <>
                    {/* (The open conversation is always there, however old.) */}
                    <Chats rows={x.showAll ? x.rows : x.rows.filter((r, i) => i < x.preview || r.active)} p={p} act={act} ask={ask} />
                    {x.rows.length > x.preview && !p.query ? <ui.NavItem label={x.showAll ? l.showLess : (l.showAll || '{n}').replace('{n}', x.rows.length)} onPress={() => act.showAll(x.id)} /> : null}
                  </>
                ) : <span style={{ padding: `4px ${ui.navInset || '8px'}` }}><ui.Text size="sm" tone="muted">{l.noProjectChats}</ui.Text></span>}
              </ui.NavItem>
            ))}
          </ui.NavGroup>
        ) : null}
        {p.chats.map((g, i) => <ui.NavGroup key={g.id} label={g.label} action={p.select ? all(g.rows) : !i ? choose : null}><Chats rows={g.rows} p={p} act={act} ask={ask} /></ui.NavGroup>)}
        {!p.chats.length ? <ui.NavGroup label={l.chats} action={!p.select && (p.pinned?.length || p.projects.some((x) => x.rows.length)) ? choose : null}><span style={{ padding: `4px ${ui.navInset || '8px'}` }}><ui.Text size="sm" tone="muted">{p.empty || l.noChats}</ui.Text></span></ui.NavGroup> : null}
        {p.images && (p.images.length || !p.query) ? (
          <ui.NavGroup label={l.images}>
            {p.works ? <ui.NavItem label={p.works.label} active={!!p.works.active} attrs={{ 'data-testid': 'image-works-button' }} onPress={() => act.works()} /> : null}
            {p.images.length ? p.images.map((g) => <Chats key={g.id} rows={g.rows} p={{ ...p, select: null }} act={act} ask={ask} />) : <span style={{ padding: `4px ${ui.navInset || '8px'}` }}><ui.Text size="sm" tone="muted">{l.noImages}</ui.Text></span>}
          </ui.NavGroup>
        ) : null}
        {p.update && ui.Notice ? (
          <div data-testid="update-card" data-status={p.update.status} style={{ marginTop: 'auto', paddingBottom: 8 }}>
            <ui.Notice tone={p.update.error ? 'error' : 'info'} title={p.update.title} actions={p.update.busy ? null : [<ui.Button key="go" size="sm" kind="main" title={p.update.error || undefined} onPress={() => act.update()}>{p.update.line}</ui.Button>, <ui.Button key="later" size="sm" kind="quiet" onPress={() => act.updateLater()}>{l.updateLater}</ui.Button>]}>
              {p.update.busy ? (p.update.percent != null && ui.Meter ? <ui.Meter label={p.update.line} value={p.update.percent} text={`${p.update.percent}%`} /> : p.update.line) : null}
            </ui.Notice>
          </div>
        ) : null}
        {ui.Menu ? <ui.Menu open={menu.open} box={menu.box} align="start" items={menu.items} onPick={(id) => { close(); menu.items.find((x) => x.id === id)?.run(); }} onClose={close} /> : null}
      </ui.Nav>
    );
  }
  const side = region((p, act) => <Side p={p} act={act} />, [], 'width:100%;height:100%;min-width:0');
  add('sidebar', ['Nav', 'NavGroup', 'NavItem', 'IconButton', 'Text', 'Spinner'], { ...side, draw(el, p, act) { side.draw(el, p, act); fill(el); } });

  // ── Small pieces ──
  add('emptyState', ['Empty'], part((p) => <ui.Empty icon={<Icon markup={p.icon} />} title={p.title} body={p.hint} />));
  add('inspectorTabs', ['Tabs'], part((p, act) => <ui.Tabs value={p.value} items={p.items.map((x) => ({ value: x.id, label: x.label, icon: <Icon markup={x.icon} />, count: x.count, attrs: { 'data-testid': `insp-tab-${x.id}` } }))} compact onChange={act.tab} />));
  add('modeSwitch', ['Segmented'], part((p, act) => <ui.Segmented value={p.value} options={p.options} label={p.label} onChange={act.change} />));
  add('home', ['Text'], region((p) => (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, textAlign: 'center' }}>
      <slot name="mark" />
      {p.firstRun ? null : <><ui.Text size="2xl" weight="semibold">{p.greeting}</ui.Text><ui.Text tone="muted">{p.sub}</ui.Text></>}
    </div>
  ), ['mark']));

  if (ui.glyphs) out.icon = lines(ui.glyphs, ui.wrap);
  for (const more of [box, talk, work, settings, pages, forms, panels]) more(ui, { part, region }, add);
  return { ...out, ...ui.parts?.({ part, region, Icon }) };
}
