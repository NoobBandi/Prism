// A form dialog as data, for a theme that draws it (themes/README.md,
// `form-layer`). The dialog's own form stays in the page and stays the truth:
// what it does with a paste, a key or a press is what happens.
//
// No field's value is ever part of the data (a secret must not be copied into
// anything that is drawn): a part asks for it by the field's id, `value(id)`.

import { redraw } from './theme-hooks.js';

const SKIP = new Set(['SVG', 'SCRIPT', 'STYLE']);
const text = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();
/** An element this doesn't know: the whole dialog is then left as it is. */
class Unknown extends Error {}

export function formData(layer, { root = 'form', place = 'form-layer' } = {}) {
  const top = () => layer.querySelector(root);
  const ids = new WeakMap();
  const at = new Map();
  let next = 0;
  let wanted = null; // the field Prism last put the caret in
  let turn = 0;
  let seen = '';
  let stamp = 0;
  let values = [];

  const id = (el) => {
    let n = ids.get(el);
    if (!n) {
      ids.set(el, (n = `f${++next}`));
      at.set(n, el);
      // Prism can't focus what isn't shown: it says where the caret goes.
      if (el.matches('input, textarea')) {
        el.focus = () => {
          wanted = n;
          turn++;
          redraw(place);
        };
      }
    }
    return n;
  };

  const field = (el) => {
    const secretBox = el.closest('.pr-secret');
    values.push(el.value);
    return {
      t: 'text',
      id: id(el),
      // (The same field drawn again is the same field to a part.)
      name: el.name || el.dataset.f || (el.dataset.var ? `var-${el.dataset.var}` : ''),
      area: el.tagName === 'TEXTAREA',
      secret: secretBox ? el.type === 'password' : el.type === 'password',
      // (Once a secret, always typed as one here: the eye shows it.)
      covered: !!secretBox && secretBox.dataset.secret !== 'false',
      mono: el.classList.contains('pr-mono'),
      placeholder: el.getAttribute('placeholder') || text(el.closest('.pv-port')),
      label: el.getAttribute('aria-label') || text(el.closest('.pv-port')),
      rows: +el.getAttribute('rows') || 0,
      max: el.maxLength > 0 ? el.maxLength : 0,
      readOnly: el.readOnly,
      suggests: el.getAttribute('role') === 'combobox',
    };
  };

  const button = (el, more) => ({
    t: 'button',
    id: id(el),
    text: text(el),
    words: [...el.children].filter((c) => !SKIP.has(c.tagName.toUpperCase())).map(text).filter(Boolean),
    label: el.getAttribute('aria-label') || el.title || '',
    icon: !!el.querySelector('svg'),
    pressed: el.getAttribute('aria-pressed') === 'true',
    disabled: el.disabled,
    ...more,
  });

  /** A line of words, what is code in it marked; its links and buttons beside them. */
  const note = (el) => {
    const segments = [];
    const actions = [];
    const read = (node) => {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) segments.push({ text: n.textContent });
        else if (n.nodeType !== 1 || SKIP.has(n.tagName.toUpperCase())) continue;
        else if (n.matches('a, button')) actions.push(button(n, { link: true }));
        else if (n.matches('code')) segments.push({ text: n.textContent, code: true });
        else read(n);
      }
    };
    read(el);
    if (!actions.length && !segments.some((x) => x.text.trim())) return null;
    const tone = el.dataset.tone || el.querySelector('[data-tone]')?.dataset.tone;
    return { t: 'note', segments, actions, tone: tone || (el.matches('.pr-mcp-pickmiss, .pv-warn') ? 'warn' : '') };
  };

  const walk = (node) => {
    const out = [];
    for (const el of node.children) {
      const tag = el.tagName.toUpperCase();
      if (el.hidden || SKIP.has(tag) || (tag === 'INPUT' && el.type === 'hidden')) continue;
      const is = (c) => el.classList.contains(c);
      if (is('pr-mcp-formerr')) continue; // the dialog's own line, below
      if (is('pv-field')) {
        const label = el.querySelector(':scope > .pv-field-label');
        const em = label?.querySelector('em');
        const words = [...(label?.childNodes || [])].filter((n) => n !== em).map((n) => n.textContent).join('').trim();
        out.push({ t: 'field', label: words, note: text(em), mono: !!label?.classList.contains('pr-mono'), blocks: walk(el.querySelector(':scope > .pv-field-ctrl')) });
      } else if (is('pr-secret')) out.push(field(el.querySelector('input')));
      else if (tag === 'TEXTAREA' || (tag === 'INPUT' && ['text', 'password', ''].includes(el.getAttribute('type') || ''))) out.push(field(el));
      else if (is('pr-mcp-pick')) {
        const box = el.querySelector('input');
        out.push({ t: 'check', id: id(box), checked: box.checked, label: text(el.querySelector('.pr-host-name')), line: text(el.querySelector('.pr-host-target')), warn: text(el.querySelector('.pr-mcp-pickmiss')) });
      } else if (is('pv-seg')) out.push({ t: 'seg', options: [...el.querySelectorAll('button')].map((b) => ({ id: id(b), label: text(b), on: b.getAttribute('aria-pressed') === 'true' })) });
      else if (is('pr-host-sug')) {
        out.push({ t: 'suggest', items: [...el.children].map((o) => ({ id: id(o), name: text(o.querySelector('b')), line: text(o.querySelector('small')), on: o.getAttribute('aria-selected') === 'true' })) });
      } else if (is('pr-kv')) {
        const add = el.querySelector('[data-kv-add]');
        out.push({
          t: 'pairs',
          rows: [...el.querySelectorAll('.pr-kv-row')].map((r) => ({ name: field(r.querySelector('[data-k]')), value: field(r.querySelector('[data-v]')), remove: button(r.querySelector('[data-kv-remove]')) })),
          add: button(add),
        });
      } else if (tag === 'DETAILS') {
        const head = el.querySelector(':scope > summary');
        const body = el.querySelector(':scope > pre');
        out.push({ t: 'more', id: id(head), label: text(head), open: el.open, pre: el.open ? body?.textContent || '' : '', blocks: el.open && !body ? walk(el.querySelector(':scope > div')) : [] });
      } else if (is('pr-host-test')) {
        out.push({
          t: 'result',
          tone: is('is-ok') ? 'success' : 'busy',
          title: text(el.querySelector('.pr-host-test-title > span, :scope > span:last-child')),
          lines: [...el.querySelectorAll('.pr-host-test-line')].map(text),
        });
      } else if (is('pr-host-err')) {
        const more = el.querySelector('details');
        out.push({ t: 'result', tone: 'error', code: el.dataset.code, title: text(el.querySelector('.pr-host-err-title')), lines: [...el.querySelectorAll(':scope > p')].map(text) });
        if (more) out.push({ t: 'more', id: id(more.querySelector('summary')), label: text(more.querySelector('summary')), open: more.open, pre: more.open ? more.querySelector('pre').textContent : '', blocks: [] });
      } else if (is('pv-hostrow') || is('pv-testrow')) out.push({ t: 'row', blocks: walk(el) });
      else if (tag === 'SELECT') out.push({ t: 'select', id: id(el), name: el.dataset.f || el.name, value: el.value, options: [...el.options].map((o) => ({ value: o.value, label: o.textContent.trim() })) });
      else if (is('pv-alert')) {
        const link = el.querySelector('a');
        const more = el.querySelector('details');
        const hint = el.querySelector('.pv-alert-hint');
        out.push({ t: 'result', tone: el.dataset.tone === 'off' ? 'neutral' : 'warning', code: el.dataset.code, title: text(el.querySelector('.pv-alert-title')), lines: hint ? [text(hint)] : [] });
        if (link) out.push(button(link, { link: true }));
        if (more) out.push({ t: 'more', id: id(more.querySelector('summary')), label: text(more.querySelector('summary')), open: more.open, pre: more.open ? more.querySelector('pre').textContent : '', blocks: [] });
      } else if (tag === 'BUTTON' || tag === 'A') out.push(button(el, { link: tag === 'A' || is('pr-mcp-link'), folder: is('pp-folder') }));
      else if (is('pv-field-label')) {
        const words = text(el);
        if (words) out.push({ t: 'label', text: words });
      }
      else if (is('pp-recents')) out.push({ t: 'chips', label: el.getAttribute('aria-label') || '', chips: [...el.querySelectorAll('button')].map((b) => button(b)) });
      else if (['pr-mcp-hint', 'pr-mcp-read', 'pv-note', 'pv-help', 'pv-warn', 'pv-url', 'pv-status', 'pv-keyenv'].some(is)) {
        const n = note(el);
        if (n) out.push(n);
      } else if (tag === 'DIV' || tag === 'SPAN' || tag === 'LABEL') out.push(...walk(el));
      else throw new Unknown(tag);
    }
    return out;
  };

  const act = {
    value: (n) => at.get(n)?.value ?? '',
    set(n, value) {
      const el = at.get(n);
      if (!el || el.value === value) return;
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      redraw(place);
    },
    press(n) {
      at.get(n)?.click();
      redraw(place);
    },
    /** A press that is taken on the way down (a list under a field). */
    down(n) {
      at.get(n)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      redraw(place);
    },
    /** True when the form took it for itself. */
    paste(n, value) {
      const e = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'clipboardData', { value: { getData: () => value } });
      at.get(n)?.dispatchEvent(e);
      redraw(place);
      return e.defaultPrevented;
    },
    /** True when the form did what the key asks. */
    key(n, key, shiftKey) {
      const e = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
      at.get(n)?.dispatchEvent(e);
      redraw(place);
      return e.defaultPrevented;
    },
    blur(n) {
      at.get(n)?.dispatchEvent(new Event('blur'));
      redraw(place);
    },
    close: () => layer.querySelector('[data-close]')?.click(),
  };

  return () => {
    values = [];
    let data;
    try {
      const box = top();
      const head = box?.querySelector('.pv-form-titles h2');
      const body = box?.querySelector('.pv-form-body');
      const foot = box?.querySelector('.pv-form-foot');
      if (!head || !body || !foot) return { props: {}, act };
      const error = box.querySelector('.pr-mcp-formerr:not([hidden]), .pv-form-err');
      const logo = box.querySelector('.pv-form-head > .pv-logo');
      const sub = box.querySelector('.pv-form-sub');
      data = {
        title: text(head),
        sub: sub ? note(sub) : null,
        logo: logo?.outerHTML || '',
        closeLabel: box.querySelector('.pv-x')?.getAttribute('aria-label') || '',
        wide: box.classList.contains('is-wide'),
        blocks: walk(body),
        error: error?.textContent || '',
        footnote: text(foot.querySelector('.pv-foot-note')),
        footer: [...foot.querySelectorAll('button')].filter((b) => !b.hidden).map((b) => button(b, { primary: b.classList.contains('is-ink'), cancel: b.hasAttribute('data-close') })),
      };
    } catch (e) {
      if (!(e instanceof Unknown)) throw e;
      return { props: {}, act };
    }
    // A value that changed under the part (a paste read into other fields) is drawn again.
    const now = values.join('\u0000');
    if (now !== seen) {
      seen = now;
      stamp++;
    }
    return { props: { ...data, stamp, caret: wanted, turn }, act };
  };
}
