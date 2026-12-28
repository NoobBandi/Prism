// Settings (js/settings.js): the dialog is YunUI's SettingsShell, a card of the
// open section its SettingsGroup and a row its SettingRow. Prism's own words
// and controls go in through slots.

import { useEffect, useRef } from 'react';
import { NavItem } from '@yuhuanowo/yunui';
import { GroupLabel, IconTile, SettingRow, SettingsGroup, SettingsShell } from '@yuhuanowo/yunui/patterns';
import { ExternalLink } from 'lucide-react';
import { composing } from '../menu-shell.jsx';
import { SearchBox, fill, region, Svg } from '../lib.jsx';

// One component for one glyph, so the list is not drawn anew each time.
const glyphs = new Map();
const glyph = (markup) => glyphs.get(markup) || glyphs.set(markup, () => <Svg markup={markup} className="size-3.5" />).get(markup);

function Frame({ p, act }) {
  const { nav } = p;
  const frame = useRef(null);
  // Opening Settings starts in the search box, as Prism's own does.
  useEffect(() => {
    if (!p.open) return undefined;
    // (SettingsShell draws its header twice, for wide and narrow: the list's.)
    const id = requestAnimationFrame(() => frame.current?.querySelector('aside input')?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(id);
  }, [p.open]);
  // Esc empties a search first; Prism hears the keys from the page, too late.
  useEffect(() => {
    const onKey = (e) => {
      const at = e.composedPath()[0];
      if (e.key !== 'Escape' || composing(e) || at.getAttribute?.('data-testid') !== 'settings-search' || !at.value) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      act.search('');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  const groups = nav.groups.map((items, i) => ({ key: `g${i}`, items: items.map((x) => ({ key: x.id, label: x.label, icon: glyph(x.icon) })) }));
  if (nav.empty) groups.push({ key: 'none', label: <span className="whitespace-normal [overflow-wrap:anywhere]">{nav.empty}</span>, items: [] });
  return (
    <div ref={frame} className="h-full">
      <SettingsShell
        navigationLabel={p.title}
        onClose={() => act.close()}
        closePosition="corner"
        closeLabel={p.closeLabel}
        groups={groups}
        value={p.tab}
        onValueChange={act.select}
        footer={<div className="flex flex-col gap-0.5">{nav.links.map((x) => <NavItem key={x.url} label={x.label} icon={<ExternalLink size={14} />} onClick={() => act.link(x.url)} />)}</div>}
        header={(
          <div className="flex flex-col gap-3">
            <h2 className="m-0 text-base font-semibold" aria-hidden="true">{p.title}</h2>
            <SearchBox
              size="sm"
              value={nav.query}
              placeholder={nav.labels.search}
              clearLabel={p.clearLabel}
              spellCheck={false}
              data-testid="settings-search"
              onChange={act.search}
              onKeyDown={(e) => !composing(e.nativeEvent) && e.key === 'Enter' && act.first()}
            />
          </div>
        )}
      >
        <slot name="body" />
      </SettingsShell>
    </div>
  );
}

const pictured = (p) => !!p.icon || p.items.some((x) => x.id && x.ui === 'icon');
const Row = ({ p }) => (
  <SettingRow
    divider={false}
    // Words alone are the row's own; what holds a link or a command is Prism's.
    description={p.plain && p.desc && !pictured(p) ? p.desc : undefined}
    // (Beside a picture, what is said of it stands under its name, not under the picture.)
    title={pictured(p)
      ? <span className="flex items-center gap-3">{/* Prism's glyph on YunUI's tile (a picture that is no glyph is Prism's own). */}{p.icon ? <IconTile size="sm"><Svg markup={p.icon} /></IconTile> : <slot name="icon" />}<span className="flex min-w-0 flex-1 flex-col">{p.plain ? <>{p.label}{p.desc ? <span className="text-xs font-normal text-muted-foreground">{p.desc}</span> : null}</> : <slot name="copy" />}</span></span>
      : p.plain ? p.label : <slot name="copy" />}
    control={<slot name="control" />}
  />
);

function Card({ p }) {
  // Prism's own title is written here by YunUI: its piece goes where nothing shows.
  const own = <span hidden><slot name="title" /></span>;
  const name = p.label && <span className={p.hit ? 'text-foreground underline' : undefined} data-testid="settings-card-title">{p.label}</span>;
  const sub = p.sub ? <span className="min-w-0 text-right text-xs text-muted-foreground">{p.sub}</span> : undefined;
  // A grid of choices is its own cards: no box round them.
  if (p.items.some((x) => x.ui === 'theme-card' || x.ui === 'policy-card')) {
    return (
      <>
        {own}
        {name && <GroupLabel title={name} description={p.sub || undefined} />}
        <slot name="rest" />
      </>
    );
  }
  return (
    <>
      {own}
      <SettingsGroup title={name || undefined} action={sub}><slot name="rest" /></SettingsGroup>
    </>
  );
}

const Heading = ({ p }) => (p.plain ? (
  <div className="flex min-w-0 flex-col gap-0.5">
    <h3 className={`m-0 font-semibold ${p.page ? 'text-base' : 'text-ui'}`}>{p.heading}</h3>
    {p.desc ? <p className="m-0 text-xs text-muted-foreground">{p.desc}</p> : null}
  </div>
) : <slot name="rest" />);

export default {
  'page-heading': region((p) => <Heading p={p} />, ['']),
  // (As wide as its words: over a list, Prism's element draws the line after them, map/settings.mjs.)
  'list-label': region((p) => <GroupLabel title={<span className="flex items-center gap-1.5" style={{ fontSize: 'var(--list-head-size, inherit)', fontWeight: 'var(--list-head-weight, inherit)' }}>{p.icon ? <Svg markup={p.icon} /> : null}{p.heading}{p.sub ? <span className="font-mono text-2xs">{p.sub}</span> : null}</span>} />, [], 'flex:0 1 auto;min-width:0'),
  'page-note': region((p) => <p className="m-0 text-xs text-muted-foreground">{p.plain ? p.words : <slot name="rest" />}</p>, ['']),
  'settings-dialog': (() => {
    const base = region((p, act) => <Frame p={p} act={act} />, ['body'], 'flex:1 1 auto;min-height:0');
    return { ...base, draw(el, props, act) { base.draw(el, props, act); fill(el); } };
  })(),
  'settings-card': region((p) => <Card p={p} />, ['title', ''], 'width:100%;min-width:0'),
  'settings-row': region((p) => <Row p={p} />, ['icon', 'copy', 'control'], 'flex:1 1 auto;min-width:0'),
};
