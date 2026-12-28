// Structured questions (`ask` with `items`): several decisions show one at a
// time under a row of tabs (their header chips; picking a one-choice option
// moves on to the next), one decision shows on its own. Each shows its
// question and its options as rows to pick — radio buttons, or
// checkboxes when several may be picked. The asker's default starts picked
// and is marked 建議; "其他…" opens a field for the person's own words. One
// 回答 sends every choice (with the note field as a comment), 用預設 every
// default. Keyboard: arrows move within an item (and pick, for one-choice
// items), Space or Enter picks, Tab goes to the next item, ⌘/Ctrl+Enter
// sends. Used by the live question cards (group room, chat view) and Keep
// working's request cards; answered questions show as a short summary
// (`answeredHtml`).

import { html } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { hasPart, partSlot } from './parts.js';

/** The value of an item's "其他…" input. */
const OTHER = '…other';

/** Picks being made, by card key: they live outside the DOM so a repaint (or
 *  leaving and coming back) keeps them. */
const drafts = new Map();

const sig = (items) => items.map((it) => `${it.header}:${it.options.length}`).join('|');

function draftOf(key, items) {
  let d = drafts.get(key);
  if (!d || d.sig !== sig(items)) {
    d = { sig: sig(items), items: items.map((it) => ({ on: new Set(it.default || []), other: false, text: '', seen: false })), note: '', tab: 0 };
    d.items[0].seen = true;
    drafts.set(key, d);
  }
  return d;
}

export const isStructured = (q) => Array.isArray(q?.items) && q.items.length > 0;

/** A structured question in one line: its lead-in, else its headers. */
export function askSummary(q) {
  const lead = String(q?.question || q?.summary || '').replace(/\s+/g, ' ').trim();
  if (lead || !isStructured(q)) return lead;
  return q.items.map((it) => it.header).join(' · ');
}

const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

function itemHtml(key, scope, it, i, st, shown = true) {
  const multi = !!it.multi;
  const type = multi ? 'checkbox' : 'radio';
  // One radio group per item and per place it shows (the room and the chat view may both have the card).
  const name = `ask-${scope}-${key}-${i}`;
  const rows = it.options.map((o) => ({ ...o, rec: (it.default || []).includes(o.label), on: multi ? st.on.has(o.label) : !st.other && st.on.has(o.label) }));
  // Checkboxes take one Tab stop per item (arrows move between them); radio groups have it already.
  const stop = multi ? Math.max(0, rows.findIndex((r) => r.on)) : -1;
  const tab = (j) => (multi ? html` tabindex="${j === stop ? 0 : -1}"` : '');
  const qid = `${name}-q`;
  return html`<div class="pr-ask-item" role="${multi ? 'group' : 'radiogroup'}" aria-labelledby="${qid}" data-ask-item="${i}" data-multi="${multi}" data-key="i${i}"${shown ? '' : html` hidden`}>
    <div class="pr-ask-iq" id="${qid}"><span class="pr-ask-chip">${it.header}</span><span class="pr-ask-iqt">${it.question}</span>${multi ? html`<span class="pr-ask-many">${t('ask.many')}</span>` : ''}</div>
    <div class="pr-ask-opts">
      ${rows.map(
        (o, j) => html`<label class="pr-ask-opt" data-key="o${j}" data-testid="ask-opt">
          <input type="${type}" name="${name}" value="${o.label}" data-ask-opt="${j}"${o.on ? html` checked` : ''}${tab(j)} />
          <span class="pr-ask-tick" aria-hidden="true"></span>
          <span class="pr-ask-ol"><span class="pr-ask-lb"><span class="pr-ask-lbt">${o.label}</span>${o.rec ? html`<em class="pr-ask-rec">${t('ask.rec')}</em>` : ''}</span>${o.description ? html`<span class="pr-ask-od">${o.description}</span>` : ''}</span>
        </label>`,
      )}
      <label class="pr-ask-opt is-other" data-key="other" data-testid="ask-other">
        <input type="${type}" name="${name}" value="${OTHER}" data-ask-opt="other"${st.other ? html` checked` : ''}${tab(-2)} />
        <span class="pr-ask-tick" aria-hidden="true"></span>
        <span class="pr-ask-ol"><span class="pr-ask-lb"><span class="pr-ask-lbt">${t('ask.other')}</span></span></span>
      </label>
      <input class="pr-ask-otext" type="text" data-ask-otext="${i}" data-key="otext" value="${st.text}" placeholder="${t(st.missing ? 'ask.needOther' : 'ask.otherPh')}" aria-label="${it.header} · ${t('ask.other')}" autocomplete="off" spellcheck="false"${st.missing ? html` data-invalid=""` : ''}${st.other ? '' : html` hidden`} />
    </div>
  </div>`;
}

/** The tabs of a card with several decisions: number, header, and a check
 *  once the person has looked at it. Arrow keys move between them. */
function tabsHtml(key, scope, items, d, tab) {
  return html`<div class="pr-ask-tabs" role="tablist" aria-label="${t('ask.tabs')}" data-key="tabs">
    ${items.map((it, i) => {
      const on = i === tab;
      const st = d.items[i];
      const done = st.seen && (st.on.size > 0 || (st.other && st.text.trim()));
      return html`<button type="button" class="pr-ask-tab" role="tab" id="ask-${scope}-${key}-t${i}" aria-selected="${on}" tabindex="${on ? 0 : -1}" data-ask-tab="${i}" data-done="${!!done}" data-key="t${i}" data-testid="ask-tab"><span class="pr-ask-tn">${CIRCLED[i] || i + 1}</span><span class="pr-ask-th">${it.header}</span>${done && !on ? html`<span class="pr-ask-tdone" aria-hidden="true">${icon('check', 11)}</span>` : ''}</button>`;
    })}
  </div>`;
}

const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];

/**
 * The picking part of a card and its buttons. `key`: where the picks are
 * kept; `kind` (live|kw), `request` and `thread`: for the sender; `scope`:
 * where it shows (room|chat); `foot`: extra markup by the buttons (Keep
 * working's "queued" line).
 */
export function askCardBody(key, q, { kind, request, thread = '', scope = 'room', foot = '' }) {
  if (hasPart('askCard')) return partCard({ key, q, kind, request, thread, scope, foot });
  const d = draftOf(key, q.items);
  const mod = isMac() ? '⌘' : 'Ctrl';
  const tabbed = q.items.length > 1;
  const tab = tabbed ? Math.min(d.tab, q.items.length - 1) : 0;
  const last = tab >= q.items.length - 1;
  return html`<div class="pr-ask-card" data-ask-card="${key}" data-kind="${kind}" data-request="${request}" data-thread="${thread}" data-tabbed="${tabbed}" data-testid="ask-card">
    ${tabbed ? tabsHtml(key, scope, q.items, d, tab) : ''}
    <div class="pr-ask-items${tabbed ? ' is-tabs' : ''}">${q.items.map((it, i) => itemHtml(key, scope, it, i, d.items[i], !tabbed || i === tab))}</div>
    <div class="pr-ask-foot">
      <input class="pr-ask-input pr-ask-note" type="text" data-ask-note="" data-key="note" value="${d.note}" autocomplete="off" spellcheck="false" placeholder="${t('ask.notePh')}" aria-label="${t('ask.notePh')}" />
      ${foot}
      <div class="pr-ask-actions">
        <button type="button" class="pp-ghost is-sm" data-ask-defaults="" title="${q.default || ''}" data-testid="ask-defaults">${t('ask.useDefaults')}</button>
        ${tabbed ? html`<button type="button" class="pp-ghost is-sm pr-ask-next" data-ask-next="" data-testid="ask-next"${last ? html` hidden` : ''}>${t('ask.next')}${icon('chevron-right', 12)}</button>` : ''}
        <button type="button" class="pp-ink is-sm pr-ask-send" data-ask-send="" title="${t('ask.sendTip', { k: `${mod}↩` })}" data-testid="ask-send">${t('grp.answer')}</button>
      </div>
    </div>
  </div>`;
}

// ── A theme's card (parts.js) ────────────────────────────────────────────────
// The same card as data and actions, on the same drafts. `bound` is the send of
// bindAskCards, for a card's kind.

const places = new Map(); // `scope:key` -> what draws it
let bound = null;

function partProps({ key, q, foot }) {
  const d = draftOf(key, q.items);
  const tabbed = q.items.length > 1;
  const mod = isMac() ? '⌘' : 'Ctrl';
  return {
    sent: !!d.sent,
    tab: tabbed ? Math.min(d.tab, q.items.length - 1) : 0,
    items: q.items.map((it, i) => {
      const st = d.items[i];
      return {
        i,
        header: it.header,
        question: it.question,
        multi: !!it.multi,
        options: it.options.map((o) => ({ value: o.label, label: o.label, description: o.description || '', rec: (it.default || []).includes(o.label) })),
        on: [...st.on],
        otherValue: OTHER,
        other: st.other,
        otherOn: st.other,
        text: st.text,
        missing: !!st.missing,
        done: !!(st.seen && (st.on.size > 0 || (st.other && st.text.trim()))),
      };
    }),
    note: d.note,
    defaultTip: q.default || '',
    extra: String(foot?.s ?? foot),
    labels: {
      tabs: t('ask.tabs'), many: t('ask.many'), rec: t('ask.rec'), other: t('ask.other'), otherPh: t('ask.otherPh'), needOther: t('ask.needOther'),
      note: t('ask.notePh'), noteLabel: t('ask.note'), back: t('ask.back'), defaults: t('ask.useDefaults'), next: t('ask.next'), send: t('grp.answer'), sendTip: t('ask.sendTip', { k: `${mod}↩` }),
    },
  };
}

function partCard(card) {
  const id = `${card.scope}:${card.key}`;
  places.set(id, card);
  return slotOf(id);
}

function slotOf(id) {
  const card = places.get(id);
  const { key, q } = card;
  const draft = () => draftOf(key, q.items);
  // Every place that shows this question, drawn again from its draft.
  const again = () => {
    rev++;
    for (const [other, c] of places) if (c.key === key) slotOf(other);
  };
  const show = (i) => {
    const d = draft();
    d.tab = Math.max(0, Math.min(q.items.length - 1, i));
    d.items[d.tab].seen = true;
    again();
  };
  const advance = (i) => {
    if (i >= q.items.length - 1) return;
    setTimeout(() => draft().tab === i && !draft().sent && show(i + 1), 180);
  };
  const set = (i, fn) => {
    const st = draft().items[i];
    fn(st);
    if (!st.other) st.missing = false;
    again();
  };
  const fire = (answer) => {
    draft().sent = true;
    again();
    drafts.delete(key);
    places.delete(id);
    bound?.({ dataset: { askCard: key, kind: card.kind, request: card.request, thread: card.thread } }, answer);
  };
  return partSlot('askCard', `${id}:${getLang()}`, partProps(card), {
    tab: show,
    next: () => show(draft().tab + 1),
    pick: (i, value, arrowed) => {
      set(i, (st) => {
        st.other = value === OTHER;
        st.on = new Set(st.other ? [] : [value]);
      });
      if (!arrowed && value !== OTHER) advance(i);
    },
    confirm: (i, value) => value !== OTHER && advance(i),
    check: (i, value, on) => set(i, (st) => {
      if (value === OTHER) st.other = on;
      else if (on) st.on.add(value);
      else st.on.delete(value);
    }),
    text: (i, value) => set(i, (st) => {
      st.text = value;
      st.missing = false;
    }),
    note: (value) => {
      draft().note = value;
      again();
    },
    defaults: () => fire(null),
    send: () => {
      const d = draft();
      const missing = d.items.findIndex((st) => st.other && !st.text.trim());
      if (missing >= 0) {
        d.items[missing].missing = true;
        return show(missing);
      }
      fire(collect({ dataset: { askCard: key } }, q.items));
    },
  });
}

// ── Interaction ──────────────────────────────────────────────────────────────

const itemsOfCard = (card) => [...card.querySelectorAll('[data-ask-item]')];
const optsOf = (item) => [...item.querySelectorAll('[data-ask-opt]')];
const composing = (e) => e.isComposing || e.keyCode === 229;

/** Read an item's inputs into its draft; show its "其他" field when picked. */
function syncItem(card, item, { focusOther = false } = {}) {
  const d = drafts.get(card.dataset.askCard);
  const st = d?.items[+item.dataset.askItem];
  if (!st) return;
  const opts = optsOf(item);
  st.on = new Set(opts.filter((o) => o.checked && o.value !== OTHER).map((o) => o.value));
  st.other = opts.some((o) => o.checked && o.value === OTHER);
  const field = item.querySelector('[data-ask-otext]');
  if (field) {
    field.hidden = !st.other;
    if (!st.other) {
      st.missing = false;
      field.removeAttribute('data-invalid');
    }
    if (st.other && focusOther) field.focus();
  }
  // The checkbox Tab stop follows the first picked row.
  if (item.dataset.multi === 'true') {
    const first = opts.find((o) => o.checked) || opts[0];
    for (const o of opts) o.tabIndex = o === first ? 0 : -1;
  }
}

/** Show a card's draft in its inputs (another place's card with the same question). */
function applyDraft(card) {
  const d = drafts.get(card.dataset.askCard);
  if (!d) return;
  for (const item of itemsOfCard(card)) {
    const st = d.items[+item.dataset.askItem];
    if (!st) continue;
    const opts = optsOf(item);
    for (const o of opts) o.checked = o.value === OTHER ? st.other : (item.dataset.multi === 'true' || !st.other) && st.on.has(o.value);
    const field = item.querySelector('[data-ask-otext]');
    if (field) {
      field.hidden = !st.other;
      if (field.value !== st.text) field.value = st.text;
    }
    if (item.dataset.multi === 'true') {
      const first = opts.find((o) => o.checked) || opts[0];
      for (const o of opts) o.tabIndex = o === first ? 0 : -1;
    }
  }
  const note = card.querySelector('[data-ask-note]');
  if (note && note.value !== d.note) note.value = d.note;
  showTab(card, d.tab, { focus: false, quiet: true });
}

/** Show decision `i` of a tabbed card (and remember it): its tab selected,
 *  the others' panels hidden, the main button "下一題" until the last one. */
function showTab(card, i, { focus = true, quiet = false } = {}) {
  if (card.dataset.tabbed !== 'true') return;
  const d = drafts.get(card.dataset.askCard);
  const items = itemsOfCard(card);
  if (!d || !items.length) return;
  i = Math.max(0, Math.min(items.length - 1, i));
  const was = d.tab;
  d.tab = i;
  d.items[i].seen = true;
  for (const item of items) {
    const on = +item.dataset.askItem === i;
    item.hidden = !on;
    if (on && was !== i && !quiet) {
      item.classList.remove('is-entering');
      void item.offsetWidth;
      item.classList.add('is-entering');
    }
  }
  for (const tab of card.querySelectorAll('[data-ask-tab]')) {
    const n = +tab.dataset.askTab;
    const st = d.items[n];
    const done = st.seen && (st.on.size > 0 || (st.other && st.text.trim()));
    tab.setAttribute('aria-selected', String(n === i));
    tab.tabIndex = n === i ? 0 : -1;
    tab.dataset.done = String(!!done);
    let mark = tab.querySelector('.pr-ask-tdone');
    if (done && n !== i && !mark) {
      mark = document.createElement('span');
      mark.className = 'pr-ask-tdone';
      mark.setAttribute('aria-hidden', 'true');
      mark.innerHTML = icon('check', 11).s;
      tab.appendChild(mark);
    } else if ((!done || n === i) && mark) mark.remove();
  }
  const next = card.querySelector('[data-ask-next]');
  if (next) next.hidden = i >= items.length - 1;
  if (focus) stopOf(items[i])?.focus();
}

/** Keep the other places' cards of the same question in step with `card`. */
function mirror(card) {
  const key = card.dataset.askCard;
  for (const c of document.querySelectorAll('[data-ask-card]')) if (c !== card && c.dataset.askCard === key) applyDraft(c);
  rev++;
}

/** Bumped on every pick: a card that repaints only when its key changes (the chat view) includes it. */
let rev = 0;
export const askRevision = () => rev;

/** The picks to send, or null (with the empty "其他" field focused) when one is missing. */
function collect(card, items) {
  const d = drafts.get(card.dataset.askCard);
  if (!d) return null;
  const picks = [];
  for (const [i, it] of items.entries()) {
    const st = d.items[i];
    const other = st.other ? st.text.trim() : '';
    if (st.other && !other) {
      st.missing = true; // in the draft, so that a repaint keeps the mark
      showTab(card, i, { focus: false });
      const el = card.querySelector(`[data-ask-otext="${i}"]`);
      if (el) {
        el.setAttribute('data-invalid', '');
        el.placeholder = t('ask.needOther');
        el.focus();
      }
      return null;
    }
    const labels = it.options.map((o) => o.label).filter((l) => st.on.has(l));
    picks.push({ labels: it.multi ? labels : other ? [] : labels.slice(0, 1), ...(other ? { other } : {}) });
  }
  return { picks, note: d.note.trim() || null };
}

/** After a one-choice pick in a tabbed card: show the next decision (unless
 *  it was the last, or the person moved elsewhere meanwhile). */
function advanceFrom(card, item) {
  if (card.dataset.tabbed !== 'true' || !item) return;
  const at = +item.dataset.askItem;
  if (at >= itemsOfCard(card).length - 1) return;
  setTimeout(() => {
    if (!card.isConnected || drafts.get(card.dataset.askCard)?.tab !== at) return;
    showTab(card, at + 1);
    mirror(card);
  }, 180);
}

/** The tab stop of an item (its picked row, else its first). */
function stopOf(item) {
  const opts = optsOf(item);
  return opts.find((o) => o.checked) || opts[0];
}

/**
 * Wire the cards under `root` once. `itemsOf(card)` gives a card's items;
 * `send(card, answer)` sends `{ picks, note }`, or null for the defaults.
 */
export function bindAskCards(root, itemsOf, send) {
  bound = send;
  const fire = (card, answer) => {
    drafts.delete(card.dataset.askCard);
    card.setAttribute('data-sent', '');
    send(card, answer);
  };
  const submit = (card) => {
    const items = itemsOf(card);
    if (!items) return;
    const a = collect(card, items);
    if (a) fire(card, a);
  };
  root.addEventListener('change', (e) => {
    const opt = e.target.closest('[data-ask-opt]');
    const card = opt?.closest('[data-ask-card]');
    if (!card) return;
    const item = opt.closest('[data-ask-item]');
    syncItem(card, item, { focusOther: opt.value === OTHER && opt.checked && !opt._arrowed });
    // A one-choice pick (a click or Enter, not the arrows) moves on to the next decision.
    const advance = card.dataset.tabbed === 'true' && opt.type === 'radio' && opt.checked && opt.value !== OTHER && !opt._arrowed;
    opt._arrowed = false;
    mirror(card);
    if (advance) advanceFrom(card, item);
  });
  // Clicking the option that is already picked confirms it: on to the next decision too.
  root.addEventListener('pointerdown', (e) => {
    const row = e.target.closest('.pr-ask-opt:not(.is-other)');
    const input = row?.querySelector('input[type="radio"]');
    if (input) input._wasOn = input.checked;
  });
  root.addEventListener('input', (e) => {
    const card = e.target.closest('[data-ask-card]');
    if (!card) return;
    const d = drafts.get(card.dataset.askCard);
    if (!d) return;
    if (e.target.matches('[data-ask-note]')) d.note = e.target.value;
    else if (e.target.matches('[data-ask-otext]')) {
      d.items[+e.target.dataset.askOtext].text = e.target.value;
      d.items[+e.target.dataset.askOtext].missing = false;
      e.target.removeAttribute('data-invalid');
    } else return;
    mirror(card);
  });
  root.addEventListener('click', (e) => {
    const card = e.target.closest('[data-ask-card]');
    if (!card) return;
    const tabBtn = e.target.closest('[data-ask-tab]');
    if (tabBtn) {
      showTab(card, +tabBtn.dataset.askTab, { focus: false });
      mirror(card);
      return;
    }
    const picked = e.target.closest('.pr-ask-opt:not(.is-other)')?.querySelector('input[type="radio"]');
    if (picked && picked._wasOn && picked.checked && e.target === picked) {
      picked._wasOn = false;
      advanceFrom(card, picked.closest('[data-ask-item]'));
    }
    if (e.target.closest('[data-ask-next]')) {
      showTab(card, (drafts.get(card.dataset.askCard)?.tab ?? 0) + 1);
      mirror(card);
      return;
    }
    if (e.target.closest('[data-ask-send]')) submit(card);
    else if (e.target.closest('[data-ask-defaults]')) fire(card, null);
    else if (e.detail > 0 && e.target.closest('.is-other')?.querySelector('input:checked')) {
      // "其他…" picked already: a click goes to its field (not the click a radio gets from the arrows).
      setTimeout(() => e.target.closest('[data-ask-item]')?.querySelector('[data-ask-otext]:not([hidden])')?.focus());
    }
  });
  root.addEventListener('keydown', (e) => {
    const card = e.target.closest('[data-ask-card]');
    if (!card || composing(e)) return;
    // The number beside an option picks it, as in the approval box.
    if (/^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey && e.target.matches('[data-ask-opt]')) {
      const opt = optsOf(e.target.closest('[data-ask-item]'))[+e.key - 1];
      if (opt) {
        e.preventDefault();
        opt.focus({ preventScroll: true });
        opt.click();
      }
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit(card);
      return;
    }
    const tabBtn = e.target.closest('[data-ask-tab]');
    if (tabBtn) {
      const n = itemsOfCard(card).length;
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      const to = step ? (+tabBtn.dataset.askTab + step + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null;
      if (to != null) {
        e.preventDefault();
        showTab(card, to, { focus: false });
        card.querySelector(`[data-ask-tab="${to}"]`)?.focus();
        mirror(card);
      }
      return;
    }
    const opt = e.target.closest('[data-ask-opt]');
    const item = e.target.closest('[data-ask-item]');
    if (opt && item) {
      const opts = optsOf(item);
      const i = opts.indexOf(opt);
      if (e.key === 'Enter') {
        // Enter picks (it never sends from a row).
        e.preventDefault();
        if (opt.type === 'checkbox' || !opt.checked) opt.click();
        else if (opt.value !== OTHER) advanceFrom(card, item);
        if (opt.value === OTHER && opt.checked) item.querySelector('[data-ask-otext]')?.focus();
        return;
      }
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      if (step && opt.type === 'checkbox') {
        e.preventDefault();
        const next = opts[(i + step + opts.length) % opts.length];
        for (const o of opts) o.tabIndex = o === next ? 0 : -1;
        next.focus();
      } else if (step) {
        // Radios move and pick natively; an arrow pick neither moves on to the
        // next decision nor, on "其他…", pulls the focus into its field.
        const next = opts[(i + step + opts.length) % opts.length];
        next._arrowed = true;
      }
      return;
    }
    if (e.key !== 'Enter' || e.shiftKey) return;
    if (e.target.matches('[data-ask-otext]')) {
      // Enter after your own words: on to the next item (the note after the last).
      e.preventDefault();
      const items = itemsOfCard(card);
      const at = items.indexOf(e.target.closest('[data-ask-item]'));
      const next = items[at + 1];
      if (next && card.dataset.tabbed === 'true') {
        showTab(card, at + 1);
        mirror(card);
      } else (next ? stopOf(next) : card.querySelector('[data-ask-note]'))?.focus();
    } else if (e.target.matches('[data-ask-note]')) {
      e.preventDefault();
      submit(card);
    }
  });
}

// ── Answered ────────────────────────────────────────────────────────────────

const ITEM_LINE = /^([①-⑩•])\s*(.+?)(：|: )(.*)$/;

/**
 * The person's answer as the asker read it ("The user answered:\n① 技術棧：
 * Astro 5（預設）…"): one row per item and the note, or null when `text` is
 * not an answer to a structured question.
 */
export function parseAnswer(text) {
  const m = /^The user (?:answered|took your defaults):\n([\s\S]+)$/.exec(String(text || '').trim());
  return m ? answerRows(m[1]) : null;
}

/** The answer lines ("① 技術棧：Astro 5（預設）", "備註：…") as rows. */
export function answerRows(body) {
  const rows = [];
  let note = '';
  for (const line of String(body || '').split('\n')) {
    const l = line.trim();
    if (!l) continue;
    const n = /^(?:備註：|Note: )(.*)$/.exec(l);
    if (n) {
      note = n[1];
      continue;
    }
    const m = ITEM_LINE.exec(l);
    if (!m) continue;
    let val = m[4];
    let def = false;
    let own = false;
    if (/(（預設）| \(default\))$/.test(val)) {
      def = true;
      val = val.replace(/(（預設）| \(default\))$/, '');
    }
    val = val.replace(/(（自填）| \(own words\))/g, () => {
      own = true;
      return '';
    });
    if (/^(（都不選）|\(none\))$/.test(val)) val = t('ask.none');
    rows.push({ head: m[2], val, def, own });
  }
  return rows.length ? { rows, note } : null;
}

/** A short summary of an answered structured question. */
export function answeredHtml({ key, who, rows, note, when = '' }) {
  if (hasPart('askAnswered')) {
    const list = rows.map((r) => ({ head: r.head, val: r.val, marks: [r.def ? t('ask.def') : '', r.own ? t('ask.own') : ''].filter(Boolean) }));
    if (note) list.push({ head: t('ask.note'), val: note, marks: [] });
    return partSlot('askAnswered', `${key}:${getLang()}`, { title: t('ask.answered', { who }), when, rows: list });
  }
  return html`<section class="gp-answered" data-key="${key}" data-testid="group-answered">
    <div class="gp-answered-head">${icon('check', 12)}<span>${t('ask.answered', { who })}</span>${when ? html`<time>${when}</time>` : ''}</div>
    <div class="gp-answered-rows">${rows.map(
      (r) => html`<div class="gp-answered-row"><span class="pr-ask-chip">${r.head}</span><span class="gp-answered-val">${r.val}${r.def ? html`<em>${t('ask.def')}</em>` : ''}${r.own ? html`<em>${t('ask.own')}</em>` : ''}</span></div>`,
    )}${note ? html`<div class="gp-answered-row is-note"><span class="pr-ask-chip">${t('ask.note')}</span><span class="gp-answered-val gp-answered-note">${note}</span></div>` : ''}</div>
  </section>`;
}
