// Flags read by vendored Prism scripts before they load.
// The effort slider must not auto-attach to a host IDE DOM; we mount it ourselves.
window.__agCodexEffortSliderDisableAutoBoot = true;
// A frame of the theme preview (theme-preview.js): sample data, and settings of
// its own that are kept nowhere, so the person's are left as they are.
(() => {
  const scene = new URLSearchParams(location.search).get('preview-frame');
  if (!scene) return;
  window.__prismPreview = scene;
  // They would scroll the page the frame is on too.
  Element.prototype.scrollIntoView = () => {};
  HTMLElement.prototype.focus = () => {};
  // Many frames at once: no WebGL (a browser only gives a few contexts).
  const context = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    return /webgl/i.test(type) ? null : context.call(this, type, ...rest);
  };
  const kept = new Map([['prism.mascot', 'false'], ['prism.motion', '"off"'], ['prism.inspectorOpen', 'false'], ['prism.ripple', 'false'], ['prism.powerSaver', 'true']]);
  Object.defineProperty(window, 'localStorage', {
    value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k), clear: () => kept.clear() },
  });
})();
