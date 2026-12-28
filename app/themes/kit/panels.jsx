// The workbench's bars and views, the tooltip, and pictures seen large.

import { useEffect, useRef, useState } from 'react';
import { zh } from './host.jsx';
import { useAside } from './aside.js';
import { docs } from './docs.jsx';
import { Col, composing, cut, Grow, Icon, Row, row, toneOf } from './shapes.jsx';

export function panels(ui, { part, region }, add) {
  const T = ui.Text;
  const I = ui.icons;
  const Tool = ({ label, icon, onPress, ...rest }) => <ui.IconButton size="sm" label={label} title={label} icon={icon} onPress={onPress} {...rest} />;
  const say = (tw, en) => (zh() ? tw : en);

  /** A row wider than its room: the chosen one of it is in view, and an end that goes on fades. */
  function Strip({ at: chosen, children }) {
    const own = useRef(null);
    const [ends, setEnds] = useState([false, false]);
    const look = () => {
      const el = own.current;
      const now = [el.scrollLeft > 1, el.scrollLeft + el.clientWidth < el.scrollWidth - 1];
      setEnds((was) => (was[0] === now[0] && was[1] === now[1] ? was : now));
    };
    useEffect(() => {
      // (A frame later: a library may draw what is chosen after this.)
      const id = requestAnimationFrame(() => {
        own.current?.querySelector('[role=tab][aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        if (own.current) look();
      });
      return () => cancelAnimationFrame(id);
    }, [chosen]);
    useEffect(() => {
      const watch = new ResizeObserver(look);
      watch.observe(own.current);
      watch.observe(own.current.firstElementChild);
      return () => watch.disconnect();
    }, []);
    const fade = ends[0] || ends[1] ? `linear-gradient(to right, ${ends[0] ? 'transparent, #000 24px' : '#000'}, ${ends[1] ? '#000 calc(100% - 24px), transparent' : '#000'})` : undefined;
    return <div ref={own} onScroll={look} style={{ flex: 1, minWidth: 0, overflowX: 'auto', scrollbarWidth: 'none', scrollPaddingInline: 28, WebkitMaskImage: fade, maskImage: fade }}><div style={{ width: 'max-content' }}>{children}</div></div>;
  }
  docs(ui, { part, region }, add, Strip);
  add('workbench-header', ['Tabs', 'IconButton', 'Spinner', 'Dot'], region((p, act) => (
    <Row gap={4} style={{ height: '100%', width: '100%' }}>
      <Strip at={p.tabs.find((x) => x.active)?.id}>
        <ui.Tabs label={say('分頁', 'Tabs')} value={p.tabs.find((x) => x.active)?.id || ''} onChange={act.select} onClose={act.close} closeLabel={p.labels.close} items={p.tabs.map((x) => ({ value: x.id, name: x.name, icon: <Icon markup={x.icon} />, attrs: { 'data-tab': x.id, title: x.title || undefined }, label: <span style={{ ...row(6), maxWidth: 190 }}><span style={cut}>{x.name}</span>{x.running ? <ui.Spinner /> : null}{x.dirty ? <ui.Dot tone="warning" /> : null}</span> }))} />
      </Strip>
      <Tool label={p.labels.quickOpen} icon={<I.search />} onPress={() => act.quickOpen()} /><Tool label={p.labels.newBrowser} icon={<I.globe />} onPress={() => act.newBrowser()} />
      <Tool label={p.labels.maximize} active={p.maximized} icon={p.maximized ? <I.narrow /> : <I.wide />} onPress={() => act.maximize()} /><Tool label={p.labels.hide} icon={<I.hide />} onPress={() => act.hide()} />
    </Row>
  ), [], 'width:100%;min-width:0'));
  // In place of a file: it is read, can't be shown, or is gone.
  add('workbench-note', ['Empty', 'Spinner'], region((p) => (
    <div role={p.busy ? 'status' : p.bad ? 'alert' : undefined} style={{ display: 'grid', placeItems: 'center' }} data-testid="workbench-note">
      {p.busy ? <Row gap={8}><ui.Spinner />{p.words ? <T size="sm" tone="muted">{p.words}</T> : null}</Row> : <ui.Empty icon={<I.file />} title={p.words} />}
    </div>
  )));
  add('file-header', ['Badge', 'Button', 'IconButton', 'Segmented', 'Delta'], region((p, act) => {
    const l = p.labels;
    if (p.kind !== 'file' && p.kind !== 'diff') return null;
    return (
      <Row gap={6} style={{ width: '100%', height: '100%' }} data-testid="file-header">
        <span title={p.path} style={{ ...cut, flex: 1 }}><T size="xs" tone="muted">{p.parts.slice(0, -1).map((x) => `${x} / `)}</T><T size="xs" weight="medium">{p.parts.at(-1)}</T></span>
        {p.dirty ? <span title={l.unsaved}><ui.Dot tone="warning" /></span> : null}{p.readonly ? <ui.Badge>{l.readonly}</ui.Badge> : null}
        {p.kind === 'diff' ? <><ui.Badge>{l.changes}</ui.Badge><ui.Delta added={p.added} removed={p.removed} /></> : null}
        {p.markdown ? <ui.Segmented small label={l.preview} value={p.markdown} options={[{ value: 'preview', label: l.preview }, { value: 'source', label: l.source }]} onChange={act.view} /> : null}
        {p.canSave ? <Tool label={l.save} disabled={!p.dirty} icon={<I.save />} onPress={() => act.save()} /> : null}
        {p.canOpen ? <ui.Button size="sm" icon={<I.edit />} onPress={() => act.open()}>{l.openFile}</ui.Button> : null}
        <Tool label={l.copyPath} icon={<I.copy />} onPress={() => act.copyPath()} />{p.canReload ? <Tool label={l.reload} icon={<I.redo />} onPress={() => act.reload()} /> : null}
      </Row>
    );
  }));
  const LINE = { add: 'add', del: 'del', hunk: 'hunk', meta: 'hunk' };
  add('diff-view', ['Frame', 'Pre'], region((p) => (
    <Col gap={12} data-testid="diff-view" style={{ paddingBottom: 24 }}>
      {p.edits.map((e, i) => (
        <ui.Frame key={i} title={e.label || p.path.split('/').pop()}>
          <div style={{ overflowX: 'auto' }}><div style={{ display: 'grid', gridTemplateColumns: 'auto auto 1fr', minWidth: 'max-content' }}>
            {e.rows.map((r, n) => [<span key={`o${n}`} style={num}>{r.old}</span>, <span key={`n${n}`} style={num}>{r.new}</span>, <span key={n} data-line={LINE[r.type]} style={{ whiteSpace: 'pre' }}>{{ add: '+ ', del: '− ' }[r.type] || '  '}{r.text}</span>])}
          </div></div>
        </ui.Frame>
      ))}
    </Col>
  ), [], 'width:100%;min-width:0'));
  add('job-header', ['Dot', 'Button', 'Text'], region((p, act) => {
    const l = p.labels;
    return (
      <Row wrap data-testid="job-header" data-status={p.status} style={{ width: '100%' }}>
        {/* What runs, then what can be done about it: side by side, or the one under the other when narrow. */}
        <Row style={{ flex: '1 1 180px', minWidth: 0 }}>
          {p.tone === 'live' ? <ui.Spinner /> : <ui.Dot tone={toneOf(p.tone)} />}
          <span style={{ ...cut, flex: 1 }} title={p.cwd ? `${p.command}\n${p.cwd}` : p.command}><T size="xs" mono>{p.command}</T></span><span style={{ flex: 'none' }}><T size="xs" tone={p.tone === 'bad' ? 'danger' : 'muted'}>{p.text}</T></span>
        </Row>
        <Row style={{ flex: 'none' }}>
          {p.url ? <ui.Button size="sm" title={p.url} icon={<I.globe />} onPress={() => act.url()}>{l.open}</ui.Button> : null}
          {p.status === 'running' ? <ui.Button size="sm" disabled={p.stopping} icon={<ui.Stop />} onPress={() => act.stop()}>{p.stopping ? l.stopping : l.stop}</ui.Button> : null}
          <ui.Button size="sm" kind={p.follow ? '' : 'quiet'} attrs={{ 'aria-pressed': p.follow }} onPress={() => act.follow()}>{l.follow}</ui.Button>
        </Row>
      </Row>
    );
  }));
  /** The address field keeps what is typed until the page's address changes. */
  function Address({ url, label, go }) {
    const [text, setText] = useState(url);
    const at = useRef(null);
    // A new tab waits for an address. Prism focuses its own field a frame later: after that.
    useEffect(() => {
      if (url) return undefined;
      let id = requestAnimationFrame(() => { id = requestAnimationFrame(() => at.current?.querySelector('input')?.focus()); });
      return () => cancelAnimationFrame(id);
    }, []);
    return <div ref={at} style={{ flex: 1, minWidth: 0 }}><ui.Input value={text} label={label} placeholder={label} onChange={setText} attrs={{ autoComplete: 'off', spellCheck: false, onFocus: (e) => e.target.select(), onKeyDown: (e) => { if (composing(e)) return; if (e.key === 'Enter') { e.preventDefault(); go(text); e.target.blur(); } if (e.key === 'Escape') { setText(url); e.target.blur(); } } }} /></div>;
  }
  add('browser-bar', ['IconButton', 'Input'], region((p, act) => (
    <Row gap={4} style={{ width: '100%' }} data-testid="browser-bar">
      <Tool label={p.labels.back} icon={<I.back />} onPress={() => act.back()} /><Tool label={p.labels.forward} icon={<I.forward />} onPress={() => act.forward()} />
      <Tool label={p.loading ? p.labels.stop : p.labels.reload} icon={p.loading ? <I.close /> : <I.redo />} onPress={() => (p.loading ? act.stop() : act.reload())} />
      <Address key={p.url} url={p.url} label={p.labels.placeholder} go={act.go} /><Tool label={p.labels.external} icon={<I.out />} onPress={() => act.external()} />
    </Row>
  )));
  const doc = region((p, act) => {
    if (p.kind !== 'pdf') return <slot name="rest" />;
    const press = (name) => () => act.press(p.items.find((x) => x.data.pdf === name)?.id);
    return (
      <Row gap={4} style={{ width: '100%' }} data-testid="document-bar">
        <Tool label={say('上一頁', 'Previous page')} icon={<I.up />} onPress={press('prev')} /><Tool label={say('下一頁', 'Next page')} icon={<I.down />} onPress={press('next')} /><T size="xs" tone="muted">{p.page} / {p.pages}</T><Grow />
        <Tool label={say('縮小', 'Zoom out')} icon={<I.minus />} onPress={press('out')} /><ui.Button size="sm" kind="quiet" title={say('符合寬度', 'Fit width')} onPress={press('fit')}>{p.zoom}</ui.Button><Tool label={say('放大', 'Zoom in')} icon={<I.plus />} onPress={press('in')} />
      </Row>
    );
  }, [''], 'display:contents');
  add('document-bar', ['IconButton', 'Button', 'Text'], { ...doc, draw(el, p, act) { doc.draw(el, p, act); el.partBody.shadowRoot.firstElementChild.style.display = 'contents'; } });
  const quick = region((p, act) => (
    <ui.Command query={p.query} placeholder={p.placeholder} title={p.labels.title} busy={p.loading} empty={p.empty} hints={[['↑↓', say('選擇', 'Move')], ['↵', say('開啟', 'Open')], ['esc', say('關閉', 'Close')]]} rows={p.rows.map((x) => ({ key: `${x.kind}:${x.dir}:${x.name}`, title: x.name, detail: x.dir, icon: x.kind === 'url' ? <I.globe /> : <I.file /> }))} onQuery={act.query} onPick={act.choose} onClose={act.close} />
  ), [], 'display:contents');
  // (Prism's own quick-open box is only the frame around it: nothing to show.)
  add('quick-open', ['Command'], { ...quick, draw(el, p, act) { quick.draw(el, p, act); el.getRootNode().host?.parentElement?.setAttribute('data-drawn', ''); } });

  add('tooltip', ['Tip'], region((p) => (p.box && p.shown ? (
    <ui.Tip box={p.box} side={p.side}>
      <span data-testid="theme-tip"><b style={{ fontWeight: 500 }}>{p.title}</b>{p.desc ? <span style={{ display: 'block', whiteSpace: 'pre-line', opacity: 0.7 }}>{p.desc}</span> : null}{p.rows.map(([k, v], i) => <span key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, opacity: 0.7 }}><span>{k}</span><span>{v}</span></span>)}</span>
    </ui.Tip>
  ) : null)));

  // ── Pictures ──
  function Look({ open, src, alt, meta, at, total, step, tools, close, onClose }) {
    useEffect(() => {
      if (!open) return undefined;
      const onKey = (e) => {
        const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
        if (by && at + by >= 0 && at + by < total) step(by);
        else if (e.key === 'Escape') onClose();
        else return;
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      window.addEventListener('keydown', onKey, true);
      return () => window.removeEventListener('keydown', onKey, true);
    }, [open, at, total]);
    return (
      <ui.Dialog open={open} picture title={alt || say('圖片', 'Picture')} closeText={close} onClose={onClose} footer={total < 2 && !meta && !tools ? null : <><span style={{ ...cut, flex: 1 }}><T size="xs" tone="muted">{[total > 1 ? `${at + 1} / ${total}` : '', meta].filter(Boolean).join(' · ')}</T></span>{total > 1 ? <><Tool label={say('上一張', 'Previous')} icon={<I.left />} disabled={at <= 0} onPress={() => step(-1)} /><Tool label={say('下一張', 'Next')} icon={<I.right />} disabled={at >= total - 1} onPress={() => step(1)} /></> : null}{tools}</>}>
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 120 }}>{src ? <img src={src} alt={alt} draggable={false} style={{ maxWidth: '100%', maxHeight: '70vh', objectFit: 'contain', borderRadius: 8 }} /> : <ui.Spinner />}</div>
      </ui.Dialog>
    );
  }
  function Light({ p, act }) {
    const [at, setAt] = useState(p.index || 0);
    const shown = p.items?.[at] || p;
    return <Look open={p.open} src={shown.src} alt={shown.alt} at={at} total={p.items?.length || 1} step={(by) => setAt(at + by)} close={p.labels?.close} onClose={act.close} />;
  }
  add('lightbox', ['Dialog', 'IconButton', 'Text'], part((p, act) => <Light p={p} act={act} />));
  function Viewer({ p, act }) {
    const aside = useAside();
    return <Look open={!aside} src={p.src} alt={p.prompt} meta={p.meta} at={p.index} total={Math.max(1, p.total)} step={act.step} close={p.buttons.find((b) => b.id === 'close')?.label} onClose={() => act.press('close')} tools={p.buttons.filter((b) => !['close', 'prev', 'next'].includes(b.id)).map((b) => <Tool key={b.id} label={b.label} active={!!b.on} icon={<Icon markup={b.icon} />} attrs={{ 'data-lb': b.id }} onPress={() => act.press(b.id)} />)} />;
  }
  // A video keeps Prism's player, which knows what to do when it cannot be played.
  add('image-viewer', ['Dialog', 'IconButton', 'Text'], region((p, act) => (p.video ? <slot name="rest" /> : <Viewer p={p} act={act} />), [''], 'display:contents'));
}
const num = { opacity: 0.45, textAlign: 'end', paddingInlineEnd: 10, minWidth: 28, userSelect: 'none' };
