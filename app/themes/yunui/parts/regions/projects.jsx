// Projects (js/projects-view.js): the list (part `projects-page`) and one
// project (part `project-page`), out of YunUI's page header, cards and rows.

import {
  Badge, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, EmptyState, IconButton, Segmented, StatusIndicator, Switch,
} from '@yuhuanowo/yunui';
import { GroupLabel, PageHeader, RowList, SessionItem, SettingRow, SettingsGroup } from '@yuhuanowo/yunui/patterns';
import { ArrowLeft, Ellipsis, Folder, GitBranch, History, MessageSquare, Pin, Plus, Users } from 'lucide-react';
import { SearchBox, region } from '../lib.jsx';

// How a host's connection is (hosts.js toneOf).
const TONE = { ok: 'online', warn: 'away', busy: 'away', bad: 'busy', off: 'offline' };

const below = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  return [r.left, r.bottom + 4];
};

const Work = ({ tone, children }) => <Badge variant={tone === 'waiting' ? 'warning' : 'info'}>{children}</Badge>;

const Path = ({ path, tip, branch }) => (
  <span className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground" title={tip}>
    <span className="min-w-0 truncate font-mono">{path}</span>
    {branch && <span className="flex min-w-0 shrink-[2] items-center gap-1"><GitBranch size={12} aria-hidden className="shrink-0" /><span className="truncate">{branch}</span></span>}
  </span>
);

/** A conversation: the name is the button, over its whole line. */
const Chat = ({ chat, act }) => (
  <SessionItem
    variant="row"
    icon={chat.group ? <Users size={14} /> : <MessageSquare size={14} />}
    running={chat.work === 'running'}
    name={(
      <button type="button" data-testid="project-chat" className="block w-full truncate text-left after:absolute after:inset-0 focus-visible:underline" onClick={() => act.openThread(chat.id)}>
        {chat.title}
      </button>
    )}
    time={chat.work ? <Work tone={chat.work}>{chat.workLabel}</Work> : chat.ago}
  />
);

function ProjectCard({ x, labels, act }) {
  return (
    <Card hover className="relative flex min-w-0 flex-col" data-testid="project-card" onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); act.menu(x.id, e.clientX, e.clientY); }}>
      <CardHeader>
        <div className="flex items-start gap-2">
          <CardTitle className="min-w-0 flex-1 break-words">
            <button type="button" data-testid="project-open" className="text-left after:absolute after:inset-0 after:rounded-[inherit] focus-visible:underline" onClick={() => act.open(x.id)}>{x.name}</button>
          </CardTitle>
          {x.pinned && <Pin size={14} aria-label={labels.pinned} className="mt-1 shrink-0 text-muted-foreground" />}
          <IconButton size="sm" className="relative -mt-1 -mr-1" label={labels.more} icon={<Ellipsis />} onClick={(e) => act.menu(x.id, ...below(e))} />
        </div>
        {x.description && <CardDescription className="line-clamp-2">{x.description}</CardDescription>}
        <Path path={x.path} tip={x.tip} branch={x.branch} />
      </CardHeader>
      <CardContent className="relative flex-1">
        {x.chats.length ? <div className="-mx-4">{x.chats.map((c) => <Chat key={c.id} chat={c} act={act} />)}</div> : <p className="m-0 text-xs text-muted-foreground">{labels.noChats}</p>}
      </CardContent>
      <CardFooter className="justify-between">
        <span className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
          {x.status && <Work tone={x.status.tone}>{x.status.text}</Work>}
          <span className="truncate">{[x.countText, x.ago].filter(Boolean).join(' · ')}</span>
        </span>
        <Button variant="ghost" size="sm" className="relative -mr-3" data-testid="project-new-chat" onClick={() => act.newChat(x.id)}><Plus size={14} />{labels.newChat}</Button>
      </CardFooter>
    </Card>
  );
}

function List({ p, act }) {
  const { labels } = p;
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={p.title}
        actions={(
          <>
            {p.sort && <Segmented aria-label={labels.sort} value={p.sort.value} options={p.sort.options} onChange={act.sort} />}
            <Button data-testid="project-add" onClick={() => act.add()}><Plus size={14} />{labels.new}</Button>
          </>
        )}
      />
      {p.search.show && <SearchBox value={p.search.query} placeholder={labels.search} clearLabel={labels.clear} data-testid="project-search" onChange={act.search} />}
      {p.empty && <EmptyState icon={<Folder />} title={p.empty.title} description={p.empty.body} />}
      {p.noMatch && <EmptyState size="inline" title={p.noMatch} action={<Button variant="secondary" size="sm" onClick={() => act.search('')}>{labels.clear}</Button>} />}
      {p.projects.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-3">
          {p.projects.map((x) => <ProjectCard key={x.id} x={x} labels={labels} act={act} />)}
        </div>
      )}
      {p.recent.length > 0 && (
        <section>
          <GroupLabel title={labels.recent} />
          <RowList aria-label={labels.recent}>
            {p.recent.map((r) => (
              <div key={r.path} className="flex min-h-11 items-center gap-3 px-3 py-2" data-testid="project-recent">
                <History size={16} aria-hidden className="shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1" title={r.path}>
                  <div className="truncate text-ui font-medium">{r.name}</div>
                  <div className="truncate text-2xs text-muted-foreground">{r.place} · {r.meta}</div>
                </div>
                <Button variant="secondary" size="sm" onClick={() => act.use(r.path)}>{labels.add}</Button>
              </div>
            ))}
          </RowList>
        </section>
      )}
    </div>
  );
}

const Chats = ({ title, count, chats, empty, act }) => (
  <section>
    <GroupLabel title={count ? <span>{title} <span className="tabular-nums">{count}</span></span> : title} />
    {chats.length
      ? <Card>{chats.map((c) => <Chat key={c.id} chat={c} act={act} />)}</Card>
      : <Card><EmptyState size="inline" className="mx-auto py-4" title={empty} /></Card>}
  </section>
);

function Detail({ p, act }) {
  const { labels } = p;
  const chats = p.showAll ? p.chats : p.chats.slice(0, p.preview);
  return (
    <div className="@container flex flex-col gap-5">
      <Button variant="ghost" size="sm" className="self-start -ml-3" data-testid="project-back" onClick={() => act.back()}><ArrowLeft size={14} />{labels.back}</Button>
      <div className="flex flex-col gap-2">
        <PageHeader
          title={p.title}
          description={p.description || undefined}
          actions={(
            <>
              <IconButton label={labels.pin} pressed={p.pinned} data-testid="project-pin" icon={<Pin />} onClick={() => act.pin()} />
              <IconButton label={labels.more} data-testid="project-more" icon={<Ellipsis />} onClick={(e) => act.menu(...below(e))} />
            </>
          )}
        />
        <Path path={p.path} tip={p.tip} branch={p.branch} />
      </div>
      <div className="grid grid-cols-1 items-start gap-5 @3xl:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="flex min-w-0 flex-col gap-5">
          <div className="relative z-[2] min-w-0"><slot name="composer" /></div>
          {p.active.length > 0 && <div data-testid="project-active"><Chats title={labels.active} chats={p.active} act={act} /></div>}
          {(p.chats.length > 0 || !p.active.length) && (
            <div>
              <Chats title={labels.chats} count={p.chats.length} chats={chats} empty={labels.noChats} act={act} />
              {p.chats.length > p.preview && <Button variant="ghost" size="sm" className="mt-1" onClick={() => act.toggleChats()}>{p.showAll ? labels.showLess : labels.showAll}</Button>}
            </div>
          )}
        </div>
        <aside className="flex min-w-0 flex-col gap-5">
          <div data-testid="project-instructions">
            <SettingsGroup title={labels.instructions} action={<Button variant="ghost" size="xs" onClick={() => act.editInstructions()}>{labels.editInstructions}</Button>} footer={labels.agentsHint}>
              <p className={`m-0 py-3 text-ui whitespace-pre-wrap [overflow-wrap:anywhere] select-text ${p.instructions ? 'line-clamp-[12]' : 'text-muted-foreground'}`}>{p.instructions || labels.noInstructions}</p>
            </SettingsGroup>
          </div>
          {p.hosts.length > 0 && (
            <div data-testid="project-hosts">
              <SettingsGroup title={labels.hosts} action={<Button variant="ghost" size="xs" onClick={() => act.manageHosts()}>{labels.manageHosts}</Button>} footer={labels.hostsHint}>
                {p.hosts.map((h) => (
                  <SettingRow
                    key={h.id}
                    title={<span className="flex items-center gap-2"><StatusIndicator status={TONE[h.tone] || 'neutral'} />{h.label}</span>}
                    description={<span className="font-mono">{h.target}</span>}
                    control={<Switch checked={h.on} label={h.label} onCheckedChange={() => act.toggleHost(h.id)} />}
                  />
                ))}
              </SettingsGroup>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

export default {
  'projects-page': region((p, act) => <List p={p} act={act} />),
  'project-page': region((p, act) => <Detail p={p} act={act} />, ['composer']),
};
