// What a theme made of React components needs under it: each part of Prism
// (js/parts.js) is a React root in a shadow root, so Prism's style sheets don't
// reach the theme's components, nor theirs it. See README.md.

import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

// What has the focus, through shadow roots (bundle.mjs puts this where the
// bundled libraries read `document.activeElement`).
const page = document;
Object.defineProperty(globalThis, '__kitActive', { configurable: true, get() {
  let a = page['activeElement'];
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  return a;
} });

// A listener of the page's, told the element itself where an event's target would be the host of a shadow root.
const heard = new WeakMap(); // listener → the one that was added for it
const inside = (e) => new Proxy(e, { get: (_, k) => {
  if (k === 'target') return e.composedPath()[0] || e.target;
  const v = e[k];
  return typeof v === 'function' ? v.bind(e) : v;
} });
globalThis.__kitPage ||= {
  listen(type, fn, options) {
    if (!heard.has(fn)) heard.set(fn, (e) => (fn.handleEvent ? fn.handleEvent(inside(e)) : fn.call(page, inside(e))));
    page['addEventListener'](type, heard.get(fn), options);
  },
  unlisten: (type, fn, options) => page['removeEventListener'](type, heard.get(fn) || fn, options),
};

export const stage = document.getElementById('stage');
export const zh = () => document.documentElement.lang !== 'en';

// What the kit's own layout needs: a changed line's ground, and actions that wait for the pointer.
const OWN = `:host(.kit-still) *,:host(.kit-still) *::before,:host(.kit-still) *::after{transition:none!important}[data-line=add]{background:color-mix(in srgb,var(--success,#1a7f37) 14%,transparent)}[data-line=del]{background:color-mix(in srgb,var(--destructive,#cf222e) 12%,transparent)}[data-line=hunk]{opacity:.6}
@media (hover:hover){[data-nav-row]:not(:hover,:focus-within)>[data-nav-more]{opacity:0}[data-nav-row]:is(:hover,:focus-within):has(>[data-nav-more]) [data-nav-end]{visibility:hidden}}
.dv-row[data-carried]{opacity:.45}.dv-row[data-drop]{background:color-mix(in srgb,var(--primary,currentColor) 18%,transparent)}.dv-row[data-side]::after{content:'';position:absolute;inset-inline:8px 6px;height:2px;border-radius:1px;background:var(--primary,currentColor)}.dv-row[data-side=before]::after{top:-1px}.dv-row[data-side=after]::after{bottom:-1px}
.kit-later{opacity:0;transition:opacity .12s}:host(:hover) .kit-later,.kit-later:focus-within{opacity:1}.kit-logo{overflow:hidden;border-radius:20px}.kit-logo *{display:block;width:96px!important;height:96px!important;object-fit:cover}`;

/** A press of a button that Prism itself answers (`data-kit-through`: an approval, a row's action) has to reach the page: some libraries stop it at the button. */
const through = (box) => { for (const type of ['click', 'pointerdown']) box.addEventListener(type, (e) => { if (e.composedPath().some((n) => n.hasAttribute?.('data-kit-through') || (type === 'pointerdown' && n.hasAttribute?.('data-tab')))) e.stopPropagation = () => {}; }, true); };

/** Where the page's portals go (portal.js): set by the theme's host. */
let place = null;
export const overlay = () => place();

/**
 * The host of one theme.
 * `css`: its styles, one text or several. `attributes`: what it follows of the stage's `data-` attributes.
 * `dress(host)`: more to put on a host than the `dark` class and those. `wrap(node)`: around every part (providers).
 * `inside`: attributes a library reads from the page's root and finds by itself, put on a box inside each root (with
 * `data-theme`): `all` the same always, `by` the theme's colour style.
 * `exempt`: an attribute by which a library knows what isn't to be made inert while its dialog is open (the layer that holds it).
 * `accent`: its variables for an accent colour chosen in Settings: [the colour, what is written on it].
 * `changed(roots)`: after parts came or went, or the stage changed; `roots` are the shadow roots now on the page.
 */
export function createHost({ css, attributes = [], inside: within, exempt, accent, dress: more, wrap = (node) => node, changed }) {
  const sheets = [OWN, css].flat().map((text) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    return sheet;
  });
  const roots = new WeakMap();
  // (Kept in a set: a part that draws a whole region sits inside a shadow root.)
  const hosts = new Set();
  let layer = null; // { host, box }

  // A host stands for the page's root: it wears the stage's mode and attributes.
  function dress(host) {
    host.classList.toggle('dark', stage.dataset.theme !== 'light');
    host.dataset.motion = stage.dataset.motion || '';
    for (const name of attributes) {
      const value = stage.getAttribute(name);
      if (value) host.setAttribute(name, value);
      else host.removeAttribute(name);
    }
    if (accent) {
      const own = !!document.getElementById('theme-accent')?.textContent && getComputedStyle(stage);
      accent.forEach((name, i) => (own ? host.style.setProperty(name, own.getPropertyValue(['--primary', '--primary-foreground'][i])) : host.style.removeProperty(name)));
    }
    if (within) {
      const own = { 'data-theme': stage.dataset.theme === 'light' ? 'light' : 'dark', ...within.all, ...within.by?.[stage.dataset.style] };
      for (const [name, value] of Object.entries(own)) host.shadowRoot?.firstElementChild?.setAttribute(name, value);
    }
    more?.(host);
  }
  /** The layer over everything isn't inside the stage: it is told the typefaces that are inherited there. */
  function dressLayer() {
    dress(layer.host);
    const own = getComputedStyle(stage);
    for (const name of ['--ag-v2-font-sans', '--ag-v2-font-mono', '--ag-v2-font-serif']) layer.host.style.setProperty(name, own.getPropertyValue(name));
  }

  let told = false;
  function tell() {
    if (!changed || told) return;
    told = true; // (once for all the parts that come or go together, before the next frame)
    queueMicrotask(() => {
      told = false;
      changed([...hosts, layer?.host].filter(Boolean).map((host) => host.shadowRoot), hosts.size);
    });
  }

  // What goes at the end of the page (menus, tooltips, dialogs) goes into one shadow root over everything.
  place = () => {
    if (!layer?.host.isConnected) {
      const host = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'theme-overlay' }));
      if (exempt) host.setAttribute(exempt, '');
      // Over everything in the app: Settings, and a question asked over the image viewer (300).
      // (At the page's corner: some libraries place what floats from the box it is in.)
      host.style.cssText = 'position:fixed;top:0;left:0;width:100%;z-index:400';
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.adoptedStyleSheets = sheets;
      layer = { host, box: shadow.appendChild(document.createElement('div')) };
      // The field a list belongs to is in another shadow root: pressed, an option would take its focus, and the
      // library, which can't see where that went, close the list before the press is one.
      through(layer.box);
      layer.box.addEventListener('mousedown', (e) => e.target.closest?.('[role=option]') && e.preventDefault());
      dressLayer();
      tell();
    }
    return layer.box;
  };

  // A change of theme is direct: Prism marks the page's root for it (motion.js), whose rules don't reach in here.
  // (A mark on each host: a style sheet changed while many roots share it can end WebKit's process.)
  new MutationObserver(() => {
    const on = document.documentElement.classList.contains('pr-theme-switching');
    for (const host of [...hosts, layer?.host]) host?.classList.toggle('kit-still', on);
  }).observe(document.documentElement, { attributeFilter: ['class'] });

  // Between a theme's own colours nothing is drawn again: the parts follow here.
  new MutationObserver(() => {
    for (const host of hosts) dress(host);
    if (layer) dressLayer();
    tell();
  }).observe(stage, { attributeFilter: ['data-theme', 'class', 'data-motion', ...attributes] });

  /**
   * A part made of a component. `extra` (Prism's own markup) stays outside the shadow root, so Prism's styles and clicks work in it.
   * `inline`: the extra's elements go straight after the component, on its line.
   * `props.body` (Prism's own markup too) shows inside it, at <slot name="body">.
   */
  const part = (view, { showExtra = () => true, inline = false } = {}) => ({
    draw(el, props, act) {
      let r = roots.get(el);
      if (!r) {
        const host = el.appendChild(document.createElement('div'));
        const extra = inline ? null : el.appendChild(document.createElement('div'));
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.adoptedStyleSheets = sheets;
        const box = shadow.appendChild(document.createElement('div'));
        through(box);
        // The focus going to what the part itself has opened over the page hasn't left it. (Seen from here it goes to
        // the layer's host, which a library takes for somewhere else, and closes what it has just opened.)
        shadow.addEventListener('focusout', (e) => layer && e.relatedTarget === layer.host && e.stopImmediatePropagation(), true);
        // React tells of what a component throws on its own way: while Prism draws, Prism is to hear it (it then draws
        // its own); later, in a change of the component's own, it is told.
        const own = (r = { host, extra, markup: '', drawing: false, error: null });
        const onUncaughtError = (e) => { if (own.drawing) own.error = e; else el.partFailed?.(e); };
        r.root = createRoot(box, { onUncaughtError });
        roots.set(el, r);
        hosts.add(host);
        tell();
      }
      dress(r.host);
      // Where Prism puts its own elements for <slot name="body">.
      el.partBody = r.host;
      // At once: Prism measures and scrolls right after it draws.
      r.drawing = true;
      r.error = null;
      try {
        flushSync(() => r.root.render(wrap(view(props, act))));
      } finally {
        r.drawing = false;
      }
      if (r.error) throw r.error;
      // What is to have the focus gets it once the part is on the page (it is drawn before).
      if (!r.seen) {
        r.seen = true;
        requestAnimationFrame(() => r.host.shadowRoot.querySelector('[data-kit-focus]')?.focus({ preventScroll: true }));
      }
      if (props.body !== undefined && props.body !== r.body) {
        r.body = props.body;
        r.host.innerHTML = `<div slot="body">${props.body}</div>`;
      }
      const markup = showExtra(props) ? props.extra || '' : '';
      if (markup === r.markup) return;
      r.markup = markup;
      if (r.extra) r.extra.innerHTML = markup;
      else {
        while (r.host.nextSibling) r.host.nextSibling.remove();
        r.host.insertAdjacentHTML('afterend', markup);
      }
    },
    drop(el) {
      const r = roots.get(el);
      roots.delete(el);
      if (r) hosts.delete(r.host);
      tell();
      // Not inside a render of another root.
      if (r) setTimeout(() => r.root.unmount(), 0);
    },
  });

  /** A part that takes a box's place: `slots` it shows Prism's pieces in (name them `rest` for the unnamed one), `style` of its host. */
  const region = (view, slots = [], style = 'width:100%;min-width:0') => {
    const base = part(view, { inline: true });
    return {
      ...base,
      draw(el, props, act) {
        base.draw(el, props, act);
        if (slots.length) forward(el, slots);
        el.partBody.style.cssText = style;
      },
    };
  };
  return { part, region };
}

/** A part that draws a whole region takes its box's height. */
export function fill(el) {
  el.partBody.style.height = '100%';
  el.partBody.shadowRoot.firstElementChild.style.height = '100%';
}

/** Slots of Prism's element, handed on into the part's own shadow root ('' for the unnamed one). */
function forward(el, names) {
  if (el.partBody.firstElementChild?.tagName === 'SLOT') return;
  el.partBody.innerHTML = names.map((n) => (n ? `<slot name="${n}" slot="${n}"></slot>` : '<slot slot="rest"></slot>')).join('');
}
