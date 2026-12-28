// "Add provider" (⌘K in Settings; part data: js/providers/palette.js): the list
// as a the forms behind it as a dialog. And the head, search
// box and button of the providers' list.

import { useTyped } from '../../../kit/shapes.jsx';
import { useEffect, useRef, useState } from 'react';
import { Button, IconButton, Kbd, } from '@yuhuanowo/yunui';
import { Plus } from 'lucide-react';
import { SearchBox, Palette as TypedPalette, part, region, Svg } from '../lib.jsx';
import { Form } from './forms.jsx';

function Palette({ p, act }) {
  // The palette closes itself after a choice: that one is not the reader's close.
  const chose = useRef(false);
  const items = p.items.map((x) => ({
    id: x.id,
    group: x.group,
    title: (
      <span className={`flex items-center gap-2 ${x.disabled ? 'opacity-50' : ''}`}>
        <span className="min-w-0 flex-1 truncate">{x.name}</span>
        {x.meta ? <span className={`shrink-0 text-2xs ${x.ok ? 'text-success' : 'text-muted-foreground'}`}>{x.meta}</span> : null}
      </span>
    ),
    description: x.sub || undefined,
    icon: <Svg markup={x.logo} size={16} />,
    onSelect: () => {
      chose.current = true;
      if (!x.disabled) act.pick(x.id);
    },
  }));
  return (
    <TypedPalette
      open
      onClose={() => {
        if (chose.current) chose.current = false;
        else act.close();
      }}
      query={p.query}
      onQueryChange={act.query}
      items={items}
      loading={p.loading}
      empty={p.empty}
      footer={<span className="flex items-center gap-3.5">{p.keys.map(([key, label]) => <span key={key} className="flex items-center gap-1.5"><Kbd>{key}</Kbd>{label}</span>)}</span>}
      labels={{ placeholder: p.placeholder, title: p.title, close: p.close }}
    />
  );
}

function Search({ p, act }) {
  const [text, type] = useTyped(p.value, act.change);
  return <SearchBox size="sm" value={text} placeholder={p.placeholder} clearLabel={p.clear} onChange={type} />;
}

const search = part((p, act) => <Search p={p} act={act} />, { inline: true });
const add = part((p, act) => (
  <Button variant="secondary" size="sm" className="w-full justify-start" data-testid="provider-add" onClick={() => act.press()}>
    <Plus size={14} /><span className="min-w-0 flex-1 truncate text-left">{p.text.replace(/\s*⌘K$/, '')}</span><Kbd>⌘K</Kbd>
  </Button>
), { inline: true });
const full = (base) => ({ ...base, draw(el, props, act) { el.style.cssText = 'display:block;width:100%;min-width:0'; base.draw(el, props, act); } });

export default {
  'add-provider': region((p, act) => {
    if (p.step === 'list') return <Palette p={p} act={act} />;
    return p.blocks ? <Form p={{ ...p, back: true }} act={act} /> : <slot name="rest" />;
  }, [''], 'display:contents'),
  'provider-list-head': region((p, act) => {
    const button = p.items.find((x) => x.data.pv === 'add');
    return (
      <div className="flex items-center gap-2 pl-2">
        <h2 className="m-0 min-w-0 flex-1 truncate text-base font-semibold">{p.text}</h2>
        {button ? <IconButton size="sm" label={button.label} title={button.label} icon={<Plus />} onClick={() => act.press(button.id)} /> : null}
      </div>
    );
  }),
  'provider-search': full(search),
  'provider-add': full(add),
};
