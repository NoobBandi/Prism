// A group conversation as a chat in the group's room: what you said (right),
// what the lead and the members say (left, each with its face) — their
// replies in the room and the reports of work handed to them — and the
// hand-offs as quiet lines between them. A reply that answers a teammate
// says so ("→ Lead"); a "(pass)" is no message. The work itself (reading
// files, commands, edits, thinking) is not shown: while the group works, one
// line under the last message says who is at it and roughly what they are
// doing, like a chat app's typing line. The full trace stays one click away
// in the ordinary conversation view.

import { html, fmtDuration } from './util.js';
import { icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { renderMarkdown } from './markdown.js';
import { faceHtml, facesHtml } from './faces.js';
import { rowsOf, stateOf, lastText, isAssign, memberOf, questionsHtml, fillThumbs, whyNot } from './groups.js';
import { mentionsHtml, markMentions } from './group-mention.js';

const clip = (s, n) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

const LIVE = new Set(['queued', 'working', 'waiting']);

/** The text a member is writing right now (its newest step is text). */
function liveText(sub) {
  const x = sub?.blocks?.[sub.blocks.length - 1];
  return x?.kind === 'text' && x.text?.trim() ? x : null;
}

/** "(pass)" or nothing: a member with nothing to add. */
const isPass = (s) => /^\s*[(（]?\s*(pass)?\s*[)）]?[.。]?\s*$/i.test(s || '');

/** A member's report, or why there is none. */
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

/**
 * The conversation as chat items: {me}, {say: speaker, text}, {hand}, {note}.
 * Tool calls, thinking and checkpoints are left out.
 */
function itemsOf(view, g) {
  const lead = memberOf(view, g.lead) || g.members.find((m) => m.id === g.lead) || null;
  const out = [];
  for (const b of view.blocks) {
    if (b.kind === 'user') out.push({ key: `u${b.id}`, me: true, b });
    else if (b.kind === 'text' && b.text?.trim() && !(b.done && isPass(b.text))) out.push({ key: `t${b.id}`, say: lead, text: b.text, streaming: !b.done, mdKey: `t${b.id}` });
    else if (isAssign(b)) {
      const rows = rowsOf(b, view);
      const fromOf = (r) => (r.a?.requester === 'user' ? { id: 'user', name: t('grp.you') } : memberOf(view, r.a?.requester) || lead);
      // Turns in the room are messages, not hand-offs: no line for them.
      for (const r of rows) if (!r.a?.room) out.push({ key: `h${b.id}-${r.key}`, hand: true, b, r, st: stateOf(r, b), from: fromOf(r) });
      for (const r of rows) {
        const st = stateOf(r, b);
        const say = r.m || { id: r.key, name: r.key };
        const to = r.a?.room && r.a.requester !== 'user' ? fromOf(r) : null;
        // A room reply shows while it is being written.
        if (r.a?.room && st === 'working') {
          const live = liveText(r.sub);
          if (live?.text?.trim() && !isPass(live.text)) out.push({ key: `r${b.id}-${r.key}`, say, to, text: live.text, streaming: true, mdKey: `r${b.id}-${r.key}`, a: r.a });
          continue;
        }
        const rep = reportOf(r, st, view);
        if (!rep) continue;
        if (rep.note) out.push({ key: `n${b.id}-${r.key}`, note: rep.note, level: 'warning' });
        else if (rep.images?.length || !isPass(rep.text)) out.push({ key: `r${b.id}-${r.key}`, say, to, text: rep.text, images: rep.images, mdKey: `r${b.id}-${r.key}`, a: r.a });
      }
    } else if (b.kind === 'notice' && (b.level === 'error' || b.level === 'warning')) {
      out.push({ key: `n${b.id}`, note: b.key ? t(b.key, b.vars) : b.text, level: b.level });
    }
  }
  return out;
}

function timeOf(ms) {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleTimeString(getLang(), { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function meHtml(it, g) {
  const b = it.b;
  const pics = b.imageMeta?.length || b.images?.length || 0;
  return html`<div class="gp-me" data-key="${it.key}" data-testid="group-me">
    <div class="gp-me-bubble pr-selectable">${mentionsHtml(b.text, g)}${pics ? html`<span class="gp-me-pics">${icon('image', 12)}${t('grp.room.pics', { n: pics })}</span>` : ''}</div>
    ${b.at ? html`<time class="gp-me-time">${timeOf(b.at)}</time>` : ''}
  </div>`;
}

function sayHtml(it, first, g) {
  const m = it.say || {};
  return html`<div class="gp-msg is-member" data-key="${it.key}" data-first="${first}" data-testid="group-say" data-who="${m.id || ''}">
    ${first ? faceHtml(m, { size: 30, lead: m.id === g.lead }) : html`<span class="gp-msg-gap" aria-hidden="true"></span>`}
    <div class="gp-msg-body">
      ${first ? html`<div class="gp-msg-who"><b>${m.name || ''}</b>${m.title ? html`<span>${m.title}</span>` : ''}${it.to ? html`<span class="gp-msg-to">${t('grp.room.answers', { name: it.to.name })}</span>` : ''}</div>` : ''}
      <div class="gp-bubble-wrap">
        ${it.text ? html`<article class="gp-bubble pr-md pr-selectable" data-md="${it.mdKey}" data-morph="skip"></article>` : ''}
        ${it.images?.length
          ? html`<div class="gp-bubble is-pics"><div class="pr-gh-thumbs">${it.images.map((p) => html`<span class="pr-gh-thumb" data-thumb="${p}" data-morph="skip" title="${p}"><span class="pr-spin is-xs" aria-hidden="true"></span></span>`)}</div></div>`
          : ''}
      </div>
    </div>
  </div>`;
}

function handHtml(it) {
  const { r, st, from } = it;
  const brief = r.a?.brief || it.b.args?.brief || '';
  return html`<div class="gp-hand" data-key="${it.key}" data-state="${st}" data-testid="group-hand" title="${brief}">
    ${from && from.id !== 'user' ? faceHtml(from, { size: 16 }) : ''}<b>${from?.name || ''}</b>
    <span class="gp-hand-verb">${t('grp.room.handTo')}</span>
    ${r.m ? faceHtml(r.m, { size: 16, state: st === 'working' ? 'working' : '' }) : ''}<b>${r.m?.name || r.key}</b>
    ${brief ? html`<span class="gp-hand-brief">${clip(brief, 72)}</span>` : html`<span class="gp-hand-brief"></span>`}
    <span class="gp-hand-st" data-live="${LIVE.has(st)}">${t(`grp.st.${st}`)}</span>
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

/** The typing line while the group works; '' when nothing needs saying. */
function typingHtml(view, g) {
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
      busy.push(r.m);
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
    const names = busy.map((m) => m.name).join(t('grp.listSep'));
    words = t(talking ? 'grp.room.membersReply' : 'grp.room.membersWork', { names });
  } else {
    faces = faceHtml(lead, { size: 22 });
    words = t('grp.room.leadDoing', { name: lead?.name || '', what: doing(last) });
  }
  const secs = Math.max(0, Math.round((Date.now() - (view.turnStartedAt || Date.now())) / 1000));
  return html`<div class="gp-typing" data-key="typing" data-testid="group-typing" data-wait="${!!awaiting}">
    ${faces}
    <span class="gp-dots" aria-hidden="true"><i></i><i></i><i></i></span>
    <span class="gp-typing-text">${words}</span>
    ${secs >= 2 ? html`<time>${fmtDuration(secs * 1000)}</time>` : ''}
    <button type="button" class="gp-typing-full" data-gp="full" data-thread="${view.id}" data-testid="group-full">${t('grp.room.seeWork')}${icon('chevron-right', 11)}</button>
  </div>`;
}

/** The conversation's messages, the typing line and any questions for you. */
export function roomConvHtml(view, g) {
  const items = itemsOf(view, g);
  let prev = null;
  const parts = items.map((it) => {
    let out;
    if (it.me) out = meHtml(it, g);
    else if (it.say) out = sayHtml(it, prev?.say?.id !== it.say.id || !!prev?.hand || !!prev?.note || prev?.to?.id !== it.to?.id, g);
    else if (it.hand) out = handHtml(it);
    else out = html`<div class="gp-note" data-key="${it.key}" data-level="${it.level}">${icon(it.level === 'error' ? 'x-circle' : 'info', 12)}<span>${it.note}</span></div>`;
    prev = it;
    return out;
  });
  return html`<div class="gp-thread" data-key="th-${view.id}">
    ${parts}
    ${typingHtml(view, g)}
    ${view.questions?.length ? html`<div class="gp-asks" data-key="asks">${questionsHtml(view)}</div>` : ''}
  </div>`;
}

/** Sources of the Markdown bubbles, by data-md key. */
function sources(view, g) {
  const map = new Map();
  for (const it of itemsOf(view, g)) if (it.mdKey && it.text) map.set(it.mdKey, { text: it.text, streaming: !!it.streaming });
  return map;
}

/** After a morph: Markdown into the bubbles (skipped by it) and pictures. */
export function fillRoom(node, view, g) {
  if (!node) return;
  const src = sources(view, g);
  for (const el of node.querySelectorAll('[data-md]')) {
    const s = src.get(el.dataset.md);
    if (!s) continue;
    const key = `${s.streaming ? 1 : 0}${s.text}`;
    if (el._src !== key) {
      renderMarkdown(el, s.text, { streaming: s.streaming });
      markMentions(el, g);
      el._src = key;
    }
  }
  fillThumbs(node, view);
}
