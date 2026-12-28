// A menu that hangs from one of Prism's buttons (the `floating` helper of js/parts.js).

import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '@yuhuanowo/yunui';

// A press on the button that opened it is that button's to answer (it closes the menu).
const keepTrigger = (e) => {
  if (e.detail.originalEvent.target?.closest?.('[aria-expanded="true"]')) e.preventDefault();
};
// Esc that ends a composition is the input method's.
export const composing = (e) => e.isComposing || e.keyCode === 229;

// One submenu at a time. Radix tells that the focus went elsewhere by the page's
// focus events, which moves inside one shadow root don't make.
const Open = createContext([null, () => {}]);

export function FloatMenu({ p, act, focus, align = 'start', width, children, ...rest }) {
  const panel = useRef(null);
  const state = useState(null);
  const left = (e) => {
    const t = e.target;
    if (t.closest('[role="menu"]') === e.currentTarget && t.getAttribute('aria-haspopup') !== 'menu') state[1](null);
  };
  useEffect(() => {
    if (!focus) return;
    const id = requestAnimationFrame(() => panel.current?.querySelector(focus)?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(id);
  }, []);
  const { x, y, width: w, height: h } = p.box;
  return (
    <DropdownMenu open={p.open} modal={false} onOpenChange={(o) => !o && act.close()}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden="true" tabIndex={-1} style={{ position: 'fixed', left: x, top: y, width: w, height: h, pointerEvents: 'none' }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        ref={panel}
        side="top"
        align={align}
        sideOffset={6}
        collisionPadding={8}
        style={{ width, maxWidth: 'calc(100vw - 16px)' }}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={keepTrigger}
        onFocus={left}
        onEscapeKeyDown={(e) => {
          if (!composing(e)) return;
          e.preventDefault();
          e.stopPropagation();
        }}
        {...rest}
      >
        <Open.Provider value={state}>{children}</Open.Provider>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A submenu whose Esc goes back one level, not out of the whole menu. */
export function Sub({ trigger, children, width, triggerProps, onOpen }) {
  const id = useId();
  const [which, setWhich] = useContext(Open);
  const open = which === id;
  const setOpen = (o) => setWhich((now) => (o ? id : now === id ? null : now));
  const row = useRef(null);
  useEffect(() => { if (open) onOpen?.(); }, [open]);
  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger ref={row} {...triggerProps}>{trigger}</DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent
          sideOffset={4}
          collisionPadding={8}
          style={{ width, maxWidth: 'calc(100vw - 16px)' }}
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            // Prism's own Esc (the composer closes what is open) is not to see it.
            e.stopPropagation();
            if (composing(e)) return;
            setOpen(false);
            row.current?.focus();
          }}
        >
          {children}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}
