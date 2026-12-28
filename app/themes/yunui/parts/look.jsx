// Settings › Appearance: the accent colour, picked with YunUI's swatches.

import { Button, PaletteSwatches, Row, YUNUI_PALETTES } from '@yuhuanowo/yunui';
import { part } from './lib.jsx';

const view = ({ label, defaultLabel, items, value }, { pick }) => {
  // Other colours than YunUI's palettes: Prism's own swatches draw them.
  if (!items.every((a) => YUNUI_PALETTES.includes(a.id))) throw new Error('not YunUI palettes');
  return (
    <Row gap={2} align="center">
      <Button size="sm" variant={value ? 'ghost' : 'secondary'} aria-pressed={!value} onClick={() => pick(null)}>{defaultLabel}</Button>
      <PaletteSwatches label={label} size="sm" palettes={items.map((a) => a.id)} names={Object.fromEntries(items.map((a) => [a.id, a.name]))} value={value || undefined} onChange={pick} />
    </Row>
  );
};

export default { swatches: part(view) };
