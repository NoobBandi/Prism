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
import { noteText } from './docs/names.js';
import { parseMessage, fileChipHtml, imageChipHtml } from './attachments.js';
import { folderLabel, isScratch } from './projects.js';
import { openPending } from './persist.js';
import { parseAnswer, answerRows, answeredHtml } from './ask-card.js';
import { partsGen } from './parts.js';
import { statsLine } from './reply-stats.js';
import { iconRowHtml, fillIcons } from './group-icon-chat.js';
import { openQuiet, openSig, restUntil, wakeHtml, restHtml, quietHtml, persistMarkHtml, pendingHtml, awayHtml, verificationFor, verificationHtml } from './persist-rows.js';

export { toggleOpen } from './persist-rows.js';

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
  // It worked in its own copy, and that is not in the work folder.
  const kept = a?.merge === 'kept';
  const aside = kept ? t('grp.room.aside') : '';
  if (st === 'failed' && kept && /^Its changes are NOT/.test(a.error || '')) return { note: t('grp.room.kept', { name: r.m?.name || r.key }) };
  if (st === 'failed') return { note: t('grp.room.failed', { name: r.m?.name || r.key, e: clip(a?.error || '', 140) }) + aside };
  if (st === 'refused') return { note: t('grp.room.refused', { name: r.m?.name || r.key, e: clip(whyNot(r.refused || '', view), 140) }) };
  if (st === 'stopped') return { note: t('grp.room.stopped', { name: r.m?.name || r.key }) + aside };
  if (st !== 'done' && st !== 'asking') return null;
  if (r.m?.kind === 'image') return { images: a?.images || [], text: '' };
  // Where the engine put its changes is told to the lead, not to you.
  const text = (a?.result || lastText(r.sub)?.text || '').replace(/\n+Merged into the work folder \([^\n]*\)\.[ \t]*/g, '').trim();
  return text ? { text } : null;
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
      out.push({ key: `${id}:k${b.id}`, persist: b.code, blocker: b.code === 'blocker' ? view.persistent?.blocker?.text || '' : '', t: b.at || 0 });
    } else if (b.kind === 'text' && wake) {
      if (b.text?.trim()) wake.notes.push(b.text.trim());
    } else if (b.kind === 'tool' && b.name === 'post' && b.args?.text) {
      out.push({ key: `${id}:p${b.id}`, say: lead, text: String(b.args.text), bell: !!b.args.notify, mdKey: `${id}:p${b.id}`, thread: id, block: b.id });
    } else if (b.kind === 'tool' && b.name === 'finish' && b.args?.summary && b.status !== 'error' && b.status !== 'running') {
      out.push({ key: `${id}:f${b.id}`, say: lead, text: String(b.args.summary), finish: true, evidence: b.args.evidence || '', verification: verificationFor(view.persistent, b.args.summary), mdKey: `${id}:f${b.id}`, thread: id, block: b.id });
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
    } else if (b.kind === 'text' && b.text?.trim() && !(b.done && isPass(b.text))) out.push({ key: `${id}:t${b.id}`, say: lead, text: b.text, streaming: !b.done, mdKey: `${id}:t${b.id}`, thread: id, block: b.id, stats: b.stats || null });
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
        else if (rep.images?.length || !isPass(rep.text)) out.push({ ...base, ask: st === 'asking', text: rep.text, images: rep.images, stats: lastText(r.sub)?.stats || null });
        // Its model takes fewer reference pictures than it was given.
        const [used, given] = r.a?.refs_used || [];
        if (given > used) out.push({ key: `${id}:n${b.id}-${r.key}-refs`, note: t('grp.room.refsUsed', { name: say.name, used, given }), level: 'warning' });
      }
    } else if (b.kind === 'notice' && (b.key === 'msg.summary' || b.key === 'notice.compacted')) {
      // Where the lead's memory was summarized: everything stays in the room.
      if (!out.length || !out[out.length - 1].mark) out.push({ key: `${id}:m${b.id}`, mark: true });
    } else if (b.kind === 'notice' && (b.level === 'error' || b.level === 'warning')) {
      // A wake's own warnings (the step limit) are part of its work.
      if (wake && b.level === 'warning' && !b.key?.startsWith('grp.')) continue;
      out.push({ key: `${id}:n${b.id}`, note: b.key ? t(b.key, b.vars?.names ? { ...b.vars, names: b.vars.names.split(', ').join(t('grp.listSep')) } : b.vars) : b.text, level: b.level });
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
    const sig = v?.loaded && !v.running ? `${v.blocks.length}|${v.assignments?.size || 0}|${v.questions?.length || 0}|${v.persistent?.wakes?.length || 0}|${v.persistent?.status || ''}|${openSig()}|${seg.th.cwd || ''}|${prev?.th.cwd ?? '-'}|${seg.th.created_at || ''}|${gs}|${partsGen}` : '';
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
    ${parsed.prompt ? html`<div class="gp-me-bubble pr-selectable">${noteText(parsed.prompt, (s) => mentionsHtml(s, g))}</div>` : ''}
    ${it.when ? html`<time class="gp-me-time">${hhmm(it.when)}</time>` : ''}
  </div>`;
}

function sayHtml(it, first, g) {
  const m = it.say || {};
  const to = it.to ? t(it.ask ? 'grp.room.asks' : 'grp.room.answers', { name: it.to.name }) : '';
  return html`<div class="gp-msg is-member" data-key="${it.key}" data-first="${first}" data-quiet="${it.quiet}" data-testid="group-say" data-who="${m.id || ''}" data-to="${it.to?.id || ''}" data-post="${!!it.bell}" data-finish="${!!it.finish}">
    ${first ? faceHtml(m, { size: 30, lead: m.id === g.lead, mark: !m.title }) : html`<span class="gp-msg-gap" aria-hidden="true"></span>`}
    <div class="gp-msg-body">
      ${first ? html`<div class="gp-msg-who"><b>${m.name || ''}</b>${m.title ? html`<span>${m.title}</span>` : ''}${to ? html`<span class="gp-msg-to" data-ask="${!!it.ask}">${to}</span>` : ''}</div>` : ''}
      <div class="gp-bubble-wrap">
        ${it.text ? html`<article class="gp-bubble pr-md pr-selectable" data-md="${it.mdKey}" data-morph="skip"></article>` : ''}
        ${it.images?.length
          ? html`<div class="gp-bubble is-pics"><div class="pr-gh-thumbs">${it.images.map((p) => html`<span class="pr-gh-thumb" data-thumb="${p}" data-morph="skip" title="${p}"><span class="pr-spin is-xs" aria-hidden="true"></span></span>`)}</div></div>`
          : ''}
        ${it.finish && it.evidence ? html`<p class="gp-kw-evidence">${icon('check-circle', 12)}<span>${t('kw.evidence', { text: clip(it.evidence, 220) })}</span></p>` : ''}
        ${it.finish ? verificationHtml(it.verification) : ''}
        ${it.streaming
          ? ''
          : html`<div class="gp-msg-meta">${it.when ? html`<time>${hhmm(it.when)}</time>` : ''}${it.bell ? html`<span class="gp-kw-bell" title="${t('kw.notified')}" aria-label="${t('kw.notified')}">${icon('bell', 11)}</span>` : ''}${it.stats ? statsLine(it.stats, { cls: 'gp-rstats', compact: true })?.tpl || '' : ''}</div>`}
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
    if (/^notes_/.test(n)) return t(/^notes_(search|read)$/.test(n) ? 'grp.room.doing.read' : 'grp.room.doing.write');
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
    const who = askersOf(view, lead);
    faces = facesHtml(who, { max: 3, size: 22 });
    words = t('grp.room.waitApprove', { name: namesOf(who) });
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

/** Whose steps wait for your approval: the members that asked, else the lead. */
function askersOf(view, lead) {
  const out = [];
  for (const req of view.approvals || []) {
    let m = lead;
    if (req.subagent) {
      const b = view.blocks.find((x) => x.kind === 'tool' && x.call_id === req.call_id);
      const id = Object.keys(b?.members || {}).find((k) => b.members[k].blocks.some((x) => x.kind === 'tool' && x.call_id === req.subagent.call_id));
      m = (id && memberOf(view, id)) || lead;
    }
    if (m && !out.includes(m)) out.push(m);
  }
  return out.length ? out : [lead].filter(Boolean);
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
export function roomFeedHtml(rows, from, { g, models = null, active, earlier, only = null, quietTyping = false, away = null }) {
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
      else if ('icon' in it) out = iconRowHtml(it, g, models, prev);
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
      ${live && away ? awayHtml(away, active, g.id) : ''}
      ${live ? typingHtml(active, g, quietTyping) : ''}
      ${live && active.questions?.length ? html`<div class="gp-asks" data-key="asks">${questionsHtml(active, 'room')}</div>` : ''}
      ${live && openPending(active.persistent).length ? html`<div class="gp-asks" data-key="kw-asks">${pendingHtml(active, (id) => g.members.find((m) => m.id === id)?.name || id)}</div>` : ''}
    </div>`;
  });
  if (only) return html`${body}`;
  return html`${earlier ? html`<button type="button" class="pr-earlier gp-earlier" data-gp="earlier" data-key="earlier" data-testid="group-earlier">${t('chat.earlier')}</button>` : ''}${body}`;
}

/** After a morph: Markdown into the bubbles (skipped by it) and pictures, per thread. */
export function fillRoom(node, rows, g, viewOf) {
  if (!node) return;
  fillIcons(node, rows, g);
  const src = new Map();
  for (const it of rows) if (it.mdKey && it.text) src.set(it.mdKey, { text: it.text, streaming: !!it.streaming });
  for (const el of node.querySelectorAll('[data-md]')) {
    const s = src.get(el.dataset.md);
    if (!s) continue;
    // Group rooms show members' words as written (no 台灣繁體 display).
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
