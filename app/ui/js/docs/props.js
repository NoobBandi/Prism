// The properties of a note under its title: its tags in one line, the others
// behind a word (GPL-3.0-only). What it shows is read from the front matter in
// the note's text (front.js), and every change is an edit of that text, so
// ⌘Z, saving and changes from outside work as for everything else in a note.

import { html, setHtml, morph, $, lsGet, lsSet } from '../util.js';
import { t } from '../i18n.js';
import { icon } from '../icons.js';
import { emit } from '../state.js';
import { openMenuAt } from '../contextmenu.js';
import { promptDialog } from '../dialogs.js';
import { closeCalendar, dayOf, openCalendar } from './calendar.js';
import { linkTo } from './names.js';
import { titleOf, dirOf } from './tree.js';
import { addItem, addProp, cleanKey, cleanTag, isAliases, isNumber, isTags, removeItem, removeProp, renameProp, setCheck, setText, turnInto } from './front.js';

const OFFERED = 7;
const fold = (s) => s.normalize('NFC').toLowerCase();
/** The names everybody knows are said in the language of the app. */
const KNOWN = { tags: 'dp.tags', aliases: 'dp.aliases' };
const LINK = /!?\[\[([^[\]|]+)(?:\|([^[\]]*))?\]\]|https?:\/\/[^\s<>"]+/g;
const hasLink = (s) => s.search(LINK) >= 0;
const labelOf = (p) => (isTags(p) ? t('dp.tags') : isAliases(p) ? t('dp.aliases') : p.key);

/** `editor()`: the open editor; `tags()`, `inUse()`: all tags and properties in use (docs_tags, docs_props);
 *  `notes()`: the notes to link to; `known(target)`: there is such a note; `onFollow`, `onOpen`, `onHover`: as in
 *  editor.js; `composes(e)`: the key belongs to an input method. */
export function createProps({ editor, readOnly, tags, inUse, notes, known: there, onTag, onFollow, onOpen, onHover, composes }) {
  const el = document.createElement('div');
  el.className = 'dp';
  let open = !!lsGet('docsProps', false);
  let known = []; // tags in use
  let props = []; // properties in use: { name, count, holds }
  let editing = ''; // the text with links in it that is being written, not read
  let list = null; // what is offered: { el, input, options, at }

  const front = () => editor()?.front();
  const change = (changes) => editor().changeFront(changes);
  const tagsOf = (f) => f.props.find(isTags);
  const others = (f) => f.props.filter((p) => p !== tagsOf(f));
  const useOf = (name) => props.find((x) => fold(x.name) === fold(name));
  const propOf = (node) => front().props[+node.closest('[data-p]').dataset.p];

  // ── What is shown ──

  /** A text with its links to click. */
  function read(s) {
    const out = [];
    let at = 0;
    for (const m of s.matchAll(LINK)) {
      out.push(s.slice(at, m.index));
      const web = !m[1];
      out.push(html`<button type="button" class="dp-word lv-link ${!web && !there(m[1]) ? 'lv-missing' : ''}" data-dp="follow" data-${web ? 'address' : 'target'}="${web ? m[0] : m[1].trim()}">${web ? m[0] : (m[2] || m[1]).trim()}</button>`);
      at = m.index + m[0].length;
    }
    out.push(s.slice(at));
    return html`${out}`;
  }
  const chip = (value, i, tag, locked) => html`<span class="dp-chip" data-key="${i}-${value}">
    ${tag ? html`<button type="button" class="dp-word" data-dp="tag" data-i="${i}" title="${t('dp.find', { tag: value })}">#${value}</button>` : hasLink(value) ? read(value) : html`<span class="dp-word" data-i="${i}" tabindex="-1">${value}</span>`}${locked ? '' : html`<button type="button" class="dp-x" data-dp="remove" data-i="${i}" tabindex="-1" aria-label="${t('dp.remove', { name: value })}" title="${t('dp.remove', { name: value })}">${icon('x', 12)}</button>`}</span>`;
  const input = (kind, words, value = '') => html`<input type="text" class="dp-in" data-key="in" data-in="${kind}" value="${value}" placeholder="${words}" aria-label="${words}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" ${kind === 'text' ? '' : html`role="combobox" aria-autocomplete="list" aria-expanded="false"`} />`;

  function valueOf(p, locked) {
    if (p.kind === 'list') return html`<span class="dp-chips">${p.items.map((x, i) => chip(x.value, i, false, locked))}${locked ? '' : input('item', t('dp.add'))}</span>`;
    if (p.kind === 'check') return html`<input type="checkbox" class="lv-check" data-dp="check" data-on="${p.value}" aria-label="${labelOf(p)}" ${locked ? 'disabled' : ''} />`;
    const words = p.source ?? p.value;
    if (p.kind === 'raw' || locked) return html`<span class="dp-raw" title="${words}">${hasLink(words) ? read(words) : words}</span>`;
    if (hasLink(words) && editing !== p.name) return html`<div class="dp-read" data-key="read" data-dp="edit" tabindex="0" role="group" aria-label="${labelOf(p)}">${read(words)}</div>`;
    const day = dayOf(words) || (!words && useOf(p.name)?.holds === 'date');
    return html`<input type="text" class="dp-in is-text" data-key="in" data-in="text" value="${p.value}" placeholder="${t('dp.empty')}" aria-label="${labelOf(p)}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />${day ? html`<button type="button" class="dp-cal" data-key="cal" data-dp="day" aria-haspopup="dialog" aria-expanded="false" aria-label="${t('dc.pick')}" title="${t('dc.pick')}">${icon('calendar', 16)}</button>` : ''}`;
  }

  function view() {
    const f = front();
    const locked = readOnly();
    if (!f) return '';
    if (f.source) return html`<div class="dp-line"><span class="dp-note">${t('dp.asText')}</span><button type="button" class="dp-more" data-dp="done">${t('dp.done')}</button></div>`;
    if (f.found ? !f.hidden : locked) return ''; // not to be read as properties: it stands in the text
    const own = tagsOf(f);
    const rest = others(f);
    const at = (p) => f.props.indexOf(p);
    return html`<div class="dp-line">
        <span class="dp-chips" ${own ? html`data-p="${at(own)}"` : ''} role="group" aria-label="${t('dp.tags')}">${own?.kind === 'list' ? own.items.map((x, i) => chip(x.value.replace(/^#/, ''), i, true, locked)) : own ? html`<span class="dp-raw">${own.source ?? ''}</span>` : ''}${locked || (own && own.kind !== 'list') ? '' : input('tag', t('dp.addTag'))}</span>
        ${locked && !rest.length ? '' : html`<button type="button" class="dp-more" data-key="more" data-dp="more" data-testid="docs-props" aria-expanded="${open}">${t('dp.props')}${rest.length ? html` <span>${rest.length}</span>` : ''}${icon('chevron-right', 12, 'dp-turn')}</button>`}
      </div>
      ${open && !(locked && !rest.length) ? html`<div class="dp-rows" data-key="rows">
        ${rest.map((p) => html`<div class="dp-row" data-key="p-${p.name}" data-p="${at(p)}">
          <button type="button" class="dp-name" data-dp="name" aria-haspopup="menu" aria-expanded="false" title="${p.key}" ${locked ? 'disabled' : ''}>${labelOf(p)}</button>
          <div class="dp-val">${valueOf(p, locked)}</div></div>`)}
        ${locked ? '' : html`<div class="dp-row is-last" data-key="last">${input('name', t('dp.addProp'))}${f.found ? html`<button type="button" class="dp-more" data-dp="source">${t('dp.source')}</button>` : ''}</div>`}
      </div>` : ''}`;
  }

  function draw() {
    if (!el.isConnected || !editor()) return;
    morph(el, view());
    for (const box of el.querySelectorAll('.lv-check')) box.checked = box.dataset.on === 'true';
    el.hidden = !el.firstElementChild;
    if (list && !list.input.isConnected) close();
  }

  const field = (kind, p) => $(p == null ? `[data-in="${kind}"]` : `[data-p="${p}"] [data-in="${kind}"]`, el);

  // ── Changes ──

  /** Adds what is typed, one or several; `false`: there was nothing to add. */
  function addTags(words) {
    const all = words.split(/[\s,，、]+/).map(cleanTag).filter(Boolean);
    if (all.some(isNumber)) emit('toast', { level: 'error', text: t('dp.onlyDigits') });
    for (const tag of all.filter((x) => !isNumber(x))) {
      const p = tagsOf(front());
      const same = (x) => fold(x.replace(/^#/, '')) === fold(tag);
      if (p?.items.some((x) => same(x.value))) continue;
      const as = known.find((k) => same(k.tag))?.tag || tag; // written as it is elsewhere
      change(p ? addItem(p, as) : addProp(front().found, 'tags', 'list', [as]));
    }
  }
  function remove(p, i) {
    change(isTags(p) && p.items.length === 1 ? removeProp(front().found, p) : removeItem(p, i));
  }
  function addNamed(words) {
    const said = Object.keys(KNOWN).find((k) => fold(t(KNOWN[k])) === fold(words.trim()));
    const use = useOf(words.trim());
    const key = said || use?.name || cleanKey(words); // written as it is elsewhere
    if (!key) return;
    const f = front();
    const there = f.props.find((p) => p.name === fold(key));
    if (/^tags?$/.test(fold(key)) || there) {
      const p = there && !isTags(there) ? el.querySelector(`[data-p="${f.props.indexOf(there)}"] :is(input, .dp-name)`) : field('tag');
      p?.focus();
      return;
    }
    change(addProp(f.found, key, /^(list|check)$/.test(use?.holds) ? use.holds : 'text'));
    const row = `[data-p="${front().props.length - 1}"]`;
    el.querySelector(`${row} input`)?.focus();
    if (use?.holds === 'date') pickDay(el.querySelector(`${row} .dp-cal`));
  }

  /** Writes what stands in a field. */
  function commit(input) {
    const words = input.value;
    const kind = input.dataset.in;
    if (kind === 'text') {
      if (words.trim() !== input.defaultValue) change(setText(propOf(input), words));
      return;
    }
    if (!words.trim()) return;
    input.value = '';
    if (kind === 'tag') addTags(words);
    else if (kind === 'name') addNamed(words);
    else {
      const p = propOf(input);
      if (!p.items.some((x) => x.value === words.trim())) change(addItem(p, words));
    }
  }

  /** The calendar under `b`, for the property it stands in. */
  function pickDay(b) {
    const p = propOf(b);
    close();
    openCalendar(b, { value: p.kind === 'text' ? p.value : '', onPick(day) {
      const now = front()?.props.find((x) => x.name === p.name);
      if (now) change(now.kind === 'text' ? setText(now, day) : { from: now.at, to: now.to, insert: day && ` ${day}` });
    } });
  }

  /** A text with links is written now: its words in a field. */
  function write(node) {
    const p = propOf(node);
    editing = p.name;
    draw();
    const input = field('text', front().props.indexOf(p));
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  }

  function nameMenu(b, focus) {
    const p = propOf(b);
    const date = p.kind === 'text' && !!dayOf(p.value);
    const again = () => front().props.find((x) => x.name === p.name);
    const kind = (id) => ({ id, icon: { text: 'pencil', list: 'list', check: 'check-square' }[id], label: t(`dp.as.${id}`), checked: p.kind === id, run: () => again() && p.kind !== id && change(turnInto(again(), id)) });
    openMenuAt(b, [
      ...(p.kind === 'raw' || isAliases(p) ? [] : [{ ...kind('text'), checked: p.kind === 'text' && !date }, kind('list'), kind('check'), { id: 'date', icon: 'calendar', label: t('dp.as.date'), checked: date, run: () => again() && pickDay(b) }, 'sep']),
      ...(isAliases(p) ? [] : [{ id: 'rename', icon: 'edit', label: t('dp.rename'), run: async () => {
        const key = cleanKey((await promptDialog({ title: t('dp.rename'), value: p.key, confirm: t('dp.rename') })) || '');
        const now = again();
        if (!key || !now || key === p.key) return;
        if (front().props.some((x) => x !== now && x.name === fold(key))) emit('toast', { level: 'error', text: t('dp.taken', { name: key }) });
        else change(renameProp(now, key));
      } }]),
      { id: 'delete', icon: 'trash', label: t('dp.delete'), danger: true, run: () => again() && change(removeProp(front().found, again())) },
    ], { focus });
  }

  // ── What is offered while typing ──

  const layer = () => document.getElementById('stage') || document.body;
  function close() {
    list?.input.setAttribute('aria-expanded', 'false');
    list?.input.removeAttribute('aria-activedescendant');
    list?.el.remove();
    list = null;
  }
  function offer(input) {
    const words = fold(input.value.trim().replace(/^#+/, ''));
    let options = [];
    if (input.dataset.in === 'tag') {
      const has = new Set((tagsOf(front())?.items || []).map((x) => fold(x.value.replace(/^#/, ''))));
      const fits = known.filter(({ tag }) => fold(tag).includes(words) && !has.has(fold(tag)) && fold(tag) !== words);
      const first = (k) => +!fold(k.tag).startsWith(words);
      options = fits.sort((a, b) => first(a) - first(b)).slice(0, OFFERED).map(({ tag, total }) => ({ label: `#${tag}`, detail: String(total), value: tag }));
    } else if (input.dataset.in === 'name') {
      const has = (name) => front().props.some((x) => fold(x.name) === fold(name));
      const first = (o) => +!fold(o.label).startsWith(words);
      options = [
        ...(front().props.some(isAliases) ? [] : [{ label: t('dp.aliases'), detail: t('dp.aliasesDesc'), value: 'aliases' }]),
        ...props.filter((x) => !/^(tags?|alias(es)?)$/i.test(x.name) && !has(x.name)).map((x) => ({ label: x.name, detail: String(x.count), value: x.name })),
      ].filter((o) => fold(o.label).includes(words) || o.value.startsWith(words)).sort((a, b) => first(a) - first(b)).slice(0, OFFERED);
    } else {
      // `[[` in a value: the notes.
      const before = input.value.slice(0, input.selectionStart);
      const m = /\[\[([^[\]|#]*)$/.exec(before);
      const said = fold(m?.[1].trim() || '');
      const rank = (n) => (fold(titleOf(n.path)).startsWith(said) ? 0 : fold(titleOf(n.path)).includes(said) ? 1 : (n.aliases || []).some((a) => fold(a).includes(said)) ? 2 : 3);
      if (m) options = notes().map((n) => ({ n, r: rank(n) })).filter((x) => x.r < 3).sort((a, b) => a.r - b.r).slice(0, OFFERED).map(({ n }) => ({ label: titleOf(n.path), detail: dirOf(n.path), link: linkTo(n.path), from: m.index }));
    }
    if (!options.length) return close();
    if (list?.input !== input) {
      close();
      list = { el: document.createElement('ul'), input };
      list.el.className = 'dp-list';
      list.el.id = 'dp-list';
      list.el.setAttribute('role', 'listbox');
      list.el.addEventListener('mousedown', (e) => e.preventDefault()); // the field keeps the focus
      list.el.addEventListener('click', (e) => {
        const o = e.target.closest('li');
        if (o) pick(+o.dataset.i);
      });
      layer().append(list.el);
      input.setAttribute('aria-controls', 'dp-list');
      input.setAttribute('aria-expanded', 'true');
    }
    Object.assign(list, { options, at: -1 });
    setHtml(list.el, html`${options.map((o, i) => html`<li role="option" id="dp-o${i}" data-i="${i}" aria-selected="false"><span>${o.label}</span><small>${o.detail}</small></li>`)}`);
    const r = input.getBoundingClientRect();
    const h = list.el.offsetHeight;
    list.el.style.left = `${Math.max(8, Math.min(r.left - 8, window.innerWidth - list.el.offsetWidth - 8))}px`;
    list.el.style.top = `${r.bottom + 4 + h > window.innerHeight ? r.top - h - 4 : r.bottom + 4}px`;
    return undefined;
  }
  function mark(at) {
    const n = list.options.length;
    list.at = at >= n ? -1 : at < -1 ? n - 1 : at;
    list.el.querySelectorAll('li').forEach((li, i) => li.setAttribute('aria-selected', String(i === list.at)));
    if (list.at < 0) list.input.removeAttribute('aria-activedescendant');
    else list.input.setAttribute('aria-activedescendant', `dp-o${list.at}`);
  }
  function pick(i) {
    const { input, options } = list;
    const { value, link, from } = options[i];
    close();
    if (link) {
      const after = input.value.slice(input.selectionStart).replace(/^\]\]/, '');
      input.value = input.value.slice(0, from) + link + after;
      input.setSelectionRange(from + link.length, from + link.length);
      return;
    }
    input.value = value;
    commit(input);
    if (document.activeElement === input) offer(input);
  }

  // ── Events ──

  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-dp]');
    if (!b) return;
    const i = +b.dataset.i;
    switch (b.dataset.dp) {
      case 'tag': return onTag(propOf(b).items[i].value.replace(/^#/, ''));
      case 'follow': {
        const { target, address } = b.dataset;
        const how = { newTab: e.metaKey || e.ctrlKey };
        return address ? onOpen(address, how) : onFollow(target, how);
      }
      case 'edit': return write(b);
      case 'day': return pickDay(b);
      case 'remove': return remove(propOf(b), i);
      case 'check': return change(setCheck(propOf(b), b.checked));
      case 'name': return nameMenu(b, e.detail === 0);
      case 'source': return editor().frontAsText(true);
      case 'done':
        editor().frontAsText(false);
        return editor().focus();
      case 'more':
        open = !open;
        lsSet('docsProps', open);
        draw();
        if (open && !others(front()).length) field('name')?.focus();
        return undefined;
      default: return undefined;
    }
  });
  el.addEventListener('input', (e) => {
    const f = e.target;
    if (e.isComposing || !f.dataset.in) return;
    if (f.dataset.in === 'tag' && /\S[\s,，、]$/.test(f.value)) commit(f);
    offer(f);
  });
  el.addEventListener('compositionend', (e) => setTimeout(() => e.target.dataset.in && document.activeElement === e.target && offer(e.target)));
  el.addEventListener('focusin', async (e) => {
    const f = e.target;
    if (!/^(tag|name)$/.test(f.dataset.in || '')) return;
    if (f.dataset.in === 'tag') known = await tags().catch(() => known);
    else props = await inUse().catch(() => props);
    if (document.activeElement === f) offer(f);
  });
  el.addEventListener('focusout', (e) => {
    const f = e.target;
    if (!f.dataset.in) return;
    if (list?.input === f) close();
    if (!editor() || !f.isConnected) return;
    if (f.dataset.in === 'name') f.value = '';
    else commit(f);
    if (f.dataset.in === 'text' && editing) {
      editing = '';
      setTimeout(draw);
    }
  });
  el.addEventListener('keydown', (e) => {
    const f = e.target;
    if (composes(e)) return;
    const mod = e.metaKey || e.ctrlKey;
    const typed = f.dataset.in && f.value !== f.defaultValue;
    if (mod && e.key.toLowerCase() === 'z') {
      if (typed) return; // what is being typed is the field's own
      e.preventDefault();
      if (e.shiftKey) editor().redo();
      else editor().undo();
      return;
    }
    if (mod || e.altKey) return;
    if (e.key === 'Enter' && f.matches('.dp-read')) {
      e.preventDefault();
      write(f);
      return;
    }
    const chips = f.closest('.dp-chips');
    const words = chips ? [...chips.querySelectorAll('.dp-chip')].map((c) => $('.dp-word', c)) : [];
    const at = words.indexOf(f);
    if (at >= 0) {
      if (/^(Backspace|Delete)$/.test(e.key) && !readOnly()) {
        const p = propOf(f);
        const { p: place } = f.closest('[data-p]').dataset;
        remove(p, at);
        (isTags(p) ? field('tag') : field('item', place))?.focus();
      } else if (e.key === 'ArrowLeft') words[at - 1]?.focus();
      else if (e.key === 'ArrowRight') (words[at + 1] || $('input', chips))?.focus();
      else return;
      e.preventDefault();
      return;
    }
    if (!f.dataset.in) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (list?.input === f && list.at >= 0) pick(list.at);
      else {
        close();
        commit(f);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (list) return close();
      f.value = f.defaultValue;
      editor().focus();
    } else if (list?.input === f && /^Arrow(Up|Down)$/.test(e.key)) {
      e.preventDefault();
      mark(list.at + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (/^(Backspace|ArrowLeft)$/.test(e.key) && !f.value && words.length) {
      e.preventDefault();
      words[words.length - 1].focus(); // a second Backspace takes it away
    }
    return undefined;
  });
  document.addEventListener('scroll', () => list && close(), true);
  el.addEventListener('mouseover', (e) => {
    const b = e.target.closest('.lv-link');
    if (b) onHover(b.dataset.address ? { address: b.dataset.address } : { target: b.dataset.target }, e);
  });

  return {
    /** Puts it into `slot`, for the note that was just opened. */
    mount(slot) {
      close();
      closeCalendar();
      editing = '';
      el.replaceChildren();
      slot.append(el);
      draw();
      // Which ones are dates elsewhere: an empty one gets its calendar, too.
      inUse().then((l) => {
        props = l;
        draw();
      }, () => {});
    },
    draw,
    /** What stands in a field and is not written yet is written. */
    flush() {
      const f = document.activeElement;
      if (el.contains(f) && f.dataset.in && f.dataset.in !== 'name' && editor()) commit(f);
    },
  };
}
