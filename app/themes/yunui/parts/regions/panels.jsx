// The workbench's smaller bars and views (js/workbench.js, browser.js,
// docview.js): a file's header, its changes, a job's header, the browser's
// bar, a PDF's bar and quick open.

import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Chip, IconButton, Input, Kbd, SegmentedTray, StatusIndicator } from '@yuhuanowo/yunui';
import { CodeBlock } from '@yuhuanowo/yunui/patterns';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { ArrowLeft, ArrowRight, Copy, ExternalLink, FileCode, FilePen, Globe, Minus, Plus, RotateCw, Save, Square, X, ChevronDown, ChevronUp } from 'lucide-react';
import { Palette, region, zh } from '../lib.jsx';

const FileHead = ({ p, act }) => {
  const l = p.labels;
  return (
    <div className="flex h-full w-full min-w-0 items-center gap-1.5 text-xs" data-testid="file-header">
      <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap" title={p.path}>
        {p.parts.map((x, i) => (
          <span key={i} className={`min-w-0 truncate ${i === p.parts.length - 1 ? '' : 'text-muted-foreground'}`}>{i ? <span className="mr-1 text-muted-foreground">/</span> : null}{x}</span>
        ))}
        {p.dirty && <StatusIndicator status="away" title={l.unsaved} />}
        {p.readonly && <Badge variant="secondary">{l.readonly}</Badge>}
        {p.kind === 'diff' && <Badge variant="secondary">{l.changes}</Badge>}
        {p.kind === 'diff' && <span className="tabular-nums"><span className="text-success">+{p.added}</span> <span className="text-error">−{p.removed}</span></span>}
      </span>
      {p.markdown && <SegmentedTray aria-label={l.preview} value={p.markdown} options={[{ value: 'preview', label: l.preview }, { value: 'source', label: l.source }]} onChange={act.view} />}
      {p.canSave && <IconButton size="sm" label={l.save} disabled={!p.dirty} icon={<Save />} onClick={() => act.save()} />}
      {p.canOpen && <Button size="sm" variant="secondary" className="gap-1.5" onClick={() => act.open()}><FilePen aria-hidden className="size-3.5" />{l.openFile}</Button>}
      <IconButton size="sm" label={l.copyPath} icon={<Copy />} onClick={() => act.copyPath()} />
      {p.canReload && <IconButton size="sm" label={l.reload} icon={<RotateCw />} onClick={() => act.reload()} />}
    </div>
  );
};

const DIFF_WORDS = {
  'zh-TW': { copy: '複製', copied: '已複製', 'codeBlock.lineCount': '{count} 行', 'codeBlock.copyFull': '複製', 'codeBlock.copyError': '複製失敗', 'codeBlock.scrollHorizontally': '可左右捲動', 'codeBlock.scrollRegion': '變更', 'codeBlock.addedLine': '新增：', 'codeBlock.removedLine': '刪除：' },
  en: { copy: 'Copy', copied: 'Copied', 'codeBlock.lineCount': '{count} lines', 'codeBlock.copyFull': 'Copy', 'codeBlock.copyError': 'Copy failed', 'codeBlock.scrollHorizontally': 'Scroll sideways', 'codeBlock.scrollRegion': 'Changes', 'codeBlock.addedLine': 'Added:', 'codeBlock.removedLine': 'Removed:' },
};
const num = (n) => (n === '' || n === undefined || n === null ? null : n);
const KIND = { add: 'add', del: 'remove', hunk: 'highlight', meta: 'highlight', ctx: 'context' };

/** One code block for each edit: its lines, numbers and marks. */
const Diff = ({ p }) => (
  <YunUIProvider adapters={{ useT: () => (key, o) => (DIFF_WORDS[zh() ? 'zh-TW' : 'en'][key] ?? key).replace('{count}', o?.count ?? '') }}>
    <div className="flex flex-col gap-3 pb-6" data-testid="diff-view">
      {p.edits.map((e, i) => (
        <CodeBlock
          key={i}
          language="diff"
          filename={e.label || p.path.split('/').pop()}
          showLineNumbers
          code={e.rows.filter((r) => r.type !== 'hunk' && r.type !== 'meta').map((r) => r.text).join('\n')}
          lines={e.rows.map((r) => ({ content: r.text, kind: KIND[r.type] || 'context', oldNumber: num(r.old), number: num(r.new) }))}
        />
      ))}
    </div>
  </YunUIProvider>
);

const DOT = { live: 'online', ok: 'neutral', bad: 'busy', idle: 'offline' };
const JobHead = ({ p, act }) => {
  const l = p.labels;
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-2" data-testid="job-header" data-status={p.status}>
      {/* What runs, then what can be done about it: the one under the other when narrow. */}
      <div className="flex min-w-0 flex-[1_1_180px] items-center gap-2">
        <StatusIndicator status={DOT[p.tone] || 'neutral'} pulse={p.tone === 'live'} />
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={p.cwd ? `${p.command}\n${p.cwd}` : p.command}>{p.command}</span>
        <span className={`shrink-0 text-xs ${p.tone === 'bad' ? 'text-error' : 'text-muted-foreground'}`}>{p.text}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {p.url && <Button size="sm" variant="secondary" className="gap-1.5" title={p.url} onClick={() => act.url()}><Globe aria-hidden className="size-3.5" />{l.open}</Button>}
        {p.status === 'running' && <Button size="sm" variant="secondary" className="gap-1.5" disabled={p.stopping} onClick={() => act.stop()}><Square aria-hidden className="size-3" />{p.stopping ? l.stopping : l.stop}</Button>}
        <Chip pressed={p.follow} onClick={() => act.follow()}>{l.follow}</Chip>
      </div>
    </div>
  );
};

/** The address field keeps what is typed until the page's address changes. */
const Address = ({ url, label, go }) => {
  const [value, setValue] = useState(url);
  const field = useRef(null);
  // A new tab waits for an address. Prism focuses its own field a frame later: after that.
  useEffect(() => {
    if (url) return undefined;
    let id = requestAnimationFrame(() => { id = requestAnimationFrame(() => field.current?.focus()); });
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <Input
      ref={field}
      aria-label={label}
      placeholder={label}
      spellCheck={false}
      autoComplete="off"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.target.select()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); go(value); e.target.blur(); }
        if (e.key === 'Escape') { setValue(url); e.target.blur(); }
      }}
    />
  );
};

const BrowserBar = ({ p, act }) => {
  const l = p.labels;
  return (
    <div className="flex w-full min-w-0 items-center gap-1" data-testid="browser-bar">
      <IconButton size="sm" label={l.back} icon={<ArrowLeft />} onClick={() => act.back()} />
      <IconButton size="sm" label={l.forward} icon={<ArrowRight />} onClick={() => act.forward()} />
      <IconButton size="sm" label={p.loading ? l.stop : l.reload} icon={p.loading ? <X /> : <RotateCw />} onClick={() => (p.loading ? act.stop() : act.reload())} />
      <div className="min-w-0 flex-1"><Address key={p.url} url={p.url} label={l.placeholder} go={act.go} /></div>
      <IconButton size="sm" label={l.external} icon={<ExternalLink />} onClick={() => act.external()} />
    </div>
  );
};

const DOC_WORDS = { 'zh-TW': { prev: '上一頁', next: '下一頁', out: '縮小', fit: '符合寬度', in: '放大' }, en: { prev: 'Previous page', next: 'Next page', out: 'Zoom out', fit: 'Fit width', in: 'Zoom in' } };
const DocBar = ({ p, act }) => {
  const w = DOC_WORDS[zh() ? 'zh-TW' : 'en'];
  const key = (name) => p.items.find((x) => x.data.pdf === name)?.id;
  const press = (name) => () => act.press(key(name));
  return (
    <div className="flex w-full items-center gap-1" data-testid="document-bar">
      <IconButton size="sm" label={w.prev} icon={<ChevronUp />} onClick={press('prev')} />
      <IconButton size="sm" label={w.next} icon={<ChevronDown />} onClick={press('next')} />
      <span className="px-1 text-xs tabular-nums text-muted-foreground">{p.page} / {p.pages}</span>
      <span className="flex-1" />
      <IconButton size="sm" label={w.out} icon={<Minus />} onClick={press('out')} />
      <Button size="sm" variant="ghost" title={w.fit} className="min-w-16 tabular-nums" onClick={press('fit')}>{p.zoom}</Button>
      <IconButton size="sm" label={w.in} icon={<Plus />} onClick={press('in')} />
    </div>
  );
};

const QO_WORDS = { 'zh-TW': { close: '關閉', move: '選擇', open: '開啟' }, en: { close: 'Close', move: 'Move', open: 'Open' } };
function QuickOpen({ p, act }) {
  const w = QO_WORDS[zh() ? 'zh-TW' : 'en'];
  const items = p.rows.map((x, i) => ({
    id: `${x.kind}:${x.dir}:${x.name}`,
    icon: x.kind === 'url' ? <Globe aria-hidden className="size-4" /> : <FileCode aria-hidden className="size-4" />,
    title: x.name,
    description: x.dir || undefined,
    onSelect: () => act.choose(i),
  }));
  return (
    <Palette
      open
      onClose={act.close}
      query={p.query}
      onQueryChange={act.query}
      items={items}
      loading={p.loading}
      empty={p.empty}
      initial={p.empty}
      labels={{ placeholder: p.placeholder, title: p.labels.title, close: w.close }}
      footer={
        <span className="flex w-full min-w-0 items-center gap-3.5">
          <span className="flex items-center gap-1.5"><Kbd>↑↓</Kbd>{w.move}</span>
          <span className="flex items-center gap-1.5"><Kbd>↵</Kbd>{w.open}</span>
          <span className="flex items-center gap-1.5"><Kbd>esc</Kbd>{w.close}</span>
          <span className="min-w-0 flex-1 truncate text-right font-mono text-2xs" title={p.root}>{p.root}</span>
        </span>
      }
    />
  );
}

// A sheet's cell is content: Prism's own, laid out by its own bar.
const doc = region((p, act) => (p.kind === 'pdf' ? <DocBar p={p} act={act} /> : <slot name="rest" />), [''], 'display:contents');

// (Prism's own quick-open box is only the frame around it: nothing to show.)
const quick = region((p, act) => <QuickOpen p={p} act={act} />, [], 'display:contents');

export default {
  'file-header': region((p, act) => (p.kind === 'file' || p.kind === 'diff' ? <FileHead p={p} act={act} /> : null)),
  'diff-view': region((p) => <Diff p={p} />, [], 'width:100%;min-width:0'),
  'job-header': region((p, act) => <JobHead p={p} act={act} />),
  'browser-bar': region((p, act) => <BrowserBar p={p} act={act} />),
  'document-bar': {
    ...doc,
    draw(el, props, act) {
      doc.draw(el, props, act);
      el.partBody.shadowRoot.firstElementChild.style.display = 'contents';
    },
  },
  'quick-open': {
    ...quick,
    draw(el, props, act) {
      quick.draw(el, props, act);
      el.getRootNode().host?.parentElement?.setAttribute('data-drawn', '');
    },
  },
};
