// One picture of the image page, large (part data: js/images-viewer.js).

import { IconButton } from '@yuhuanowo/yunui';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { ImageLightbox } from '@yuhuanowo/yunui/content';
import { useAside } from '../../../kit/aside.js';
import { region, Svg } from '../lib.jsx';

// Prism reads one picture at a time: the list has its address, and the arrows ask
// Prism for the neighbour.
function Viewer({ p, act }) {
  const alt = p.prompt;
  const aside = useAside();
  const items = Array.from({ length: Math.max(1, p.total) }, (_, i) => ({ src: i === p.index ? p.src : '', alt }));
  const own = p.buttons.filter((b) => !['download', 'close', 'prev', 'next'].includes(b.id));
  const download = p.buttons.some((b) => b.id === 'download');
  return (
    <YunUIProvider adapters={{ useT: () => (key, at) => (key === 'positionOf' ? `${at.index} / ${at.total}` : p.labels[key] ?? key) }}>
      <ImageLightbox
        isOpen={!aside}
        items={items}
        index={p.index}
        onIndexChange={(i) => Math.abs(i - p.index) === 1 && act.step(i - p.index)}
        label={alt || p.labels.imagePreview}
        // The words it was made from, and the model and size under them.
        caption={<>{alt}{p.meta ? <span className="block text-2xs text-white/70">{p.meta}</span> : null}</>}
        onClose={() => act.press('close')}
        download={download ? () => act.press('download') : false}
        actions={own.map((b) => <IconButton key={b.id} tone="onDark" label={b.label} aria-pressed={b.id === 'star' ? b.on : undefined} data-lb={b.id} icon={<span className={b.on ? 'flex [&_svg]:fill-current' : 'flex'}><Svg markup={b.icon} /></span>} onClick={() => act.press(b.id)} />)}
      />
    </YunUIProvider>
  );
}

export default {
  // A video keeps Prism's player, which knows what to do when it cannot be played.
  'image-viewer': region((p, act) => (p.video ? <slot name="rest" /> : <Viewer p={p} act={act} />), [''], 'display:contents'),
};
