// react-dom as the bundled libraries see it (bundle.mjs): what they put into the page itself goes where the
// theme's styles are. That is its end, or the dialog a list is opened from when the dialog is Prism's: what is
// added to it isn't shown.
import * as dom from 'react-dom-itself';
import { overlay } from './host.jsx';

// (React Aria also portals into a collection of its own that is no node of the page.)
export * from 'react-dom-itself';
export const createPortal = (children, target, key) => dom.createPortal(children, target.getRootNode?.() === document ? overlay() : target, key);
export default { ...dom, createPortal };
