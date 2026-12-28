// An SSH password or host key is asked by Prism's own window, which a dialog of
// ours would cover and lock the keyboard away from: ours stands aside.

import { useEffect, useState } from 'react';

const asking = () => !!document.querySelector('.pr-modal-layer:not([data-closing]) > .pr-sp');

export function useAside() {
  const [aside, setAside] = useState(asking);
  useEffect(() => {
    const look = () => setAside(asking());
    const watch = new MutationObserver(look);
    watch.observe(document.getElementById('stage'), { childList: true, subtree: true, attributeFilter: ['data-closing'] });
    look();
    return () => watch.disconnect();
  }, []);
  // (The caret goes back to what Prism asks, once ours is gone.)
  useEffect(() => {
    if (!aside) return;
    const timer = setTimeout(() => document.querySelector('.pr-sp .pr-sp-secret, .pr-sp [type="submit"]')?.focus(), 80);
    return () => clearTimeout(timer);
  }, [aside]);
  return aside;
}
