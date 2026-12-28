// The bar over selected words of a note: bold, colours, a link (GPL-3.0-only).
// It works on the note and on an open table cell alike. marks.js writes the
// Markdown; here is only what is shown and pressed.

import { Prec, ViewPlugin, keymap } from '../../vendor/codemirror/codemirror.js';
import { getLang, t } from '../i18n.js';
import { icon } from '../icons.js';
import { emit } from '../state.js';
import { setHtml } from '../util.js';
import { dropLink, formatsNow, setFormat, setLink } from './marks.js';
import { COLOURS } from './syntax.js';
import { docHost, layer, popup, popupButton } from './table.js';
import { webPage } from './web.js';

const LAST = 'prism.docs.colour';
const EVENT = 'input.format';

// ── What the buttons and the keys do ────────────────────────────────────────

function run(view, spec) {
  if (spec) view.dispatch({ ...spec, userEvent: EVENT });
  else emit('toast', { level: 'info', text: t('de.f.cannot') });
}

/** Bold, italic, struck out or code, on or off. */
export function toggleFormat(view, k) {
  const now = formatsNow(view.state);
  if (now) run(view, setFormat(view.state, k, now[k] ? null : true));
}

function colour(view, k, v) {
  const now = formatsNow(view.state);
  if (!now) return;
  if (v) {
    try {
      localStorage.setItem(LAST, `${k} ${v}`);
    } catch { /* it is only a convenience */ }
  }
  if (now[k] !== v) run(view, setFormat(view.state, k, v));
}

/** The colour used last, or yellow behind the words; it goes again when they have it. */
export function lastColour(view) {
  const now = formatsNow(view.state);
  let last = '';
  try {
    last = localStorage.getItem(LAST) || '';
  } catch { /* the first time */ }
  const [, k = 'hl', v = 'yellow'] = /^(hl|color) (\w+)$/.exec(last) || [];
  if (now) run(view, setFormat(view.state, k, now[k] === v ? null : v));
}

/** A key that is for selected words. It is taken either way: Prism has others on the same keys. */
export const onSelection = (does) => (view) => {
  if (!view.state.readOnly && !view.state.selection.main.empty) does(view);
  return true;
};

// ── The bar ─────────────────────────────────────────────────────────────────

const mac = /Mac/.test(navigator.platform);
const key = (letter, shift) => (mac ? `${shift ? '⇧' : ''}⌘${letter}` : `Ctrl+${shift ? 'Shift+' : ''}${letter}`);
const BUTTONS = [
  ['b', 'bold', () => key('B')],
  ['i', 'italic', () => key('I')],
  ['s', 'strike', () => key('X', true)],
  ['code', 'code', () => key('E')],
];

class Bar {
  constructor(view, isComposing) {
    this.view = view;
    this.isComposing = isComposing;
    this.el = null;
    this.panel = null; // the colours or the link, while open
    this.timer = 0;
    this.pressed = false;
    this.up = () => {
      if (!this.pressed) return;
      this.pressed = false;
      this.later(0);
    };
    this.move = () => {
      if (!this.el || this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.place();
      });
    };
    window.addEventListener('mouseup', this.up);
  }

  destroy() {
    window.removeEventListener('mouseup', this.up);
    this.hide();
  }

  update(u) {
    if (!u.docChanged && !u.selectionSet && !u.focusChanged) {
      if (this.el && u.geometryChanged) this.move();
      return;
    }
    const own = u.transactions.some((tr) => tr.isUserEvent(EVENT));
    if (own) {
      if (this.el) this.later(0);
      return;
    }
    if (u.docChanged || (u.focusChanged && !u.view.hasFocus && !this.panel)) this.hide();
    else if (u.selectionSet) {
      this.panel?.close();
      const byHand = u.transactions.some((tr) => tr.isUserEvent('select'));
      if (!byHand || u.state.selection.main.empty) this.hide();
      else if (this.el && !this.pressed) this.later(0);
      else if (!this.pressed) this.later(250); // with the keys: when they rest
    }
  }

  /** After the update that asks for it, and not with every letter a selection grows by. */
  later(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.show(), ms);
  }

  show() {
    const { view } = this;
    const { state } = view;
    const wanted = !this.pressed && !state.readOnly && view.hasFocus && !this.isComposing(view)
      && state.selection.ranges.length === 1 && !state.selection.main.empty;
    const now = wanted ? formatsNow(state) : null;
    if (!now) {
      this.hide();
      return;
    }
    if (!this.el) this.build();
    this.paint(now);
    this.place();
  }

  hide() {
    clearTimeout(this.timer);
    this.panel?.close();
    this.panel = null;
    if (!this.el) return;
    this.el.remove();
    this.el = null;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    window.removeEventListener('scroll', this.move, true);
    window.removeEventListener('resize', this.move);
  }

  build() {
    const el = document.createElement('div');
    el.className = 'de-bar';
    el.setAttribute('role', 'toolbar');
    el.setAttribute('aria-label', t('de.f.bar'));
    el.onmousedown = (e) => e.preventDefault(); // the words stay selected
    const button = (id, name, html, does) => {
      const b = popupButton('', '', does);
      setHtml(b, html);
      b.dataset.f = id;
      b.title = name;
      b.setAttribute('aria-label', name);
      return b;
    };
    for (const [k, ico, keys] of BUTTONS) el.append(button(k, `${t(`de.f.${k}`)} ${keys()}`, icon(ico, 16), () => toggleFormat(this.view, k)));
    const opens = (id, name, html, make) => {
      const b = button(id, name, html, () => {
        if (!b.wasOpen) make.call(this, b);
      });
      // A press outside closes a panel, so by the click it is closed already.
      b.onpointerdown = () => {
        b.wasOpen = this.panel?.el.dataset.for === id && this.panel.el.isConnected;
      };
      b.setAttribute('aria-haspopup', 'true');
      return b;
    };
    this.link = opens('link', t('de.f.link'), icon('link', 16), this.links);
    this.letter = opens('colour', t('de.f.colour'), '', this.colours);
    this.letter.append(Object.assign(document.createElement('span'), { className: 'de-a', textContent: 'A' }));
    el.append(this.link, document.createElement('hr'), this.letter);
    layer().append(el);
    this.el = el;
    window.addEventListener('scroll', this.move, true);
    window.addEventListener('resize', this.move);
  }

  paint(now) {
    this.now = now;
    for (const [k] of BUTTONS) {
      const b = this.el.querySelector(`[data-f="${k}"]`);
      b.setAttribute('aria-pressed', String(!!now[k]));
    }
    this.link.disabled = !now.link && !now.canLink;
    this.link.setAttribute('aria-pressed', String(now.link));
    const a = this.letter.firstChild;
    a.className = `de-a${now.color ? ` lv-c-${now.color}` : ''}${now.hl ? ` lv-hl-${now.hl}` : ''}`;
  }

  /** Over the first line of the selection; under it when there is no room, and at the top edge while both are far away. */
  place() {
    const { view, el } = this;
    if (!el) return;
    const { from, to } = view.state.selection.main;
    const a = view.coordsAtPos(from, 1);
    const z = view.coordsAtPos(to, -1);
    const page = (view.dom.closest('.dv-page') || view.dom.closest('#view-docs') || document.body).getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const [top, bottom] = [Math.max(0, page.top) + 6, Math.min(window.innerHeight, page.bottom) - 6];
    const start = a?.top ?? -Infinity; // not drawn: above or below the screen
    const end = z?.bottom ?? Infinity;
    const gone = end < top || start > bottom;
    el.style.visibility = gone ? 'hidden' : '';
    const over = start - box.height - 7;
    let y = over;
    if (over < top) y = end + 7 + box.height < bottom ? end + 7 : top;
    const left = a && z && Math.abs(a.top - z.top) > 4 ? Math.min(a.left, view.contentDOM.getBoundingClientRect().left + 40) : a?.left ?? page.left;
    el.style.left = `${Math.round(Math.max(page.left + 8, Math.min(left - 6, page.right - box.width - 8)))}px`;
    el.style.top = `${Math.round(y)}px`;
  }

  /** A panel beside the bar: to its right, else over or under it, never on the selected words. */
  open(cls, label, id, fill) {
    const p = popup(cls, label, () => this.view.focus());
    p.el.dataset.for = id;
    p.el.setAttribute('role', 'dialog');
    fill(p);
    this.panel = p;
    const { close } = p;
    p.close = () => {
      close();
      if (this.panel === p) this.panel = null;
    };
    p.show(0, 0);
    const bar = this.el.getBoundingClientRect();
    const box = p.el.getBoundingClientRect();
    const beside = bar.right + 6 + box.width < window.innerWidth - 8;
    p.show(
      beside ? bar.right + 6 : bar.right - box.width,
      beside ? Math.min(bar.top, window.innerHeight - box.height - 8) : bar.top - box.height - 6 > 8 ? bar.top - box.height - 6 : bar.bottom + 40,
    );
    return p;
  }

  colours() {
    this.open('de-colours', t('de.f.colour'), 'colour', (p) => {
      for (const [k, title] of [['color', t('de.f.letters')], ['hl', t('de.f.behind')]]) {
        const row = document.createElement('div');
        row.className = 'de-row';
        row.setAttribute('role', 'group');
        row.setAttribute('aria-label', title);
        const head = document.createElement('p');
        head.textContent = title;
        for (const name of ['', ...COLOURS.map((c) => c.name)]) {
          const b = popupButton(k === 'hl' ? `de-hl lv-hl-${name || 'none'}` : `de-c lv-c-${name || 'none'}`, '', () => {
            colour(this.view, k, name || null);
            p.close();
          });
          if (!name) setHtml(b, icon('ban', 16));
          else if (k === 'color') b.textContent = 'A';
          const words = name ? t(`de.c.${name}`) : t(k === 'hl' ? 'de.f.noBehind' : 'de.f.noLetters');
          b.title = words;
          b.dataset.c = name || 'none';
          b.setAttribute('aria-label', `${title}${getLang() === 'en' ? ': ' : '：'}${words}`);
          b.setAttribute('aria-pressed', String((this.now[k] || '') === name));
          row.append(b);
        }
        p.el.append(head, row);
      }
    });
  }

  links() {
    const { view, now } = this;
    if (now.link) {
      run(view, dropLink(view.state));
      return;
    }
    const { list, has } = view.state.facet(docHost).index();
    const fold = (s) => s.normalize('NFC').toLowerCase();
    this.open('de-linkto', t('de.f.link'), 'link', (p) => {
      const input = document.createElement('input');
      const box = document.createElement('div');
      Object.assign(input, { type: 'text', placeholder: t('de.f.linkTo'), spellcheck: false, autocomplete: 'off' });
      input.setAttribute('aria-label', t('de.f.linkTo'));
      let at = 0;
      let offered = [];
      const go = (to) => {
        p.close();
        view.focus();
        run(view, setLink(view.state, to));
      };
      const offer = () => {
        const words = input.value.trim();
        const address = webPage(words);
        const found = list.filter((n) => n.key.includes(fold(words)) || n.aliases.some((a) => a.key.includes(fold(words)))).slice(0, 6);
        offered = address ? [{ label: address, ico: 'globe', to: { address } }] : found.map((n) => ({ label: n.title, detail: n.folder, ico: 'book', to: { target: n.target } }));
        if (words && !address && !has(words) && !/[[\]|]/.test(words)) offered.push({ label: t('de.create', { name: words }), ico: 'plus', to: { target: words } });
        at = 0;
        draw();
      };
      const draw = () => {
        box.replaceChildren(...offered.map((o, i) => {
          const b = popupButton(i === at ? 'on' : '', '', () => go(o.to));
          setHtml(b, icon(o.ico, 14));
          const name = document.createElement('span');
          name.textContent = o.label;
          b.append(name);
          if (o.detail) b.append(Object.assign(document.createElement('small'), { textContent: o.detail }));
          return b;
        }));
      };
      input.oninput = offer;
      input.onkeydown = (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        const by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (by && offered.length) {
          at = (at + by + offered.length) % offered.length;
          draw();
        } else if (e.key === 'Enter' && offered[at]) go(offered[at].to);
        else return;
        e.preventDefault();
        e.stopPropagation();
      };
      p.el.append(input, box);
      offer();
      setTimeout(() => input.focus(), 0);
    });
  }
}

/** `isComposing(view)`: a word is being written with an input method. */
export const selectionBar = (isComposing) => {
  const plugin = ViewPlugin.define((view) => new Bar(view, isComposing), {
    eventHandlers: {
      mousedown(e) {
        this.pressed = e.button === 0;
        this.hide();
      },
    },
  });
  return [plugin, Prec.highest(keymap.of([{
    key: 'Escape',
    run(view) {
      const bar = view.plugin(plugin);
      if (!bar?.el) return false;
      bar.hide();
      return true;
    },
  }]))];
};
