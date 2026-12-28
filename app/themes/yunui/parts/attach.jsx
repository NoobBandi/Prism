// Files with a message, and a picture seen large.

import { ChatAttachment } from '@yuhuanowo/yunui/chat';
import { ImageLightbox } from '@yuhuanowo/yunui/content';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { IconButton } from '@yuhuanowo/yunui';
import { X } from 'lucide-react';
import { useState } from 'react';
import { part, Svg } from './lib.jsx';

export default {
  attachment: part((p, act) => (
    <ChatAttachment
      name={p.name}
      meta={p.meta}
      title={p.title}
      status={p.status}
      // (While it is read, and when that failed, YunUI shows its own mark.)
      icon={p.status === 'idle' ? <Svg markup={p.icon} /> : undefined}
      actions={p.removeLabel ? <IconButton size="xs" label={p.removeLabel} data-att="remove" icon={<X size={11} />} onClick={act.remove} /> : undefined}
    />
  )),
  lightbox: part((p, act) => <Lightbox p={p} act={act} />),
};

// With several pictures it pages through them.
function Lightbox({ p, act }) {
  const [at, setAt] = useState(p.index || 0);
  const shown = p.items?.[at] || p;
  return (
    <YunUIProvider adapters={{ useT: () => (key, at2) => (key === 'positionOf' ? `${at2.index} / ${at2.total}` : p.labels[key] ?? key) }}>
      <ImageLightbox
        isOpen={p.open}
        src={p.src}
        items={p.items}
        index={p.items ? at : undefined}
        onIndexChange={setAt}
        alt={shown.alt}
        label={shown.alt || p.labels.imagePreview}
        onClose={act.close}
      />
    </YunUIProvider>
  );
}
