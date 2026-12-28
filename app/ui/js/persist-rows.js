// Keep working (持續工作) rows and controls (GPL-3.0-only), shared by a
// group's room (group-room.js, groups-view.js) and a chat (chat.js,
// composer.js): a wake that folds away, a rest, quiet checks folded into
// one row, the marks where a run started, paused or ended, the requests
// that wait for the person, "while you were away", and the row above the
// box with its menu. Clicks are `data-gp="kw-…"`: each view handles them.

import { html, showHidden, fmtTime, prefersReducedMotion } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { money, when, whyWord, openPending, statusOf, isActive, span, answerReq } from './persist.js';
import { isStructured, askCardBody } from './ask-card.js';
import { focusApproval, askedDetail, askedHtml } from './approval.js';
import { hasPart, partSlot, partQuery } from './parts.js';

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
  if (hasPart('keepLine')) {
    const shownMeta = log ? [log.steps ? t('kw.wake.steps', { n: log.steps }) : '', log.cost_usd > 0.0005 ? money(log.cost_usd) : ''].filter(Boolean).join(' · ') : '';
    return lineSlot(it.key, {
      text: t('kw.wake.row', { t: hhmm(it.t || Date.now()), why }),
      meta: shownMeta,
      open,
      live,
      data: { 'data-gp': 'kw-wake', 'data-k': it.key },
      notes: open && notes ? (it.notes.length ? it.notes.map((n) => clip(n, 600)) : [t('kw.wake.noNotes')]) : null,
      testid: 'kw-wake',
    });
  }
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
  if (hasPart('keepLine')) return lineSlot(it.key, { text, icon: icon('moon', 11).s, testid: 'kw-rest' });
  return html`<div class="gp-kw-rest" data-key="${it.key}" data-quiet="${it.quiet}" data-testid="kw-rest">${icon('moon', 11)}<span>${text}</span></div>`;
}

/** Quiet checks folded into one row ("9 checks, nothing new · 01:10–07:40"). */
export function quietHtml(it, active, opts = {}) {
  const range = it.until && hhmm(it.until) !== hhmm(it.t) ? `${hhmm(it.t)}–${hhmm(it.until)}` : hhmm(it.t);
  if (hasPart('keepLine')) {
    const head = lineSlot(it.key, { text: `${t('kw.quiet', { n: it.quietN })} · ${range}`, icon: icon('moon', 11).s, open: it.open, data: { 'data-gp': 'kw-quiet', 'data-k': it.key }, testid: 'kw-quiet' });
    return html`<div class="gp-kw-quietwrap" data-key="${it.key}" data-quiet="${it.quiet}">${head}
      ${it.open ? html`<div class="gp-kw-quietrows">${it.items.map((x) => (x.wake ? wakeHtml(x, active, opts) : restHtml(x)))}</div>` : ''}
    </div>`;
  }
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
  if (code === 'blocker') return blockerHtml(it);
  const text = code === 'paused' ? t('kw.notice.paused', { why: whyWord(why) || t('kw.st.paused') }) : t(`kw.notice.${code}`);
  const ico = code === 'started' || code === 'resumed' ? 'infinity' : code === 'done' ? 'check' : code === 'paused' ? 'pause' : 'circle';
  if (hasPart('keepLine')) return lineSlot(it.key, { text, icon: icon(ico, 11).s, testid: 'kw-mark' });
  return html`<div class="gp-kw-mark" data-key="${it.key}" data-code="${code}" data-quiet="${it.quiet}" data-testid="kw-mark">${icon(ico, 11)}<span>${text}</span></div>`;
}

// ── Verification ────────────────────────────────────────────────────────────
// Prism runs the run's checks when it finishes, then an independent review.
// The row says where that stands, its menu lists the checks (read-only), the
// finish card shows how it went, and a run stuck on the same failure posts a
// blocker. Calm: neutral, with ✓ / ✗ in their colours on the finish card.

/** Where verification stands, for the row's second line ('' when nothing to say). */
export function kwVerifyText(run) {
  const v = run?.verify;
  if (!v || run.status === 'paused' || run.status === 'needs_you') return '';
  switch (v.state) {
    case 'checking':
      return t('kw.v.checking');
    case 'repairing':
      return t('kw.v.repairing', { n: v.attempt || 1 });
    case 'reviewing':
      return t('kw.v.reviewing');
    case 'fixing':
      return t('kw.v.fixing', { n: v.issues || 1 });
    case 'verified':
      return run.status === 'done' ? t('kw.v.verified') : '';
  }
  return '';
}

/** What a check runs, in a line (a judgement: who judges it). */
const checkWhat = (c) => (c.kind === 'command' ? c.command : c.kind === 'http' ? `GET ${c.url}` : c.kind === 'file' ? c.path : t('kw.v.judged'));

/** ✓ ✗ … · for a check: its last result (a judgement: how the review went). */
function checkTone(c, review) {
  if (c.kind === 'judgement') return review === true ? 'ok' : review === false ? 'bad' : 'idle';
  const r = c.last;
  if (!r) return 'idle';
  if (r.pending) return 'wait';
  return r.passed ? 'ok' : 'bad';
}
const MARK = { ok: '✓', bad: '✗', wait: '…', idle: '·' };

/** 「驗證方式」 in the run's menu: the checks, read-only, with their last results. */
function checksMenuHtml(run) {
  const checks = run.checks || [];
  if (!checks.length) return '';
  const revs = Math.max(0, (run.check_revisions || []).length - 1);
  const last = (run.check_revisions || []).at(-1)?.reason || '';
  const review = (run.reviews || []).at(-1);
  return html`<div class="gp-kw-vlist" role="group" aria-label="${t('kw.v.title')}" data-testid="kw-checks">
      <div class="gp-kw-vhead"><span>${t('kw.v.title')}</span>${revs ? html`<span class="gp-kw-vrev" title="${last ? t('kw.v.lastReason', { text: last }) : ''}" data-testid="kw-checks-revised">${t('kw.v.revised', { n: revs })}</span>` : ''}</div>
      ${checks.map((c) => {
        const tone = checkTone(c, review ? review.passed && !review.unavailable : null);
        const r = c.last;
        const detail = r?.pending ? t('kw.v.waiting') : r?.detail || '';
        return html`<div class="gp-kw-vrow" data-tone="${tone}" data-testid="kw-check">
          <span class="gp-kw-vmark" aria-hidden="true">${MARK[tone]}</span>
          <span class="gp-kw-vtext"><span class="gp-kw-vname">${c.name}</span><span class="gp-kw-vwhat${c.kind === 'judgement' ? '' : ' pr-mono'}">${checkWhat(c)}</span></span>
          ${detail ? html`<span class="gp-kw-vlast pr-mono">${clip(detail, 40)}</span>` : ''}
        </div>`;
      })}
    </div>
    <div class="pr-fm-sep"></div>`;
}

/** The verification a finish card shows: the run's, when this card is its finish. */
export function verificationFor(run, summary) {
  const f = run?.finished;
  return f && f.verification && f.summary === summary ? f.verification : null;
}

// Tells finish cards apart.
const summaryKey = (v) => JSON.stringify(v);

/** On the finish card: each check ✓ / ✗, the review (passed, or its unresolved
 *  issues), and how many repair rounds it took. */
export function verificationHtml(v) {
  if (!v) return '';
  const unresolved = v.unresolved || [];
  const review = v.reviewed ? true : unresolved.length ? false : null;
  const line = v.reviewed ? t('kw.fin.reviewed') : unresolved.length ? t('kw.fin.unresolved', { n: unresolved.length }) : v.note ? t('kw.fin.notReviewed', { why: v.note }) : '';
  if (hasPart('verification')) {
    const checks = (v.checks || []).map((c) => ({ name: c.name, tone: checkTone(c, review), detail: c.kind === 'judgement' ? t('kw.v.judged') : c.last?.detail || '' }));
    const rounds = unresolved.length ? (v.repairs ? t('kw.fin.roundsTried', { n: v.repairs }) : '') : v.repairs ? t('kw.fin.rounds', { n: v.repairs }) : t('kw.fin.firstTry');
    const props = { title: t('kw.fin.title'), checks, review: line, reviewed: !!v.reviewed, issues: unresolved, rounds, labels: { pending: t('plan.state.pending'), done: t('kw.fin.passed'), failed: t('tool.error') } };
    return partSlot('verification', `${summaryKey(v)}:${getLang()}`, props, {});
  }
  return html`<div class="gp-kw-fin" data-testid="kw-fin">
    <div class="gp-kw-fin-head">${t('kw.fin.title')}</div>
    <ul class="gp-kw-fin-checks">
      ${(v.checks || []).map((c) => {
        const tone = checkTone(c, review);
        const detail = c.kind === 'judgement' ? t('kw.v.judged') : c.last?.detail || '';
        return html`<li data-tone="${tone}" data-testid="kw-fin-check"><span class="gp-kw-fin-mark" aria-hidden="true">${MARK[tone]}</span><span class="gp-kw-fin-name">${c.name}</span>${detail ? html`<span class="gp-kw-fin-detail${c.kind === 'judgement' ? '' : ' pr-mono'}">${detail}</span>` : ''}</li>`;
      })}
    </ul>
    ${line ? html`<p class="gp-kw-fin-review" data-ok="${!!v.reviewed}" data-testid="kw-fin-review">${line}</p>` : ''}
    ${unresolved.length ? html`<ul class="gp-kw-fin-issues" data-testid="kw-fin-unresolved">${unresolved.map((x) => html`<li><span class="gp-kw-fin-mark" aria-hidden="true">✗</span><span>${x}</span></li>`)}</ul>` : ''}
    ${roundsLine(v.repairs, unresolved.length > 0)}
  </div>`;
}

/** How many repair rounds it took; "passed" only when nothing is left unresolved. */
function roundsLine(repairs, unresolved) {
  const text = unresolved ? (repairs ? t('kw.fin.roundsTried', { n: repairs }) : '') : repairs ? t('kw.fin.rounds', { n: repairs }) : t('kw.fin.firstTry');
  return text ? html`<p class="gp-kw-fin-rounds" data-testid="kw-fin-rounds">${text}</p>` : '';
}

/** What Prism posted when the same failure kept coming back: what it tries,
 *  where it fails, what was tried (the engine writes it in English lines). */
function blockerHtml(it) {
  const lines = String(it.blocker || '').split('\n');
  const pick = (head) => (lines.find((l) => l.startsWith(head)) || '').slice(head.length).trim();
  const goal = pick('Trying to:');
  const fails = pick('Fails at:');
  const tried = lines.filter((l) => l.startsWith('- ')).map((l) => l.slice(2).replace(/^attempt \d+:\s*/, ''));
  if (hasPart('keepBlocker')) {
    const facts = [goal ? { head: t('kw.blocker.goal'), lines: [goal] } : null, fails ? { head: t('kw.blocker.fails'), lines: [fails], mono: true } : null, tried.length ? { head: t('kw.blocker.tried'), lines: tried } : null].filter(Boolean);
    return partSlot('keepBlocker', `${it.key}:${getLang()}`, { title: t('kw.blocker.title'), sub: t('kw.blocker.sub'), icon: icon('bell', 14).s, facts }, {});
  }
  return html`<section class="gp-kw-blocker" data-key="${it.key}" data-quiet="${it.quiet}" data-testid="kw-blocker">
    <div class="gp-kw-blocker-head">${icon('bell', 12)}<b>${t('kw.blocker.title')}</b></div>
    <p class="gp-kw-blocker-sub">${t('kw.blocker.sub')}</p>
    ${goal || fails || tried.length
      ? html`<dl class="gp-kw-blocker-dl pr-selectable">
          ${goal ? html`<dt>${t('kw.blocker.goal')}</dt><dd>${goal}</dd>` : ''}
          ${fails ? html`<dt>${t('kw.blocker.fails')}</dt><dd class="pr-mono">${fails}</dd>` : ''}
          ${tried.length ? html`<dt>${t('kw.blocker.tried')}</dt><dd><ul>${tried.map((x) => html`<li>${x}</li>`)}</ul></dd>` : ''}
        </dl>`
      : ''}
  </section>`;
}

/** Requests that wait for the person (approvals, questions), at the end of the
 *  room or the chat. `nameOf(id)`: who asked (a group's member, or the chat's agent). */
export function pendingHtml(view, nameOf) {
  const pend = openPending(view.persistent);
  if (!pend.length) return '';
  return html`${pend.map((p) => {
    const exp = Date.parse(p.expires_at || '') || 0;
    const foot = html`<span class="gp-kw-req-foot">${t('kw.req.queued')}${exp ? html` · ${t('kw.req.expires', { t: when(exp) })}` : ''}</span>`;
    const answer = (text) => answerReq(view.id, p.id, { text: text || null });
    if (p.kind === 'approval' && hasPart('request')) {
      return partSlot('request', `kw:${view.id}:${p.id}:${getLang()}`, {
        icon: icon('shield-alert', 15).s,
        title: t(/command$/.test(p.approval?.kind || '') ? 'kw.req.command' : 'kw.req.approval', { name: nameOf(p.from) }),
        // What is asked about, whole, as Prism's own card shows it.
        body: (p.approval ? askedHtml(p.approval, p.tool) : html`<pre class="gp-kw-req-cmd pr-mono pr-selectable">${showHidden(p.summary)}</pre>`).s,
        detail: p.approval ? askedDetail(p.approval, p.tool) : null,
        code: p.approval ? '' : showHidden(p.summary),
        waiting: t('tool.awaiting'),
        choicesLabel: t('approval.choices'),
        choices: [{ id: 'approve', label: t('approval.allow'), testid: 'kw-approve' }, { id: 'deny', label: t('approval.deny'), testid: 'kw-deny' }],
        extra: foot.s,
      }, { choose: (id) => answerReq(view.id, p.id, { approve: id === 'approve' }) });
    }
    if (p.kind === 'approval') {
      return html`<section class="pr-ask gp-kw-req" data-req="${p.id}" data-key="req-${p.id}" data-testid="kw-request">
        <div class="pr-ask-head">${icon('shield-alert', 15)}<span class="pr-ask-title">${t(/command$/.test(p.approval?.kind || '') ? 'kw.req.command' : 'kw.req.approval', { name: nameOf(p.from) })}</span></div>
        ${p.approval ? askedHtml(p.approval, p.tool) : html`<pre class="gp-kw-req-cmd pr-mono pr-selectable">${showHidden(p.summary)}</pre>`}
        <div class="pr-ap-opts" role="group" aria-label="${t('approval.choices')}">
          ${[['approve', 'approval.allow'], ['deny', 'approval.deny']].map(([d, label], i) => html`<button type="button" class="pr-ap-opt" data-gp="kw-${d}" data-req="${p.id}" data-thread="${view.id}" data-testid="kw-${d}"><span class="pr-ap-n" aria-hidden="true">${i + 1}</span><span class="pr-ap-lb">${t(label)}</span></button>`)}
        </div>
        ${foot}
      </section>`;
    }
    const head = html`<div class="pr-ask-head">${icon('message', 15)}<span>${t('kw.req.question', { name: nameOf(p.from) })}</span>${isStructured(p) ? html`<span class="pr-ask-n">${t('ask.count', { n: p.items.length })}</span>` : ''}${p.category ? html`<span class="pr-ask-cat">${t(`grp.cat.${p.category}`)}</span>` : ''}</div>`;
    // Decisions to pick from, as in the live card; the queued line sits by the buttons.
    if (isStructured(p)) {
      const lead = p.items.map((it) => it.header).join(' · ') === p.summary ? '' : p.summary;
      return html`<section class="pr-ask gp-kw-req is-items" data-req="${p.id}" data-key="req-${p.id}" data-testid="kw-request">
        ${head}
        ${lead ? html`<p class="pr-ask-q">${lead}</p>` : ''}
        ${askCardBody(`kw:${view.id}:${p.id}`, p, { kind: 'kw', request: p.id, thread: view.id, scope: 'room', foot })}
      </section>`;
    }
    if (hasPart('request')) {
      return partSlot('request', `kw:${view.id}:${p.id}:${getLang()}`, {
        icon: icon('message', 15).s,
        title: t('kw.req.question', { name: nameOf(p.from) }),
        tag: p.category ? t(`grp.cat.${p.category}`) : '',
        text: p.summary,
        choicesLabel: t('approval.choices'),
        choices: p.default ? [{ id: 'default', label: p.default, note: t('ask.def') }] : [],
        input: { placeholder: t('kw.req.answerPh'), send: t('kw.req.answer') },
        extra: foot.s,
      }, { choose: () => answer(p.default), answer });
    }
    return html`<section class="pr-ask gp-kw-req" data-req="${p.id}" data-key="req-${p.id}" data-testid="kw-request">
      ${head}
      <p class="pr-ask-q">${p.summary}</p>
      <form class="pr-ask-form" data-kw-answer="${p.id}" data-thread="${view.id}">
        ${p.default ? html`<button type="button" class="pr-ap-opt" data-gp="kw-default" data-req="${p.id}" data-thread="${view.id}" data-default="${p.default}"><span class="pr-ap-n" aria-hidden="true">1</span><span class="pr-ap-lb">${p.default}<span class="pr-ap-od">${t('ask.def')}</span></span></button>` : ''}
        <div class="pr-ask-own">${p.default ? html`<span class="pr-ap-n" aria-hidden="true">2</span>` : ''}
          <input class="pr-ask-input" name="answer" type="text" autocomplete="off" spellcheck="false" placeholder="${t('kw.req.answerPh')}" />
          <button type="submit" class="pp-ink is-sm pr-ask-send">${t('kw.req.answer')}</button>
        </div>
        ${foot}
      </form>
    </section>`;
  })}`;
}

/** A line about the run (a wake, a rest, quiet checks, a mark), by the theme. */
const lineSlot = (key, props) => partSlot('keepLine', `${key}:${getLang()}`, props, {});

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
  if (hasPart('keepAway')) {
    return partSlot('keepAway', `${key}:${getLang()}`, {
      title: t('kw.away.title'),
      since: t('kw.away.since', { t: when(a.since) }),
      summary: bits.join(' · '),
      undo: a.checkpoint ? { label: t('kw.away.undo'), icon: icon('undo', 12).s, data: { 'data-gp': 'kw-undo', 'data-cp': a.checkpoint, 'data-thread': view.id } } : null,
      dismiss: { label: t('kw.away.dismiss'), data: { 'data-gp': 'kw-away-ok', 'data-gid': key } },
    }, {});
  }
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


// ── The row at the top of the box and its menu ─────────────────────────────
// The box's header while a run goes (a chat's and a group's room alike):
// what it was told, where it stands, what it has used. After the session
// header above a steering box (Copilot's session log, ChatGPT agent), one
// status line replaced in place (Linear's ephemeral activity), the next
// check like a scheduled task's next run (ChatGPT Tasks), and its limits as
// plain words, as Codex's goal footer gives time and tokens. Two lines in
// every state, so a change of state never changes its height; the new icon
// and word fade in. It opens its room as a run starts and folds it as the
// run ends (data-reveal), after a moment of ✓ when it finishes. Nothing
// moves in it: while it works its dot is the still dot of 工作中 (the
// status line's dot in the conversation is the one motion). Only
// "needs you" takes a colour.

export const KW_ICON = { working: 'infinity', resting: 'moon', needs_you: 'bell', paused: 'pause', done: 'check', stopped: 'circle', expired: 'circle' };

// The run's limits as words. Small helpers on purpose: the money rules
// (self-hosted, 無上限) change on their own.

/** Nothing bounds the run by money: every model is self-hosted (`free`), or
 *  no spending limit was chosen (無上限, `budget.no_spend_limit`). */
export const kwNoMoney = (run, free) => !!free || !!run?.budget?.no_spend_limit;

/** Money in the row: "$0.42 / $10" (spent of the budget); "已花 $3.18" (無上限:
 *  spent only); '' (self-hosted: time only). */
export function kwMoneyText(run, free) {
  if (free) return '';
  const cost = +run?.spent?.cost_usd || 0;
  if (run?.budget?.no_spend_limit) return t('kw.row.spentOnly', { a: money(cost) });
  return `${money(cost)} / ${money(+run?.budget?.max_cost_usd || 10)}`;
}

/** Its tooltip: the money in words, with the per-day cap where the run has one. */
export function kwMoneyTip(run, free) {
  if (free) return t('kw.lim.free');
  const cost = +run?.spent?.cost_usd || 0;
  if (run?.budget?.no_spend_limit) return `${t('kw.row.spentOnly', { a: money(cost) })} · ${t('kw.row.noLimit')}`;
  const day = +run?.budget?.max_cost_per_day_usd || 0;
  return [t('kw.row.spent', { a: money(cost), b: money(+run?.budget?.max_cost_usd || 10) }), day > 0 ? t('kw.row.perDay', { n: money(day) }) : ''].filter(Boolean).join(' · ');
}

/** Time left, as coarse as the row is still (nothing ticks): "還有 3 天",
 *  "還有 23 小時", "還有 1 小時 20 分", "還有 8 分"; '' once it is up. */
export function kwTimeLeft(run, now = Date.now()) {
  const ms = (Date.parse(run?.deadline_at) || 0) - now;
  if (ms <= 30000) return '';
  const h = ms / 3600000;
  return t('kw.row.left', { d: h >= 3 && h < 48 ? span(Math.round(h) * 3600000) : span(ms) });
}

/** How long a finished run's row stays (its ✓) before it folds away. */
const DONE_HOLD_MS = 2400;
const doneTimers = new Set();

/** The run the box's row shows: while it goes or is paused, and for a
 *  moment after it finishes (only just: a finish seen later folds at once).
 *  `again()`: draw once more when that moment is over. */
export function rowRunOf(run, again, now = Date.now()) {
  if (!run) return null;
  if (isActive(run) || run.status === 'paused') return run;
  const at = run.status === 'done' ? Date.parse(run.finished?.at || '') || 0 : 0;
  if (!at || now - at >= DONE_HOLD_MS || at - now > 5000) return null;
  const key = `${run.started_at}|${at}`;
  if (again && !doneTimers.has(key)) {
    doneTimers.add(key);
    setTimeout(() => {
      doneTimers.delete(key);
      again();
    }, DONE_HOLD_MS - (now - at) + 40);
  }
  return run;
}

/** "Review": what waits for the person. A live request in the approval box
 *  above the composer first (it holds the work up now: its highlighted answer
 *  takes the focus, as when it opened); else the first queued request,
 *  brought into view (`scope`: the chat's stream, the room's thread), the
 *  card taking the focus, not its buttons, so an Enter never approves by itself. */
export function reviewPending(scope) {
  if (focusApproval()) return true;
  const card = scope && partQuery(scope, '[data-testid="kw-request"]')[0];
  if (!card) return false;
  card.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');
  card.focus({ preventScroll: true });
  return true;
}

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
/** The menu's choices for a run: `[act, icon, words]` or 'sep'; [] for none. */
function kwChoices(run, { all = null, free = false } = {}) {
  // 無上限 (no spending limit chosen): no money to add either.
  const noMoney = free || !!run.budget?.no_spend_limit;
  const item = (act, ico, label) => [act, ico, label];
  const allItem = all ? ['sep', item('all', all === 'resume' ? 'play' : 'pause', t(all === 'resume' ? 'kw.resumeAll' : 'kw.pauseAll'))] : [];
  if (run.status === 'paused') {
    const why = run.paused?.reason || '';
    return [item('resume', 'play', t('kw.act.resume')),
      !noMoney && /^(cost|cost_day|global_cap)$/.test(why) && item('resume-cost', 'coins', t('kw.act.resumeCost')),
      why === 'deadline' && !timeMaxed(run) && item('resume-time', 'history', t('kw.act.resumeTime')),
      'sep', item('stop', 'x', t('kw.act.stop')), ...allItem].filter(Boolean);
  }
  if (!isActive(run)) return [];
  return [item('pause', 'pause', t('kw.act.pause')),
    run.status !== 'working' && item('wake', 'bolt', t('kw.act.wake')),
    !timeMaxed(run) && item('extend-time', 'history', t('kw.act.extendTime')),
    !noMoney && item('extend-cost', 'coins', t('kw.act.extendCost')),
    'sep', item('stop', 'x', t('kw.act.stop')), ...allItem].filter(Boolean);
}

export function kwMenuHtml(run, threadId, pop, opts = {}) {
  const choices = kwChoices(run, opts);
  if (!choices.length) return '';
  const items = choices.map((c) => (c === 'sep' ? html`<div class="pr-fm-sep"></div>` : html`<button type="button" class="pr-fm-item is-action" role="menuitem" data-gp="kw-act" data-act="${c[0]}" data-thread="${threadId}" data-testid="kw-act-${c[0]}">
      <span class="pr-fm-ico">${icon(c[1], 14)}</span><span class="pr-fm-text"><span class="pr-fm-name">${c[2]}</span></span></button>`));
  return html`<div class="pr-fm gp-pop gp-kw-menu" role="menu" data-exit data-key="kw-menu-${pop}" data-at="${pop}" data-wide="${!!run.checks?.length}" data-testid="kw-menu">${checksMenuHtml(run)}${items}</div>`;
}

/** The same menu for a theme's own (openMenuAt): what the finish is checked
 *  against as lines that can't be picked, then the choices; `act(name)`. */
export function kwEntries(run, opts, act) {
  const choices = kwChoices(run, opts);
  if (!choices.length) return [];
  const review = (run.reviews || []).at(-1);
  const checks = (run.checks || []).map((c, i) => {
    const tone = checkTone(c, review ? review.passed && !review.unavailable : null);
    const detail = c.last?.pending ? t('kw.v.waiting') : c.last?.detail || '';
    return { id: `check-${i}`, label: c.name, desc: [checkWhat(c), clip(detail, 40)].filter(Boolean).join(' · '), icon: { ok: 'check', bad: 'x' }[tone] || 'circle', disabled: true };
  });
  const rows = choices.map((c) => (c === 'sep' ? c : { id: c[0], label: c[2], icon: c[1], run: () => act(c[0]) }));
  return [...checks, ...(checks.length ? ['sep'] : []), ...rows];
}

/** What follows the state on the row's second line: the next check (resting),
 *  the done-when (working), what waits for you, how it finished; nothing when
 *  paused (the state says why). */
function kwNext(run) {
  if (run.status === 'needs_you') {
    const p = openPending(run)[0];
    return p ? t(p.kind === 'approval' ? 'kw.row.wantsRun' : 'kw.row.asks', { text: clip(p.summary, 120) }) : '';
  }
  if (run.status === 'done') return clip(String(run.finished?.summary || '').split('\n')[0].replace(/^[#>\s]+/, '').replace(/`|\*\*/g, ''), 140);
  if (run.status === 'paused') return '';
  if (run.status === 'resting' && run.rest?.next_check) return t('kw.row.next', { text: run.rest.next_check });
  return run.done_when ? t('kw.row.doneWhen', { text: run.done_when }) : '';
}

/** Paused on a limit that more of it lifts: the way on, named ("多給 $5 並繼續"). */
function kwRemedy(run, free) {
  const why = run.paused?.reason || '';
  if (!kwNoMoney(run, free) && /^(cost|cost_day|global_cap)$/.test(why)) return { act: 'resume-cost', label: t('kw.act.resumeCost') };
  if (why === 'deadline' && !timeMaxed(run)) return { act: 'resume-time', label: t('kw.act.resumeTime') };
  return null;
}

/** The row at the top of the box while a run goes (and for a moment after it
 *  finishes: rowRunOf). Line one: the order. Line two: where it stands
 *  (a breathing dot while it works), what comes next, and on the right its
 *  limits: money spent of the budget and the time left (self-hosted,
 *  `opts.free`: the time only; 無上限: what was spent). On the right: a named
 *  way on where there is one (review what waits; more money or time when a
 *  limit paused it), pause / resume, and the menu. `opts`: kwMenuHtml's. */
export function keepRowHtml(view, run, pop, opts = {}) {
  const st = statusOf(run);
  const free = !!opts.free;
  const paused = run.status === 'paused';
  const done = run.status === 'done';
  const next = kwNext(run);
  // Verification, while it applies, takes the place of what comes next.
  const ver = kwVerifyText(run);
  // Its limits: money, then time (a narrow box keeps the money only).
  const cash = kwMoneyText(run, free);
  const time = done ? '' : kwTimeLeft(run);
  const fix = paused ? kwRemedy(run, free) : null;
  const go = run.status === 'needs_you'
    ? html`<button type="button" class="gp-kw-row-go" data-gp="kw-review" data-key="go-review" data-reveal="x" data-thread="${view.id}" data-testid="kw-row-review">${t('kw.row.review')}</button>`
    : fix
      ? html`<button type="button" class="gp-kw-row-go" data-gp="kw-act" data-act="${fix.act}" data-key="go-${fix.act}" data-reveal="x" data-thread="${view.id}" data-testid="kw-row-${fix.act}">${fix.label}</button>`
      : '';
  const toggle = t(paused ? 'kw.act.resume' : 'kw.act.pause');
  if (hasPart('keepRow')) {
    const thread = { 'data-thread': view.id };
    const props = {
      state: st.state,
      icon: icon(KW_ICON[st.state], 16).s,
      order: run.order.split('\n')[0],
      orderFull: run.order,
      stateText: st.text,
      verify: ver || '',
      next: next && !(ver && !done) ? next : '',
      money: cash || '',
      time: time || '',
      moneyTip: kwMoneyTip(run, free),
      go: run.status === 'needs_you'
        ? { label: t('kw.row.review'), testid: 'kw-row-review', data: { 'data-gp': 'kw-review', ...thread } }
        : fix ? { label: fix.label, testid: `kw-row-${fix.act}`, data: { 'data-gp': 'kw-act', 'data-act': fix.act, ...thread } } : null,
      toggle: done ? null : { title: toggle, icon: icon(paused ? 'play' : 'pause', 14).s, testid: `kw-row-${paused ? 'resume' : 'pause'}`, data: { 'data-gp': 'kw-act', 'data-act': paused ? 'resume' : 'pause', ...thread } },
      more: done ? null : { title: t('kw.act.more'), icon: icon('more', 14).s, open: pop === 'row', data: { 'data-gp': 'kw-pop', 'data-which': 'row' } },
    };
    // The menu stays Prism's, next to the part (it opens over it).
    return html`<div class="gp-kw-row is-part" data-state="${st.state}" data-key="kw-row" data-reveal>${partSlot('keepRow', view.id, props, {})}${pop === 'row' && !done ? kwMenuHtml(run, view.id, pop, opts) : ''}</div>`;
  }
  return html`<div class="gp-kw-row" data-state="${st.state}" data-key="kw-row" data-reveal data-testid="kw-row">
    <span class="gp-kw-row-ico" aria-hidden="true"><span class="gp-kw-row-glyph" data-key="ico-${st.state}" data-reveal="fade">${icon(KW_ICON[st.state], 16)}</span></span>
    <div class="gp-kw-row-main">
      <div class="gp-kw-row-order" title="${run.order}">${run.order.split('\n')[0]}</div>
      <div class="gp-kw-row-sub">
        ${st.state === 'working' ? html`<span class="gp-kw-live" data-key="live" data-reveal="x" aria-hidden="true"></span>` : ''}
        <span class="gp-kw-row-state" data-key="st-${st.state}" data-reveal="fade" data-kw-text>${st.text}</span>
        ${ver ? html`<span class="gp-kw-row-verify" data-key="ver-${run.verify.state}" data-reveal="fade" data-v="${run.verify.state}" data-testid="kw-row-verify">${ver}</span>` : ''}
        ${next && !(ver && !done) ? html`<span class="gp-kw-row-next" data-key="next" title="${next}">${next}</span>` : ''}
        ${cash || time
          ? html`<span class="gp-kw-row-lim" data-key="lim" title="${kwMoneyTip(run, free)}" data-testid="kw-row-meter">${cash ? html`<span class="gp-kw-row-cash">${cash}</span>` : ''}${time ? html`<span class="gp-kw-row-time">${time}</span>` : ''}</span>`
          : ''}
      </div>
    </div>
    <div class="gp-kw-row-act">
      ${go}
      ${done
        ? ''
        : html`<button type="button" class="gp-icon-btn gp-kw-row-btn" data-key="toggle" data-reveal="x" data-gp="kw-act" data-act="${paused ? 'resume' : 'pause'}" data-thread="${view.id}" title="${toggle}" aria-label="${toggle}" data-testid="kw-row-${paused ? 'resume' : 'pause'}"><span class="gp-kw-row-glyph" data-key="${paused ? 'play' : 'pause'}" data-reveal="fade">${icon(paused ? 'play' : 'pause', 14)}</span></button>
          <span class="gp-kw-pillwrap" data-key="more" data-reveal="x">
            <button type="button" class="gp-icon-btn gp-kw-row-btn" data-gp="kw-pop" data-which="row" aria-haspopup="menu" aria-expanded="${pop === 'row'}" title="${t('kw.act.more')}" aria-label="${t('kw.act.more')}" data-testid="kw-row-more">${icon('more', 14)}</button>
            ${pop === 'row' ? kwMenuHtml(run, view.id, pop, opts) : ''}
          </span>`}
    </div>
  </div>`;
}
