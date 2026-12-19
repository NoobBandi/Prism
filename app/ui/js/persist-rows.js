// Keep working (持續工作) rows and controls (GPL-3.0-only), shared by a
// group's room (group-room.js, groups-view.js) and a chat (chat.js,
// composer.js): a wake that folds away, a rest, quiet checks folded into
// one row, the marks where a run started, paused or ended, the requests
// that wait for the person, "while you were away", and the row above the
// box with its menu. Clicks are `data-gp="kw-…"`: each view handles them.

import { html, fmtTime } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { money, when, whyWord, openPending, statusOf, isActive, span } from './persist.js';
import { isStructured, askCardBody } from './ask-card.js';

const clip = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

const hhmm = (ms) => (ms ? fmtTime(ms, getLang()) : '');

// Keep working: which wake rows and quiet stretches are open (by row key).
export const openWakes = new Set();
export const openQuiet = new Set();
export function toggleOpen(kind, key) {
  const set = kind === 'quiet' ? openQuiet : openWakes;
  if (set.has(key)) set.delete(key);
  else set.add(key);
}
export const openSig = () => `${openWakes.size}:${openQuiet.size}:${[...openWakes, ...openQuiet].join(',').length}`;

/** The rest's end from its tool result ("Resting until 15:00 (2026-…Z)."). */
export function restUntil(b) {
  const m = /\((\d{4}-\d\d-\d\dT[^)]+)\)/.exec(b.output || '');
  return m ? Date.parse(m[1]) || 0 : 0;
}

/** A wake: "14:30 woke · rest ended · 6 steps · $0.04"; it opens to its work notes. */
export function wakeHtml(it, active, { notes = true } = {}) {
  const log = it.log;
  const live = !log && active?.persistent?.status === 'working';
  const kind = log?.why?.kind || (live ? active.persistent.waking?.kind : '') || 'timer';
  const why = t(`kw.wake.w.${kind}`) === `kw.wake.w.${kind}` ? t('kw.wake.w.timer') : t(`kw.wake.w.${kind}`);
  const open = openWakes.has(it.key);
  const meta = log ? [log.steps ? t('kw.wake.steps', { n: log.steps }) : '', log.cost_usd > 0.0005 ? money(log.cost_usd) : ''].filter(Boolean).join(' · ') : '';
  return html`<div class="gp-kw-wake" data-key="${it.key}" data-open="${open}" data-live="${live}" data-quiet="${it.quiet}" data-testid="kw-wake">
    <button type="button" class="gp-kw-wake-line" data-gp="kw-wake" data-k="${it.key}" aria-expanded="${open}">
      <span class="gp-kw-tick" aria-hidden="true"></span>
      <span class="gp-kw-wake-text">${t('kw.wake.row', { t: hhmm(it.t || Date.now()), why })}</span>
      ${meta ? html`<span class="gp-kw-wake-meta">${meta}</span>` : ''}
      ${icon('chevron-down', 11)}
    </button>
    ${open && notes
      ? html`<div class="gp-kw-notes" data-testid="kw-notes">${it.notes.length ? it.notes.map((n) => html`<p>${clip(n, 600)}</p>`) : html`<p class="is-empty">${t('kw.wake.noNotes')}</p>`}</div>`
      : ''}
  </div>`;
}

/** A rest: "Resting until 15:00 · waiting for CI". */
export function restHtml(it) {
  const why = clip(it.reason, 90);
  const text = it.until ? t('kw.rest.row', { t: when(it.until), why }) : t('kw.rest.rowOpen', { why });
  return html`<div class="gp-kw-rest" data-key="${it.key}" data-quiet="${it.quiet}" data-testid="kw-rest">${icon('moon', 11)}<span>${text}</span></div>`;
}

/** Quiet checks folded into one row ("9 checks, nothing new · 01:10–07:40"). */
export function quietHtml(it, active, opts = {}) {
  const range = it.until && hhmm(it.until) !== hhmm(it.t) ? `${hhmm(it.t)}–${hhmm(it.until)}` : hhmm(it.t);
  return html`<div class="gp-kw-quietwrap" data-key="${it.key}" data-quiet="${it.quiet}">
    <button type="button" class="gp-kw-quiet" data-gp="kw-quiet" data-k="${it.key}" aria-expanded="${it.open}" data-testid="kw-quiet">
      ${icon('moon', 11)}<span>${t('kw.quiet', { n: it.quietN })} · ${range}</span>${icon('chevron-down', 11)}
    </button>
    ${it.open ? html`<div class="gp-kw-quietrows">${it.items.map((x) => (x.wake ? wakeHtml(x, active, opts) : restHtml(x)))}</div>` : ''}
  </div>`;
}

/** Where the run started, paused, resumed, ended. */
export function persistMarkHtml(it) {
  const [code, why] = String(it.persist).split(':');
  const text = code === 'paused' ? t('kw.notice.paused', { why: whyWord(why) || t('kw.st.paused') }) : t(`kw.notice.${code}`);
  const ico = code === 'started' || code === 'resumed' ? 'infinity' : code === 'done' ? 'check' : code === 'paused' ? 'pause' : 'circle';
  return html`<div class="gp-kw-mark" data-key="${it.key}" data-code="${code}" data-quiet="${it.quiet}" data-testid="kw-mark">${icon(ico, 11)}<span>${text}</span></div>`;
}

/** Requests that wait for the person (approvals, questions), at the end of the
 *  room or the chat. `nameOf(id)`: who asked (a group's member, or the chat's agent). */
export function pendingHtml(view, nameOf) {
  const pend = openPending(view.persistent);
  if (!pend.length) return '';
  return html`${pend.map((p) => {
    const exp = Date.parse(p.expires_at || '') || 0;
    const foot = html`<span class="gp-kw-req-foot">${t('kw.req.queued')}${exp ? html` · ${t('kw.req.expires', { t: when(exp) })}` : ''}</span>`;
    if (p.kind === 'approval') {
      return html`<section class="pr-ask gp-kw-req" data-req="${p.id}" data-key="req-${p.id}" data-testid="kw-request">
        <div class="pr-ask-head">${icon('shield-alert', 13)}<span>${t('kw.req.approval', { name: nameOf(p.from) })}</span></div>
        <pre class="gp-kw-req-cmd pr-mono pr-selectable">${p.summary}</pre>
        <div class="gp-kw-req-row">${foot}
          <button type="button" class="pp-ghost is-sm" data-gp="kw-deny" data-req="${p.id}" data-thread="${view.id}" data-testid="kw-deny">${t('kw.req.deny')}</button>
          <button type="button" class="pp-ink is-sm" data-gp="kw-approve" data-req="${p.id}" data-thread="${view.id}" data-testid="kw-approve">${t('kw.req.approve')}</button>
        </div>
      </section>`;
    }
    const head = html`<div class="pr-ask-head">${icon('message', 13)}<span>${t('kw.req.question', { name: nameOf(p.from) })}</span>${isStructured(p) ? html`<span class="pr-ask-n">${t('ask.count', { n: p.items.length })}</span>` : ''}${p.category ? html`<span class="pr-ask-cat">${t(`grp.cat.${p.category}`)}</span>` : ''}</div>`;
    // Decisions to pick from, as in the live card; the queued line sits by the buttons.
    if (isStructured(p)) {
      const lead = p.items.map((it) => it.header).join(' · ') === p.summary ? '' : p.summary;
      return html`<section class="pr-ask gp-kw-req is-items" data-req="${p.id}" data-key="req-${p.id}" data-testid="kw-request">
        ${head}
        ${lead ? html`<p class="pr-ask-q">${lead}</p>` : ''}
        ${askCardBody(`kw:${view.id}:${p.id}`, p, { kind: 'kw', request: p.id, thread: view.id, scope: 'room', foot })}
      </section>`;
    }
    return html`<section class="pr-ask gp-kw-req" data-req="${p.id}" data-key="req-${p.id}" data-testid="kw-request">
      ${head}
      <p class="pr-ask-q">${p.summary}</p>
      <form class="pr-ask-form" data-kw-answer="${p.id}" data-thread="${view.id}">
        <input class="pr-ask-input" name="answer" type="text" autocomplete="off" spellcheck="false" placeholder="${t('kw.req.answerPh')}" />
        <div class="gp-kw-req-row">${foot}
          ${p.default ? html`<button type="button" class="pp-ghost is-sm" data-gp="kw-default" data-req="${p.id}" data-thread="${view.id}" data-default="${p.default}" title="${p.default}">${t('kw.req.useDefault', { d: clip(p.default, 28) })}</button>` : ''}
          <button type="submit" class="pp-ink is-sm">${t('kw.req.answer')}</button>
        </div>
      </form>
    </section>`;
  })}`;
}

/** "While you were away": what happened, and the way back. `key`: what a
 *  dismissal is kept under (the group's id, the chat's id). */
export function awayHtml(a, view, key) {
  const bits = [
    t('kw.away.wakes', { n: a.wakes }),
    a.posts ? t('kw.away.posts', { n: a.posts }) : '',
    a.files ? t('kw.away.files', { n: a.files }) : '',
    a.spent > 0.004 ? t('kw.away.spent', { n: money(a.spent) }) : '',
    a.pending ? t('kw.away.pending', { n: a.pending }) : '',
  ].filter(Boolean);
  return html`<section class="gp-kw-away" data-key="away" data-testid="kw-away">
    <div class="gp-kw-away-head"><b>${t('kw.away.title')}</b><span>${t('kw.away.since', { t: when(a.since) })}</span></div>
    <p class="gp-kw-away-sum">${bits.join(' · ')}</p>
    <div class="gp-kw-away-act">
      ${a.checkpoint ? html`<button type="button" class="pp-ghost is-sm" data-gp="kw-undo" data-cp="${a.checkpoint}" data-thread="${view.id}" data-testid="kw-away-undo">${icon('undo', 12)}<span>${t('kw.away.undo')}</span></button>` : ''}
      <span class="gp-grow"></span>
      <button type="button" class="pp-ink is-sm" data-gp="kw-away-ok" data-gid="${key}" data-testid="kw-away-ok">${t('kw.away.dismiss')}</button>
    </div>
  </section>`;
}


// ── The row above the box and its menu ─────────────────────────────────────
// Calm on purpose: one quiet row in the box, like Codex's Goal row and its
// "Resting" state; nothing animates while resting. The row opens its room at
// the top of the box as a run starts and folds it as the run ends
// (data-reveal); when the state changes, the new icon and word fade in.

export const KW_ICON = { working: 'infinity', resting: 'moon', needs_you: 'bell', paused: 'pause', done: 'check', stopped: 'circle', expired: 'circle' };

/** A run may go 7 days from its start at most (the engine's limit). */
const MAX_SPAN_MS = 7 * 24 * 3600 * 1000;
/** No more time to give: the deadline is at its 7 days (less an hour, the menu's step is 12). */
const timeMaxed = (run) => (Date.parse(run.deadline_at) || 0) >= (Date.parse(run.started_at) || 0) + MAX_SPAN_MS - 3600 * 1000;

/** Pause or resume, wake now, more money or time, end — what fits the state
 *  (a free run takes no money; time stops at 7 days).
 *  `pop`: which menu is open (`pill`, `row`). `all`: also Pause all / Resume all
 *  (a chat has no groups list to do it from). `free`: every model the run
 *  is on is self-hosted (the view decides, as the engine does: a chat's
 *  model, or every member of a group), so money doesn't bound it. */
export function kwMenuHtml(run, threadId, pop, { all = null, free = false } = {}) {
  // 無上限 (no spending limit chosen): no money to add either.
  const noMoney = free || !!run.budget?.no_spend_limit;
  const item = (act, ico, label) => html`<button type="button" class="pr-fm-item is-action" role="menuitem" data-gp="kw-act" data-act="${act}" data-thread="${threadId}" data-testid="kw-act-${act}">
      <span class="pr-fm-ico">${icon(ico, 14)}</span><span class="pr-fm-text"><span class="pr-fm-name">${label}</span></span></button>`;
  const allItem = all ? html`<div class="pr-fm-sep"></div>${item('all', all === 'resume' ? 'play' : 'pause', t(all === 'resume' ? 'kw.resumeAll' : 'kw.pauseAll'))}` : '';
  let items;
  if (run.status === 'paused') {
    const why = run.paused?.reason || '';
    items = html`${item('resume', 'play', t('kw.act.resume'))}
      ${!noMoney && /^(cost|cost_day|global_cap)$/.test(why) ? item('resume-cost', 'coins', t('kw.act.resumeCost')) : ''}
      ${why === 'deadline' && !timeMaxed(run) ? item('resume-time', 'history', t('kw.act.resumeTime')) : ''}
      <div class="pr-fm-sep"></div>${item('stop', 'x', t('kw.act.stop'))}${allItem}`;
  } else if (isActive(run)) {
    items = html`${item('pause', 'pause', t('kw.act.pause'))}
      ${run.status !== 'working' ? item('wake', 'bolt', t('kw.act.wake')) : ''}
      ${timeMaxed(run) ? '' : item('extend-time', 'history', t('kw.act.extendTime'))}
      ${noMoney ? '' : item('extend-cost', 'coins', t('kw.act.extendCost'))}
      <div class="pr-fm-sep"></div>${item('stop', 'x', t('kw.act.stop'))}${allItem}`;
  } else return '';
  return html`<div class="pr-fm gp-pop gp-kw-menu" role="menu" data-exit data-key="kw-menu-${pop}" data-at="${pop}" data-testid="kw-menu">${items}</div>`;
}

/** The row above the box while a run goes: the order, where it stands, and
 *  its own limits: money spent of its budget and the time left (a free run,
 *  `opts.free`, the time only; 無上限, what was spent and the time left; the
 *  bar is the time either way). `opts`: kwMenuHtml's. */
export function keepRowHtml(view, run, pop, opts = {}) {
  const st = statusOf(run);
  const now = Date.now();
  const t0 = Date.parse(run.started_at) || now;
  const t1 = Date.parse(run.deadline_at) || now;
  const pct = Math.max(0, Math.min(100, ((now - t0) / Math.max(1, t1 - t0)) * 100));
  const cost = run.spent?.cost_usd || 0;
  const cap = run.budget?.max_cost_usd || 10;
  const left = t('kw.row.left', { d: span(Math.max(0, t1 - now)) });
  const free = !!opts.free;
  const open = !free && !!run.budget?.no_spend_limit;
  const meter = free ? left : open ? `${money(cost)} · ${left}` : `${money(cost)} / ${money(cap)} · ${left}`;
  // A per-day cap only where the run has one (a group's; a chat's only from config.toml).
  const day = +run.budget?.max_cost_per_day_usd || 0;
  const tip = free
    ? t('kw.lim.free')
    : open
      ? `${t('kw.row.spentOnly', { a: money(cost) })} · ${t('kw.row.noLimit')}`
      : [t('kw.row.spent', { a: money(cost), b: money(cap) }), day > 0 ? t('kw.row.perDay', { n: money(day) }) : ''].filter(Boolean).join(' · ');
  // Paused: the state already says why.
  const next = run.status === 'paused' ? '' : run.rest?.next_check ? t('kw.row.next', { text: run.rest.next_check }) : run.done_when ? t('kw.row.doneWhen', { text: run.done_when }) : '';
  const paused = run.status === 'paused';
  return html`<div class="gp-kw-row" data-state="${st.state}" data-key="kw-row" data-reveal data-testid="kw-row">
    <span class="gp-kw-row-ico" aria-hidden="true"><span class="gp-kw-row-glyph" data-key="ico-${st.state}" data-reveal="fade">${icon(KW_ICON[st.state], 14)}</span></span>
    <div class="gp-kw-row-main">
      <div class="gp-kw-row-order" title="${run.order}">${run.order.split('\n')[0]}</div>
      <div class="gp-kw-row-sub"><span class="gp-kw-row-state" data-key="st-${st.state}" data-reveal="fade" data-kw-text>${st.text}</span>${next ? html`<span class="gp-kw-row-next">${next}</span>` : ''}</div>
    </div>
    <div class="gp-kw-row-meter" title="${tip}" data-testid="kw-row-meter">
      <span class="gp-kw-bar" aria-hidden="true"><i style="width:${pct.toFixed(1)}%"></i></span>
      <small>${meter}</small>
    </div>
    <button type="button" class="gp-icon-btn gp-kw-row-btn" data-gp="kw-act" data-act="${paused ? 'resume' : 'pause'}" data-thread="${view.id}" title="${t(paused ? 'kw.act.resume' : 'kw.act.pause')}" aria-label="${t(paused ? 'kw.act.resume' : 'kw.act.pause')}" data-testid="kw-row-${paused ? 'resume' : 'pause'}"><span class="gp-kw-row-glyph" data-key="${paused ? 'play' : 'pause'}" data-reveal="fade">${icon(paused ? 'play' : 'pause', 14)}</span></button>
    <span class="gp-kw-pillwrap">
      <button type="button" class="gp-icon-btn gp-kw-row-btn" data-gp="kw-pop" data-which="row" aria-haspopup="menu" aria-expanded="${pop === 'row'}" title="${t('kw.act.more')}" aria-label="${t('kw.act.more')}" data-testid="kw-row-more">${icon('more', 14)}</button>
      ${pop === 'row' ? kwMenuHtml(run, view.id, pop, opts) : ''}
    </span>
  </div>`;
}
