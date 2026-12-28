import { useRef } from 'react';
import { Input } from '@yuhuanowo/yunui';
import { useTyped } from '../../kit/shapes.jsx';
import { composing } from './menu-shell.jsx';

/**
 * A field that saves when it is left or on Enter. What Prism holds wins when it
 * changes, and after a save (a value it would not take goes back).
 */
export function Field({ as: As = Input, value, onInput, onCommit, onKeyDown, ...props }) {
  const now = useRef(value);
  now.current = value;
  const [text, type, set] = useTyped(value, onInput);
  const save = async (v) => {
    if (v !== (value ?? '')) await onCommit?.(v);
    set(now.current ?? '');
  };
  return (
    <As
      {...props}
      value={text}
      onChange={(e) => type(e.target.value)}
      onBlur={(e) => save(e.target.value)}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.key === 'Enter' && !composing(e) && e.target.tagName !== 'TEXTAREA') e.target.blur();
      }}
    />
  );
}
