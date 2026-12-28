// What every part here is made with: the kit's host (../../kit), dressed for YunUI.

import { Alert as Notice, CommandPalette, SearchInput } from '@yuhuanowo/yunui';
import { useTyped } from '../../kit/shapes.jsx';
import { YunUIProvider } from '@yuhuanowo/yunui/adapters';
import { AgentAvatar, ProviderAvatar } from '@yuhuanowo/yunui/ai';
import { getModelDeveloperId, ModelAvatar } from '@yuhuanowo/yunui/model';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useT } from './words.js';
import css from 'kit-styles';
import { createHost, stage } from '../../kit/host.jsx';

export { fill, overlay, stage, zh } from '../../kit/host.jsx';
import { zh } from '../../kit/host.jsx';

export const tone = () => (stage.dataset.theme === 'light' ? '' : 'dark');

// Settings › Appearance › Motion holds for the components too, by YunUI's own times.
const times = ['instant', 'fast', 'base', 'slow', 'spring', 'roll', 'settle'].map((n) => `--dur-${n}: 80ms !important;`).join(' ');
const subtle = `:host([data-motion="subtle"]) { ${times} --enter-offset: 0px !important; }`;

// With motion off YunUI stills its own movement, by scripts and by CSS, in every root of ours. Only while a part is
// on the page: what this asks for holds for all of it.
let still = null;
function settle(roots, parts) {
  const off = parts > 0 && stage.dataset.motion === 'off';
  if (!still && !off) return;
  still ||= createRoot(document.createElement('div'));
  flushSync(() => still.render(<YunUIProvider reducedMotion={off} shadowRoots={off ? roots : []}>{null}</YunUIProvider>));
}

// What every part has of its host: the app's words, and YunUI's pictures (beside parts.js).
export const BASE = { useT, iconBasePath: 'themes/yunui/icons' };

export const { part, region } = createHost({
  wrap: (node) => <YunUIProvider adapters={BASE}>{node}</YunUIProvider>,
  css: [css, subtle],
  attributes: ['data-brand', 'data-accent', 'data-neutral', 'data-accent-source'],
  dress: (host) => host.classList.toggle('true-black', stage.classList.contains('true-black')),
  changed: settle,
});

/** A maker's or a service's picture: YunUI's own avatar for it. */
const Logo = ({ kind, name, size }) => (
  <YunUIProvider adapters={BASE}>
    {kind === 'model' ? <ModelAvatar developer={getModelDeveloperId(name)} provider={name} size={size} /> : <ProviderAvatar provider={name} size={size} />}
  </YunUIProvider>
);

/** An icon as Prism hands it over, as markup. One of logo.js's pictures says whose it is: here YunUI draws it. */
export function Svg({ markup, size, className = '' }) {
  // A line icon is lucide's `svg` itself, with nothing around it: YunUI colours the glyph of a row by `> .lucide`.
  const [, names, px, fill, body] = /^<svg class="(lucide [^"]*)" width="(\d+)"[^>]* fill="(\w+)"[^>]*>(.*)<\/svg>$/s.exec(markup || '') || [];
  if (body) return <svg className={`${names.trim()} shrink-0 ${className}`.trim()} width={size || px} height={size || px} viewBox="0 0 24 24" fill={fill} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: body }} />;
  const [, kind, name, own] = /^(?:<span class="pv-logo"[^>]*>)?<span data-logo="(\w+) ([^"]*)" data-size="(\d+)"/.exec(markup || '') || [];
  if (kind) return <span style={{ display: 'inline-flex', verticalAlign: 'middle' }}><Logo kind={kind} name={name} size={size || +own} /></span>;
  return <span className={className || undefined} style={{ display: 'inline-flex' }} dangerouslySetInnerHTML={{ __html: markup }} />;
}

export const nothing = () => {};

/** Prism's name of a member's colour as YunUI's palette (whose `rose` is a warm grey), and back. */
export const palette = (c) => (c === 'rose' ? 'pink' : c);
export const memberColour = (c) => (c === 'pink' ? 'rose' : c);

/** The colour the person gave a member (none: the one its seed gives). */
export const ink = (color) => (color ? `var(--scheme-${palette(color)}-600)` : undefined);

/** A member of a group: its own mark, in the colour the person gave it. */
export const Face = ({ id, color, ...rest }) => <AgentAvatar seed={id || '?'} tone="color" color={ink(color)} {...rest} />;

export { Notice as Alert };

/** YunUI's search box and command palette over words Prism keeps: what is typed meanwhile stays. */
export function SearchBox({ value, onChange, ...rest }) {
  const [text, type] = useTyped(value, onChange);
  return <SearchInput {...rest} value={text} onChange={type} />;
}
export function Palette({ query, onQueryChange, ...rest }) {
  const [text, type] = useTyped(query, onQueryChange);
  return <CommandPalette {...rest} query={text} onQueryChange={type} />;
}
