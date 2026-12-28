// Images (js/images.js): the start of a session (part `image-home`) and its
// message box (part `image-composer`), YunUI's ChatComposer.

import {
  Button, IconButton, NumberInput, Picker, Popover, PopoverContent, PopoverTrigger, SegmentedTray, StateMessage, Textarea, ChoiceCard,
} from '@yuhuanowo/yunui';
import { MediaGallery } from '@yuhuanowo/yunui/patterns';
import { useEffect, useRef, useState } from 'react';
import { ChatAttachment, ChatAttachmentList, ChatComposer, ChatEmptyState } from '@yuhuanowo/yunui/chat';
import { Dices, Image, ImagePlus, Loader2, SlidersHorizontal, Volume2, VolumeX, X } from 'lucide-react';
import { mark } from '../models.jsx';
import { SearchBox, region, Svg, zh } from '../lib.jsx';

const WORDS = {
  'zh-TW': { placeholder: '請選擇', search: '搜尋', noResults: '沒有符合的項目', clearSearch: '清除搜尋', increment: '增加', decrement: '減少', model: '模型', noModels: '沒有符合的模型', searchModels: '搜尋模型', stop: '停止' },
  en: { placeholder: 'Select…', search: 'Search', noResults: 'No matches', clearSearch: 'Clear search', increment: 'Increase', decrement: 'Decrease', model: 'Model', noModels: 'No matching models', searchModels: 'Search models', stop: 'Stop' },
};
const words = () => WORDS[zh() ? 'zh-TW' : 'en'];

/** One of the size choices, as a quiet key of the box's row. */
function Option({ o, act }) {
  if (!o.options.length) {
    return (
      <span className="flex items-center gap-1 text-xs text-muted-foreground" title={o.label}>
        <NumberInput className="w-28" value={o.value} min={o.min} max={o.max} aria-label={o.label} labels={words()} onChange={(v) => act.option(o.id, v)} />
      </span>
    );
  }
  return (
    <Picker
      variant="ghost"
      size="sm"
      aria-label={o.label}
      value={String(o.value)}
      // (A count alone says nothing.)
      options={o.options.map((x) => ({ value: String(x.value), label: o.id === 'count' ? `×${x.label}` : x.label, description: x.why || undefined, disabled: x.disabled }))}
      labels={{ ...words(), placeholder: o.label }}
      onChange={(v) => act.option(o.id, v)}
    />
  );
}

/** Seed and what to leave out, for the models that take them. */
const Advanced = ({ p, act }) => (
  <Popover>
    <PopoverTrigger asChild>
      <IconButton size="sm" label={p.labels.more} data-testid="image-advanced" icon={<SlidersHorizontal />} />
    </PopoverTrigger>
    <PopoverContent side="top" align="start" className="flex w-72 flex-col gap-3 p-3">
      {p.seed && (
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {p.labels.seed}
          <span className="flex items-center gap-1">
            <NumberInput className="flex-1" value={p.seed.value ?? undefined} min={0} max={2147483647} placeholder={p.labels.seedAny} aria-label={p.labels.seed} labels={words()} onChange={act.seed} />
            <IconButton size="sm" label={p.labels.seedRoll} icon={<Dices />} onClick={() => act.seedRoll()} />
            <IconButton size="sm" label={p.labels.seedClear} icon={<X />} disabled={p.seed.value == null} onClick={() => act.seed('')} />
          </span>
        </label>
      )}
      {p.negative && (
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {p.labels.negative}
          <Textarea rows={3} value={p.negative.value} maxLength={p.negative.max} placeholder={p.labels.negativePlaceholder} data-testid="image-negative" onChange={(e) => act.negative(e.target.value)} />
        </label>
      )}
    </PopoverContent>
  </Popover>
);

function Box({ p, act }) {
  const l = p.labels;
  const toolbar = (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {p.modes && <SegmentedTray aria-label={l.model} value={p.mode} options={p.modes} onChange={act.setMode} />}
      <IconButton size="sm" label={l.addRef} disabled={!p.canAddRef} data-testid="image-ref-add" icon={<ImagePlus />} onClick={() => act.addRef()} />
      {p.options.map((o) => <Option key={o.id} o={o} act={act} />)}
      {p.sound != null && <IconButton size="sm" label={l.sound} pressed={p.sound} icon={p.sound ? <Volume2 /> : <VolumeX />} onClick={() => act.sound()} />}
      {(p.seed || p.negative) && <Advanced p={p} act={act} />}
      {!p.models.length && <Button size="sm" variant="secondary" onClick={() => act.setup()}>{l.setup}</Button>}
    </div>
  );
  return (
    <div data-testid="image-composer" data-mode={p.mode} data-busy={p.busy} className="flex flex-col gap-1.5">
      <ChatComposer
        value={p.prompt}
        onChange={act.setPrompt}
        onSend={act.send}
        placeholder={p.placeholder}
        minRows={1}
        sendDisabled={!p.canSend}
        dragging={p.dragging || undefined}
        allowSendEmpty={p.canSend && !p.prompt.trim()}
        sendLabel={l.send}
        toolbar={toolbar}
        modelItems={p.models.length ? p.models.map((m) => ({ id: m.value, label: m.label, icon: mark(m), group: m.group })) : undefined}
        selectedModelId={p.models.find((m) => m.current)?.value}
        onModelChange={act.model}
        attachments={p.refs.length ? (
          <ChatAttachmentList label={l.addRef}>
            {p.refs.map((r) => (
              <ChatAttachment
                key={r.index}
                name={`${r.index + 1}`}
                status={r.loading ? 'loading' : 'idle'}
                preview={r.src ? <img src={r.src} alt="" className="size-full object-cover" /> : r.loading ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <Image aria-hidden className="size-4" />}
                actions={<IconButton size="xs" label={zh() ? '移除' : 'Remove'} icon={<X />} onClick={() => act.removeRef(r.index)} />}
              />
            ))}
          </ChatAttachmentList>
        ) : undefined}
        labels={{ ...words(), model: l.model, send: l.send, noMatchingModels: words().noModels, drop: l.drop }}
      />
      {p.problem && <p role="status" className="m-0 px-3 text-xs text-error">{p.problem}</p>}
    </div>
  );
}

/** Nothing made yet (or nothing to make it with). */
function Home({ p, act }) {
  const press = (ui, i) => act.press(p.items.filter((x) => x.ui === ui)[i]?.id);
  const buttons = p.items.filter((x) => x.ui === 'button');
  return (
    <div data-testid="image-home" className="mx-auto flex w-full max-w-[640px] flex-col items-center gap-4">
      <ChatEmptyState title={p.heading} subtitle={p.sub} suggestions={p.ideas} onSuggest={(text, i) => press('suggestion', i)} />
      {p.styles.length > 0 && (
        <div className="grid w-full grid-cols-3 gap-2 text-left" role="group" aria-label={p.heading}>
          {p.styles.map((s, i) => (
            <ChoiceCard key={s.k} data-k={s.k} title={s.name} media={<span aria-hidden="true" className="block h-16 bg-cover bg-center" style={{ backgroundImage: s.art }} />} onClick={() => press('image-style', i)} />
          ))}
        </div>
      )}
      {buttons.length > 0 && (
        <div className="flex gap-2">
          {buttons.map((b, i) => <Button key={b.id} variant={i ? 'secondary' : 'default'} onClick={() => act.press(b.id)}>{b.icon && <Svg markup={b.icon} />}{b.label}</Button>)}
        </div>
      )}
    </div>
  );
}

/** All works: what is shown and the search, or what to do with the picked. */
function WorksBar({ p, act }) {
  const by = (wk) => p.items.find((x) => x.data.wk === wk);
  const field = p.items.find((x) => x.type === 'search');
  const key = (wk, variant = 'secondary', red) => {
    const x = by(wk);
    if (!x) return null;
    return <Button size="sm" variant={variant} className={`gap-1.5 ${red ? 'text-error' : ''}`} disabled={x.disabled} data-wk={wk} onClick={() => act.press(x.id)}>{x.icon && <Svg markup={x.icon} />}{x.text}</Button>;
  };
  return (
    <div className="mx-auto flex min-h-8 w-full max-w-[1040px] min-w-0 flex-wrap items-center gap-2 px-7 pt-5 pb-3" data-testid="works-bar">
      {p.picking ? (
        <>
          <b className="min-w-0 flex-1 truncate text-ui font-semibold" aria-live="polite">{p.count}</b>
          {key('pick-star')}{key('pick-download')}{key('pick-delete', 'secondary', true)}{key('pick-end', 'default')}
        </>
      ) : (
        <>
          <SegmentedTray aria-label={p.label} value={p.shows.find((x) => x.active)?.value} options={p.shows.map((x) => ({ value: x.value, label: x.label }))} onChange={(v) => act.press(p.items.find((x) => x.data.wk === 'show' && x.data.v === v)?.id)} />
          <span className="flex-1" />
          {field && (
            <SearchBox
              size="sm"
              className="w-56 max-w-full"
              value={p.query}
              placeholder={field.placeholder}
              aria-label={field.label}
              clearLabel={zh() ? '清除搜尋' : 'Clear search'}
              onChange={(v) => act.change(v, field.id)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229 && p.query) { e.stopPropagation(); act.change('', field.id); }
              }}
            />
          )}
          {key('pick-start')}
        </>
      )}
    </div>
  );
}

const PAGE = 48;
const WALL = {
  'zh-TW': { processing: '讀取中', failed: '讀不到', failedShort: '讀不到', expired: '讀不到', expiredShort: '讀不到', preview: '放大檢視', select: '選取', clearSelection: '取消選取', selected: (n) => `勾選了 ${n} 格` },
  en: { processing: 'Loading', failed: 'Unavailable', failedShort: 'Unavailable', expired: 'Unavailable', expiredShort: 'Unavailable', preview: 'View larger', select: 'Select', clearSelection: 'Clear selection', selected: (n) => `${n} tiles ticked` },
};

/** All works (place `works-grid`): YunUI's gallery, a page at a time. Prism reads
 *  a picture when its tile comes near (`load`). */
function Works({ p, act }) {
  const [limit, setLimit] = useState(PAGE);
  const end = useRef(null);
  const cells = p.days.flatMap((d) => d.cells.map((c) => ({ ...c, id: `${c.gen}:${c.path}`, day: d.label })));
  const shown = cells.slice(0, limit);
  const more = cells.length > limit;
  useEffect(() => {
    if (!more) return undefined;
    const near = new IntersectionObserver(([e]) => e.isIntersecting && setLimit((n) => n + PAGE), { rootMargin: '600px' });
    near.observe(end.current);
    return () => near.disconnect();
  }, [more, limit]);
  if (!cells.length) return p.note ? <StateMessage size="section" title={p.note} /> : null;
  // Prism's own words for the days.
  const days = new Map(cells.map((c) => [new Date(c.at).toDateString(), c.day]));
  const now = new Date();
  const before = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const word = WALL[zh() ? 'zh-TW' : 'en'];
  const at = (item) => shown.find((c) => c.id === item.id);
  const selected = shown.filter((c) => c.selected).map((c) => c.id);
  return (
    <div className="mx-auto w-full max-w-[1040px] pb-8">
      <MediaGallery
        groupByDate
        items={shown.map((c) => ({
          id: c.id,
          url: c.src || '',
          prompt: c.prompt,
          meta: c.mark || undefined,
          status: 'completed',
          favorite: c.starred,
          date: c.at,
        }))}
        loadSrc={(item) => item.url || act.load(at(item).path)}
        viewToggle={false}
        onPreview={(item) => act.open(at(item).path, at(item).gen)}
        onToggleFavorite={p.picking ? undefined : (item) => act.star(at(item).path, at(item).gen)}
        // Prism keeps what is picked: each one that changed is pressed.
        selectedIds={selected}
        onSelectionChange={(ids) => {
          for (const c of shown) if (ids.includes(c.id) !== c.selected) act.select(c.path, c.gen);
        }}
        labels={{
          ...word,
          favorite: p.labels.star,
          unfavorite: p.labels.unstar,
          today: days.get(now.toDateString()),
          yesterday: days.get(before.toDateString()),
          date: (d) => days.get(d.toDateString()),
        }}
      />
      {more ? <div ref={end} className="h-px" /> : null}
    </div>
  );
}

export default {
  'works-grid': region((p, act) => <Works p={p} act={act} />),
  'works-bar': region((p, act) => <WorksBar p={p} act={act} />),
  'image-composer': region((p, act) => <Box p={p} act={act} />),
  'image-home': region((p, act) => <Home p={p} act={act} />),
};
