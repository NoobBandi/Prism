// Projects, groups and images.

import { useEffect, useRef, useState } from 'react';
import { zh } from './host.jsx';
import { boxOf, Col, composing, cut, Grow, Icon, lane, Row, row, toneOf, useTall } from './shapes.jsx';

export function pages(ui, { region }, add) {
  const T = ui.Text;
  const I = ui.icons;
  const below = (e) => { const r = boxOf(e); return [r.left, r.bottom + 4]; };
  const Title = ({ title, desc, children }) => <Row wrap style={{ justifyContent: 'space-between' }}><Col gap={2} style={{ flex: '1 1 200px' }}><T size="2xl" weight="semibold">{title}</T>{desc ? <T tone="muted">{desc}</T> : null}</Col><Row>{children}</Row></Row>;
  const Work = ({ tone, children }) => <ui.Badge tone={tone === 'waiting' ? 'warning' : 'info'}>{children}</ui.Badge>;
  const Where = ({ x }) => <span title={x.tip} style={row(8)}><span style={cut}><T size="xs" mono tone="muted">{x.path}</T></span>{x.branch ? <span style={row(4)}><I.branch /><T size="xs" tone="muted">{x.branch}</T></span> : null}</span>;
  const Chat = ({ c, act }) => <ui.Item icon={c.work === 'running' ? <ui.Spinner /> : c.group ? <I.users /> : <I.chat />} title={c.title} end={c.work ? <Work tone={c.work}>{c.workLabel}</Work> : c.ago} attrs={{ 'data-testid': 'project-chat' }} onPress={() => act.openThread(c.id)} />;

  // ── Projects ──
  add('projects-page', ['Card', 'Item', 'Rows', 'Button', 'IconButton', 'Search', 'Segmented', 'Empty', 'Group', 'Badge'], region((p, act) => {
    const l = p.labels;
    return (
      <Col gap={20}>
        <Title title={p.title}>{p.sort ? <ui.Segmented small label={l.sort} value={p.sort.value} options={p.sort.options} onChange={act.sort} /> : null}<ui.Button kind="main" size="sm" icon={<I.plus />} attrs={{ 'data-testid': 'project-add' }} onPress={() => act.add()}>{l.new}</ui.Button></Title>
        {p.search.show ? <ui.Search value={p.search.query} label={l.search} placeholder={l.search} clearLabel={l.clear} attrs={{ 'data-testid': 'project-search' }} onChange={act.search} /> : null}
        {p.empty ? <ui.Empty icon={<I.folder />} title={p.empty.title} body={p.empty.body} /> : null}
        {p.noMatch ? <ui.Empty title={p.noMatch} action={<ui.Button size="sm" onPress={() => act.search('')}>{l.clear}</ui.Button>} /> : null}
        {p.projects.length ? (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(17rem, 1fr))', gap: 12 }}>
            {p.projects.map((x) => (
              <ui.Card
                key={x.id} tall title={x.name} desc={x.description || undefined} attrs={{ 'data-testid': 'project-card', onContextMenu: (e) => { e.preventDefault(); e.stopPropagation(); act.menu(x.id, e.clientX, e.clientY); } }}
                pressAttrs={{ 'data-testid': 'project-open' }} onPress={() => act.open(x.id)}
                action={<>{x.pinned ? <span title={l.pinned}><I.pin /></span> : null}<ui.IconButton size="sm" label={l.more} title={l.more} icon={<I.more />} onPress={(e) => act.menu(x.id, ...below(e))} /></>}
                foot={<>{x.status ? <Work tone={x.status.tone}>{x.status.text}</Work> : null}<span style={{ whiteSpace: 'nowrap', flex: '1 0 auto', maxWidth: '100%' }}><T size="xs" tone="muted">{[x.countText, x.ago].filter(Boolean).join(' · ')}</T></span><ui.Button size="sm" kind="quiet" icon={<I.plus />} attrs={{ 'data-testid': 'project-new-chat' }} onPress={() => act.newChat(x.id)}>{l.newChat}</ui.Button></>}
              >
                <Where x={x} />
                {x.chats.length ? <ui.Rows>{x.chats.map((c) => <Chat key={c.id} c={c} act={act} />)}</ui.Rows> : <T size="xs" tone="muted">{l.noChats}</T>}
              </ui.Card>
            ))}
          </div>
        ) : null}
        {p.recent.length ? <ui.Group title={l.recent}>{p.recent.map((r) => <div key={r.path} data-testid="project-recent"><ui.Item icon={<I.history />} title={r.name} hint={r.path} desc={`${r.place} · ${r.meta}`} after={<ui.Button size="sm" onPress={() => act.use(r.path)}>{l.add}</ui.Button>} /></div>)}</ui.Group> : null}
      </Col>
    );
  }));
  add('project-page', ['Group', 'Item', 'Setting', 'Switch', 'Button', 'IconButton', 'Dot'], region((p, act) => {
    const l = p.labels;
    const chats = p.showAll ? p.chats : p.chats.slice(0, p.preview);
    const quiet = (text, run) => <ui.Button size="sm" kind="quiet" onPress={run}>{text}</ui.Button>;
    return (
      <Col gap={20}>
        <div style={{ marginInlineStart: -10 }}><ui.Button size="sm" kind="quiet" icon={<I.back />} attrs={{ 'data-testid': 'project-back' }} onPress={() => act.back()}>{l.back}</ui.Button></div>
        <Col><Title title={p.title} desc={p.description}><ui.IconButton label={l.pin} title={l.pin} active={p.pinned} icon={<I.pin />} attrs={{ 'data-testid': 'project-pin' }} onPress={() => act.pin()} /><ui.IconButton label={l.more} title={l.more} icon={<I.more />} attrs={{ 'data-testid': 'project-more' }} onPress={(e) => act.menu(...below(e))} /></Title><Where x={p} /></Col>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, alignItems: 'flex-start' }}>
          <Col gap={20} style={{ flex: '999 1 420px' }}>
            <div style={{ position: 'relative', zIndex: 2 }}><slot name="composer" /></div>
            {p.active.length ? <div data-testid="project-active"><ui.Group title={l.active}>{p.active.map((c) => <Chat key={c.id} c={c} act={act} />)}</ui.Group></div> : null}
            {p.chats.length || !p.active.length ? <ui.Group title={`${l.chats}${p.chats.length ? ` ${p.chats.length}` : ''}`}>{chats.length ? chats.map((c) => <Chat key={c.id} c={c} act={act} />) : <ui.Empty title={l.noChats} />}</ui.Group> : null}
            {p.chats.length > p.preview ? <div>{quiet(p.showAll ? l.showLess : l.showAll, () => act.toggleChats())}</div> : null}
          </Col>
          <Col gap={20} style={{ flex: '1 1 250px' }}>
            <div data-testid="project-instructions"><ui.Group title={l.instructions} action={quiet(l.editInstructions, () => act.editInstructions())} foot={l.agentsHint}><div style={{ paddingBlock: 10, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 280, overflowY: 'auto' }}><T tone={p.instructions ? undefined : 'muted'}>{p.instructions || l.noInstructions}</T></div></ui.Group></div>
            {p.hosts.length ? <div data-testid="project-hosts"><ui.Group title={l.hosts} action={quiet(l.manageHosts, () => act.manageHosts())} foot={l.hostsHint}>{p.hosts.map((h) => <ui.Setting key={h.id} icon={<ui.Dot tone={toneOf(h.tone)} />} title={h.label} desc={h.target} control={<ui.Switch on={h.on} label={h.label} onChange={() => act.toggleHost(h.id)} />} />)}</ui.Group></div> : null}
          </Col>
        </div>
      </Col>
    );
  }, ['composer']));

  // ── Groups ──
  /** A group's picture, else up to four of its members on one tile. (Prism hands its own face over as markup.) */
  const Face = ({ avatar, members = [], size = 36 }) => {
    const src = /<img[^>]*\ssrc="([^"]+)"/.exec(avatar || '')?.[1];
    if (src) return <ui.Avatar square size={size} src={src} text="" />;
    const some = members.slice(0, 4);
    if (some.length < 2) return <ui.Avatar size={size} text={some[0]?.name || some[0]?.id || '?'} colour={some[0]?.color} />;
    const one = Math.floor(size * 0.38);
    return <span aria-hidden="true" data-testid="group-tile" style={{ width: size, height: size, flex: 'none', display: 'flex', flexWrap: 'wrap', gap: size * 0.06, placeContent: 'center', justifyContent: 'center' }}>{some.map((m) => <ui.Avatar key={m.id} size={one} text={size > 44 ? m.name || m.id : ''} colour={m.color} busy={m.working} />)}</span>;
  };
  const said = (x) => (x?.kind === 'need' || x?.kind === 'working' ? <span style={{ display: 'flex' }}><ui.Badge tone={x.kind === 'need' ? 'warning' : 'info'}>{x.text}</ui.Badge></span> : x?.from ? `${x.from}：${x.text}` : x?.text);
  add('groups-list', ['Item', 'Avatar', 'IconButton'], region((p, act) => (
    <Col style={{ height: '100%' }}>
      <Row style={{ padding: '14px 12px 6px 16px' }}>
        <span style={{ ...cut, flex: 1 }}><T size="lg" weight="semibold">{p.title}</T></span>
        {p.pauseAll ? <ui.IconButton size="sm" label={p.pauseAll.label} title={p.pauseAll.tip} icon={p.pauseAll.stopped ? <I.play /> : <I.pause />} attrs={{ 'data-testid': 'kw-pause-all', 'data-stopped': p.pauseAll.stopped }} onPress={() => act.pauseAll()} /> : null}
        <ui.IconButton size="sm" label={p.labels.new} title={p.labels.new} icon={<I.plus />} attrs={{ 'data-testid': 'group-new' }} onPress={() => act.create()} />
      </Row>
      <Col gap={2} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 8px 8px' }}>
        {p.groups.map((g) => <ui.Item key={g.id} active={g.active} icon={<Face avatar={g.avatar} members={g.faces} />} title={g.name} desc={said(g.preview)} end={g.time} attrs={{ 'data-testid': 'group-row', 'data-id': g.id }} onPress={() => act.open(g.id)} />)}
      </Col>
    </Col>
  ), [], 'height:100%;width:100%;min-width:0'));
  add('room-header', ['Avatar', 'Button', 'IconButton'], region((p, act) => (p.labels ? (
    <Row style={{ padding: '8px 14px' }}>
      <Face size={32} avatar={p.avatar} members={p.members} />
      <Col gap={0} style={{ flex: 1 }}><span><ui.Button size="sm" kind="link" title={p.labels.info} attrs={{ 'data-testid': 'group-title', 'aria-expanded': p.panelOpen }} onPress={() => act.panel()}>{p.title}</ui.Button></span><span data-live={p.live} style={cut}><T size="xs" tone="muted">{p.sub}</T></span></Col>
      <slot name="keep" />
      <ui.Button size="sm" kind={p.panelOpen ? '' : 'quiet'} title={p.labels.info} icon={<I.users />} attrs={{ 'data-testid': 'group-faces', 'aria-pressed': p.panelOpen, 'aria-label': p.labels.members }} onPress={() => act.panel()}>{p.members.length}</ui.Button>
      {p.canExport ? <ui.IconButton size="sm" label={p.labels.export} title={p.labels.export} icon={<I.download />} attrs={{ 'data-testid': 'group-export' }} onPress={() => act.export()} /> : null}
      <ui.IconButton size="sm" label={p.labels.settings} title={p.labels.settings} icon={<I.settings />} attrs={{ 'data-testid': 'group-edit' }} onPress={() => act.settings()} />
    </Row>
  ) : null), ['keep']));
  /** A line that is only read until it is pressed; Enter or leaving keeps it, Esc takes it back. */
  function Line({ value, placeholder, title, size, max, id, onCommit }) {
    const [text, setText] = useState(null);
    if (text === null) return <ui.Button size="sm" kind="quiet" title={title} attrs={{ 'data-testid': id }} onPress={() => setText(value || '')}><T size={size} weight={size ? 'semibold' : undefined} tone={value ? undefined : 'muted'}>{value || placeholder}</T></ui.Button>;
    const done = (keep) => { setText(null); if (keep && text !== value) onCommit(text); };
    return <ui.Input value={text} label={title} placeholder={placeholder} onChange={setText} attrs={{ autoFocus: true, maxLength: max, spellCheck: false, 'data-testid': id, onBlur: () => done(true), onKeyDown: (e) => { if (composing(e)) return; if (e.key === 'Enter') { e.preventDefault(); done(true); } if (e.key === 'Escape') { e.stopPropagation(); done(false); } } }} />;
  }
  function Choose({ s, act }) {
    const options = s.options.map((o) => ({ value: String(o.value), label: o.label, desc: o.sub }));
    const value = String(s.value ?? '');
    if (!options.some((o) => o.value === value)) options.unshift({ value, label: s.text });
    const [own, setOwn] = useState(null);
    if (s.custom) options.push({ value: '\0own', label: s.custom.label });
    if (s.other) options.push({ value: '\0folder', label: s.other });
    return (
      <Col gap={4}>
        <ui.Select label={s.label} value={value} options={options} onChange={(v) => (v === '\0own' ? setOwn('') : v === '\0folder' ? act.chooseFolder() : act.pick(s.id, v))} />
        {own !== null ? <ui.Input value={own} label={s.custom.label} placeholder={s.custom.label} onChange={setOwn} attrs={{ autoFocus: true, inputMode: 'decimal', onBlur: () => { if (+own >= s.custom.min) act.pick(s.id, own); setOwn(null); }, onKeyDown: (e) => { if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); e.target.blur(); } } }} /> : null}
        {s.hint ? <T size="xs" tone="muted">{s.hint}</T> : null}
      </Col>
    );
  }
  add('room-rail', ['Avatar', 'Group', 'Item', 'Select', 'Field', 'Button', 'MenuButton', 'Input'], region((p, act) => {
    const l = p.labels;
    if (!l) return null;
    return (
      <Col gap={20} style={{ minHeight: '100%', padding: 16, boxSizing: 'border-box' }} aria-label={l.info}>
        {p.peek ? <div style={{ alignSelf: 'flex-end' }}><ui.IconButton size="sm" label={l.close} title={l.close} icon={<I.close />} onPress={() => act.close()} /></div> : null}
        <Col gap={6} style={{ alignItems: 'center', textAlign: 'center' }}>
          <Face size={64} avatar={p.avatar} members={p.members} />
          <span data-testid="group-icon"><ui.MenuButton label={l.icon} text={l.icon} groups={[{ items: [{ id: 'pick', label: l.iconPick, icon: <I.image /> }, { id: 'ai', label: l.iconAi, icon: <I.skill /> }, ...(p.hasIcon ? [{ id: 'faces', label: l.iconFaces, icon: <I.users /> }] : [])] }]} onPick={act.icon} /></span>
          <Line value={p.title} size="md" title={l.rename} max={60} id="group-name" onCommit={act.setName} />
          <Line value={p.description} placeholder={l.addDesc} title={l.editDesc} max={140} id="group-desc" onCommit={act.setDescription} />
          <T size="xs" tone="muted">{l.count}</T>
        </Col>
        <div data-testid="group-members"><ui.Group title={l.members} action={<ui.Button size="sm" kind="quiet" icon={<I.plus />} disabled={!p.canAdd} attrs={{ 'data-testid': 'group-add-member' }} onPress={() => act.addMember()}>{l.addMember}</ui.Button>}>
          {p.members.map((m) => (
            <Col key={m.id} gap={6} data-testid="group-member-row" style={{ paddingBlock: 6 }}>
              <div style={{ marginInline: `calc(-1 * ${ui.inset || '8px'})` }}><ui.Item icon={<ui.Avatar size={28} text={m.name} colour={m.color} busy={m.working} />} title={<span style={row(6)}><span style={cut}>{m.name}</span>{m.lead ? <ui.Badge>{l.lead}</ui.Badge> : null}</span>} desc={m.role} hint={l.editMember} onPress={() => act.editMember(m.index)} /></div>
              <div title={m.modelTip}><ui.Select label={`${l.changeModel} · ${m.name}`} value={m.models.find((x) => x.current)?.value ?? ''} options={m.models.some((x) => x.current) ? m.models : [{ value: '', label: m.model }, ...m.models]} onChange={(v) => v && act.pick(`model:${m.index}`, v)} /></div>
            </Col>
          ))}
        </ui.Group></div>
        <ui.Group title={l.how} foot={l.note}>
          {p.settings.map((s) => (
            <div key={s.id} data-testid={`group-row-${s.id}`} title={s.tip} style={{ paddingBlock: 6 }}><ui.Field group label={<span style={row(6)}><Icon markup={s.icon} />{s.label}</span>}><Choose s={s} act={act} /></ui.Field>
              {s.limits?.map((x) => <ui.Field key={x.id} group label={x.label}><ui.Select label={x.label} value={String(x.value)} options={x.options.map((o) => ({ value: String(o.value), label: o.label }))} onChange={(v) => act.pick(x.id, v)} /></ui.Field>)}
            </div>
          ))}
        </ui.Group>
        <div style={{ marginTop: 'auto', alignSelf: 'center' }}><ui.Button size="sm" kind="danger" icon={<I.trash />} attrs={{ 'data-testid': 'group-delete' }} onPress={() => act.delete()}>{l.delete}</ui.Button></div>
      </Col>
    );
  }, [], 'width:100%;min-height:100%'));
  add('feed-row', ['Avatar', 'Badge', 'Text', 'Bubble'], region((p) => {
    if (p.kind === 'day') return <Row style={{ justifyContent: 'center' }}><T size="xs" tone="muted">{p.text}</T></Row>;
    if (p.kind === 'me') return <Col gap={6} style={{ ...lane, alignItems: 'flex-end', paddingBlock: 6 }}><slot name="files" /><ui.Bubble><slot name="bubble" /></ui.Bubble>{p.time ? <T size="xs" tone="muted">{p.time}</T> : null}</Col>;
    if (p.kind !== 'message') return <Row style={{ justifyContent: 'center' }}><T size="xs" tone={p.level === 'error' ? 'danger' : 'muted'}>{p.text}</T></Row>;
    return (
      <div style={{ ...lane, display: 'flex', gap: 10, paddingBlock: p.first ? 6 : 2 }}>
        <span style={{ width: 28, flex: 'none' }}>{p.first ? <ui.Avatar size={28} text={p.author} colour={p.color} /> : null}</span>
        <Col gap={4} style={{ flex: 1 }}>
          {p.first ? <Row wrap gap={6}><T weight="semibold">{p.author}</T>{p.role ? <T size="xs" tone="muted">{p.role}</T> : null}{p.to ? <ui.Badge>{p.to}</ui.Badge> : null}{p.time ? <T size="xs" tone="muted">{p.time}</T> : null}</Row> : null}
          <slot name="body" />
        </Col>
      </div>
    );
  }, ['body', 'files', 'bubble', '']));
  add('feed-working', ['Avatar', 'Spinner', 'Text'], region((p) => (
    <div role="status" style={{ ...lane, display: 'flex', alignItems: 'center', gap: 10, minHeight: 32 }} data-testid="group-working">
      <span style={{ display: 'flex', gap: 4, flex: 'none' }}>{p.members.map((m) => <ui.Avatar key={m.id || m.name} size={28} text={m.name} colour={m.color} busy={!p.waiting} />)}{p.more ? <T size="xs" tone="muted">+{p.more}</T> : null}</span>
      {p.waiting ? null : <ui.Spinner />}
      <span style={cut}><T size="sm" tone={p.waiting ? 'warning' : 'muted'}>{p.words}</T></span>
      {p.elapsed ? <T size="xs" tone="muted" mono>{p.elapsed}</T> : null}
    </div>
  )));
  add('group-pick', ['Empty', 'Button'], region((p, act) => <ui.Empty icon={<I.users />} title={p.heading} body={p.sub} action={p.items.filter((x) => x.ui === 'button' || x.data.gp != null).map((x) => <ui.Button key={x.id} size="sm" attrs={{ 'data-testid': 'group-pick-new' }} onPress={() => act.press(x.id)}>{x.text}</ui.Button>)} />, [], 'margin:auto;min-width:0'));
  add('group-step2', ['Card', 'Badge', 'Button'], region((p, act) => (
    <div style={{ ...lane, paddingBlock: 12 }} data-testid="group-step2"><ui.Card title={p.heading} desc={p.sub} action={<ui.Badge>{p.step}</ui.Badge>} foot={<><Grow />{p.items.filter((x) => x.data.gp != null).map((x) => <ui.Button key={x.id} size="sm" kind="main" attrs={{ 'data-testid': 'group-step2-done' }} onPress={() => act.press(x.id)}>{x.text}</ui.Button>)}</>} /></div>
  )));

  // ── The first time: who is to answer ──
  add('first-run', ['Choice', 'Button', 'Text', 'Kbd'], region((p, act) => (p.presets ? (
    <Col gap={14} style={{ width: '100%', maxWidth: 560, marginInline: 'auto', alignItems: 'center', textAlign: 'center' }} data-testid="first-run">
      <T size="2xl" weight="semibold">{p.title}</T><T tone="muted">{p.sub}</T>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, width: '100%', textAlign: 'start' }}>{p.presets.map((x) => <ui.Choice key={x.id} attrs={{ 'data-onb': x.id }} title={<span style={row(8)}><Icon markup={x.logo} /><span style={cut}>{x.name}</span></span>} onPress={() => act.preset(x.id)} />)}</div>
      <Row wrap style={{ justifyContent: 'center' }}><T size="xs" tone="muted">{p.selfLabel}</T>{p.servers.map((x) => <ui.Button key={x.id} size="sm" kind="quiet" onPress={() => act.preset(x.id)}>{x.name}</ui.Button>)}<ui.Button size="sm" kind="quiet" onPress={() => act.moreServers()}>{p.moreServers}</ui.Button></Row>
      <ui.Button size="sm" onPress={() => act.moreProviders()}>{p.more} <ui.Kbd>{p.moreKbd}</ui.Kbd></ui.Button>
    </Col>
  ) : null)));

  // ── Images ──
  // (What was asked, and the pictures with their own keys, are Prism's pieces.)
  add('image-batch', ['Card'], region(() => <ui.Card><slot name="prompt" /><slot name="grid" /><slot name="rest" /></ui.Card>, ['prompt', 'grid', '']));
  add('image-home', ['Choice', 'Button', 'Text'], region((p, act) => {
    const press = (kind, i) => act.press(p.items.filter((x) => x.ui === kind)[i]?.id);
    return (
      <Col gap={16} style={{ width: '100%', maxWidth: 640, marginInline: 'auto', alignItems: 'center', textAlign: 'center' }} data-testid="image-home">
        <T size="2xl" weight="semibold">{p.heading}</T>{p.sub ? <T tone="muted">{p.sub}</T> : null}
        {p.ideas?.length ? <Row wrap style={{ justifyContent: 'center' }}>{p.ideas.map((x, i) => <ui.Button key={i} size="sm" onPress={() => press('suggestion', i)}>{typeof x === 'string' ? x : x.label || x.text}</ui.Button>)}</Row> : null}
        {p.styles.length ? <div role="group" aria-label={p.heading} style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8, width: '100%', textAlign: 'start' }}>{p.styles.map((s, i) => <ui.Choice key={s.k} attrs={{ 'data-k': s.k }} title={s.name} media={<div aria-hidden="true" style={{ height: 64, background: `${s.art} center / cover` }} />} onPress={() => press('image-style', i)} />)}</div> : null}
        <Row>{p.items.filter((x) => x.ui === 'button').map((b, i) => <ui.Button key={b.id} kind={i ? '' : 'main'} icon={b.icon ? <Icon markup={b.icon} /> : null} onPress={() => act.press(b.id)}>{b.label}</ui.Button>)}</Row>
      </Col>
    );
  }));
  function Compose({ p, act }) {
    const l = p.labels;
    const field = useRef(null);
    useTall(field);
    const groups = [];
    for (const m of p.models) (groups.find((g) => g.label === m.group) || groups[groups.push({ label: m.group, items: [] }) - 1]).items.push({ id: m.value, label: m.label, icon: <Icon markup={m.icon} />, checked: m.current });
    const now = p.models.find((m) => m.current);
    return (
      <Col gap={6} data-testid="image-composer" data-mode={p.mode} data-busy={p.busy}>
        <ui.Box
          busy={p.busy} dragging={p.dragging} top={null}
          files={p.refs.map((r) => <ui.File key={r.index} name={`${r.index + 1}`} src={r.src} busy={r.loading} removeLabel={zh() ? '移除' : 'Remove'} onRemove={() => act.removeRef(r.index)} />)}
          field={{ ref: field, value: p.prompt, placeholder: p.placeholder, rows: 1, 'aria-label': p.placeholder, onChange: (e) => act.setPrompt(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !composing(e)) { e.preventDefault(); if (p.canSend) act.send(); } } }}
          start={(
            <>
              {p.modes ? <ui.Segmented small label={l.model} value={p.mode} options={p.modes} onChange={act.setMode} /> : null}
              <ui.IconButton size="sm" label={l.addRef} title={l.addRef} disabled={!p.canAddRef} icon={<I.image />} attrs={{ 'data-testid': 'image-ref-add' }} onPress={() => act.addRef()} />
              {p.options.map((o) => (o.options.length
                ? <ui.MenuButton key={o.id} label={o.label} text={`${o.id === 'count' ? '×' : ''}${o.options.find((x) => String(x.value) === String(o.value))?.label ?? o.label}`} groups={[{ items: o.options.map((x) => ({ id: String(x.value), label: `${o.id === 'count' ? '×' : ''}${x.label}`, desc: x.why || undefined, disabled: x.disabled, checked: String(x.value) === String(o.value) })) }]} onPick={(v) => act.option(o.id, v)} />
                : <span key={o.id} title={o.label} style={{ width: 96 }}><ui.Number value={o.value} min={o.min} max={o.max} label={o.label} onChange={(v) => act.option(o.id, v)} /></span>))}
              {p.sound != null ? <ui.IconButton size="sm" label={l.sound} title={l.sound} active={p.sound} icon={p.sound ? <I.sound /> : <I.mute />} onPress={() => act.sound()} /> : null}
              {p.seed || p.negative ? (
                <ui.Popover label={l.more} icon={<I.sliders />} attrs={{ 'data-testid': 'image-advanced' }}>
                  <Col gap={12} style={{ width: 264 }}>
                    {p.seed ? <ui.Field group label={l.seed}><Row gap={4}><div style={{ flex: 1 }}><ui.Number value={p.seed.value} min={0} max={2147483647} label={l.seed} placeholder={l.seedAny} onChange={act.seed} /></div><ui.IconButton size="sm" label={l.seedRoll} title={l.seedRoll} icon={<I.dice />} onPress={() => act.seedRoll()} /><ui.IconButton size="sm" label={l.seedClear} title={l.seedClear} icon={<I.close />} disabled={p.seed.value == null} onPress={() => act.seed('')} /></Row></ui.Field> : null}
                    {p.negative ? <ui.Field label={l.negative}><ui.Input area rows={3} value={p.negative.value} label={l.negative} placeholder={l.negativePlaceholder} attrs={{ maxLength: p.negative.max, 'data-testid': 'image-negative' }} onChange={act.negative} /></ui.Field> : null}
                  </Col>
                </ui.Popover>
              ) : null}
            </>
          )}
          end={(
            <>
              {p.models.length ? <ui.MenuButton label={l.model} text={now?.label || l.model} icon={<Icon markup={now?.icon} />} groups={groups} onPick={act.model} /> : <ui.Button size="sm" onPress={() => act.setup()}>{l.setup}</ui.Button>}
              <ui.IconButton kind="main" label={l.send} title={l.send} disabled={!p.canSend} icon={<ui.Send />} onPress={() => act.send()} />
            </>
          )}
        />
        {p.problem ? <span role="status" style={{ paddingInline: 12 }}><T size="xs" tone="danger">{p.problem}</T></span> : null}
      </Col>
    );
  }
  add('image-composer', ['Box', 'File', 'Segmented', 'IconButton', 'MenuButton', 'Number', 'Popover', 'Field', 'Input'], region((p, act) => <Compose p={p} act={act} />));
  add('works-bar', ['Segmented', 'Search', 'Button', 'Text'], region((p, act) => {
    const by = (wk) => p.items.find((x) => x.data.wk === wk);
    const field = p.items.find((x) => x.type === 'search');
    const key = (wk, kind = '') => { const x = by(wk); return x ? <ui.Button key={wk} size="sm" kind={kind} disabled={x.disabled} icon={x.icon ? <Icon markup={x.icon} /> : null} attrs={{ 'data-wk': wk }} onPress={() => act.press(x.id)}>{x.text}</ui.Button> : null; };
    return (
      <Row wrap style={{ maxWidth: 1040, boxSizing: 'border-box', marginInline: 'auto', padding: '20px 28px 12px', minHeight: 32 }} data-testid="works-bar">
        {p.picking ? <><span aria-live="polite" style={{ flex: 1 }}><T weight="semibold">{p.count}</T></span>{key('pick-star')}{key('pick-download')}{key('pick-delete', 'danger')}{key('pick-end', 'main')}</> : (
          <>
            <ui.Segmented small label={p.label} value={p.shows.find((x) => x.active)?.value} options={p.shows.map((x) => ({ value: x.value, label: x.label }))} onChange={(v) => act.press(p.items.find((x) => x.data.wk === 'show' && x.data.v === v)?.id)} />
            <Grow />{field ? <div style={{ width: 224 }}><ui.Search value={p.query} label={field.label} placeholder={field.placeholder} clearLabel={zh() ? '清除搜尋' : 'Clear search'} onChange={(v) => act.change(v, field.id)} attrs={{ onKeyDown: (e) => { if (e.key === 'Escape' && !composing(e) && p.query) { e.stopPropagation(); act.change('', field.id); } } }} /></div> : null}{key('pick-start')}
          </>
        )}
      </Row>
    );
  }));

  /** One picture of the wall. Prism reads it when it comes near. */
  function Tile({ c, p, act }) {
    const at = useRef(null);
    const [src, setSrc] = useState(c.src);
    useEffect(() => {
      if (src) return undefined;
      const near = new IntersectionObserver(([e]) => { if (e.isIntersecting) { near.disconnect(); act.load(c.path).then(setSrc, () => {}); } }, { rootMargin: '600px' });
      near.observe(at.current);
      return () => near.disconnect();
    }, []);
    return (
      <div ref={at} style={{ position: 'relative' }}>
        <ui.Choice multi={p.picking} selected={c.selected} title={c.prompt} desc={c.mark || undefined} attrs={{ 'data-path': c.path }} media={<div style={{ width: '100%', aspectRatio: '1', flex: 'none', background: 'color-mix(in srgb, currentColor 7%, transparent)' }}>{src ? <img src={src} alt="" draggable={false} style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }} /> : null}</div>} onPress={() => (p.picking ? act.select(c.path, c.gen) : act.open(c.path, c.gen, at.current.getBoundingClientRect()))} />
        {p.picking ? null : <span className={c.starred ? undefined : 'kit-later'} style={{ position: 'absolute', top: 6, right: 6 }}><ui.IconButton size="sm" kind="" active={c.starred} label={c.starred ? p.labels.unstar : p.labels.star} title={c.starred ? p.labels.unstar : p.labels.star} icon={<I.star />} onPress={() => act.star(c.path, c.gen)} /></span>}
      </div>
    );
  }
  add('works-grid', ['Choice', 'IconButton', 'Empty', 'Group'], region((p, act) => (p.days.length ? (
    <Col gap={20} style={{ maxWidth: 1040, boxSizing: 'border-box', marginInline: 'auto', padding: '0 28px 32px' }}>
      {p.days.map((d) => <ui.Group key={d.label} plain title={d.label}><div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 12 }}>{d.cells.map((c) => <Tile key={`${c.gen}:${c.path}`} c={c} p={p} act={act} />)}</div></ui.Group>)}
    </Col>
  ) : p.note ? <ui.Empty icon={<I.image />} title={p.note} /> : null)));
}
