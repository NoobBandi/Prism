// The whole left column (part `sidebar`, js/sidebar.js): YunUI's Sidebar shell,
// its navigation rows, menus and checkboxes. Collapsed, only the places' icons.

import { memo } from 'react';
import { Button, Checkbox, ContextMenu, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, IconTile, Kbd, NavItem, Progress, StateMessage, StatusIndicator } from '@yuhuanowo/yunui';
import { SessionItem, Sidebar } from '@yuhuanowo/yunui/patterns';
import { ChevronDown, ChevronRight, Ellipsis, ExternalLink, Folder, FolderOpen, Image, ListChecks, Pencil, Plus, SquarePen, Trash2 } from 'lucide-react';
import { Alert, fill, part, Svg, zh } from '../lib.jsx';

const Action = ({ label, icon, ...rest }) => <IconButton size="sm" label={label} icon={icon} {...rest} />;

/** Prism's own right-click menu of a conversation, at a point. */
const menuAt = (act, id) => (e) => {
  e.preventDefault();
  e.stopPropagation();
  act.menu(id, e.clientX, e.clientY);
};

const Head = ({ title, action }) => (
  // (As YunUI's own Sidebar draws a section with an action.)
  <div className="nav-section pl-(--row-x)! pr-1! pt-2! pb-1!">
    <span className="min-w-0 truncate">{title}</span>
    <span className="nav-section-end -my-1 flex shrink-0 items-center">{action}</span>
  </div>
);

const Empty = ({ children, depth }) => <StateMessage size="line" title={children} className={`justify-start py-1.5 pr-3 text-left [&_div]:text-xs ${depth ? 'pl-11' : 'pl-(--row-x)'}`} />;

/** One conversation or image session. */
const Row = memo(function Row({ row, labels, act, select, depth }) {
  const image = row.kind === 'image';
  if (select && !image) {
    return (
      <label data-id={row.id} title={row.running ? labels.running : row.title} className="block cursor-pointer py-0.5">
        <SessionItem
          variant="row"
          icon={<Checkbox checked={row.selected} disabled={row.running} aria-label={row.title} onCheckedChange={() => act.select(row.id)} />}
          name={row.title}
          running={row.running}
          labels={{ running: labels.running }}
        />
      </label>
    );
  }
  const open = () => (image ? act.openImage(row.id) : act.open(row.id));
  const icon = image
    ? (
      <IconTile size={22}>
        {row.thumb ? <img src={row.thumb} alt="" className="size-full rounded-[inherit] object-cover" /> : <Image />}
      </IconTile>
    )
    : undefined;
  return (
    <div data-id={row.id} title={row.tip || undefined} onContextMenu={menuAt(act, row.id)}>
      <NavItem
        label={row.title}
        icon={icon}
        depth={depth}
        active={row.active}
        running={row.running}
        runningLabel={labels.running}
        onClick={open}
        chevron={row.kw ? <span className="flex text-muted-foreground" title={row.kw.label} aria-label={row.kw.label}><Svg markup={row.kw.icon} /></span> : undefined}
        action={image && row.fresh ? undefined : image
          ? <Action label={labels.deleteImage} icon={<Trash2 />} onClick={() => act.removeImage(row.id)} />
          : (
            <Action
              label={labels.more}
              icon={<Ellipsis />}
              data-testid="sidebar-row-more"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                act.menu(row.id, r.left, r.bottom + 4);
              }}
            />
          )}
      />
    </div>
  );
}, (a, b) => a.select === b.select && a.depth === b.depth && a.labels === b.labels && JSON.stringify(a.row) === JSON.stringify(b.row));

const Rows = ({ rows, ...props }) => <div className="flex flex-col gap-0.5">{rows.map((row) => <Row key={row.id} row={row} {...props} />)}</div>;

/** 「全選」 over some conversations; the running ones can't be picked. */
function SelectAll({ rows, labels, act }) {
  const ids = rows.filter((r) => !r.running).map((r) => r.id);
  if (!ids.length) return null;
  const all = rows.filter((r) => !r.running).every((r) => r.selected);
  return <Button variant="ghost" size="xs" onClick={() => act.selectMany(ids)}>{all ? labels.selectNone : labels.selectAll}</Button>;
}

function Dates({ groups, chats, p, act }) {
  return groups.map((g) => (
    <div key={g.id}>
      <Head action={chats && p.select ? <SelectAll rows={g.rows} labels={p.labels} act={act} /> : null} title={g.label} />
      <Rows rows={g.rows} labels={p.labels} act={act} select={!!p.select} />
    </div>
  ));
}

function Project({ project: x, p, act }) {
  const { labels } = p;
  // The open conversation is always listed, however old.
  const rows = x.showAll ? x.rows : x.rows.filter((r, i) => i < x.preview || r.active);
  const menu = (
    <>
      <DropdownMenuItem onSelect={() => act.projectChat(x.id)}><SquarePen size={14} />{labels.newProjectChat}</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => act.projectPage(x.id)}><ExternalLink size={14} />{labels.openProject}</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => act.editProject(x.id)}><Pencil size={14} />{labels.editProject}</DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem className="text-error" onSelect={() => act.removeProject(x.id)}><Trash2 size={14} />{labels.removeProject}</DropdownMenuItem>
    </>
  );
  const folder = {
    label: x.name,
    title: x.tip,
    chevron: x.rows.length ? <span className="text-2xs font-normal text-muted-foreground tabular-nums">{x.rows.length}</span> : undefined,
    icon: x.open ? <FolderOpen size={14} className="shrink-0" /> : <Folder size={14} className="shrink-0" />,
    active: x.current && !x.open,
    running: x.running && !x.open,
    runningLabel: labels.running,
  };
  const all = p.select
    ? <SelectAll rows={x.rows} labels={labels} act={act} />
    : (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="sm" label={labels.more} icon={<Ellipsis />} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">{menu}</DropdownMenuContent>
      </DropdownMenu>
    );
  // A project's conversations fold under it (NavItem's `items`); while choosing, each is a box to tick.
  const items = p.select ? [] : rows.map((row) => ({
    key: row.id,
    label: row.title,
    title: row.tip || undefined,
    'data-id': row.id,
    depth: 1,
    active: row.active,
    running: row.running,
    runningLabel: labels.running,
    onClick: () => act.open(row.id),
    chevron: row.kw ? <span className="flex text-muted-foreground" title={row.kw.label} aria-label={row.kw.label}><Svg markup={row.kw.icon} /></span> : undefined,
    action: <Action label={labels.more} icon={<Ellipsis />} data-testid="sidebar-row-more" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); act.menu(row.id, r.left, r.bottom + 4); }} />,
  }));
  // Under them, folded with them: what is said of none, and the rest of a long list.
  const footer = (
    <div className="flex flex-col gap-0.5 pt-0.5">
      {p.select && rows.map((row) => <Row key={row.id} row={row} labels={labels} act={act} select depth={1} />)}
      {!x.rows.length ? <Empty depth>{labels.noProjectChats}</Empty> : null}
      {!p.query && x.rows.length > x.preview && (
        <Button variant="ghost" size="xs" className="ml-7 self-start" onClick={() => act.showAll(x.id)}>
          {x.showAll ? labels.showLess : labels.showAll.replace('{n}', x.rows.length)}
          {x.showAll ? <ChevronDown size={12} className="rotate-180" /> : <ChevronRight size={12} />}
        </Button>
      )}
    </div>
  );
  // A conversation's menu is Prism's, at the press; the project's own comes by ContextMenu.
  const own = (e) => {
    const id = e.target.closest('[data-id]')?.dataset.id;
    if (id) menuAt(act, id)(e);
  };
  return (
    <div onContextMenu={own}>
      <ContextMenu menu={(target) => (target.closest('[data-id]') ? null : menu)}>
        <div data-context-row="">
          <NavItem
            {...folder}
            items={items}
            itemsFooter={footer}
            open={x.open}
            onOpenChange={() => act.toggleProject(x.id)}
            hiddenLabel={(n) => (zh() ? `另有 ${n} 個收起` : `${n} more hidden`)}
            action={all}
          />
        </div>
      </ContextMenu>
    </div>
  );
}

function Lists({ p, act }) {
  const { labels } = p;
  if (p.empty) {
    return (
      <div className="flex flex-col items-center gap-2 px-3 py-6 text-center">
        <p className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{p.empty}</p>
        <Button variant="secondary" size="xs" onClick={() => act.search('')}>{labels.clear}</Button>
      </div>
    );
  }
  const anyChat = p.pinned.length + p.chats.length + p.projects.reduce((n, x) => n + x.rows.length, 0) > 0;
  return (
    <>
      {p.pinned.length > 0 && (
        <section data-testid="sidebar-pinned">
          <Head action={p.select ? <SelectAll rows={p.pinned} labels={labels} act={act} /> : null} title={labels.pinned} />
          <Rows rows={p.pinned} labels={labels} act={act} select={!!p.select} />
        </section>
      )}
      {p.projects.length > 0 && (
        <section>
          <Head action={<Action label={labels.newProject} icon={<Plus />} data-testid="sidebar-project-add" onClick={() => act.newProject()} />} title={labels.projects} />
          <div className="flex flex-col gap-0.5">{p.projects.map((x) => <Project key={x.id} project={x} p={p} act={act} />)}</div>
        </section>
      )}
      {(p.chats.length > 0 || !p.query) && (
        <section>
          <Head action={!p.select && anyChat ? <Action label={labels.select} icon={<ListChecks />} data-testid="sidebar-select" onClick={() => act.select(null)} /> : null} title={labels.chats} />
          {p.chats.length ? <Dates groups={p.chats} chats p={p} act={act} /> : <Empty>{labels.noChats}</Empty>}
        </section>
      )}
      {p.images && (p.images.length > 0 || !p.query) && (
        <section>
          <Head action={p.works ? <Button variant={p.works.active ? 'secondary' : 'ghost'} size="xs" data-testid="image-works-button" onClick={() => act.works()}>{p.works.label}</Button> : null} title={labels.images} />
          {p.images.length ? <Dates groups={p.images} p={{ ...p, select: null }} act={act} /> : <Empty>{labels.noImages}</Empty>}
        </section>
      )}
    </>
  );
}

const SelectBar = ({ p, act }) => (
  <div className="mx-2 flex shrink-0 items-center gap-1 border-t border-hairline py-2" role="toolbar" aria-label={p.labels.select} data-testid="select-bar">
    <span className="min-w-0 flex-1 truncate pl-(--row-x) text-xs text-muted-foreground" data-testid="select-count">{p.labels.selected.replace('{n}', p.select.count)}</span>
    <Button variant="ghost" size="sm" className="text-error" disabled={!p.select.count} data-testid="select-delete" onClick={() => act.selectDelete()}><Trash2 size={14} />{p.labels.selectDelete}</Button>
    <Button variant="secondary" size="sm" data-testid="select-done" onClick={() => act.selectDone()}>{p.labels.done}</Button>
  </div>
);

const Update = ({ u, labels, act }) => (
  <div className="shrink-0 px-2 pb-1" data-testid="update-card" data-status={u.status}>
    <Alert
      variant={u.status === 'error' ? 'error' : 'neutral'}
      icon={null}
      role="status"
      title={u.title}
      onDismiss={u.busy ? undefined : () => act.updateLater()}
      dismissLabel={labels.updateLater}
    >
      <span className="flex flex-col items-start gap-1.5 text-xs">
        {u.busy
          ? <span className="text-muted-foreground">{u.line}</span>
          : <Button variant="secondary" size="xs" title={u.error || undefined} onClick={() => act.update()}>{u.line}</Button>}
        {u.status === 'downloading' && <Progress className="w-full" value={u.percent ?? 8} aria-label={u.line} />}
      </span>
    </Alert>
  </div>
);

function Rail({ p, act }) {
  const items = [
    { id: 'new', ...p.newChat, label: `${p.newChat.label} ${p.newChat.kbd}`, run: () => act.newChat() },
    ...p.places.map((x) => ({ ...x, run: () => act.place(x.id) })),
  ];
  const button = (x) => (
    <span key={x.id} className="relative flex">
      <IconButton label={x.label} data-testid={`mini-${x.id}`} pressed={x.active} aria-current={x.active ? 'page' : undefined} icon={<Svg markup={x.icon} />} onClick={x.run} />
      {(x.live || x.update) && <StatusIndicator className="absolute right-1 top-1" status={x.update ? 'neutral' : 'online'} pulse={x.live} />}
    </span>
  );
  return (
    <nav aria-label={p.title} className="flex h-full flex-col items-center gap-1 pt-1 pb-3" style={{ width: 'var(--pr-mini-w)' }} data-testid="sidebar-rail">
      {items.map(button)}
      <span className="flex-1" />
      {button({ id: 'settings', ...p.settings, label: `${p.settings.label} ${p.settings.kbd}`, run: () => act.settings() })}
    </nav>
  );
}

const kbd = (text) => <Kbd>{text}</Kbd>;

/** The logo row, Sidebar's own but nearer to the edges: this column is narrow. A press is a new chat.
 *  It takes the room of a row's icon, so it stands over the icons and the name over theirs. */
const Brand = ({ p, act }) => (
  <div className="shrink-0 px-2 py-3">
    <button type="button" className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-xl px-(--row-x) text-left transition-colors duration-(--dur-base) hover:bg-hover focus-ring-inset" onClick={() => act.newChat()}>
      <img src={p.mark} alt="" draggable={false} className="h-6 w-4 shrink-0 object-contain" />
      <span className="truncate text-base font-semibold">{p.title}</span>
    </button>
  </div>
);

function Column({ p, act }) {
  return (
    <div className="h-full" style={{ width: 'var(--pr-side-w)' }}>
      <Sidebar
        border={false}
        layout="inline"
        appName={p.title}
        header={<Brand p={p} act={act} />}
        sections={[]}
        ariaLabel={p.title}
      >
        <div className="flex shrink-0 flex-col gap-0.5 px-2">
          <NavItem label={p.newChat.label} icon={<Svg markup={p.newChat.icon} />} active={p.newChat.active} onClick={() => act.newChat()} chevron={kbd(p.newChat.kbd)} />
          {p.places.map((x) => (
            <NavItem key={x.id} label={x.label} icon={<Svg markup={x.icon} />} active={x.active} onClick={() => act.place(x.id)} chevron={x.live ? <StatusIndicator status="online" pulse data-live="true" /> : undefined} />
          ))}
        </div>
        <div className="min-h-0 flex-1 [overflow-y:var(--yunui-scroll,auto)] pb-2 pl-2 pr-[calc(0.5rem-var(--yunui-scrollbar,0px))] [scrollbar-gutter:stable]" data-testid="sidebar-list">
          <Lists p={p} act={act} />
        </div>
        {p.select && <SelectBar p={p} act={act} />}
        {p.update && <Update u={p.update} labels={p.labels} act={act} />}
        <div className="mx-2 shrink-0 border-t border-hairline py-2">
          {/* Settings opens over the page: something to press, not a place to be in, so no NavItem and its line. */}
          <Button variant="ghost" className="w-full justify-start gap-2.5 rounded-xl px-[calc(var(--row-x)-1px)] text-ui text-foreground" aria-haspopup="dialog" aria-expanded={p.settings.active} onClick={() => act.settings()}>
            <Svg markup={p.settings.icon} className="text-(--text-tertiary)" />
            <span className="min-w-0 flex-1 truncate text-left">{p.settings.label}</span>
            <span className="flex items-center gap-2">{p.settings.update && <StatusIndicator />}{kbd(p.settings.kbd)}</span>
          </Button>
        </div>
      </Sidebar>
    </div>
  );
}

const base = part((p, act) => (p.collapsed ? <Rail p={p} act={act} /> : <Column p={p} act={act} />), { inline: true });

export default {
  sidebar: {
    ...base,
    draw(el, props, act) {
      base.draw(el, props, act);
      fill(el);
    },
  },
};
