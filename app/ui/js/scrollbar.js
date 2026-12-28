// How wide a scroll bar is here: nothing when it lies over the page, as on a
// Mac with a trackpad; some points when it takes room, with a mouse. The
// styles take that room out of the space at an edge (`--scroll-bar`, app.css).

function measure() {
  const box = document.createElement('div');
  box.style.cssText = 'position:absolute;top:-99px;width:50px;height:50px;overflow-y:scroll;scrollbar-width:thin';
  document.body.append(box);
  const width = `${box.offsetWidth - box.clientWidth}px`;
  box.remove();
  const { style } = document.documentElement;
  if (style.getPropertyValue('--scroll-bar') !== width) style.setProperty('--scroll-bar', width);
}

/** From now on: a mouse can be plugged in while the app is open. */
export function initScrollBar() {
  measure();
  addEventListener('focus', measure);
}
