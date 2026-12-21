// The quiet line under an assistant reply: output tokens · total time ·
// decode speed · time to first token · tool calls (and 「已自動續寫 N 次」
// when the output limit cut the reply off and Prism continued it). The
// numbers come from the engine (TokenUsage.reply, kept on the message as
// Message.stats); while a reply streams the line shows a live estimate of
// its speed. A tooltip explains each number. Settings › 外觀 turns the
// line off (the continuation marker stays: it says something happened).

import { state } from './state.js';
import { html } from './util.js';
import { t, getLang } from './i18n.js';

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

const nf = () => new Intl.NumberFormat(getLang() === 'en' ? 'en-US' : 'zh-TW');
const secs = (ms) => (ms >= 100_000 ? Math.round(ms / 1000) : (ms / 1000).toFixed(1));
const rate = (r, round = false) => (r >= 100 || round ? Math.round(r) : r.toFixed(1)).toString();

/** The live speed of the reply being streamed (null until there is enough to say). */
export function liveRate(view) {
  if (!view?.liveStart) return null;
  const s = (Date.now() - view.liveStart) / 1000;
  if (s < 0.6 || !(view.liveTokens > 2)) return null;
  return view.liveTokens / s;
}

/** The parts of the line, in order. */
function parts(s, compact = false) {
  const out = [];
  const n = nf();
  if (s.output_tokens) out.push({ k: 'tokens', text: t('rs.tokens', { n: n.format(s.output_tokens) }) });
  if (s.total_ms) out.push({ k: 'time', text: t('rs.secs', { n: secs(s.total_ms) }) });
  if (s.tokens_per_sec) out.push({ k: 'rate', text: t('rs.rate', { n: rate(s.tokens_per_sec, compact) }) });
  if (s.first_token_ms != null) out.push({ k: 'ttft', text: t('rs.ttft', { n: secs(s.first_token_ms) }) });
  if (s.tool_calls) out.push({ k: 'tools', text: t('rs.tools', { n: s.tool_calls }) });
  return out;
}

/** The tooltip: one sentence per number (what it is, and what a bad value usually means). */
export function statsTip(s) {
  const n = nf();
  const lines = [];
  if (s.output_tokens) lines.push(t(s.continuations ? 'rs.tipTokensCont' : 'rs.tipTokens', { n: n.format(s.output_tokens) }));
  if (s.input_tokens) lines.push(t('rs.tipInput', { n: n.format(s.input_tokens) }));
  if (s.total_ms) lines.push(t('rs.tipTime', { n: secs(s.total_ms) }));
  if (s.tokens_per_sec) lines.push(t('rs.tipRate', { n: rate(s.tokens_per_sec) }));
  if (s.first_token_ms != null) lines.push(t('rs.tipTtft', { n: secs(s.first_token_ms) }));
  if (s.first_text_ms != null && s.first_token_ms != null && s.first_text_ms - s.first_token_ms >= 300) lines.push(t('rs.tipText', { n: secs(s.first_text_ms) }));
  if (s.tool_calls) lines.push(t('rs.tipTools', { n: s.tool_calls }));
  if (s.continuations) lines.push(t('rs.tipCont', { n: s.continuations }));
  return lines.join('\n');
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
  // speed (else the tokens); the tooltip has them all.
  if (compact) items = items.filter((p) => p.k === 'rate').concat(items.filter((p) => p.k === 'tokens')).slice(0, 1);
  if (!items.length && !cont) return null;
  const tip = statsTip(s);
  const label = [...items.map((p) => p.text), cont].filter(Boolean).join(' · ');
  const k = `${label}|${latest}|${on}`;
  return {
    k,
    tpl: html`<div class="${cls}" data-latest="${latest}" data-only-cont="${!items.length}" data-testid="reply-stats" tabindex="0" role="note" aria-label="${`${t('rs.tipTitle')}: ${tip.replace(/\n/g, ' ')}`}" data-tip="${t('rs.tipTitle')}" data-tip-desc="${tip}" data-tip-wide>
      ${cont ? html`<span class="${cls}-cont" data-testid="reply-continued">${cont}</span>` : ''}
      ${items.map((p, i) => html`${i || cont ? html`<i aria-hidden="true">·</i>` : ''}<span data-k="${p.k}">${p.text}</span>`)}
    </div>`,
  };
}
