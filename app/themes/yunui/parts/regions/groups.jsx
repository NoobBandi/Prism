// Groups (js/groups-view.js): the list (part `groups-list`), a room's header and
// its side panel (`room-header`, `room-rail`), and the room's feed (`feed-row`).

import { useEffect, useRef, useState } from 'react';
import { Badge, Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, HoverCard, HoverCardContent, HoverCardTrigger, IconButton, Input, ListItem, Picker } from '@yuhuanowo/yunui';
import { AgentAvatarGroup, AgentRunStatus } from '@yuhuanowo/yunui/ai';
import { ChatHeader, ChatMarker, ChatMessage } from '@yuhuanowo/yunui/chat';
import { GroupLabel, InspectorRow, InspectorSection, RowList } from '@yuhuanowo/yunui/patterns';
import { Download, ImageUp, Pause, Play, Plus, Settings, Sparkles, Trash2, Users, X } from 'lucide-react';
import { composing } from '../menu-shell.jsx';
import { Models } from '../models.jsx';
import { Face, ink, region, Svg, zh } from '../lib.jsx';

const WORDS = {
  'zh-TW': { placeholder: '請選擇', search: '搜尋', noResults: '沒有符合的項目', clearSearch: '清除搜尋' },
  en: { placeholder: 'Select…', search: 'Search', noResults: 'No matches', clearSearch: 'Clear search' },
};

/** The picture a group was given, from Prism's avatar markup. */
const picture = (markup) => /<img[^>]*\ssrc="([^"]+)"/.exec(markup || '')?.[1];

const marked = (m) => ({ id: m.id || m.name, color: ink(m.color), state: m.working ? 'working' : 'idle' });

/** A group's face: its picture, or its members' marks as one (AgentAvatarGroup), the lead first. */
function GroupFace({ avatar, members, size = 36 }) {
  const src = picture(avatar);
  if (src) return <img src={src} alt="" draggable={false} className="shrink-0 rounded-xl object-cover" style={{ width: size, height: size }} />;
  if (!members.length) return <Face size={size} />;
  return <AgentAvatarGroup size={size} agents={members.map(marked)} lead={marked(members.find((m) => m.lead) || members[0]).id} />;
}

function Preview({ p }) {
  const text = <span className="min-w-0 truncate">{p.from ? `${p.from}：${p.text}` : p.text}</span>;
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      {p.kind === 'need' ? <Badge variant="warning" className="min-w-0 shrink"><span className="truncate">{p.text}</span></Badge> : null}
      {p.kind === 'working' ? <Badge variant="info" className="min-w-0 shrink"><span className="truncate">{p.text}</span></Badge> : null}
      {p.kind === 'keep' ? <><span className="flex shrink-0"><Svg markup={p.icon} /></span>{text}</> : null}
      {p.kind === 'said' || p.kind === 'about' ? text : null}
    </span>
  );
}

const List = ({ p, act }) => (
  <div className="flex h-full min-h-0 flex-col" data-testid="group-list">
    <div className="flex shrink-0 items-center gap-1 px-3 pt-4 pb-2">
      <h1 className="m-0 min-w-0 flex-1 truncate pl-2 text-base font-semibold">{p.title}</h1>
      {p.pauseAll && <IconButton size="sm" label={p.pauseAll.label} title={p.pauseAll.tip} data-testid="kw-pause-all" data-stopped={p.pauseAll.stopped} icon={p.pauseAll.stopped ? <Play /> : <Pause />} onClick={() => act.pauseAll()} />}
      <IconButton size="sm" label={p.labels.new} data-testid="group-new" icon={<Plus />} onClick={() => act.create()} />
    </div>
    <ul className="m-0 flex min-h-0 flex-1 list-none flex-col gap-0.5 [overflow-y:var(--yunui-scroll,auto)] pb-2 pl-2 pr-[calc(0.5rem-var(--yunui-scrollbar,0px))] [scrollbar-gutter:stable]">
      {p.groups.map((g) => (
        <li key={g.id}>
          <ListItem data-lines="2" data-testid="group-row" data-id={g.id} aria-current={g.active ? 'page' : undefined} className={g.active ? 'active' : undefined} onClick={() => act.open(g.id)}>
            <GroupFace avatar={g.avatar} members={g.faces} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-ui font-medium">{g.name}</span>
                <span className="shrink-0 text-2xs text-muted-foreground">{g.time}</span>
              </span>
              <Preview p={g.preview} />
            </span>
          </ListItem>
        </li>
      ))}
    </ul>
  </div>
);

const Header = ({ p, act }) => (
  <ChatHeader
    left={(
      <>
        {picture(p.avatar) && <GroupFace avatar={p.avatar} members={p.members} size={32} />}
        <Button variant="ghost" className="h-auto min-w-0 flex-col items-start gap-0 rounded-xl px-2 py-1 text-foreground" data-testid="group-title" title={p.labels.info} aria-expanded={p.panelOpen} onClick={() => act.panel()}>
          <span className="truncate text-sm font-medium">{p.title}</span>
          <span className="truncate text-xs text-muted-foreground" data-live={p.live}>{p.sub}</span>
        </Button>
      </>
    )}
    status={<slot name="keep" />}
    actions={(
      <>
        {/* Resting on the faces says who they are; a press opens the panel, as ever. */}
        <HoverCard>
          <HoverCardTrigger asChild>
            <Button variant={p.panelOpen ? 'secondary' : 'ghost'} size="sm" aria-pressed={p.panelOpen} aria-label={p.labels.members} data-testid="group-faces" onClick={(e) => { e.preventDefault(); act.panel(); }}>
              <span className="flex items-center gap-0.5">
                {p.members.slice(0, 4).map((m) => <Face key={m.id} id={m.id} color={m.color} size={20} state={m.working ? 'working' : 'idle'} />)}
              </span>
              {p.members.length > 4 && <span className="text-2xs">+{p.members.length - 4}</span>}
            </Button>
          </HoverCardTrigger>
          <HoverCardContent align="end" className="w-64 p-2">
            <ul className="m-0 flex max-h-72 list-none flex-col gap-1 overflow-y-auto p-0">
              {p.members.map((m) => (
                <li key={m.id} className="flex min-w-0 items-center gap-2 px-1 py-0.5">
                  <Face id={m.id} color={m.color} size={28} state={m.working ? 'working' : 'idle'} />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-ui font-medium">{m.name}</span>
                    <span className="truncate text-2xs text-muted-foreground">{m.role}</span>
                  </span>
                </li>
              ))}
            </ul>
          </HoverCardContent>
        </HoverCard>
        {p.canExport && <IconButton size="sm" label={p.labels.export} data-testid="group-export" icon={<Download />} onClick={() => act.export()} />}
        <IconButton size="sm" label={p.labels.settings} data-testid="group-edit" icon={<Settings />} onClick={() => act.settings()} />
      </>
    )}
  />
);

/** A name or a line, kept as it is until Enter or leaving it; Esc takes it back. */
function Line({ value, placeholder, title, strong, onCommit, 'data-testid': testid, ...rest }) {
  const [text, setText] = useState(null); // null: only read
  const button = useRef(null);
  const back = useRef(false);
  useEffect(() => {
    if (text === null && back.current) button.current?.focus();
    back.current = false;
  }, [text]);
  if (text === null) {
    return (
      <Button ref={button} variant="ghost" size="sm" title={title} data-testid={testid} className={`h-auto max-w-full py-1 whitespace-normal [overflow-wrap:anywhere] ${strong ? 'text-base font-semibold text-foreground' : ''}`} onClick={() => setText(value)}>
        {value || placeholder}
      </Button>
    );
  }
  const done = (keep, focus) => {
    back.current = focus;
    setText(null);
    if (keep && text !== value) onCommit(text);
  };
  return (
    <Input
      {...rest}
      autoFocus
      className="text-center"
      data-testid={testid}
      placeholder={placeholder}
      value={text}
      spellCheck={false}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== null && done(true, false)}
      onKeyDown={(e) => {
        if (composing(e.nativeEvent)) return;
        if (e.key === 'Enter') {
          e.preventDefault(); // or the button that gets the focus is pressed by it
          done(true, true);
        }
        if (e.key === 'Escape') {
          e.stopPropagation();
          done(false, true);
        }
      }}
    />
  );
}

const Choice = ({ label, value, options, onChange, ...rest }) => (
  <Picker
    aria-label={label}
    size="sm"
    value={value}
    options={options}
    labels={WORDS[zh() ? 'zh-TW' : 'en']}
    onChange={onChange}
    {...rest}
  />
);

function Setting({ s, act }) {
  // Asked for from elsewhere (Keep working's chip): shown.
  const title = useRef(null);
  useEffect(() => { if (s.asked) title.current?.scrollIntoView({ block: 'center' }); }, [s.asked]);
  const value = String(s.value);
  const options = s.options.map((o) => ({ value: String(o.value), label: o.label, description: o.sub }));
  // (A value that was typed in Settings is in no list.)
  if (value && !options.some((o) => o.value === value)) options.unshift({ value, label: s.text });
  // Nothing chosen (the scratch folder) says what that is.
  const words = { ...WORDS[zh() ? 'zh-TW' : 'en'], placeholder: s.text };
  // An amount of one's own, typed into the list.
  const custom = s.custom && { allowCustom: (text) => Number(text) >= s.custom.min, searchable: true };
  if (s.custom) Object.assign(words, { search: s.custom.label, create: (text) => `${s.custom.set} $${text}` });
  const own = s.other ? <Button variant="ghost" size="sm" onClick={() => act.chooseFolder()}>{s.other}</Button> : undefined;
  // What it means stands under the choices, as in Prism's own menu.
  const other = s.hint || own ? <div className="flex flex-col gap-1">{s.hint ? <p className="m-0 max-w-64 px-1 text-2xs text-muted-foreground">{s.hint}</p> : null}{own}</div> : undefined;
  return (
    <>
      <InspectorRow
        label={<span ref={title} className="flex items-center gap-2" title={s.tip} data-testid={`group-row-${s.id}`}><Svg markup={s.icon} />{s.label}</span>}
      >
        <Choice label={s.label} value={value} options={options} labels={words} footer={other} panelWidth="auto" align="end" onChange={(v) => act.pick(s.id, v)} className="w-full" {...custom} />
      </InspectorRow>
      {s.limits?.map((l) => (
        <InspectorRow key={l.id} label={<span className="pl-6">{l.label}</span>}>
          <Choice label={l.label} value={String(l.value)} options={l.options.map((o) => ({ value: String(o.value), label: o.label }))} align="end" className="w-full" onChange={(v) => act.pick(l.id, v)} />
        </InspectorRow>
      ))}
    </>
  );
}

function Rail({ p, act }) {
  const { labels } = p;
  return (
    <div className="flex min-h-full flex-col gap-5 p-4" aria-label={labels.info}>
      {p.peek && <div className="self-end"><IconButton size="sm" label={labels.close} icon={<X />} onClick={() => act.close()} /></div>}
      <div className="flex flex-col items-center gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" className="h-auto rounded-2xl p-1" title={labels.icon} aria-label={labels.icon} data-testid="group-icon">
              <GroupFace avatar={p.avatar} members={p.members} size={64} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="center">
            <DropdownMenuItem onSelect={() => act.icon('pick')}><ImageUp size={14} />{labels.iconPick}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => act.icon('ai')}><Sparkles size={14} />{labels.iconAi}</DropdownMenuItem>
            {p.hasIcon && <DropdownMenuItem onSelect={() => act.icon('faces')}><Users size={14} />{labels.iconFaces}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
        <Line value={p.title} maxLength={60} aria-label={labels.name} title={labels.rename} data-testid="group-name" strong onCommit={act.setName} />
        <Line value={p.description} maxLength={140} title={labels.editDesc} aria-label={labels.desc} placeholder={labels.addDesc} data-testid="group-desc" onCommit={act.setDescription} />
        <span className="text-2xs text-muted-foreground">{labels.count}</span>
      </div>
      <section data-testid="group-members">
        <GroupLabel title={labels.members} action={<Button variant="ghost" size="xs" disabled={!p.canAdd} data-testid="group-add-member" onClick={() => act.addMember()}><Plus size={12} />{labels.addMember}</Button>} />
        <RowList aria-label={labels.members}>
          {p.members.map((m) => (
            <div key={m.id} className="flex flex-col gap-1.5 px-3 pt-1 pb-2.5" data-testid="group-member-row">
              <ListItem data-lines="2" className="-mx-2 w-[calc(100%+1rem)]" title={labels.editMember} onClick={() => act.editMember(m.index)}>
                <Face id={m.id} color={m.color} size={28} state={m.working ? 'working' : 'idle'} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-ui font-medium">{m.name}</span>
                    {m.lead && <Badge>{labels.lead}</Badge>}
                  </span>
                  <span className="truncate text-2xs text-muted-foreground">{m.role}</span>
                </span>
              </ListItem>
              <div title={m.modelTip}><Models
                size="sm"
                labels={WORDS[zh() ? 'zh-TW' : 'en']}
                aria-label={`${labels.changeModel} · ${m.name}`}
                value={m.models.find((x) => x.current)?.value ?? ''}
                options={m.models.some((x) => x.current) ? m.models : [{ value: '', label: m.model }, ...m.models]}
                onChange={(v) => v && act.pick(`model:${m.index}`, v)}
              /></div>
            </div>
          ))}
        </RowList>
      </section>
      <InspectorSection title={labels.how}>
        {p.settings.map((s) => <Setting key={s.id} s={s} act={act} />)}
        {labels.note ? <p className="col-span-full m-0 text-2xs text-muted-foreground">{labels.note}</p> : null}
      </InspectorSection>
      <Button variant="ghost" size="sm" className="mt-auto self-center text-error" data-testid="group-delete" onClick={() => act.delete()}><Trash2 size={14} />{labels.delete}</Button>
    </div>
  );
}

/** One row of a room's feed, as the chat draws a turn. Its words stay Prism's. */
function Row({ p }) {
  // What happened between the words: a new day, the context compacted, a note.
  if (p.kind === 'day') return <ChatMarker kind="date" label={p.text} />;
  if (p.kind === 'mark') return <ChatMarker kind="compacted" label={p.text} />;
  if (p.kind === 'note') {
    return <ChatMarker kind="note" tone={p.level === 'error' ? 'error' : undefined} label={p.text} />;
  }
  if (p.kind === 'me') {
    return (
      <ChatMessage role="user" density="compact" timestamp={p.time || undefined}>
        <div className="flex flex-col items-end gap-2"><slot name="files" /><slot name="bubble" /></div>
      </ChatMessage>
    );
  }
  // A member who goes on speaking: under the words before, without the face again.
  if (!p.first) return <div className="mx-auto w-full max-w-[820px] pb-2 pl-10"><slot name="body" /></div>;
  return (
    <ChatMessage
      role="assistant"
      density="compact"
      name={p.author}
      avatar={<Face id={p.who || p.author} color={p.color} size={28} />}
      timestamp={p.time || undefined}
      badges={(
        <>
          {p.role && <span className="text-muted-foreground">{p.role}</span>}
          {p.to && <Badge>{p.to}</Badge>}
        </>
      )}
    >
      <slot name="body" />
    </ChatMessage>
  );
}

/** Who is at work in the room: their mark where a message's avatar stands, and what they are doing where its words do. */
function Working({ p }) {
  return (
    <div data-testid="group-working">
      {/* (The status stands where a name does: level with the mark, as every message's header.) */}
      <ChatMessage
        role="assistant"
        density="compact"
        avatar={<AgentAvatarGroup size={28} agents={p.members.map((m) => ({ id: m.id || m.name, color: ink(m.color), state: p.waiting ? 'waiting' : 'working' }))} />}
        name={<AgentRunStatus label={p.words} phase={p.waiting ? 'waiting' : 'acting'} elapsed={p.elapsed || undefined} className="min-h-6 max-w-[min(32rem,50vw)] py-0 font-normal" />}
        badges={p.more ? <span className="text-muted-foreground">+{p.more}</span> : undefined}
      />
    </div>
  );
}

export default {
  'feed-working': region((p) => (p.members ? <Working p={p} /> : null)),
  'groups-list': region((p, act) => <List p={p} act={act} />, [], 'height:100%;width:100%;min-width:0'),
  'room-header': region((p, act) => (p.labels ? <Header p={p} act={act} /> : null), ['keep']),
  'room-rail': region((p, act) => (p.labels ? <Rail p={p} act={act} /> : null), [], 'width:100%;min-height:100%'),
  'feed-row': region((p) => <Row p={p} />, ['body', 'files', 'bubble']),
};
