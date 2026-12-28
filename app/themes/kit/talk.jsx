// The conversation: a message, a reply with everything done for it, code, and
// what stands around them.

import { useRef, useState } from 'react';
import { zh } from './host.jsx';
import { Col, composing, cut, Icon, lane, Row, row } from './shapes.jsx';

export function talk(ui, { part }, add) {
  const T = ui.Text;
  const I = ui.icons;
  const Tool = ({ label, icon, onPress, ...rest }) => <ui.IconButton size="sm" label={label} title={label} icon={icon} onPress={onPress} {...rest} />;

  /** Copies through Prism, and says so for a moment. */
  function Copy({ label, copied, copy }) {
    const [done, setDone] = useState(false);
    return <Tool label={done ? copied : label} icon={done ? <I.check /> : <I.copy />} onPress={async () => { await copy(); setDone(true); setTimeout(() => setDone(false), 1300); }} />;
  }

  // ── The person's message ──
  function Editor({ p, act }) {
    const [text, setText] = useState(p.prompt);
    const l = p.labels.editor;
    const send = () => act.resend(text);
    return (
      <Col>
        <ui.Input
          area rows={Math.min(12, text.split('\n').length + 1)} value={text} label={p.labels.edit} onChange={setText}
          attrs={{ autoFocus: true, onKeyDown: (e) => {
            if (composing(e)) return;
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); act.cancel(); }
          } }}
        />
        <Row wrap style={{ justifyContent: 'flex-end' }}>
          {p.labels.hint ? <span style={{ flex: 1 }}><T size="xs" tone="muted">{p.labels.hint}</T></span> : null}
          <ui.Button size="sm" kind="quiet" onPress={() => act.cancel()}>{l.cancel}</ui.Button>
          {l.saveOnly ? <ui.Button size="sm" onPress={() => act.saveOnly(text)}>{l.saveOnly}</ui.Button> : null}
          <ui.Button size="sm" kind="main" onPress={send}>{l.save}</ui.Button>
        </Row>
      </Col>
    );
  }
  const FOLD = 12;
  function Message({ p, act }) {
    const l = p.labels;
    const [open, setOpen] = useState(false);
    const long = p.prompt.split('\n').length > FOLD || p.prompt.length > 1400;
    const files = p.attachments.length ? (
      <Row wrap gap={6} style={{ justifyContent: 'flex-end' }} role="group" aria-label={l.attachments}>
        {p.attachments.map((a, i) => <ui.File key={i} name={a.name || l.open} meta={a.meta} src={a.src} icon={<Icon markup={a.icon} />} onOpen={a.src ? () => act.open(i) : undefined} />)}
      </Row>
    ) : null;
    if (p.editing) return <div style={{ ...lane, paddingBlock: 8 }}>{files}<Editor p={p} act={act} /></div>;
    return (
      <Col gap={6} style={{ ...lane, paddingBlock: 8, alignItems: 'flex-end' }}>
        {files}
        {p.quote || p.prompt ? (
          <ui.Bubble quote={p.quote || undefined}>
            <div style={long && !open ? { maxHeight: `${FOLD * 1.6}em`, overflow: 'hidden', maskImage: 'linear-gradient(#000 70%, transparent)' } : undefined}><slot name="body" /></div>
            {long ? <ui.Button size="sm" kind="quiet" attrs={{ 'aria-expanded': open }} onPress={() => setOpen(!open)}>{open ? l.less : l.more}</ui.Button> : null}
          </ui.Bubble>
        ) : null}
        <Row gap={2} className="kit-later">
          {p.locked ? null : <><Tool label={l.rewind} icon={<I.undo />} attrs={{ 'data-action': 'rewind-user' }} onPress={() => act.rewind()} /><Tool label={l.edit} icon={<I.edit />} attrs={{ 'data-action': 'edit-user' }} onPress={() => act.edit()} /></>}
          <Copy label={l.copy} copied={l.copied} copy={act.copy} />
        </Row>
      </Col>
    );
  }
  add('message', ['Bubble', 'File', 'IconButton', 'Button', 'Input', 'Text'], part((p, act) => <Message p={p} act={act} />));

  // ── The reply ──
  const STATE = { running: 'running', awaiting: 'waiting', ok: 'done', exit: 'warning', denied: 'cancelled', error: 'error' };
  const Said = ({ children }) => <ui.Pre>{children}</ui.Pre>;

  function Thought({ r, act }) {
    return (
      <Col gap={4} data-block={r.id}>
        <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><T tone="muted">{r.content}</T></div>
        {r.actions.length ? (
          <Row gap={4} wrap>
            {r.actions.map((a) => <ui.Button key={a.id} size="sm" kind="quiet" disabled={a.disabled} onPress={() => (a.id === 'zh' ? act.original(r.id) : act.translate(r.id))}>{a.label}</ui.Button>)}
            {r.translated ? <ui.Badge>{r.translated}</ui.Badge> : null}
          </Row>
        ) : null}
      </Col>
    );
  }
  const Lines = ({ lines }) => <ui.Pre>{lines.map((x) => <div key={x.id} data-line={x.tone} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{x.text || ' '}</div>)}</ui.Pre>;

  function Step({ r, labels, act, at }) {
    if (r.kind === 'stub') return null;
    if (r.kind === 'reasoning') {
      return <ui.Fold open={r.open} status={r.active ? 'running' : 'done'} icon={<I.idea />} label={r.label} attrs={{ 'data-block': r.id }} onToggle={() => act.toggle(r.id, at.current)}><Thought r={r} act={act} /></ui.Fold>;
    }
    if (r.kind === 'checkpoint') {
      return <Row data-block={r.id} style={{ paddingInlineStart: ui.foldInset || 8 }}><Icon markup={r.icon} /><span style={{ ...cut, flex: 1 }}><T tone="muted">{r.verb} {r.summary}</T></span><ui.Button size="sm" kind="quiet" onPress={() => act.restore(r.id)}>{r.restore}</ui.Button></Row>;
    }
    const added = r.files.reduce((n, f) => n + f.additions, 0);
    const removed = r.files.reduce((n, f) => n + f.deletions, 0);
    return (
      <ui.Fold
        open={r.open} status={STATE[r.status] || 'running'} icon={<Icon markup={r.icon} />} label={r.verb} desc={r.summary || undefined} attrs={{ 'data-block': r.id }}
        end={<>{added || removed ? <ui.Delta added={added} removed={removed} /> : null}{r.status === 'exit' ? r.statusText : r.status === 'awaiting' ? labels.awaiting : r.duration || null}</>}
        onToggle={() => act.toggle(r.id, at.current)}
      >
        {r.open ? (
          <Col gap={6}>
            {r.command ? <Said>$ {r.command}</Said> : null}
            {r.args ? <Said>{r.args}</Said> : null}
            {r.files.map((f) => <Col key={f.id} gap={4}><Row><span style={{ ...cut, flex: 1 }} title={f.file}><T size="xs" mono>{f.file}</T></span><ui.Delta added={f.additions} removed={f.deletions} /></Row>{f.lines.length ? <Lines lines={f.lines} /> : null}</Col>)}
            {r.output ? <Said>{r.output}</Said> : null}
            {r.truncated ? <T size="xs" tone="muted">{r.truncated}</T> : null}
            {r.extra ? <slot name={`x${r.id}`} /> : null}
          </Col>
        ) : null}
      </ui.Fold>
    );
  }
  function Run({ it, labels, act, at }) {
    const rows = it.rows.map((r) => <Step key={r.id} r={r} labels={labels} act={act} at={at} />);
    if (it.single) return rows;
    return <ui.Fold group open={it.open} status={it.live ? 'running' : 'done'} icon={<I.steps />} label={it.summary} onToggle={() => act.run(it.key, !it.open, at.current)}>{it.open ? rows : null}</ui.Fold>;
  }
  function Notice({ r, labels, act }) {
    const [open, setOpen] = useState(false);
    return (
      <div data-block={r.id}>
        <ui.Notice tone={r.level} title={r.text} actions={r.more ? [<ui.Button key="d" size="sm" attrs={{ 'aria-expanded': open }} onPress={() => setOpen(!open)}>{labels.details}</ui.Button>, <Copy key="c" label={labels.copyNotice} copied={labels.copied} copy={() => act.copyNotice(r.id)} />] : null}>
          {r.more && open ? <Said>{r.more}</Said> : null}
        </ui.Notice>
      </div>
    );
  }
  function Foot({ a, labels, act }) {
    const box = useRef(null);
    const v = a.versions;
    return (
      <span ref={box} style={row(2)}>
        {v ? (
          <span data-testid="version-switcher" style={row(2)}>
            <Tool label={v.labels.previous} icon={<I.left />} disabled={v.disabled || v.index <= 0} onPress={() => act.version(a.key, v.index - 1, box.current.firstElementChild)} />
            <T size="xs" tone="muted">{v.index + 1} / {v.count}</T>
            <Tool label={v.labels.next} icon={<I.right />} disabled={v.disabled || v.index >= v.count - 1} onPress={() => act.version(a.key, v.index + 1, box.current.firstElementChild)} />
          </span>
        ) : null}
        {a.copy ? <><Copy label={labels.copy} copied={labels.copied} copy={() => act.copy(a.key)} /><Tool label={labels.export} icon={<I.download />} attrs={{ 'data-testid': 'export-message' }} onPress={() => act.export(a.key)} /></> : null}
        {a.regen ? (
          <span data-testid="regen" style={row(0)}>
            <Tool label={labels.regen} icon={<I.redo />} attrs={{ 'data-testid': 'regen-button' }} onPress={() => act.regen(a.key)} />
            <Tool label={labels.regenMore} icon={<I.down />} attrs={{ 'aria-haspopup': 'menu', 'data-testid': 'regen-menu' }} onPress={() => act.regenMenu(a.key, box.current.querySelector('[data-testid="regen-menu"]'))} />
          </span>
        ) : null}
        {a.zh ? <span data-testid="zh-toggle" title={labels.zhTip}><ui.Segmented small label={labels.zhTip} value={a.zh} options={[{ value: 'orig', label: labels.original }, { value: 'conv', label: labels.converted }]} onChange={(x) => act.zh(a.key, x === 'orig')} /></span> : null}
        {a.note ? <span data-testid="regen-note"><T size="xs" tone="muted">{a.note}</T></span> : null}
        {a.viewOnly ? <span data-testid="version-view-only"><T size="xs" tone="muted">{a.viewOnly}</T></span> : null}
      </span>
    );
  }
  const Stats = ({ s }) => {
    const said = [s.rateText, s.timeText, s.tools, s.cont].filter(Boolean).join(' · ');
    return said ? <span data-testid={s.live ? 'reply-stats-live' : 'reply-stats'} className={s.latest === false ? 'kit-later' : undefined} title={s.details?.map((d) => d.join(' ')).join('\n') || s.tip} style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}><T size="xs" tone="muted">{said}</T></span> : null;
  };
  function Sources({ list, label, act }) {
    const [open, setOpen] = useState(false);
    return (
      <Col gap={6}>
        <div><ui.Button size="sm" icon={<I.globe />} attrs={{ 'aria-expanded': open }} onPress={() => setOpen(!open)}>{label}</ui.Button></div>
        {open ? <ui.Rows>{list.map((s) => <ui.Item key={s.id} icon={<I.globe />} title={s.name} desc={s.domain} onPress={() => act(s.href)} />)}</ui.Rows> : null}
      </Col>
    );
  }
  function Reply({ p, act }) {
    const at = useRef(null);
    const l = p.labels;
    const s = p.status;
    const item = (it) => {
      const node = it.type === 'reasoning' ? <Step r={{ ...it.row, kind: 'reasoning' }} labels={l} act={act} at={at} />
        : it.type === 'run' ? <Run it={it} labels={l} act={act} at={at} />
        : it.type === 'notice' ? <Notice r={it.row} labels={l} act={act} />
        : it.type === 'actions' ? <Foot a={it.actions} labels={l} act={act} />
        : <slot name={it.id} />;
      return <div key={it.id} style={it.wake ? { borderInlineStart: '1px solid currentColor', borderColor: 'color-mix(in srgb, currentColor 20%, transparent)', paddingInlineStart: 12 } : undefined}>{node}</div>;
    };
    return (
      <Col className="kit-reply" gap={10} style={{ ...lane, paddingBlock: 8 }} onClickCapture={(e) => (at.current = e.target)}>
        {p.bare ? null : (
          <Row wrap>
            {p.face ? <slot name="face" /> : null}
            <T weight="semibold">{p.name}</T>
            {p.title ? <T size="xs" tone="muted">{p.title}</T> : null}
            {p.model ? <span title={p.model.tip} style={row(4)}><Icon markup={p.model.icon} /><T size="xs" tone="muted">{p.model.name}</T></span> : null}
            {s && !s.quiet ? <span role="status" style={row(6)}>{s.active ? <ui.Spinner /> : null}<T size="xs" tone="muted">{s.label}{s.elapsed ? ` ${s.elapsed}` : ''}</T></span> : null}
          </Row>
        )}
        {p.items.map(item)}
        {p.sources.length ? <Sources list={p.sources} label={l.sources(p.sources.length)} act={act.url} /> : null}
        {p.foot || p.stats ? <Row wrap gap={8}>{p.foot ? <Foot a={p.foot} labels={l} act={act} /> : null}{p.stats ? <Stats s={p.stats} /> : null}</Row> : null}
      </Col>
    );
  }
  const reply = part((p, act) => <Reply p={p} act={act} />);
  add('reply', ['Fold', 'Pre', 'Delta', 'Notice', 'Badge', 'Segmented', 'Item', 'Rows', 'Spinner', 'IconButton', 'Button', 'Text'], { ...reply, draw(el, p, act) {
    reply.draw(el, p, act);
    // Where Prism scrolls to: the row or thought of a block.
    el.partFind = (id) => el.partBody.shadowRoot.querySelector(`[data-block="${id}"]`);
  } });

  add('replyStats', ['Text'], part((p) => <Stats s={{ ...p, latest: true }} />, { inline: true }));

  // ── Code: Prism's highlighted lines, in the theme's frame ──
  const code = part((p, act) => (
    <ui.Frame title={p.name} meta={p.labels.lines?.replace?.('{count}', p.lines.length)} actions={<Copy label={p.labels.copy} copied={p.labels.copied} copy={async () => { await navigator.clipboard.writeText(p.code).catch(() => {}); act.copied?.(); }} />}>
      <div style={{ overflowX: 'auto' }} tabIndex={0} aria-label={p.labels.scroll}>
        <div style={{ display: 'grid', gridTemplateColumns: p.numbered ? 'auto 1fr' : '1fr', minWidth: 'max-content' }}>
          {p.lines.map((x, i) => [
            p.numbered ? <span key={`n${i}`} aria-hidden="true" style={{ opacity: 0.45, textAlign: 'end', paddingInlineEnd: 14, userSelect: 'none' }}>{i + 1}</span> : null,
            <span key={i} data-line={{ add: 'add', remove: 'del' }[x.kind]} style={{ whiteSpace: 'pre' }}><slot name={`l${i}`} /></span>,
          ])}
        </div>
      </div>
    </ui.Frame>
  ));
  add('codeBlock', ['Frame', 'IconButton'], { ...code, draw(el, p, act) {
    code.draw(el, p, act);
    el.partBody.innerHTML = p.lines.map((l, i) => `<span slot="l${i}">${l.html || '<br>'}</span>`).join('');
  } });

  // ── Over the page ──
  add('jump', ['IconButton', 'Button'], part((p, act) => {
    const said = zh() ? [['上一個問題', '⌥↑'], ['下一個問題', '⌥↓']] : [['Previous question', 'Alt ↑'], ['Next question', 'Alt ↓']];
    return (
      <Row gap={6} style={{ position: 'absolute', bottom: '100%', left: '50%', transform: 'translateX(-50%)', marginBottom: 8 }}>
        <ui.Bar>{[[-1, <I.top />], [1, <I.bottom />]].map(([by, icon], i) => <ui.IconButton key={by} size="sm" label={said[i][0]} title={said[i].join(' ')} icon={icon} attrs={{ 'data-turn-step': by }} onPress={() => {}} />)}</ui.Bar>
        <ui.Bar><ui.Button size="sm" kind="quiet" icon={<I.bottom />} onPress={() => act.press()}>{p.label}</ui.Button></ui.Bar>
      </Row>
    );
  }, { inline: true }));
  add('selection', ['Floating', 'Button'], part((p, act) => (
    <ui.Floating quiet open={p.open} box={p.box} side="top" onClose={act.close} attrs={{ 'data-testid': 'selection-bar', onPointerDown: (e) => e.preventDefault() }}>
      <Row gap={2}><ui.Button size="sm" kind="quiet" icon={<I.quote />} onPress={() => act.quote()}>{p.label}</ui.Button><ui.Button size="sm" kind="quiet" icon={<I.copy />} onPress={() => act.copy()}>{p.copy}</ui.Button></Row>
    </ui.Floating>
  )));
  add('webSources', ['Button', 'Item', 'Rows', 'Badge'], part((p, act) => (p.single
    ? <ui.Button size="sm" icon={<Icon markup={p.icon} />} onPress={() => act.open(p.sources[0].href)}>{p.label}</ui.Button>
    : p.sources.length ? <Sources list={p.sources} label={p.label} act={act.open} /> : <ui.Badge>{p.label}</ui.Badge>)));
  add('earlier', ['Button'], part((p, act) => <Row style={{ justifyContent: 'center' }}><ui.Button size="sm" kind="quiet" icon={<I.top />} disabled={p.disabled} attrs={{ 'data-testid': 'load-earlier' }} onPress={() => act.press()}>{p.text}</ui.Button></Row>, { inline: true }));

  // ── Files ──
  add('attachment', ['File'], part((p, act) => <ui.File name={p.name} meta={p.meta} busy={p.status === 'loading'} error={p.status === 'error'} icon={<Icon markup={p.icon} />} removeLabel={p.removeLabel} onRemove={p.removeLabel ? () => act.remove() : undefined} />));

}
