// Choosing a model: YunUI's own menu for it, wherever one is chosen from a list.

import { ModelSelect } from '@yuhuanowo/yunui/pickers';
import { Svg } from './lib.jsx';

export const mark = (o) => (o.icon ? <Svg markup={o.icon} /> : undefined);

/** `options`: { value, label, detail?, icon?, group?, disabled? } (js/part-controls.js, `choicesOf`). */
export const Models = ({ options, ...rest }) => (
  <ModelSelect
    className="w-full"
    options={options.map((o) => ({ id: o.value, label: o.label, detail: o.detail || undefined, icon: mark(o), group: o.group || '', searchText: o.detail || undefined, disabled: o.disabled }))}
    {...rest}
  />
);
