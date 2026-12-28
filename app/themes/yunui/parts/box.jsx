// The chat's whole box: YunUI's ChatComposer, with its ContextMeter and UsageDialog.

import { useRef, useState } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, Popover, PopoverAnchor, PopoverContent } from '@yuhuanowo/yunui';
import { ChatAttachment, ChatAttachmentList, ChatComposer } from '@yuhuanowo/yunui/chat';
import { ContextMeter, UsageDialog } from '@yuhuanowo/yunui/ai';
import { Blocks, Brain, Compass, CreditCard, Eye, FileText, FoldVertical, Image, Infinity as Forever, Ellipsis, Layers, List, Loader2, MessageSquareText, Wrench, X } from 'lucide-react';
import { part, Svg } from './lib.jsx';
import { KeepChip, Line, Note, useAsked } from './box-extras.jsx';
import { Picker } from './picker.jsx';
import { ModeSwitch } from './composer.jsx';

// What stands under the model list (js/composer-part.js).
const MORE = { __all: <List size={14} />, __prompt: <MessageSquareText size={14} />, __plan: <CreditCard size={14} /> };

const TOOL_ICONS = { plan: Compass, keep: Forever };
const MARKS = { reasoning: Brain, tools: Wrench, vision: Eye };
const svg = (markup) => markup && <Svg markup={markup} />;
const fill = (text, a, b) => text.replace('{a}', a).replace('{b}', b);

function usageLabels({ usage, usageText }) {
  return {
    ...usage,
    of: (used, limit) => fill(usageText.of, used, limit),
    left: (n) => fill(usageText.left, n),
    contextUsed: (p) => fill(usageText.contextUsed, p),
    fromCache: (p) => fill(usageText.fromCache, p),
  };
}

function Attachment({ a, p, act }) {
  const l = p.labels;
  return (
    <ChatAttachment
      name={a.name}
      meta={a.meta}
      status={a.status}
      title={a.meta ? `${a.name}\n${a.meta}` : a.name}
      preview={a.src ? <img src={a.src} alt="" className="size-full object-cover" /> : a.image ? <Image aria-hidden className="size-4" /> : a.status === 'loading' ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <FileText aria-hidden className="size-4" />}
      onOpen={a.src ? () => act.open(a.id) : undefined}
      openLabel={`${l.open} ${a.name}`}
      className="max-w-80"
      data-file={a.id}
      actions={
        <>
          {a.pasted && <IconButton size="xs" icon={<FileText className="size-3.5" />} label={l.inline} onClick={() => act.inline(a.id)} />}
          <IconButton size="xs" icon={<X className="size-3.5" />} label={l.remove} onClick={() => act.remove(a.id)} />
        </>
      }
    />
  );
}

function Box({ p, act }) {
  const l = p.labels;
  const [details, setDetails] = useState(false);
  useAsked(p.showUsage, () => setDetails(true));
  // Prism's pickers hang from the key marked `data-composer-model`.
  const trigger = useRef(null);
  const note = useRef(null);
  const compact = p.canCompact && p.meter?.full;
  // The ⋯ key: what stands under the model list, compacting before the window is
  // nearly full, and the lists of skills, servers and hosts.
  const skills = p.commands?.some((c) => c.id === 'skills');
  const more = p.modelMore?.length || (p.canCompact && !compact) ? (
    <DropdownMenu modal={false}>
      <span ref={trigger} data-composer-model="" className="inline-flex">
        <DropdownMenuTrigger asChild>
          <IconButton size="sm" label={l.modelMore} icon={<Ellipsis />} data-testid="composer-model-more" />
        </DropdownMenuTrigger>
      </span>
      {/* What a choice opens takes the focus itself. */}
      <DropdownMenuContent side="top" align="start" onCloseAutoFocus={(e) => e.preventDefault()}>
        {p.modelMore?.map((m) => <DropdownMenuItem key={m.id} data-model-more={m.id} onSelect={() => act.model(m.id)}>{MORE[m.id]}{m.label}</DropdownMenuItem>)}
        {p.canCompact && !compact ? <DropdownMenuItem data-composer-compact="" onSelect={act.compact}><FoldVertical size={14} />{l.compact}</DropdownMenuItem> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;
  const toolbar = more || compact || p.keep || p.modeSwitch ? (
    <>
      {p.modeSwitch && <ModeSwitch p={p.modeSwitch} onChange={(v) => v !== p.modeSwitch.value && act.tool('plan')} />}
      {more}
      {compact && <IconButton size="sm" icon={<Layers />} label={l.compact} data-composer-compact="" onClick={act.compact} />}
      {p.keep && <KeepChip k={p.keep} act={act} />}
    </>
  ) : undefined;
  // (Without a `limit`, of a model whose window isn't known, it shows the count alone.)
  const meter = p.meter && { used: p.meter.used, limit: p.meter.limit || undefined, segments: p.meter.segments };
  const labels = p.meter && usageLabels(l);
  return (
    <div>
      <Note n={p.note} act={act} />
      <ChatComposer
        value={p.value}
        // (A note chosen after "@" is a link: `[[its name]]`.)
        onChange={(v) => { const n = note.current; note.current = null; act.type(n ? v.replace(`@${n.label}`, () => n.id) : v); }}
        onSend={act.send}
        onStop={act.stop}
        onEditLast={act.recall}
        // While a reply runs, words typed are sent into it; Stop keeps its place.
        loading={p.running}
        sendWhileLoading
        dragging={p.dragging || undefined}
        placeholder={p.placeholder}
        quote={p.quote ? { text: p.quote, onRemove: act.unquote } : undefined}
        minRows={1}
        allowSendEmpty={p.allowSendEmpty}
        sendDisabled={p.sendDisabled}
        attach
        onFiles={act.files}
        attachments={p.attachments.length ? (
          <ChatAttachmentList label={l.attachments}>
            {p.attachments.map((a) => <Attachment key={a.id} a={a} p={p} act={act} />)}
          </ChatAttachmentList>
        ) : undefined}
        toolbar={toolbar}
        // The lists of skills, servers and hosts: Prism's own rows of the "+" menu. (After this menu has gone: the
        // next one takes the focus.)
        addItems={skills ? [{ id: 'tool-lists', label: l.toolLists, icon: <Blocks size={14} />, onSelect: () => setTimeout(() => act.command('skills')) }] : undefined}
        // (Plan has its switch in the row.)
        tools={p.tools.filter((x) => !(p.modeSwitch && x.id === 'plan')).map((x) => {
          const Icon = TOOL_ICONS[x.icon];
          return { id: x.id, label: x.label, description: x.description, icon: <Icon aria-hidden />, active: x.active, onToggle: () => act.tool(x.id) };
        })}
        connectors={{ items: p.connectors.map((c) => ({ ...c, icon: svg(c.icon) })), onToggle: act.connector, onConnect: act.connect, onManage: act.manage }}
        modes={p.modes ? { ...p.modes, options: p.modes.options.map((o) => ({ ...o, icon: svg(o.icon) })), onChange: act.policy } : undefined}
        commandItems={p.commands?.map((c) => ({ ...c, icon: svg(c.icon) }))}
        onCommandSelect={(c) => act.command(c.id)}
        sourceItems={p.sources ? p.sources.map((s) => ({ ...s, icon: svg(s.icon) })) : undefined}
        onSourceToggle={p.sources ? (id) => { note.current = p.sources.find((s) => s.id === id && s.note) || null; } : undefined}
        sourceChips={false}
        modelItems={p.models?.map((m) => ({
          ...m,
          icon: svg(m.icon),
          marks: m.marks?.length ? m.marks.map((k) => {
            const Icon = MARKS[k.kind];
            return <span key={k.kind} title={k.label} className="inline-flex"><Icon aria-label={k.label} className="size-3" /></span>;
          }) : undefined,
        }))}
        selectedModelId={p.model}
        onModelChange={act.model}
        effort={p.effort ? { ...p.effort, onChange: act.effort } : undefined}
        meter={meter ? <ContextMeter {...meter} labels={labels} onOpenDetails={() => setDetails(true)} /> : undefined}
        labels={{ ...l, stopShortcut: 'Esc', connectorsOn: (n) => fill(l.usageText.connectorsOn, n) }}
      />
      <Line l={p.line} act={act} />
      {/* A group's room: who answers, and what Enter does. */}
      {p.hint ? <p className="m-0 px-3 pt-1 text-xs text-muted-foreground" data-testid="composer-hint">{p.hint}</p> : null}
      {/* The full picker, over the model key. */}
      {p.picker && (
        <Popover open onOpenChange={(open) => !open && act.pickerClose()}>
          <PopoverAnchor virtualRef={trigger} />
          <PopoverContent side="top" align="start" collisionPadding={8} className="w-[680px] max-w-[calc(100vw-24px)] p-0" data-testid="model-selector-panel">
            <Picker p={p.picker} act={act.picker} />
          </PopoverContent>
        </Popover>
      )}
      {p.meter && (
        <UsageDialog
          open={details}
          onOpenChange={setDetails}
          context={meter}
          totals={p.meter.totals || undefined}
          models={p.meter.models}
          labels={labels}
        />
      )}
    </div>
  );
}

export default { composer: part((p, act) => <Box p={p} act={act} />) };
