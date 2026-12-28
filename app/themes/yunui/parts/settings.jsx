// Settings: the form controls (js/part-controls.js).

import { Button, NumberInput, Picker, Segmented, Switch } from '@yuhuanowo/yunui';
import { LanguageSwitcher } from '@yuhuanowo/yunui/language';
import { Face, part, Svg, zh } from './lib.jsx';
import { Models, mark } from './models.jsx';
import { plain, Short } from './ui.jsx';

const WORDS = {
  'zh-TW': { placeholder: '請選擇', search: '搜尋', noResults: '沒有符合的項目', clearSearch: '清除搜尋' },
  en: { placeholder: 'Select…', search: 'Search', noResults: 'No matches', clearSearch: 'Clear search' },
};

// More than this many choices (models): the list can be searched.
const SEARCHABLE = 8;

/** YunUI has a menu of its own for models and for languages; the rest is its Picker. */
function Select({ p, act }) {
  const words = WORDS[zh() ? 'zh-TW' : 'en'];
  const labels = p.placeholder ? { ...words, placeholder: p.placeholder } : words;
  if (p.kind === 'language') {
    return <LanguageSwitcher variant="field" locales={p.options} currentLocale={p.value} onChange={act.change} label={p.label} pending={p.disabled} />;
  }
  if (p.kind === 'model') return <Models aria-label={p.label} value={p.value} options={p.options} disabled={p.disabled} labels={labels} onChange={act.change} />;
  if (plain(p.options.map((o) => ({ ...o, icon: mark(o) })))) return <Short value={p.value} options={p.options} placeholder={labels.placeholder} label={p.label} disabled={p.disabled} onChange={act.change} className="w-full" />;
  return (
    <Picker
      aria-label={p.label}
      value={p.value}
      options={p.options.map((o) => ({ value: o.value, label: o.label, description: o.detail || undefined, icon: mark(o), group: o.group || undefined, disabled: o.disabled }))}
      disabled={p.disabled}
      searchable={p.options.length > SEARCHABLE}
      // (What the chosen one means is otherwise only in the list.)
      tooltip={p.options.some((o) => o.detail)}
      panelWidth="anchor"
      labels={labels}
      onChange={act.change}
    />
  );
}

const PRESS = { main: 'primary', danger: 'red', quiet: 'ghost', link: 'link', person: 'outline' };
// (A link stands in a sentence: its size and its line.)
const LINK = 'h-auto min-h-0 p-0 text-[length:inherit] leading-[inherit] align-baseline';
/** A button or a link of a page. */
const Press = ({ p, act }) => (
  <Button variant={PRESS[p.kind] || 'secondary'} size={p.kind === 'link' ? 'xs' : 'sm'} className={p.wide ? 'w-full' : p.kind === 'link' ? LINK : undefined} loading={p.busy} disabled={p.disabled} title={p.title || undefined} onClick={() => act.press()}>
    {p.person ? <Face id={p.person.id} color={p.person.color} size={18} /> : p.icon && !p.iconLast && !p.busy ? <Svg markup={p.icon} /> : null}
    {p.label}
    {p.note ? <span className="text-xs font-normal text-muted-foreground">{p.note}</span> : null}
    {p.iconLast ? <Svg markup={p.icon} /> : null}
  </Button>
);

export default {
  select: part((p, act) => <Select p={p} act={act} />),
  segmented: part((p, act) => <Segmented value={p.value} options={p.options} onChange={act.change} aria-label={p.label} />),
  press: part((p, act) => <Press p={p} act={act} />),
  toggle: part((p, act) => <Switch checked={p.on} disabled={p.disabled} label={p.label} onCheckedChange={act.toggle} />),
  number: part((p, act) => (
    <NumberInput
      value={p.value ?? undefined}
      min={p.min ?? undefined}
      max={p.max ?? undefined}
      step={p.step ?? 1}
      disabled={p.disabled}
      aria-label={p.label}
      labels={zh() ? { increment: '增加', decrement: '減少' } : undefined}
      onChange={act.change}
    />
  )),
};
