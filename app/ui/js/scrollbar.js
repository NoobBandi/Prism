// How wide a scroll bar is here: nothing when it lies over the page, as on a
// Mac with a trackpad; some points when it takes room, with a mouse. The
// styles take that room out of the space at an edge (`--scroll-bar`, app.css).

const VARS = { '--scroll-bar': 'thin', '--scroll-bar-full': 'auto' }; // the one Prism's pages have, and the system's own

function measure() {
  const box = document.createElement('div');
  box.style.cssText = 'position:absolute;top:-99px;width:50px;height:50px;overflow-y:scroll';
  document.body.append(box);
  const { style } = document.documentElement;
  for (const [name, kind] of Object.entries(VARS)) {
    box.style.scrollbarWidth = kind;
    const width = `${box.offsetWidth - box.clientWidth}px`;
    if (style.getPropertyValue(name) !== width) style.setProperty(name, width);
  }
  box.remove();
}

/** From now on: a mouse can be plugged in while the app is open. */
export function initScrollBar() {
  measure();
  addEventListener('focus', measure);
}
