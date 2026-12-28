// The quiet line under an assistant reply: speed · total time · tool calls
// (and 「已自動續寫 N 次」 when the output limit cut the reply off and Prism
// continued it). The numbers come from the engine (TokenUsage.reply, kept on
// the message as Message.stats); while a reply streams the line shows a live
// estimate of its speed. The tooltip names each number, nothing more.
// Settings › 外觀 turns the line off (the continuation marker stays: it says
// something happened).

import { state } from './state.js';
import { html } from './util.js';
import { t } from './i18n.js';

/** Rough tokens in streamed text: CJK characters ~1 each, other text ~4 characters a token. */
export function estTokens(s) {
  let wide = 0;
  let other = 0;
  for (const ch of s || '') {
    if (ch.codePointAt(0) >= 0x2e80) wide++;
    else other++;
  }
  return wide + other / 4;
}

/** The setting 「顯示每則回覆的統計」 (on unless turned off). */
export const statsOn = () => state.prefs.replyStats !== false;

const secs = (ms) => (ms >= 100_000 ? Math.round(ms / 1000) : (ms / 1000).toFixed(1));
const rate = (r, round = false) => (r >= 100 || round ? Math.round(r) : r.toFixed(1)).toString();

/** The live speed of the reply being streamed (null until there is enough to say). */
export function liveRate(view) {
  if (!view?.liveStart) return null;
  const s = (Date.now() - view.liveStart) / 1000;
  if (s < 0.6 || !(view.liveTokens > 2)) return null;
  return view.liveTokens / s;
}

/** The numbers worth showing, in order: how fast, how long, which tools. */
function parts(s, compact = false) {
  const out = [];
  if (s.tokens_per_sec) out.push({ k: 'rate', label: t('rs.lRate'), text: t('rs.rate', { n: rate(s.tokens_per_sec, compact) }) });
  if (s.total_ms) out.push({ k: 'time', label: t('rs.lTime'), text: t('rs.secs', { n: secs(s.total_ms) }) });
  if (s.tool_calls) out.push({ k: 'tools', label: t('rs.lTools'), text: t('rs.tools', { n: s.tool_calls }) });
  return out;
}

/**
 * The same line as data, for a theme that draws it (parts.js); null when there
 * is nothing to show. `live`: the speed so far, while the reply streams.
 *   live      still streaming
 *   rate      tokens a second (null: not shown); rateText: the same, translated
 *   timeMs    total time (null: not shown); timeText: the same, translated
 *   tools, cont  tool calls and 「已自動續寫」, as words ('' for none)
 *   extra     those two as Prism's markup
 */
export function replyStatsProps(s, { live = null } = {}) {
  const on = statsOn();
  if (live != null) return on ? { live: true, rate: live, rateText: t('rs.liveRate', { n: rate(live) }), timeMs: null, timeText: '', tools: '', cont: '', extra: '' } : null;
  if (!s) return null;
  const by = Object.fromEntries((on ? parts(s) : []).map((p) => [p.k, p.text]));
  const cont = s.continuations ? t('rs.cont', { n: s.continuations }) : '';
  if (!by.rate && !by.time && !by.tools && !cont) return null;
  const extra = html`${by.tools ? html`${by.rate || by.time ? html`<i aria-hidden="true">·</i>` : ''}<span data-k="tools">${by.tools}</span>` : ''}${cont ? html`<span class="pr-rstats-cont" data-testid="reply-continued">${cont}</span>` : ''}`.s;
  return { live: false, rate: by.rate ? s.tokens_per_sec : null, rateText: by.rate || '', timeMs: by.time ? s.total_ms : null, timeText: by.time || '', tools: by.tools || '', cont, extra };
}

/** The tooltip's rows: a name and a number each (a tab between them). */
export function statsTip(s) {
  const rows = parts(s).map((p) => `${p.label}\t${p.k === 'tools' ? t('rs.times', { n: s.tool_calls }) : p.text}`);
  if (s.continuations) rows.push(`${t('rs.lCont')}\t${t('rs.times', { n: s.continuations })}`);
  return rows.join('\n');
}

/**
 * The line for a reply. `latest`: the conversation's newest reply (shown;
 * the others show on hover). `live`: the reply is streaming (a speed
 * estimate). Returns { tpl, k } (k changes only when what is shown does), or
 * null when there is nothing to show.
 */
export function statsLine(s, { latest = false, live = null, cls = 'pr-rstats', compact = false } = {}) {
  const on = statsOn();
  if (live != null) {
    if (!on) return null;
    const text = t('rs.liveRate', { n: rate(live) });
    return {
      k: `live|${text}`,
      tpl: html`<div class="${cls}" data-live="true" data-latest="true" data-testid="reply-stats-live" data-tip="${t('rs.tipTitle')}" data-tip-desc="${t('rs.tipLive')}"><span class="${cls}-dot" aria-hidden="true"></span><span>${text}</span></div>`,
    };
  }
  if (!s) return null;
  const cont = s.continuations ? t('rs.cont', { n: s.continuations }) : '';
  let items = on ? parts(s, compact) : [];
  // Beside a chat bubble (group rooms) there is room for one number: the
  // first (the speed); the tooltip has them all.
  if (compact) items = items.slice(0, 1);
  if (!items.length && !cont) return null;
  const tip = statsTip(s);
  const label = [...items.map((p) => p.text), cont].filter(Boolean).join(' · ');
  const k = `${label}|${latest}|${on}`;
  return {
    k,
    tpl: html`<div class="${cls}" data-latest="${latest}" data-only-cont="${!items.length}" data-testid="reply-stats" tabindex="0" role="note" aria-label="${`${t('rs.tipTitle')}: ${tip.replace(/\t/g, ' ').replace(/\n/g, ', ')}`}" data-tip="${t('rs.tipTitle')}" data-tip-desc="${tip}" data-tip-rows>
      ${items.map((p, i) => html`${i ? html`<i aria-hidden="true">·</i>` : ''}<span data-k="${p.k}">${p.text}</span>`)}
      ${cont ? html`<span class="${cls}-cont" data-testid="reply-continued">${cont}</span>` : ''}
    </div>`,
  };
}
