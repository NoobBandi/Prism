// Where the theme checker and preview are drawn: outside the reach of an
// installed theme's CSS, so a theme being checked can't hide what is said about
// it. With a theme that comes with Prism, inside the stage, in its look.

import { currentTheme, lookOf } from './theme.js';

export function toolLayer(className) {
  const el = document.createElement('div');
  el.className = className;
  const th = currentTheme();
  let host = el;
  if (th.user && !th.colours) {
    host = document.createElement('div');
    host.className = 'ag-v2-stage pr-tool-stage';
    host.dataset.palette = lookOf(th).palette.base;
    host.dataset.theme = lookOf(th).mode;
    host.append(el);
    document.body.append(host);
  } else document.getElementById('stage').append(el);
  return { el, remove: () => host.remove() };
}
