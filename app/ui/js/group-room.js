// A group's room: one continuous conversation, like a group chat. What you
// said is on the right; what the lead and the members say is on the left,
// each with its face — their replies in the room and the reports of work
// handed to them, labelled with whom they answer ("小寫 · 回覆 組長"). The work
// itself (hand-offs, reading files, commands, edits, thinking) is not shown:
// while the group works, one line under the last message says who is at it,
// like a chat app's typing line. Questions for you are cards at the end;
// failures and a paused run are quiet notes. Every message can open its
// steps in the full conversation view.
//
// A group may have several saved threads (older Prism versions started a new
// one per conversation, and a new work folder starts a new one): the room
// shows them as one timeline, oldest first, with a day line where each
// starts. Only the newest rows are on the page; scrolling up adds earlier
// ones (groups-view.js keeps the window and loads older threads).

import { html, fmtDuration, fmtTime, fmtDate } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { faceHtml, facesHtml } from './faces.js';
import { rowsOf, stateOf, lastText, isAssign, memberOf, questionsHtml, fillThumbs, whyNot } from './groups.js';
import { mentionsHtml, markMentions } from './group-mention.js';
import { parseMessage, fileChipHtml, imageChipHtml } from './attachments.js';
import { folderLabel, isScratch } from './projects.js';
import { money, when, whyWord, openPending } from './persist.js';
import { isStructured, askCardBody, parseAnswer, answerRows, answeredHtml } from './ask-card.js';

/** Rows on the page when a room opens; scrolling up adds this many more
 *  (`prism.roomWindow` in localStorage overrides it, for tests). */
export const WINDOW = Math.max(4, +localStorage.getItem('prism.roomWindow') || 60);
/** An `ask` call that offered decisions to pick from. */
const askedItems = (b) => ['items', 'questions'].some((k) => Array.isArray(b.args?.[k]) && b.args[k].length > 0);

/** The answer to a structured question: in its result, or (asked while you
 *  were away) in the Keep-working request it waited as. */
function answeredOf(b, view) {
  const direct = parseAnswer(b.output);
  if (direct) return direct;
  const req = /waits as request (r\d+)/.exec(b.output || '')?.[1];
  const p = req && (view.persistent?.pending || []).find((x) => x.id === req);
  return p?.answer?.text && !p.answer.expired ? answerRows(p.answer.text) : null;
}

/** A quiet quarter hour starts a new run of bubbles and gets a time line. */
const GAP = 15 * 60 * 1000;

const clip = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

/** The text a member is writing right now (its newest step is text). */
function liveText(sub) {
  const x = sub?.blocks?.[sub.blocks.length - 1];
  return x?.kind === 'text' && x.text?.trim() ? x : null;
}

/** "(pass)" or nothing: a member with nothing to add. */
const isPass = (s) => /^\s*[(（]?\s*(pass)?\s*[)）]?[.。]?\s*$/i.test(s || '');

/** When an assignment's answer came (ms), if known. */
function doneAt(a) {
  const t0 = Date.parse(a?.started_at || '');
  return t0 ? t0 + (a.duration_ms || 0) : 0;
}

/** A member's answer, or why there is none. */
function reportOf(r, st, view) {
  const a = r.a;
  if (st === 'failed') return { note: t('grp.room.failed', { name: r.m?.name || r.key, e: clip(a?.error || '', 140) }) };
  if (st === 'refused') return { note: t('grp.room.refused', { name: r.m?.name || r.key, e: clip(whyNot(r.refused || '', view), 140) }) };
  if (st === 'stopped') return { note: t('grp.room.stopped', { name: r.m?.name || r.key }) };
  if (st !== 'done' && st !== 'asking') return null;
  if (r.m?.kind === 'image') return { images: a?.images || [], text: '' };
  const text = (a?.result || lastText(r.sub)?.text || '').trim();
  return text ? { text } : null;
}

// Keep working: which wake rows and quiet stretches are open (by row key).
const openWakes = new Set();
const openQuiet = new Set();
export function toggleOpen(kind, key) {
  const set = kind === 'quiet' ? openQuiet : openWakes;
  if (set.has(key)) set.delete(key);
  else set.add(key);
}
const openSig = () => `${openWakes.size}:${openQuiet.size}:${[...openWakes, ...openQuiet].join(',').length}`;

/** The rest's end from its tool result ("Resting until 15:00 (2026-…Z)."). */
function restUntil(b) {
  const m = /\((\d{4}-\d\d-\d\dT[^)]+)\)/.exec(b.output || '');
  return m ? Date.parse(m[1]) || 0 : 0;
}

/**
 * One thread as chat items: {me}, {say: speaker, to, text}, {note}, {mark},
 * and in a Keep-working run {wake}, {rest}, {persist} (a post or a finish is
 * the lead's message). The lead's text during a wake is a work note, folded
 * into the wake's row. Keys carry the thread id (one room shows several threads).
 */
function itemsOf(view, g) {
  const lead = memberOf(view, g.lead) || g.members.find((m) => m.id === g.lead) || null;
  const id = view.id;
  const out = [];
  const logs = new Map((view.persistent?.wakes || []).map((w) => [w.id, w]));
  let wake = null; // the wake row whose work notes are being collected
  for (const b of view.blocks) {
    if (b.kind === 'user') {
      wake = null;
      out.push({ key: `${id}:u${b.id}`, me: true, b, t: b.at || 0 });
    } else if (b.kind === 'wake') {
      const log = logs.get(b.wake) || null;
      wake = { key: `${id}:w${b.id}`, wake: true, wid: b.wake, log, notes: [], tools: 0, t: Date.parse(log?.at || '') || b.at || 0, thread: id, block: b.id };
      out.push(wake);
    } else if (b.kind === 'persist') {
      out.push({ key: `${id}:k${b.id}`, persist: b.code, t: b.at || 0 });
    } else if (b.kind === 'text' && wake) {
      if (b.text?.trim()) wake.notes.push(b.text.trim());
    } else if (b.kind === 'tool' && b.name === 'post' && b.args?.text) {
      out.push({ key: `${id}:p${b.id}`, say: lead, text: String(b.args.text), bell: !!b.args.notify, mdKey: `${id}:p${b.id}`, thread: id, block: b.id });
    } else if (b.kind === 'tool' && b.name === 'finish' && b.args?.summary && b.status !== 'error') {
      out.push({ key: `${id}:f${b.id}`, say: lead, text: String(b.args.summary), finish: true, evidence: b.args.evidence || '', mdKey: `${id}:f${b.id}`, thread: id, block: b.id });
    } else if (b.kind === 'tool' && b.name === 'rest') {
      if (b.status !== 'error' && b.status !== 'running') out.push({ key: `${id}:r${b.id}`, rest: true, reason: b.args?.reason || '', until: restUntil(b) });
      wake = null;
    } else if (b.kind === 'tool' && b.name === 'ask' && askedItems(b)) {
      // The lead's structured question, once answered: a short summary of the choices.
      const ans = answeredOf(b, view);
      if (ans) out.push({ key: `${id}:q${b.id}`, answered: true, who: lead, ...ans, t: 0 });
      else if (wake) wake.tools++;
    } else if (b.kind === 'tool' && wake && !isAssign(b)) {
      wake.tools++;
    } else if (b.kind === 'text' && b.text?.trim() && !(b.done && isPass(b.text))) out.push({ key: `${id}:t${b.id}`, say: lead, text: b.text, streaming: !b.done, mdKey: `${id}:t${b.id}`, thread: id, block: b.id });
    else if (isAssign(b)) {
      const fromOf = (r) => (r.a?.requester === 'user' ? null : memberOf(view, r.a?.requester) || lead);
      for (const r of rowsOf(b, view)) {
        const st = stateOf(r, b);
        const say = r.m || { id: r.key, name: r.key };
        // A member's structured questions it has the answers to, before its reply.
        for (const x of r.sub?.blocks || []) {
          const ans = x.kind === 'tool' && x.name === 'ask' && askedItems(x) ? parseAnswer(x.output) : null;
          if (ans) out.push({ key: `${id}:q${b.id}-${r.key}-${x.id}`, answered: true, who: say, ...ans, t: 0 });
        }
        const to = fromOf(r);
        const key = `${id}:r${b.id}-${r.key}`;
        const base = { key, say, to, mdKey: key, thread: id, block: b.id, member: r.key, t: doneAt(r.a) };
        // A reply in the room shows while it is written; a report when it is done.
        if (st === 'working') {
          const live = r.a?.room ? liveText(r.sub) : null;
          if (live?.text?.trim() && !isPass(live.text)) out.push({ ...base, text: live.text, streaming: true, t: 0 });
          continue;
        }
        const rep = reportOf(r, st, view);
        if (!rep) continue;
        if (rep.note) out.push({ key: `${id}:n${b.id}-${r.key}`, note: rep.note, level: 'warning' });
        else if (rep.images?.length || !isPass(rep.text)) out.push({ ...base, ask: st === 'asking', text: rep.text, images: rep.images });
      }
    } else if (b.kind === 'notice' && (b.key === 'msg.summary' || b.key === 'notice.compacted')) {
      // Where the lead's memory was summarized: everything stays in the room.
      if (!out.length || !out[out.length - 1].mark) out.push({ key: `${id}:m${b.id}`, mark: true });
    } else if (b.kind === 'notice' && (b.level === 'error' || b.level === 'warning')) {
      // A wake's own warnings (the step limit) are part of its work.
      if (wake && b.level === 'warning') continue;
      out.push({ key: `${id}:n${b.id}`, note: b.key ? t(b.key, b.vars) : b.text, level: b.level });
    }
  }
  return collapseQuiet(out);
}

/** A wake that found nothing new: no posts, no files, no member reports. */
const quietWake = (it) => it.wake && !!it.log && !it.log.posts && !it.log.files && it.log.outcome !== 'progress';

/** After a night, consecutive quiet checks (wake + rest) fold into one row. */
function collapseQuiet(items) {
  const out = [];
  let i = 0;
  while (i < items.length) {
    let j = i;
    const run = [];
    // A rest that waits for the person (no time) is not a quiet check.
    while (j + 1 < items.length && quietWake(items[j]) && items[j + 1].rest && items[j + 1].until) {
      run.push(items[j], items[j + 1]);
      j += 2;
    }
    if (run.length >= 4) {
      const key = `q:${run[0].key}`;
      out.push({ key, quietN: run.length / 2, items: run, t: run[0].t, until: run[run.length - 2].t, open: openQuiet.has(key) });
      i = j;
    } else {
      out.push(items[i]);
      i++;
    }
  }
  return out;
}

const dayOf = (ms) => new Date(ms).toDateString();

// Shared formatters (util.js): every row's time renders on every repaint.
function hhmm(ms) {
  return ms ? fmtTime(ms, getLang()) : '';
}

/** "今天" / "昨天" / "12月14日 週日". */
function dayLabel(ms) {
  const d = new Date(ms);
  if (Number.isNaN(+d)) return '';
  const now = new Date();
  if (now.toDateString() === d.toDateString()) return t('sidebar.today');
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (y.toDateString() === d.toDateString()) return t('grp.room.yesterday');
  return fmtDate(d, getLang(), { month: 'long', day: 'numeric', weekday: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}

const sameFolder = (a, b) => (isScratch(a || '') && isScratch(b || '')) || String(a || '').replace(/\/+$/, '') === String(b || '').replace(/\/+$/, '');

/**
 * The rows of one thread: a day line where it starts, then its items with a
 * day line where the day changes and a time line after a quiet quarter hour.
 * Items without a time of their own take the one before (else after) them.
 */
function threadRows(seg, prev, g) {
  const { th, view } = seg;
  const items = view?.loaded ? itemsOf(view, g) : [];
  const start = Date.parse(th.created_at || '') || 0;
  const firstKnown = items.find((it) => it.t)?.t || start;
  let last = 0;
  for (const it of items) {
    if (it.t) last = it.t;
    it.when = it.t || last || firstKnown;
  }
  const t0 = items[0]?.when || start;
  const moved = prev && !sameFolder(prev.th.cwd, th.cwd);
  const rows = [{ key: `${th.id}:day`, day: true, t: t0, folder: moved ? th.cwd || '' : null, seg: th.id }];
  let prevWhen = t0;
  let prevKnown = items[0]?.t || 0;
  for (const it of items) {
    it.seg = th.id;
    if (it !== items[0] && dayOf(it.when) !== dayOf(prevWhen)) rows.push({ key: `${th.id}:day:${it.key}`, day: true, t: it.when, seg: th.id });
    else if (it.t && prevKnown && it.t - prevKnown >= GAP) rows.push({ key: `${th.id}:gap:${it.key}`, gap: true, t: it.t, seg: th.id });
    rows.push(it);
    prevWhen = it.when;
    if (it.t) prevKnown = it.t;
  }
  return rows;
}

// A settled thread (loaded, not running) doesn't change between repaints:
// its rows are built once and kept until something about it does.
const rowCache = new WeakMap(); // thread view → { sig, rows }
const groupSig = (g) => `${g.lead}|${g.members.map((m) => `${m.id}:${m.name}:${m.title || ''}:${m.kind}:${m.color || ''}`).join(',')}`;

/** Every row of the room's loaded threads, oldest first. */
export function roomRows(segs, g) {
  const gs = `${groupSig(g)}|${getLang()}|${new Date().toDateString()}`;
  return segs.flatMap((seg, i) => {
    const v = seg.view;
    const prev = segs[i - 1];
    const sig = v?.loaded && !v.running ? `${v.blocks.length}|${v.assignments?.size || 0}|${v.questions?.length || 0}|${v.persistent?.wakes?.length || 0}|${v.persistent?.status || ''}|${openSig()}|${seg.th.cwd || ''}|${prev?.th.cwd ?? '-'}|${seg.th.created_at || ''}|${gs}` : '';
    const hit = sig && rowCache.get(v);
    if (hit && hit.sig === sig) return hit.rows;
    const rows = threadRows(seg, prev, g);
    if (sig) rowCache.set(v, { sig, rows });
    return rows;
  });
}

// ── Rows ────────────────────────────────────────────────────────────────────

function dayHtml(r) {
  const words = r.gap ? hhmm(r.t) : `${dayLabel(r.t)} · ${hhmm(r.t)}`;
  const where = r.folder == null ? '' : t('grp.room.folderNow', { name: !r.folder || isScratch(r.folder) ? t('grp.scratch') : folderLabel(r.folder) });
  return html`<div class="gp-day" data-key="${r.key}" data-gap="${!!r.gap}" data-quiet="${r.quiet}" data-testid="group-day"><span>${words}${where ? html`<em>${where}</em>` : ''}</span></div>`;
}

/** Your message: its words, and the files and pictures sent with it. */
function meHtml(it, g) {
  const b = it.b;
  const parsed = parseMessage(b.text || '');
  const marks = parsed.files.filter((f) => f.type === 'image');
  const pics = (b.images || []).map((im, i) => imageChipHtml({ name: b.imageMeta?.[i]?.name || marks[i]?.name || '', size: b.imageMeta?.[i]?.size ?? marks[i]?.size ?? null, mime: im.mime, data: im.data, status: 'ready' }));
  const docs = parsed.files.filter((f) => f.type !== 'image').map((f) => fileChipHtml(f));
  const chips = [...pics, ...docs];
  return html`<div class="gp-me" data-key="${it.key}" data-quiet="${it.quiet}" data-testid="group-me">
    ${chips.length ? html`<div class="gp-me-files pr-att-row">${chips}</div>` : ''}
    ${parsed.prompt ? html`<div class="gp-me-bubble pr-selectable">${mentionsHtml(parsed.prompt, g)}</div>` : ''}
    ${it.when ? html`<time class="gp-me-time">${hhmm(it.when)}</time>` : ''}
  </div>`;
}

function sayHtml(it, first, g) {
  const m = it.say || {};
  const to = it.to ? t(it.ask ? 'grp.room.asks' : 'grp.room.answers', { name: it.to.name }) : '';
  return html`<div class="gp-msg is-member" data-key="${it.key}" data-first="${first}" data-quiet="${it.quiet}" data-testid="group-say" data-who="${m.id || ''}" data-to="${it.to?.id || ''}" data-post="${!!it.bell}" data-finish="${!!it.finish}">
    ${first ? faceHtml(m, { size: 30, lead: m.id === g.lead }) : html`<span class="gp-msg-gap" aria-hidden="true"></span>`}
    <div class="gp-msg-body">
      ${first ? html`<div class="gp-msg-who"><b>${m.name || ''}</b>${m.title ? html`<span>${m.title}</span>` : ''}${to ? html`<span class="gp-msg-to" data-ask="${!!it.ask}">${to}</span>` : ''}</div>` : ''}
      <div class="gp-bubble-wrap">
        ${it.text ? html`<article class="gp-bubble pr-md pr-selectable" data-md="${it.mdKey}" data-morph="skip"></article>` : ''}
        ${it.images?.length
          ? html`<div class="gp-bubble is-pics"><div class="pr-gh-thumbs">${it.images.map((p) => html`<span class="pr-gh-thumb" data-thumb="${p}" data-morph="skip" title="${p}"><span class="pr-spin is-xs" aria-hidden="true"></span></span>`)}</div></div>`
          : ''}
        ${it.finish && it.evidence ? html`<p class="gp-kw-evidence">${icon('check-circle', 12)}<span>${t('kw.evidence', { text: clip(it.evidence, 220) })}</span></p>` : ''}
        ${it.streaming
          ? ''
          : html`<div class="gp-msg-meta">${it.when ? html`<time>${hhmm(it.when)}</time>` : ''}${it.bell ? html`<span class="gp-kw-bell" title="${t('kw.notified')}" aria-label="${t('kw.notified')}">${icon('bell', 11)}</span>` : ''}</div>`}
      </div>
    </div>
  </div>`;
}

/** What the speaker is doing, in plain words (never the command itself). */
function doing(b) {
  if (!b) return t('grp.room.doing.think');
  if (b.kind === 'reasoning') return t('grp.room.doing.think');
  if (b.kind === 'tool') {
    if (b.status === 'awaiting') return t('grp.room.doing.approve');
    const n = b.name || '';
    if (/^(read_file|list_dir|grep|glob|repo_map)$/.test(n)) return t('grp.room.doing.read');
    if (/^(write_file|edit_file|apply_patch)$/.test(n)) return t('grp.room.doing.write');
    if (/^web_/.test(n)) return t('grp.room.doing.web');
    if (/plan$/.test(n)) return t('grp.room.doing.plan');
    if (isAssign(b)) return t('grp.room.doing.hand');
    return t('grp.room.doing.work');
  }
  return t('grp.room.doing.work');
}

/** "A、B" or "A 和另外 2 位". */
function namesOf(busy) {
  if (busy.length <= 2) return busy.map((m) => m.name).join(t('grp.listSep'));
  return t('grp.room.andOthers', { name: busy[0].name, n: busy.length - 1 });
}

/** The typing line while the group works; '' when nothing needs saying. */
function typingHtml(view, g, quiet = false) {
  if (!view.running || view.questions?.length) return '';
  const lead = memberOf(view, g.lead) || g.members.find((m) => m.id === g.lead);
  const last = view.blocks[view.blocks.length - 1];
  // A streaming answer is its own sign of life.
  if (last?.kind === 'text' && !last.done && last.text?.trim()) return '';
  const busy = [];
  let talking = true;
  let writing = false;
  for (const b of view.blocks) {
    if (!isAssign(b)) continue;
    for (const r of rowsOf(b, view)) {
      if (stateOf(r, b) !== 'working' || !r.m) continue;
      // A room reply being written is its own sign of life.
      if (r.a?.room && liveText(r.sub) && !isPass(liveText(r.sub).text)) {
        writing = true;
        continue;
      }
      if (!busy.includes(r.m)) busy.push(r.m);
      if (!r.a?.room) talking = false;
    }
  }
  const awaiting = view.approvals?.length || view.blocks.some((b) => b.kind === 'tool' && b.status === 'awaiting');
  if (writing && !busy.length && !awaiting) return '';
  let faces;
  let words;
  if (awaiting) {
    faces = faceHtml(lead, { size: 22 });
    words = t('grp.room.waitApprove', { name: lead?.name || '' });
  } else if (busy.length) {
    faces = facesHtml(busy, { max: 3, size: 22 });
    words = t(talking ? 'grp.room.membersReply' : 'grp.room.membersWork', { names: namesOf(busy) });
  } else {
    faces = faceHtml(lead, { size: 22 });
    words = t('grp.room.leadDoing', { name: lead?.name || '', what: doing(last) });
  }
  const secs = Math.max(0, Math.round((Date.now() - (view.turnStartedAt || Date.now())) / 1000));
  return html`<div class="gp-typing" data-key="typing" data-quiet="${quiet}" data-testid="group-typing" data-wait="${!!awaiting}">
    ${faces}
    <span class="gp-dots" aria-hidden="true"><i></i><i></i><i></i></span>
    <span class="gp-typing-text">${words}</span>
    ${secs >= 2 ? html`<time>${fmtDuration(secs * 1000)}</time>` : ''}
  </div>`;
}

// ── Keep working rows ───────────────────────────────────────────────────────

/** A wake: "14:30 woke · rest ended · 6 steps · $0.04"; it opens to its work notes. */
function wakeHtml(it, active) {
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
    ${open
      ? html`<div class="gp-kw-notes" data-testid="kw-notes">${it.notes.length ? it.notes.map((n) => html`<p>${clip(n, 600)}</p>`) : html`<p class="is-empty">${t('kw.wake.noNotes')}</p>`}</div>`
      : ''}
  </div>`;
}

/** A rest: "Resting until 15:00 · waiting for CI". */
function restHtml(it) {
  const why = clip(it.reason, 90);
  const text = it.until ? t('kw.rest.row', { t: when(it.until), why }) : t('kw.rest.rowOpen', { why });
  return html`<div class="gp-kw-rest" data-key="${it.key}" data-quiet="${it.quiet}" data-testid="kw-rest">${icon('moon', 11)}<span>${text}</span></div>`;
}

/** Quiet checks folded into one row ("9 checks, nothing new · 01:10–07:40"). */
function quietHtml(it, active) {
  const range = it.until && hhmm(it.until) !== hhmm(it.t) ? `${hhmm(it.t)}–${hhmm(it.until)}` : hhmm(it.t);
  return html`<div class="gp-kw-quietwrap" data-key="${it.key}" data-quiet="${it.quiet}">
    <button type="button" class="gp-kw-quiet" data-gp="kw-quiet" data-k="${it.key}" aria-expanded="${it.open}" data-testid="kw-quiet">
      ${icon('moon', 11)}<span>${t('kw.quiet', { n: it.quietN })} · ${range}</span>${icon('chevron-down', 11)}
    </button>
    ${it.open ? html`<div class="gp-kw-quietrows">${it.items.map((x) => (x.wake ? wakeHtml(x, active) : restHtml(x)))}</div>` : ''}
  </div>`;
}

/** Where the run started, paused, resumed, ended. */
function persistMarkHtml(it) {
  const [code, why] = String(it.persist).split(':');
  const text = code === 'paused' ? t('kw.notice.paused', { why: whyWord(why) || t('kw.st.paused') }) : t(`kw.notice.${code}`);
  const ico = code === 'started' || code === 'resumed' ? 'infinity' : code === 'done' ? 'check' : code === 'paused' ? 'pause' : 'circle';
  return html`<div class="gp-kw-mark" data-key="${it.key}" data-code="${code}" data-quiet="${it.quiet}" data-testid="kw-mark">${icon(ico, 11)}<span>${text}</span></div>`;
}

/** Requests that wait for the person (approvals, questions), at the room's end. */
function pendingHtml(view, g) {
  const pend = openPending(view.persistent);
  if (!pend.length) return '';
  const nameOf = (id) => g.members.find((m) => m.id === id)?.name || id;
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

/** "While you were away": what happened, and the way back. */
function awayHtml(a, view, g) {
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
      <button type="button" class="pp-ink is-sm" data-gp="kw-away-ok" data-gid="${g.id}" data-testid="kw-away-ok">${t('kw.away.dismiss')}</button>
    </div>
  </section>`;
}

const noteHtml = (it) => html`<div class="gp-note" data-key="${it.key}" data-level="${it.level}" data-quiet="${it.quiet}">${icon(it.level === 'error' ? 'x-circle' : 'info', 12)}<span>${it.note}</span></div>`;
const markHtml = (it) => html`<div class="gp-mark" data-key="${it.key}" data-quiet="${it.quiet}" data-testid="group-compacted"><span>${t('grp.room.compacted')}</span></div>`;

/**
 * The room's timeline: `rows` from `from` on (the window), grouped by thread;
 * the active thread ends with the typing line and the questions for you.
 * `earlier`: there is more above (a sentinel loads it). `only`: just that
 * thread's element (a streaming repaint). `quietTyping`: the typing line was
 * already up, so it doesn't enter again.
 */
export function roomFeedHtml(rows, from, { g, active, earlier, only = null, quietTyping = false, away = null }) {
  const shown = rows.slice(from);
  const segs = [];
  for (const r of shown) {
    if (segs[segs.length - 1]?.id !== r.seg) segs.push({ id: r.seg, rows: [] });
    segs[segs.length - 1].rows.push(r);
  }
  // The active thread is at the end even before it has rows of its own.
  if (active && segs[segs.length - 1]?.id !== active.id) segs.push({ id: active.id, rows: [] });
  let prev = null;
  const body = segs.map((s) => {
    if (only && s.id !== only) {
      prev = s.rows[s.rows.length - 1] || prev;
      return '';
    }
    const parts = s.rows.map((it) => {
      let out;
      if (it.day || it.gap) out = dayHtml(it);
      else if (it.me) out = meHtml(it, g);
      else if (it.say) {
        const first = !prev?.say || prev.say.id !== it.say.id || prev.to?.id !== it.to?.id || !!prev.ask !== !!it.ask || (it.t && prev.t && it.t - prev.t >= GAP);
        out = sayHtml(it, first, g);
      } else if (it.mark) out = markHtml(it);
      else if (it.wake) out = wakeHtml(it, active);
      else if (it.rest) out = restHtml(it);
      else if (it.quietN) out = quietHtml(it, active);
      else if (it.persist) out = persistMarkHtml(it);
      else if (it.answered) out = answeredHtml({ key: it.key, who: it.who?.name || '', rows: it.rows, note: it.note });
      else out = noteHtml(it);
      prev = it;
      return out;
    });
    const live = active?.id === s.id;
    return html`<div class="gp-thread" data-key="th-${s.id}" data-thread="${s.id}">
      ${parts}
      ${live && away ? awayHtml(away, active, g) : ''}
      ${live ? typingHtml(active, g, quietTyping) : ''}
      ${live && active.questions?.length ? html`<div class="gp-asks" data-key="asks">${questionsHtml(active, 'room')}</div>` : ''}
      ${live && openPending(active.persistent).length ? html`<div class="gp-asks" data-key="kw-asks">${pendingHtml(active, g)}</div>` : ''}
    </div>`;
  });
  if (only) return html`${body}`;
  return html`${earlier ? html`<button type="button" class="pr-earlier gp-earlier" data-gp="earlier" data-key="earlier" data-testid="group-earlier">${t('chat.earlier')}</button>` : ''}${body}`;
}

/** After a morph: Markdown into the bubbles (skipped by it) and pictures, per thread. */
export function fillRoom(node, rows, g, viewOf) {
  if (!node) return;
  const src = new Map();
  for (const it of rows) if (it.mdKey && it.text) src.set(it.mdKey, { text: it.text, streaming: !!it.streaming });
  for (const el of node.querySelectorAll('[data-md]')) {
    const s = src.get(el.dataset.md);
    if (!s) continue;
    if (el._text !== s.text || el._streaming !== s.streaming) {
      renderMarkdown(el, s.text, { streaming: s.streaming });
      markMentions(el, g);
      el._text = s.text;
      el._streaming = s.streaming;
    }
  }
  for (const th of node.matches?.('.gp-thread[data-thread]') ? [node] : node.querySelectorAll('.gp-thread[data-thread]')) {
    const v = viewOf(th.dataset.thread);
    if (v) fillThumbs(th, v);
  }
}
