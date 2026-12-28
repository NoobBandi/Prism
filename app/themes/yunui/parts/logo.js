// The icons. The makers' and services' pictures: YunUI's own set, found by YunUI's own rules
// (ai/provider-icons). The files Prism can ask for lie beside parts.js (parts.mjs).

import { getIconPath } from '@yuhuanowo/yunui/ai';
import { getModelIconPath } from '@yuhuanowo/yunui/model';
import files from 'yunui-icons';
import lines from 'yunui-lines';

const have = new Set(files);
const find = (kind, name) => {
  const path = kind === 'model' ? getModelIconPath('', name) || getIconPath(name) : getIconPath(name) || getModelIconPath('', name);
  return path && have.has(path) ? path : null;
};
const known = new Map();

const escape = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Inside a part `Svg` (lib.jsx) reads whose it is and draws YunUI's avatar. In Prism's own markup, where YunUI's
 *  components and classes don't reach, the same picture stands with the avatar's shape written out. */
export default {
  logo: {
    draw() {},
    markup({ kind, names, label, size }) {
      const name = names.map((n) => String(n || '')).find((n) => {
        const key = `${kind} ${n}`;
        if (!known.has(key)) known.set(key, find(kind, n));
        return known.get(key);
      });
      // Nobody YunUI knows: its tile with the first letter.
      if (!name && !label) return null;
      const path = name && known.get(`${kind} ${name}`);
      const px = Math.max(size, 14);
      const tile = `display:inline-flex;flex:none;align-items:center;justify-content:center;overflow:hidden;width:${px}px;height:${px}px;border-radius:${px <= 14 ? 4 : px <= 20 ? 6 : 8}px`;
      return `<span data-logo="${name ? kind : 'letter'} ${escape(name || label)}" data-size="${px}" aria-hidden="true" style="${tile};background:${path ? '#fff' : 'var(--secondary)'}">${path
        ? `<img src="themes/yunui${path}" alt="" draggable="false" style="width:100%;height:100%;object-fit:cover">`
        : `<b style="font:600 ${Math.max(9, Math.round(px * 0.45))}px/1 var(--font-sans);color:var(--secondary-foreground)">${escape(label.trim().charAt(0).toUpperCase())}</b>`}</span>`;
    },
  },
  // As lucide draws them; `pr-ico` and Prism's own classes stay for its layout.
  icon: {
    draw() {},
    markup({ name, size, cls }) {
      const l = lines[name];
      return l && `<svg class="lucide lucide-${l.from} pr-ico ${cls || ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${l.fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${l.body}</svg>`;
    },
  },
};
