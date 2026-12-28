// A whole turn: the person's message, and everything the agent did about it.
// What Prism renders itself (Markdown, cards, questions) comes in by <slot>.

import { useRef } from 'react';
import { AgentReply, AgentRunStatus, AgentTimeline, CommandOutput, ThinkingBlock } from '@yuhuanowo/yunui/ai';
import { ChatAttachment, ChatAttachmentList, ChatMessage, ChatQuote, GenerationStats, MessageEditButton, MessageEditor, MessageVersions } from '@yuhuanowo/yunui/chat';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { Badge, Button, Collapsible, CollapsibleContent, CollapsibleTrigger, CopyButton, IconButton, Segmented } from '@yuhuanowo/yunui';
import { ChevronDown, Download, RefreshCw, Undo2 } from 'lucide-react';
import { Alert, BASE, part, Svg, zh } from './lib.jsx';
import { output } from './words.js';

/** YunUI's copy button; Prism writes the clipboard. */
const Copy = ({ labels, copy, label = labels.copy, ...props }) => (
  <CopyButton {...props} iconOnly value={copy} labels={{ copy: label, copied: labels.copied, failed: zh() ? '複製失敗' : 'Copy failed' }} />
);

function Message({ p, act }) {
  const l = p.labels;
  const files = (
    <ChatAttachmentList label={l.attachments} className="justify-end">
      {p.attachments.map((a, i) =>
        a.src ? (
          <ChatAttachment key={i} size="lg" name={a.name || l.open} meta={a.meta || undefined} title={a.title} preview={<img src={a.src} alt="" draggable={false} />} onOpen={() => act.open(i)} openLabel={`${l.open} ${a.name}`.trim()} />
        ) : (
          <ChatAttachment key={i} name={a.name} meta={a.meta} title={a.title} icon={<Svg markup={a.icon} />} />
        ),
      )}
    </ChatAttachmentList>
  );
  return (
    <ChatMessage
      role="user"
      density="compact"
      foldLines={12}
      foldLabels={{ showMore: l.more, showLess: l.less }}
      actions={
        p.editing ? undefined : (
          <>
            {p.locked ? null : (
              <>
                <IconButton size="sm" label={l.rewind} icon={<Undo2 size={14} />} data-action="rewind-user" onClick={act.rewind} />
                <MessageEditButton label={l.edit} data-action="edit-user" onClick={act.edit} />
              </>
            )}
            <Copy labels={l} copy={act.copy} data-action="copy-text" />
          </>
        )
      }
    >
      {p.editing ? (
        <div className="flex flex-col gap-2">
          {files}
          {/* Enter sends and Shift+Enter breaks the line, as in Prism's composer. */}
          <MessageEditor submitOnEnter hint={l.hint} value={p.prompt} labels={l.editor} onCancel={act.cancel} onSubmit={act.resend} onSaveOnly={act.saveOnly} />
        </div>
      ) : (
        <div className="flex flex-col items-end gap-2">
          {p.attachments.length ? files : null}
          {p.quote ? <ChatQuote text={p.quote} label={l.quote} className="mb-0" /> : null}
          {p.prompt ? <div className="max-w-full self-stretch"><slot name="body" /></div> : null}
        </div>
      )}
    </ChatMessage>
  );
}

// (`exit`: a command that ran and ended with another code than 0; `awaiting`: its answers are in Prism's box.)
const STATUS = { running: 'running', awaiting: 'waiting', ok: 'done', exit: 'warning', denied: 'cancelled', error: 'error' };

/** A row of Prism's run as an AgentTimeline entry. */
function entry(r, act) {
  if (r.kind === 'stub') return { kind: 'tool', id: String(r.id), verb: '', status: 'done' };
  if (r.kind === 'reasoning') return { kind: 'reasoning', id: String(r.id), label: r.label, content: String(r.id), active: r.active, open: r.open };
  const iconNode = <span data-block={r.id} className="flex"><Svg markup={r.icon} /></span>;
  if (r.kind === 'checkpoint') {
    return { kind: 'tool', id: String(r.id), verb: r.verb, summary: r.summary, status: 'done', iconNode, action: <Button size="sm" variant="ghost" className="-mr-[5px]" onClick={() => act.restore(r.id)}>{r.restore}</Button> };
  }
  const details = [
    r.args && { id: 'args', text: r.args, mono: true },
    r.truncated && { id: 'cut', text: r.truncated },
    r.extra && { id: 'extra', text: <slot name={`x${r.id}`} /> },
    // (A row never opened yet still opens.)
    !r.built && { id: 'later', text: '' },
  ].filter(Boolean);
  // What a command wrote: YunUI's CommandOutput (its colours, the middle of a long one folded).
  const ran = !!r.command && (!!r.output || r.status === 'running');
  return {
    kind: 'tool',
    id: String(r.id),
    verb: r.verb,
    summary: r.summary || undefined,
    status: STATUS[r.status] || 'running',
    iconNode,
    command: r.command || undefined,
    output: ran ? undefined : r.output || undefined,
    outputContent: ran ? <CommandOutput output={r.output} running={r.status === 'running'} labels={output()} /> : undefined,
    details,
    files: r.files.length ? r.files : undefined,
    open: r.open,
    statusText: r.status === 'exit' ? r.statusText : undefined,
    duration: r.duration || undefined,
  };
}

/** A thought's words, and Prism's translate and 原文 under them. */
function Thought({ row, act }) {
  return (
    <div data-block={row.id} className="min-w-0">
      <div className="whitespace-pre-wrap">{row.content}</div>
      {row.actions.length ? (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {row.actions.map((a) => (
            <Button key={a.id} size="sm" variant="ghost" disabled={a.disabled} onClick={() => (a.id === 'zh' ? act.original(row.id) : act.translate(row.id))}>{a.label}</Button>
          ))}
          {row.translated ? <Badge>{row.translated}</Badge> : null}
        </div>
      ) : null}
    </div>
  );
}

// (Rows hang out by their inset, as AgentReply's own parts do.)
function Reasoning({ row, labels, act }) {
  const box = useRef(null);
  return (
    <div ref={box} className="-ml-3">
      <ThinkingBlock
        content={String(row.id)}
        isStreaming={row.active}
        doneLabel={row.label}
        labels={{ title: row.active ? row.label : labels.thinking, active: row.label, inProgress: labels.running }}
        open={row.open}
        onOpenChange={() => act.toggle(row.id, box.current)}
        renderContent={() => <Thought row={row} act={act} />}
      />
    </div>
  );
}

/** A run of thinking and tools as AgentTimeline's props. `pressed` is where the last press was, for Prism to hold the place. */
function timeline(it, labels, act, pressed) {
  const byId = new Map(it.rows.map((r) => [String(r.id), r]));
  const codes = new Set(it.rows.filter((r) => r.status === 'exit').map((r) => r.statusText));
  return {
    entries: it.rows.map((r) => entry(r, act)),
    // One call says it all in its own row.
    open: it.single ? undefined : it.open,
    onOpenChange: it.single ? undefined : (open) => act.run(it.key, open, pressed.current),
    active: !it.single && it.live,
    onToggleRow: (id) => act.toggle(Number(id), pressed.current),
    renderContent: (id) => (byId.has(id) ? <Thought row={byId.get(id)} act={act} /> : null),
    labels: {
      summary: () => it.summary,
      completed: labels.completed,
      failed: labels.failed,
      error: labels.failed,
      cancelled: labels.denied,
      running: labels.running,
      waiting: labels.awaiting,
      warning: codes.size === 1 ? [...codes][0] : labels.nonzero,
      addedLine: labels.addedLine,
      removedLine: labels.removedLine,
      toolOutput: (verb) => verb,
      showDiff: labels.showDiff,
    },
  };
}

function FootActions({ a, labels, act }) {
  const box = useRef(null);
  return (
    <div ref={box} className="contents">
      {a.versions ? (
        <span data-testid="version-switcher" className="contents">
          <MessageVersions {...a.versions} onChange={(i) => act.version(a.key, i, box.current.firstElementChild)} />
        </span>
      ) : null}
      {a.copy ? (
        <>
          <Copy labels={labels} copy={() => act.copy(a.key)} />
          <IconButton size="sm" label={labels.export} icon={<Download size={14} />} data-testid="export-message" onClick={() => act.export(a.key)} />
        </>
      ) : null}
      {a.regen ? (
        <span data-testid="regen" className="inline-flex items-center">
          <IconButton size="sm" label={labels.regen} icon={<RefreshCw size={14} />} data-testid="regen-button" onClick={() => act.regen(a.key)} />
          <IconButton size="sm" label={labels.regenMore} icon={<ChevronDown size={12} />} aria-haspopup="menu" data-testid="regen-menu" onClick={(e) => act.regenMenu(a.key, e.currentTarget)} />
        </span>
      ) : null}
      {a.zh ? (
        <span data-testid="zh-toggle" title={labels.zhTip}>
          <Segmented aria-label={labels.zhTip} value={a.zh} onChange={(v) => act.zh(a.key, v === 'orig')} options={[{ value: 'orig', label: labels.original }, { value: 'conv', label: labels.converted }]} />
        </span>
      ) : null}
      {a.note ? <span data-testid="regen-note">{a.note}</span> : null}
      {a.viewOnly ? <span data-testid="version-view-only">{a.viewOnly}</span> : null}
    </div>
  );
}

function Stats({ s }) {
  return (
    // An earlier reply's numbers show on hover.
    <span data-testid={s.live ? 'reply-stats-live' : 'reply-stats'} className={`ml-1 flex items-center gap-1 ${s.latest ? '' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'}`}>
      <GenerationStats
        variant="inline"
        live={s.live}
        tokensPerSecond={s.rate}
        latencyMs={s.timeMs ?? undefined}
        formatNumber={() => s.rateText}
        formatLatency={() => s.timeText}
        labels={{ speed: '' }}
        details={s.details.length ? s.details.map(([label, value]) => ({ label, value })) : undefined}
        detailsLabel={s.tip}
      />
      {s.tools ? <span>· {s.tools}</span> : null}
      {s.cont ? <span data-testid="reply-continued">· {s.cont}</span> : null}
    </span>
  );
}

const TONE = { info: 'neutral', success: 'success', warning: 'warning', error: 'error' };

function Notice({ row, labels, act }) {
  return (
    <div data-block={row.id}>
      <Collapsible>
        <Alert
          variant={TONE[row.level] || 'neutral'}
          title={row.text}
          actions={
            row.more ? (
              <>
                <CollapsibleTrigger asChild>
                  <Button size="sm" variant="ghost">{labels.details}</Button>
                </CollapsibleTrigger>
                <Copy labels={labels} label={labels.copyNotice} copy={() => act.copyNotice(row.id)} />
              </>
            ) : undefined
          }
        >
          {row.more ? (
            <CollapsibleContent>
              <pre className="m-0 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{row.more}</pre>
            </CollapsibleContent>
          ) : null}
        </Alert>
      </Collapsible>
    </div>
  );
}

const slot = (name) => <slot name={name} />;

function item(it, p, act, pressed) {
  if (it.type === 'run' && !it.wake) return { id: it.id, type: 'tools', ...timeline(it, p.labels, act, pressed) };
  let run;
  if (it.type === 'run') {
    const { entries, ...props } = timeline(it, p.labels, act, pressed);
    run = <div className="-ml-3"><AgentTimeline blocks={entries} {...props} /></div>;
  }
  const node =
    it.type === 'reasoning' ? <Reasoning row={it.row} labels={p.labels} act={act} />
    : it.type === 'run' ? run
    : it.type === 'notice' ? <Notice row={it.row} labels={p.labels} act={act} />
    : it.type === 'actions' ? <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground"><FootActions a={it.actions} labels={p.labels} act={act} /></div>
    : <slot name={it.id} />;
  // A wake's work is set in from the rest.
  if (it.wake) return { id: it.id, type: 'node', node: <div className="border-l border-hairline pl-3">{it.type === 'text' ? <slot name={it.id} /> : node}</div> };
  return it.type === 'text' ? { id: it.id, type: 'text', content: it.id } : { id: it.id, type: 'node', node };
}

// (The model's name and any web page open through Prism, not by a link of the WebView's.)
function Reply({ p, act }) {
  const { status, model, stats } = p;
  const Link = useRef(null);
  const pressed = useRef(null);
  Link.current ||= ({ href, children, target: _target, ...props }) => (
    <a {...props} href={href} onClick={(e) => { e.preventDefault(); act.url(href); }}>{children}</a>
  );
  const body = (
    <div className="contents" onClickCapture={(e) => (pressed.current = e.target)}>
    <YunUIProvider adapters={{ ...BASE, Link: Link.current }}>
      <AgentReply
        parts={p.items.map((it) => item(it, p, act, pressed))}
        renderContent={slot}
        sources={p.sources.length ? p.sources : undefined}
        sourcesLabels={{ summary: p.labels.sources(p.sources.length) }}
        actions={
          p.foot || stats ? (
            <>
              {p.foot ? <FootActions a={p.foot} labels={p.labels} act={act} /> : null}
              {stats ? <Stats s={stats} /> : null}
            </>
          ) : undefined
        }
      />
    </YunUIProvider>
    </div>
  );
  if (p.bare) return <div className="mx-auto w-full max-w-[820px] py-1 sm:pl-[38px]">{body}</div>;
  return (
    <ChatMessage
      role="assistant"
      density="compact"
      name={p.name}
      avatar={p.face ? <slot name="face" /> : undefined}
      badges={
        <>
          {status ? (
            // Said once: while the reply itself shows the activity, this one is only heard.
            <span className={status.quiet ? 'sr-only' : 'contents'}>
              <AgentRunStatus label={status.label} phase={status.phase} active={status.active} elapsed={status.elapsed} className="min-h-6 py-0" />
            </span>
          ) : null}
          {p.title ? <span className="text-muted-foreground">{p.title}</span> : null}
          {model ? (
            <span title={model.tip} className="flex items-center gap-1 text-muted-foreground">
              <Svg markup={model.icon} />
              {model.name}
            </span>
          ) : null}
        </>
      }
    >
      {body}
    </ChatMessage>
  );
}

const reply = part((p, act) => <Reply p={p} act={act} />);
const ROW = '[data-yunui=agent-tool-row], [data-yunui=thinking-block], [data-yunui=agent-timeline-reasoning-disclosure]';

export default {
  message: part((p, act) => <Message p={p} act={act} />),
  reply: {
    drop: reply.drop,
    draw(el, props, act) {
      reply.draw(el, props, act);
      // Where Prism scrolls to: the row or thought of a block.
      el.partFind = (id) => {
        const hit = el.partBody.shadowRoot.querySelector(`[data-block="${id}"]`);
        return hit && (hit.closest(ROW) || hit);
      };
    },
  },
};
