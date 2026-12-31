// Just enough of a browser for the modules that look at the page while they are
// loaded. Import it before them. It draws nothing: what needs a real page is
// tested in the app or the mock devserver.
const nothing = () => new Proxy(function () {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => '' : key === Symbol.iterator ? function* () {} : key === 'length' ? 0 : nothing()),
  set: () => true,
  apply: () => nothing(),
  construct: () => nothing(),
});

const kept = new Map();
const page = {
  document: nothing(),
  location: { search: '', hash: '', protocol: 'http:', host: 'localhost', origin: 'http://localhost', pathname: '/' },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
  // Node has these two itself: no test talks to a server or leaves a file.
  WebSocket: nothing(),
  localStorage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, String(v)), removeItem: (k) => void kept.delete(k) },
};
for (const name of ['customElements', 'HTMLElement', 'IntersectionObserver', 'ResizeObserver', 'MutationObserver', 'DOMParser', 'Node', 'NodeFilter', 'requestAnimationFrame', 'cancelAnimationFrame']) page[name] = nothing();
globalThis.window = globalThis;
for (const [name, value] of Object.entries(page)) if (!(name in globalThis) || name === 'localStorage' || name === 'WebSocket') Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

/** The words of a template, without its tags. */
export const words = (tpl) => String(tpl?.s ?? tpl).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
