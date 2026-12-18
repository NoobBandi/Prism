// Structured questions (`ask` with `items`): each decision shows its header
// chip, its question and its options as rows to pick — radio buttons, or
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
import { t } from './i18n.js';

/** The value of an item's "其他…" input. */
const OTHER = '…other';

/** Picks being made, by card key: they live outside the DOM so a repaint (or
 *  leaving and coming back) keeps them. */
const drafts = new Map();

const sig = (items) => items.map((it) => `${it.header}:${it.options.length}`).join('|');

function draftOf(key, items) {
  let d = drafts.get(key);
  if (!d || d.sig !== sig(items)) {
    d = { sig: sig(items), items: items.map((it) => ({ on: new Set(it.default || []), other: false, text: '' })), note: '' };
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

function itemHtml(key, scope, it, i, st) {
  const multi = !!it.multi;
  const type = multi ? 'checkbox' : 'radio';
  // One radio group per item and per place it shows (the room and the chat view may both have the card).
  const name = `ask-${scope}-${key}-${i}`;
  const rows = it.options.map((o) => ({ ...o, rec: (it.default || []).includes(o.label), on: multi ? st.on.has(o.label) : !st.other && st.on.has(o.label) }));
  // Checkboxes take one Tab stop per item (arrows move between them); radio groups have it already.
  const stop = multi ? Math.max(0, rows.findIndex((r) => r.on)) : -1;
  const tab = (j) => (multi ? html` tabindex="${j === stop ? 0 : -1}"` : '');
  const qid = `${name}-q`;
  // Short options without descriptions sit side by side as chips; the rest are rows.
  const chips = rows.every((o) => !o.description && [...o.label].length <= 18);
  return html`<div class="pr-ask-item" role="${multi ? 'group' : 'radiogroup'}" aria-labelledby="${qid}" data-ask-item="${i}" data-multi="${multi}" data-key="i${i}">
    <div class="pr-ask-iq" id="${qid}"><span class="pr-ask-chip">${it.header}</span><span class="pr-ask-iqt">${it.question}</span>${multi ? html`<span class="pr-ask-many">${t('ask.many')}</span>` : ''}</div>
    <div class="pr-ask-opts${chips ? ' is-chips' : ''}">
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
      <input class="pr-ask-otext" type="text" data-ask-otext="${i}" data-key="otext" value="${st.text}" placeholder="${t('ask.otherPh')}" aria-label="${it.header} · ${t('ask.other')}" autocomplete="off" spellcheck="false"${st.other ? '' : html` hidden`} />
    </div>
  </div>`;
}

/**
 * The picking part of a card and its buttons. `key`: where the picks are
 * kept; `kind` (live|kw), `request` and `thread`: for the sender; `scope`:
 * where it shows (room|chat); `foot`: extra markup by the buttons (Keep
 * working's "queued" line).
 */
export function askCardBody(key, q, { kind, request, thread = '', scope = 'room', foot = '' }) {
  const d = draftOf(key, q.items);
  const mod = isMac() ? '⌘' : 'Ctrl';
  return html`<div class="pr-ask-card" data-ask-card="${key}" data-kind="${kind}" data-request="${request}" data-thread="${thread}" data-testid="ask-card">
    <div class="pr-ask-items">${q.items.map((it, i) => itemHtml(key, scope, it, i, d.items[i]))}</div>
    <div class="pr-ask-foot">
      <input class="pr-ask-input pr-ask-note" type="text" data-ask-note="" data-key="note" value="${d.note}" autocomplete="off" spellcheck="false" placeholder="${t('ask.notePh')}" aria-label="${t('ask.notePh')}" />
      ${foot}
      <div class="pr-ask-actions">
        <button type="button" class="pp-ghost is-sm" data-ask-defaults="" title="${q.default || ''}" data-testid="ask-defaults">${t('ask.useDefaults')}</button>
        <button type="button" class="pp-ink is-sm pr-ask-send" data-ask-send="" title="${t('ask.sendTip', { k: `${mod}↩` })}" data-testid="ask-send">${t('grp.answer')}</button>
      </div>
    </div>
  </div>`;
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
    if (!st.other) field.removeAttribute('data-invalid');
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
    syncItem(card, opt.closest('[data-ask-item]'), { focusOther: opt.value === OTHER && opt.checked && !opt._arrowed });
    opt._arrowed = false;
    mirror(card);
  });
  root.addEventListener('input', (e) => {
    const card = e.target.closest('[data-ask-card]');
    if (!card) return;
    const d = drafts.get(card.dataset.askCard);
    if (!d) return;
    if (e.target.matches('[data-ask-note]')) d.note = e.target.value;
    else if (e.target.matches('[data-ask-otext]')) {
      d.items[+e.target.dataset.askOtext].text = e.target.value;
      e.target.removeAttribute('data-invalid');
    } else return;
    mirror(card);
  });
  root.addEventListener('click', (e) => {
    const card = e.target.closest('[data-ask-card]');
    if (!card) return;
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
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit(card);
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
        // Radios move and pick natively; landing on "其他…" must not pull the focus away.
        const next = opts[(i + step + opts.length) % opts.length];
        if (next.value === OTHER) next._arrowed = true;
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
      (next ? stopOf(next) : card.querySelector('[data-ask-note]'))?.focus();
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
  return html`<section class="gp-answered" data-key="${key}" data-testid="group-answered">
    <div class="gp-answered-head">${icon('check', 12)}<span>${t('ask.answered', { who })}</span>${when ? html`<time>${when}</time>` : ''}</div>
    <div class="gp-answered-rows">${rows.map(
      (r) => html`<div class="gp-answered-row"><span class="pr-ask-chip">${r.head}</span><span class="gp-answered-val">${r.val}${r.def ? html`<em>${t('ask.def')}</em>` : ''}${r.own ? html`<em>${t('ask.own')}</em>` : ''}</span></div>`,
    )}${note ? html`<div class="gp-answered-row is-note"><span class="pr-ask-chip">${t('ask.note')}</span><span class="gp-answered-val gp-answered-note">${note}</span></div>` : ''}</div>
  </section>`;
}
