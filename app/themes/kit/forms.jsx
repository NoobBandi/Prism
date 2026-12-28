// Forms: Prism's form dialogs, making a group, and a member of it.

import { zh } from './host.jsx';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useAside } from './aside.js';
import { Col, composing, cut, Grow, Icon, memberColour, Row, row, useTyped } from './shapes.jsx';

export function forms(ui, { part, region }, add) {
  const T = ui.Text;
  const I = ui.icons;

  /**
   * One of a form's fields. React is never given its value (it would write it into an attribute, or a text area's
   * content): it is put into the box.
   */
  function Control({ f, act, p, grow }) {
    const at = useRef(null);
    const box = () => at.current?.querySelector('input, textarea');
    useLayoutEffect(() => { const b = box(); const v = act.value(f.id); if (b && b.value !== v) b.value = v; });
    useEffect(() => { if (p.caret === f.id) box()?.focus(); }, [p.turn]);
    return (
      <div ref={at} style={{ minWidth: 0 }}>
        <ui.Input
          loose area={f.area} secret={!f.area && !!(f.secret || f.covered)} peek={zh() ? ['顯示', '隱藏'] : ['Show', 'Hide']} rows={f.area ? Math.max(f.rows, grow || 1) : undefined} label={f.label || undefined} placeholder={f.placeholder} onChange={(v) => act.set(f.id, v)}
          attrs={{
            maxLength: f.max || undefined, readOnly: f.readOnly, autoComplete: 'off', autoCapitalize: 'off', spellCheck: false, 'data-field': f.name || f.id,
            // (After the text is in: the form reads what was pasted from its own box.)
            onPaste: (e) => { const text = e.clipboardData.getData('text'); const b = e.target; if (act.paste(f.id, text)) e.preventDefault(); else setTimeout(() => { act.set(f.id, b.value); act.paste(f.id, text); }); },
            onBlur: () => act.blur(f.id),
            onKeyDown: (e) => { if (!composing(e) && ['Enter', 'Escape', 'ArrowUp', 'ArrowDown'].includes(e.key) && act.key(f.id, e.key, e.shiftKey)) e.preventDefault(); },
          }}
        />
      </div>
    );
  }
  const TONE = { warn: 'warning', off: 'danger', bad: 'danger', ok: 'success' };
  const Note = ({ b, act }) => <span style={{ overflowWrap: 'anywhere' }} data-tone={b.tone || undefined}><T size="xs" tone={TONE[b.tone] || 'muted'}>{b.segments.map((x, i) => (x.code ? <ui.Code key={i}>{x.text}</ui.Code> : x.text))}</T>{b.actions.map((a) => <ui.Button key={a.id} kind="link" onPress={() => act.press(a.id)}>{a.text}</ui.Button>)}</span>;
  const Blocks = ({ list, act, p }) => list.map((b, i) => <Block key={b.name || b.id || `${b.t}-${i}`} b={b} act={act} p={p} />);
  const Chips = ({ list, act, on, text, label }) => <div role="group" aria-label={label} style={{ ...row(6), flexWrap: 'wrap' }}>{list.map((o) => <ui.Button key={o.id} size="sm" kind={on(o) ? 'main' : ''} title={o.label} attrs={{ 'aria-pressed': !!on(o) }} onPress={() => act.press(o.id)}>{text(o)}</ui.Button>)}</div>;
  function Block({ b, act, p }) {
    switch (b.t) {
      case 'field': return <ui.Field group={b.blocks.filter((x) => x.t !== 'note').length !== 1 || b.blocks[0].t !== 'text' || !!b.blocks[0].suggests} label={b.label} note={b.note}><Blocks list={b.blocks} act={act} p={p} /></ui.Field>;
      case 'text': return <Control f={b} act={act} p={p} grow={b.name === 'target' && b.area ? 3 : 0} />;
      case 'note': return <Note b={b} act={act} />;
      case 'row': return <div style={{ ...row(8), flexWrap: 'wrap' }}>{b.blocks.map((x, i) => <div key={x.id || i} style={i ? undefined : { flex: 1, minWidth: 160 }}><Block b={x} act={act} p={p} /></div>)}</div>;
      case 'label': return <T size="xs" weight="medium">{b.text}</T>;
      case 'select': return <ui.Select label={b.name} value={b.value} options={b.options} onChange={(v) => act.set(b.id, v)} />;
      case 'check': return (
        <div data-testid="form-check" style={{ ...row(8), alignItems: 'flex-start' }}><ui.Check on={b.checked} label={b.label} onChange={() => act.press(b.id)} /><Col gap={0} style={{ cursor: 'pointer' }} onClick={() => act.press(b.id)}><T weight="medium">{b.label}</T><span style={cut}><T size="xs" mono tone="muted">{b.line}</T></span>{b.warn ? <T size="xs" tone="warning">{b.warn}</T> : null}</Col></div>
      );
      case 'seg': return <Chips list={b.options} act={act} on={(o) => o.on} text={(o) => o.label} />;
      case 'chips': return <Chips list={b.chips} label={b.label} act={act} on={(o) => o.pressed} text={(o) => o.text} />;
      case 'suggest': return b.items.length ? <div role="listbox" data-testid="form-suggestions"><ui.Rows>{b.items.map((o) => <ui.Item key={o.id} active={o.on} title={o.name} desc={o.line} attrs={{ role: 'option', 'aria-selected': o.on, onMouseDown: (e) => { e.preventDefault(); act.down(o.id); } }} onPress={() => {}} />)}</ui.Rows></div> : null;
      case 'pairs': return (
        <Col gap={6} data-testid="form-pairs">
          {b.rows.map((r) => <Row key={r.name.id} gap={6} data-testid="form-pair"><div style={{ width: '40%' }}><Control f={r.name} act={act} p={p} /></div><div style={{ flex: 1, minWidth: 0 }}><Control f={r.value} act={act} p={p} /></div><ui.IconButton size="sm" label={r.remove.label} title={r.remove.label} icon={<I.close />} onPress={() => act.press(r.remove.id)} /></Row>)}
          <div><ui.Button size="sm" kind="quiet" icon={<I.plus />} attrs={{ 'data-testid': 'form-pair-add' }} onPress={() => act.press(b.add.id)}>{b.add.text}</ui.Button></div>
        </Col>
      );
      case 'more': return (
        <Col gap={12}>
          <div><ui.Button size="sm" kind="quiet" attrs={{ 'data-testid': 'form-more', 'aria-expanded': b.open }} onPress={() => act.press(b.id)}>{b.label}{b.open ? <I.up /> : <I.down />}</ui.Button></div>
          {b.open ? <>{b.pre ? <ui.Pre>{b.pre}</ui.Pre> : null}<Blocks list={b.blocks} act={act} p={p} /></> : null}
        </Col>
      );
      case 'result': return <div data-testid="form-result" data-code={b.code}>{b.tone === 'busy' ? <Row><ui.Spinner /><T size="xs" tone="muted">{b.title}</T></Row> : <ui.Notice tone={b.tone} title={b.title}>{b.lines.map((l) => <div key={l} style={{ overflowWrap: 'anywhere' }}>{l}</div>)}</ui.Notice>}</div>;
      case 'button':
        if (b.link) return <div><ui.Button kind="link" disabled={b.disabled} onPress={() => act.press(b.id)}>{b.text}</ui.Button></div>;
        if (!b.folder) return <ui.Button size="sm" disabled={b.disabled} attrs={{ 'data-testid': 'form-button' }} onPress={() => act.press(b.id)}>{b.text}</ui.Button>;
        // (The folder of a project: its name, where it is, "change".)
        return <ui.Item icon={<I.folder />} title={b.words[0] || b.text} desc={b.words[1]} hint={b.label} end={b.words[2]} attrs={{ 'data-testid': 'form-pick' }} onPress={() => act.press(b.id)} />;
      default: return null;
    }
  }
  function Form({ p, act }) {
    const at = useRef(null);
    const aside = useAside();
    const listed = p.blocks.some((b) => b.t === 'field' && b.blocks.some((x) => x.t === 'suggest' && x.items.length));
    const lead = p.footer.filter((b) => !b.primary && !b.cancel);
    // (The caret goes where Prism puts it, else the first box.)
    useEffect(() => {
      const id = requestAnimationFrame(() => { if (!p.caret) at.current?.querySelector('input, textarea')?.focus(); });
      return () => cancelAnimationFrame(id);
    }, []);
    // Esc closes a list of suggestions first: the field has told Prism. (A form reached from a list goes back to it.)
    const esc = (e) => {
      if (e.key !== 'Escape' || composing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (p.back) act.escape();
      else if (!listed) act.close();
    };
    const key = (b, kind, id) => <ui.Button key={b.id} size="sm" kind={kind} disabled={b.disabled} attrs={{ 'data-testid': id }} onPress={() => act.press(b.id)}>{b.text}</ui.Button>;
    return (
      <ui.Dialog
        open={!aside} wide={p.wide} closable title={<span style={row(8)}><Icon markup={p.logo} />{p.title}</span>} body={p.sub ? <Note b={p.sub} act={act} /> : null} closeText={p.closeLabel} onClose={act.close}
        footer={<>{p.footnote ? <T size="xs" tone="muted">{p.footnote}</T> : null}{lead.map((b) => key(b, '', 'form-lead'))}<Grow />{p.footer.filter((b) => b.cancel).map((b) => key(b, 'quiet'))}{p.footer.filter((b) => b.primary).map((b) => key(b, 'main', 'form-save'))}</>}
      >
        <div ref={at} data-testid="theme-form" onKeyDown={esc}><Col gap={16}><Blocks list={p.blocks} act={act} p={p} />{p.error ? <ui.Notice tone="error" title={<span data-testid="form-error" style={{ whiteSpace: 'pre-line' }}>{p.error}</span>} /> : null}</Col></div>
      </ui.Dialog>
    );
  }
  const FORM = ['Dialog', 'Field', 'Input', 'Select', 'Check', 'Button', 'IconButton', 'Item', 'Rows', 'Notice', 'Pre', 'Code'];
  // (A form with something this doesn't know stays Prism's, shown as it is.)
  add('form-layer', FORM, region((p, act) => (p.blocks ? <Form p={p} act={act} /> : <slot name="rest" />), [''], 'display:contents'));
  add('add-provider', [...FORM, 'Command'], region((p, act) => {
    if (p.step !== 'list') return p.blocks ? <Form p={{ ...p, back: true }} act={act} /> : <slot name="rest" />;
    return (
      <ui.Command
        query={p.query} placeholder={p.placeholder} title={p.title} busy={p.loading} empty={p.empty} hints={p.keys} onQuery={act.query} onClose={act.close}
        rows={p.items.map((x) => ({ key: x.id, group: x.group, title: x.name, detail: x.sub, when: x.meta, icon: <Icon markup={x.logo} />, disabled: x.disabled }))} onPick={(i) => !p.items[i].disabled && act.pick(p.items[i].id)}
      />
    );
  }, [''], 'display:contents'));

  /** A field whose words are written to Prism's as they are typed; what Prism changes wins. */
  function Live({ value, onValue, ...rest }) {
    const [text, type] = useTyped(value, onValue);
    return <ui.Input {...rest} value={text} onChange={type} />;
  }
  const typed = (id, max, onKeyDown) => ({ 'data-testid': id, maxLength: max, autoComplete: 'off', spellCheck: false, onKeyDown });
  function Create({ p, act }) {
    const enter = (e) => { if (e.key === 'Enter' && !composing(e)) act.next(); };
    const chosen = p.folder.options.find((o) => o.value === p.folder.value);
    return (
      <Col gap={20} style={{ width: '100%', maxWidth: 520, marginInline: 'auto', padding: '32px 16px', boxSizing: 'border-box' }} data-testid="group-create">
        <Col gap={6} style={{ alignItems: 'flex-start' }}><ui.Badge>{p.step}</ui.Badge><T size="2xl" weight="semibold">{p.title}</T><T tone="muted">{p.sub}</T></Col>
        <ui.Field label={p.groupName.label}><Live value={p.groupName.value} label={p.groupName.label} placeholder={p.groupName.placeholder} attrs={{ ...typed('group-name', 60, enter), 'data-kit-focus': '' }} onValue={(v) => act.set('name', v)} /></ui.Field>
        <ui.Field label={p.description.label} note={p.description.note}><Live value={p.description.value} label={p.description.label} placeholder={p.description.placeholder} attrs={typed(undefined, 140, enter)} onValue={(v) => act.set('description', v)} /></ui.Field>
        <div data-testid="group-create-folder"><ui.Field group label={p.folder.label} hint={<>{chosen?.sub ? <span style={{ display: 'block' }}>{chosen.sub}</span> : null}{p.folder.hint}</>}><ui.Select label={p.folder.label} value={p.folder.value} placeholder={p.folder.options.find((o) => !o.value)?.label} options={p.folder.options.map((o) => ({ ...o, desc: o.sub }))} onChange={act.folder} /></ui.Field></div>
        <ui.Field group label={p.from.label}><div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>{p.from.options.map((o) => <ui.Choice key={o.value} attrs={{ 'data-from': o.value }} selected={p.from.value === o.value} title={o.title} desc={o.desc} onPress={() => act.from(o.value)} />)}</div></ui.Field>
        {p.error ? <ui.Notice tone="error" title={p.error} /> : null}
        <Row style={{ justifyContent: 'flex-end' }}>{p.cancel ? <ui.Button kind="quiet" onPress={() => act.back()}>{p.cancel}</ui.Button> : null}<ui.Button kind="main" busy={p.busy} attrs={{ 'data-testid': 'group-save' }} onPress={() => act.next()}>{p.next}</ui.Button></Row>
      </Col>
    );
  }
  add('group-create', ['Field', 'Input', 'Select', 'Choice', 'Button', 'Notice', 'Badge'], region((p, act) => (p.groupName ? <Create p={p} act={act} /> : null)));
  function Member({ p, act }) {
    const aside = useAside();
    const enter = (e) => { if (e.key === 'Enter' && !composing(e)) act.save(); };
    const at = useRef(null);
    useEffect(() => { const id = requestAnimationFrame(() => at.current?.querySelector('input')?.focus()); return () => cancelAnimationFrame(id); }, []);
    return (
      <ui.Dialog
        open={!aside} closable title={p.title} body={p.intro} closeText={p.close} onClose={act.close}
        footer={<>{p.remove ? <ui.Button size="sm" kind="danger" icon={<I.trash />} disabled={p.remove.disabled} onPress={() => act.remove()}>{p.remove.label}</ui.Button> : null}<Grow /><ui.Button size="sm" kind="quiet" onPress={() => act.close()}>{p.cancel}</ui.Button><ui.Button size="sm" kind="main" busy={p.busy} attrs={{ 'data-testid': 'group-member-save' }} onPress={() => act.save()}>{p.save}</ui.Button></>}
      >
        <div ref={at} data-testid="group-member-dialog" onKeyDown={(e) => { if (e.key === 'Escape' && !composing(e)) { e.stopPropagation(); act.close(); } if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !composing(e)) act.save(); }}><Col gap={16}>
          <Row gap={12}><ui.Avatar size={40} text={p.member.value} colour={p.color.value} /><div style={{ flex: 1 }}><ui.Field label={p.member.label}><Live value={p.member.value} label={p.member.label} placeholder={p.member.placeholder} attrs={typed('group-member-name', 40, enter)} onValue={(v) => act.set('name', v)} /></ui.Field></div></Row>
          <ui.Field group label={p.color.label}><div role="radiogroup" aria-label={p.color.label} style={{ ...row(6), flexWrap: 'wrap', marginInlineStart: -6 }}>{p.color.options.map((c) => <ui.IconButton key={c} size="sm" label={c} title={c} active={c === p.color.value} icon={<span style={{ width: 14, height: 14, borderRadius: 99, background: memberColour(c) }} />} onPress={() => act.set('color', c)} />)}</div></ui.Field>
          {p.roles ? <ui.Field group label={p.roles.label} note={p.roles.note}><div style={{ ...row(6), flexWrap: 'wrap' }}>{p.roles.options.map((r) => <ui.Button key={r.value} size="sm" kind={p.roles.value === r.value ? 'main' : ''} attrs={{ 'aria-pressed': p.roles.value === r.value, 'data-testid': `group-role-${r.value}` }} onPress={() => act.role(r.value)}>{r.label}</ui.Button>)}</div></ui.Field> : null}
          <ui.Field label={p.position.label} hint={p.position.hint}><Live value={p.position.value} label={p.position.label} placeholder={p.position.placeholder} attrs={typed('group-member-title', 60, enter)} onValue={(v) => act.set('title', v)} /></ui.Field>
          <ui.Field group label={p.model.label}>{p.kind ? <ui.Segmented small label={p.kind.label} value={p.kind.value} options={p.kind.options} onChange={(v) => act.set('kind', v)} /> : null}<div data-testid="group-member-modelsel"><ui.Select label={p.model.label} value={p.model.value} options={p.model.options} onChange={(v) => act.set('model', v)} /></div></ui.Field>
          {p.perm ? <ui.Field group label={p.perm.label} hint={p.perm.hint}><ui.Segmented small label={p.perm.label} value={p.perm.value} options={p.perm.options} onChange={(v) => act.set('perm', v)} /></ui.Field> : null}
          <ui.Field label={p.persona.label} note={p.persona.note} hint={p.persona.hint}><Live area rows={3} value={p.persona.value} label={p.persona.label} placeholder={p.persona.placeholder} attrs={{ 'data-testid': 'group-member-persona' }} onValue={(v) => act.set('persona', v)} /></ui.Field>
          {p.lead ? <div style={{ ...row(8), alignItems: 'flex-start' }}><ui.Check on={p.lead.checked} label={p.lead.label} onChange={(v) => act.set('lead', v)} /><Col gap={0} style={{ cursor: 'pointer' }} onClick={() => act.set('lead', !p.lead.checked)}><T weight="medium">{p.lead.label}</T><T size="xs" tone="muted">{p.lead.desc}</T></Col></div> : null}
          {p.leadNote ? <ui.Notice tone="info" title={p.leadNote} /> : null}{p.error ? <ui.Notice tone="error" title={p.error} /> : null}
        </Col></div>
      </ui.Dialog>
    );
  }
  add('group-member', ['Dialog', 'Avatar', 'Field', 'Input', 'Select', 'Segmented', 'Check', 'Button', 'Notice'], part((p, act) => (p.member ? <Member p={p} act={act} /> : null)));
}
