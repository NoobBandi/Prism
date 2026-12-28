// The theme's own line icons wherever Prism shows one, in its own markup too: drawn once, as text.

import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

const escape = (s) => s.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);

/** `glyphs`: Prism's name of an icon → the theme's component for it. (Not `cube`: Prism takes that for a maker without a picture, whose own mark has its colour.) */
export function lines(glyphs, wrap) {
  const drawn = new Map(); // name → [attributes, what is in it]
  const draw = () => {
    const box = document.createElement('div');
    const root = createRoot(box);
    flushSync(() => root.render(wrap(Object.entries(glyphs).map(([name, Glyph]) => <i key={name} data-name={name}><Glyph /></i>))));
    for (const el of box.querySelectorAll('[data-name]')) {
      const svg = el.querySelector('svg');
      if (!svg) continue;
      const own = [...svg.attributes].filter((a) => !/^(class|style|width|height|aria-hidden|role|focusable|data-.*)$/.test(a.name));
      drawn.set(el.dataset.name, [own.map((a) => `${a.name}="${escape(a.value)}"`).join(' '), svg.innerHTML]);
    }
    root.unmount();
  };
  return {
    draw() {},
    markup({ name, size, cls }) {
      if (!drawn.size) draw();
      const l = drawn.get(name);
      return l && `<svg class="pr-ico ${cls || ''}" width="${size}" height="${size}" ${l[0]} aria-hidden="true">${l[1]}</svg>`;
    },
  };
}
