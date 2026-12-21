//! One assistant reply beyond a single request: timing it (time to first
//! token, decode speed), continuing it when the output limit cut it off in
//! the middle of its text, and fitting each request's output budget to the
//! model's limit and the context left.
//!
//! ## Continuing a cut-off reply
//! When a reply stops with `MaxTokens` while writing text (no tool calls),
//! the engine sends the partial text back and asks the model to go on where
//! it stopped: servers that continue the final assistant message (vLLM
//! `continue_final_message`) get it as the last message, every other one a
//! short user nudge after it. The continuation is merged into the same
//! message (a repeat of the cut-off end is dropped), at most
//! [`MAX_CONTINUATIONS`] times per reply. Each continuation is a request of
//! its own for cost, group budgets and Keep-working caps.
//!
//! Tool calls the limit cut off (incomplete JSON) are never run: the model is
//! told to split the work, and the rest of the turn gets a larger output
//! budget once when the model allows one (see `turn.rs`).

use std::sync::Arc;

use prism_protocol::{Event, Message, ModelRequest, Part, ReplyStats, StopReason, TurnEndReason, Usage};

use super::turn::{Assembler, StepOutcome};
use super::Thread;
use crate::context;
use crate::provider::{Provider, ProviderError};

/// Automatic continuations of one reply the output limit cut off, at most.
pub(crate) const MAX_CONTINUATIONS: u32 = 3;

/// The user message that asks a model to go on with a reply the output limit
/// cut off (servers that can't continue the final message themselves).
pub(crate) const CONTINUE_NUDGE: &str = "<system-reminder>Your previous reply was cut off by the output token limit. Continue it exactly where it stopped: start with the very next characters (even in the middle of a word or a sentence), do not repeat anything already written, and add no preamble or comment.</system-reminder>";

/// Result of a tool call whose arguments the output limit cut off (never run).
pub(crate) const CUT_OFF_CALL: &str = "This tool call was not run: the output token limit cut off its arguments (the JSON is incomplete). Do the work in smaller steps so each call fits, e.g. write a large file in several parts or make several smaller edits.";

/// Continuation text is held until this many characters arrived, to drop
/// what the model repeated from the end of the cut-off reply.
pub(super) const OVERLAP_WINDOW: usize = 96;
/// Shortest repeat that is dropped (CJK characters count twice).
const MIN_OVERLAP_WEIGHT: usize = 6;
/// Smallest output budget a request is clamped to.
const MIN_OUTPUT_TOKENS: u64 = 512;

/// When one streamed model step started, saw its first delta and ended
/// (tokio's clock, so tests can run it on paused time).
#[derive(Debug, Clone, Copy)]
pub(crate) struct StepTiming {
    pub(crate) started: tokio::time::Instant,
    /// The first delta of any kind (text, reasoning, a tool call).
    pub(crate) first_token: Option<tokio::time::Instant>,
    /// The first delta of visible text.
    pub(crate) first_text: Option<tokio::time::Instant>,
    pub(crate) ended: tokio::time::Instant,
}

impl StepTiming {
    pub(super) fn start() -> Self {
        let now = tokio::time::Instant::now();
        Self { started: now, first_token: None, first_text: None, ended: now }
    }
}

/// Adds up the requests of one reply (the first, then its continuations).
#[derive(Debug, Clone)]
pub(crate) struct ReplyAcc {
    started: tokio::time::Instant,
    ended: tokio::time::Instant,
    first_token: Option<std::time::Duration>,
    first_text: Option<std::time::Duration>,
    input_tokens: u64,
    output_tokens: u64,
    decode: std::time::Duration,
    pub(crate) continuations: u32,
}

impl ReplyAcc {
    /// The reply's first request.
    pub(crate) fn new(t: &StepTiming, usage: &Usage) -> Self {
        let mut acc = Self {
            started: t.started,
            ended: t.started,
            first_token: t.first_token.map(|f| f - t.started),
            first_text: t.first_text.map(|f| f - t.started),
            input_tokens: usage.input_tokens,
            output_tokens: 0,
            decode: std::time::Duration::ZERO,
            continuations: 0,
        };
        acc.add(t, usage);
        acc
    }

    /// One more request of the reply (the first one too, from `new`).
    pub(crate) fn add(&mut self, t: &StepTiming, usage: &Usage) {
        self.ended = t.ended;
        self.output_tokens += usage.output_tokens;
        self.decode += t.ended - t.first_token.unwrap_or(t.started);
    }

    pub(crate) fn finish(&self, message: &Message) -> ReplyStats {
        let ms = |d: std::time::Duration| d.as_millis() as u64;
        ReplyStats {
            first_token_ms: self.first_token.map(ms),
            first_text_ms: self.first_text.map(ms),
            total_ms: ms(self.ended - self.started),
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            tokens_per_sec: ReplyStats::decode_rate(self.output_tokens, None, ms(self.decode)),
            tool_calls: message.tool_calls().count() as u32,
            continuations: self.continuations,
        }
    }
}

/// A continuation request: the end of the cut-off text (to drop a repeat)
/// and whether the server continues the final message itself.
#[derive(Debug, Clone)]
pub(super) struct ContinueCtx {
    pub(super) tail: String,
    pub(super) prefill: bool,
}

/// A finished reply: merged with its continuations, and how the turn must
/// end when a continuation was stopped (interrupt, error, a Keep-working cap).
pub(super) struct Reply {
    pub(super) message: Message,
    pub(super) stop: Option<StopReason>,
    pub(super) stats: ReplyStats,
    pub(super) end: Option<TurnEndReason>,
}

/// The reply was cut off by the output limit while writing text (no tool
/// calls): it can go on where it stopped.
pub(crate) fn continuable(m: &Message) -> bool {
    m.tool_calls().next().is_none() && !m.text().trim().is_empty()
}

/// Weight of a repeat: CJK and other wide characters count twice.
fn overlap_weight(s: &str) -> usize {
    s.chars().map(|c| if (c as u32) >= 0x2E80 { 2 } else { 1 }).sum()
}

/// `cont` without what it repeats from the end of `tail` (the longest
/// prefix of `cont` that `tail` ends with, when it is long enough to be a
/// repeat and not a coincidence).
pub(crate) fn trim_overlap(tail: &str, cont: &str) -> String {
    let mut best = 0;
    for (i, c) in cont.char_indices() {
        let end = i + c.len_utf8();
        let head = &cont[..end];
        if overlap_weight(head) >= MIN_OVERLAP_WEIGHT && tail.ends_with(head) {
            best = end;
        }
    }
    cont[best..].to_string()
}

/// The last `n` characters of `s`.
pub(super) fn tail_chars(s: &str, n: usize) -> String {
    let count = s.chars().count();
    s.chars().skip(count.saturating_sub(n)).collect()
}

/// Merge a continuation into the reply it continues: its text goes on the
/// reply's last text, its tool calls (with the reasoning they need) after
/// it. The provider's own copy of the first part no longer matches, so it
/// goes; the continuation's other reasoning isn't kept (not shown either).
pub(crate) fn merge_continuation(message: &mut Message, more: Message) {
    message.parts.retain(|p| !matches!(p, Part::Native { .. }));
    let has_calls = more.tool_calls().next().is_some();
    let mut text = String::new();
    let mut rest = Vec::new();
    for p in more.parts {
        match p {
            Part::Text { text: t } => text.push_str(&t),
            Part::Reasoning { .. } if has_calls => rest.push(p),
            Part::ToolCall { .. } => rest.push(p),
            _ => {}
        }
    }
    if !text.is_empty() {
        let last = message.parts.iter_mut().rev().find_map(|p| match p {
            Part::Text { text } => Some(text),
            _ => None,
        });
        match last {
            Some(t) => t.push_str(&text),
            None => message.parts.push(Part::Text { text }),
        }
    }
    message.parts.extend(rest);
}

/// A request's usage: what the provider reported, estimates where it said nothing.
pub(crate) fn usage_or_estimate(usage: Option<Usage>, input_estimate: u64, output_estimate: u64) -> Usage {
    let mut last = usage.unwrap_or_default();
    if last.input_tokens == 0 {
        last.input_tokens = input_estimate;
    }
    if last.output_tokens == 0 {
        last.output_tokens = output_estimate;
    }
    last
}


impl Thread {
    /// The request that continues the cut-off reply `partial`: the same
    /// request with the partial text after it, then either nothing (the
    /// server continues the final message) or a short user nudge.
    pub(super) fn continuation_request(&self, partial: &Message, prefill: bool) -> ModelRequest {
        let mut req = self.build_request();
        req.messages.push(Message::assistant_text(partial.text()));
        if prefill {
            req.continue_final = true;
        } else {
            req.messages.push(Message::user_text(CONTINUE_NUDGE));
        }
        req
    }

    /// The model's output limit, when known.
    pub(super) fn model_limit(&self) -> Option<u64> {
        self.model_info.as_ref().and_then(|m| m.max_output_tokens).filter(|&n| n > 0)
    }

    /// Tokens left for the answer once the prompt is in, when the context
    /// window is really known (not Prism's fallback guess). Estimates run
    /// low on some text, so a margin is kept.
    pub(super) fn room_for_output(&self, prompt_estimate: u64) -> Option<u64> {
        let info = self.model_info.as_ref()?;
        let window = info.context_window.filter(|&w| w > 0)?;
        if info.context_source.as_deref() == Some("default") {
            return None;
        }
        Some(window.saturating_sub(prompt_estimate + prompt_estimate / 10 + 256))
    }

    /// `max` clamped to what fits in the context after the prompt, so a
    /// server with a small window (vLLM `max_model_len`) isn't asked for
    /// more than it can give.
    pub(super) fn fit_max_tokens(&self, max: Option<u32>, prompt_estimate: u64) -> Option<u32> {
        let max = max?;
        Some(match self.room_for_output(prompt_estimate) {
            Some(room) => (max as u64).min(room.max(MIN_OUTPUT_TOKENS)) as u32,
            None => max,
        })
    }

    /// A larger budget than `used` for a retry after a tool call was cut
    /// off: double, within the model's limit. None: no larger one.
    pub(super) fn bigger_max_tokens(&self, used: Option<u32>) -> Option<u32> {
        const CEIL: u64 = 65_536;
        let limit = self.model_limit().unwrap_or(CEIL).min(CEIL);
        let base = used.map(u64::from).unwrap_or(8_192);
        let want = (base * 2).min(limit);
        (want > used.map(u64::from).unwrap_or(0)).then_some(want as u32)
    }

    /// [`Self::account_usage`] plus the group's and Keep working's spend.
    pub(super) fn account_request(&mut self, last: Usage, reply: Option<ReplyStats>) {
        let cost_before = self.cost.unwrap_or(0.0);
        self.account_usage(last, reply);
        self.group_step(cost_before);
    }

    /// Account the reply's first request and continue it while the output
    /// limit cut it off in the middle of its text (at most
    /// [`MAX_CONTINUATIONS`] times). Each continuation is a request of its
    /// own: Keep-working caps are checked before it, its usage counts for
    /// cost and budgets. The reply's numbers go out with the last request's
    /// usage.
    pub(super) async fn finish_reply(
        &mut self,
        provider: &Arc<dyn Provider>,
        mut message: Message,
        usage: Option<Usage>,
        mut stop: Option<StopReason>,
        timing: StepTiming,
        req_estimate: u64,
    ) -> Reply {
        let first = usage_or_estimate(usage, req_estimate, context::estimate_message_tokens(&message));
        let mut acc = ReplyAcc::new(&timing, &first);
        let mut pending = Some(first);
        let mut end = None;
        while stop == Some(StopReason::MaxTokens) && continuable(&message) && acc.continuations < MAX_CONTINUATIONS {
            if let Some(u) = pending.take() {
                self.account_request(u, None);
            }
            // Stopped before the next continuation: the reply ends here.
            if self.cancel.is_cancelled() {
                end = Some(TurnEndReason::Interrupted);
                break;
            }
            let mut prefill = provider.continues_final_message() && !self.prefill_refused;
            let mut req = self.continuation_request(&message, prefill);
            let est = context::estimate_request_tokens(req.system.as_deref(), &req.tools, &req.messages);
            req.max_output_tokens = self.fit_max_tokens(req.max_output_tokens, est);
            if let Some(e) = self.persist_preflight(est) {
                end = Some(e);
                break;
            }
            acc.continuations += 1;
            let tail = tail_chars(&message.text(), 400);
            let mut outcome = self.stream_step(provider.clone(), req, Some(ContinueCtx { tail: tail.clone(), prefill })).await;
            // A server whose chat template can't continue the final message:
            // ask in words instead (and from now on).
            if prefill && matches!(&outcome, StepOutcome::Failed { error: ProviderError::Http { status: 400 | 422, .. }, partial: None }) {
                self.prefill_refused = true;
                prefill = false;
                let mut req = self.continuation_request(&message, prefill);
                req.max_output_tokens = self.fit_max_tokens(req.max_output_tokens, est);
                outcome = self.stream_step(provider.clone(), req, Some(ContinueCtx { tail, prefill })).await;
            }
            match outcome {
                StepOutcome::Done { message: more, usage, stop: s, timing } => {
                    let u = usage_or_estimate(usage, est, context::estimate_message_tokens(&more));
                    acc.add(&timing, &u);
                    merge_continuation(&mut message, more);
                    stop = s;
                    pending = Some(u);
                }
                StepOutcome::Cancelled { partial } => {
                    // What streamed counts on estimates (the provider never
                    // said); nothing streamed, nothing to count.
                    if let Some(p) = partial {
                        let out = context::estimate_message_tokens(&p);
                        merge_continuation(&mut message, p);
                        pending = Some(usage_or_estimate(None, est, out));
                    }
                    end = Some(TurnEndReason::Interrupted);
                    break;
                }
                StepOutcome::Failed { error, partial } => {
                    let out = partial.as_ref().map(context::estimate_message_tokens).unwrap_or(0);
                    if let Some(p) = partial {
                        merge_continuation(&mut message, p);
                    }
                    if out > 0 {
                        pending = Some(usage_or_estimate(None, est, out));
                    }
                    let info = crate::provider::contextualize(
                        error.info(),
                        &self.rec.provider,
                        self.services.provider_config(&self.rec.provider).as_ref(),
                    );
                    self.turn_error(error.to_string(), info);
                    end = Some(TurnEndReason::Error);
                    break;
                }
            }
        }
        let stats = acc.finish(&message);
        match pending {
            Some(u) => self.account_request(u, Some(stats.clone())),
            None => self.emit_token_usage_with(Some(stats.clone())),
        }
        Reply { message, stop, stats, end }
    }

    /// Visible text of a step: to the reply and the UI, except that the
    /// start of a continuation is held back until it can be checked for a
    /// repeat of the cut-off text (`held`; see [`trim_overlap`]).
    pub(super) fn step_text(&self, asm: &mut Assembler, held: &mut Option<String>, tail: &str, text: String, flush: bool) {
        let text = match held {
            Some(buf) => {
                buf.push_str(&text);
                if !flush && buf.chars().count() < OVERLAP_WINDOW {
                    return;
                }
                let out = trim_overlap(tail, buf);
                *held = None;
                out
            }
            None => text,
        };
        if !text.is_empty() {
            asm.text(&text);
            self.emit(Event::TextDelta { delta: text });
        }
    }

}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_repeat_of_the_tail_is_dropped_only_when_long_enough() {
        assert_eq!(trim_overlap("over the la", "the lazy dog"), "zy dog");
        assert_eq!(trim_overlap("jumps over th", "e lazy dog"), "e lazy dog");
        // Too short to be more than a coincidence.
        assert_eq!(trim_overlap("a cat", "cat sat"), "cat sat");
        // CJK counts twice: three characters are a repeat.
        assert_eq!(trim_overlap("今天天氣很好，我們去", "我們去公園吧"), "公園吧");
        assert_eq!(trim_overlap("", "anything"), "anything");
        assert_eq!(trim_overlap("same text here", "same text here"), "");
    }

    #[test]
    fn a_continuation_merges_into_the_last_text_and_drops_the_native_copy() {
        let mut m = Message::new(
            prism_protocol::Role::Assistant,
            vec![
                Part::Reasoning { text: "think".into(), signature: Some("sig".into()) },
                Part::Text { text: "Hello wor".into() },
                Part::Native { provider: "anthropic".into(), origin: "h".into(), content: serde_json::json!([]) },
            ],
        );
        let more = Message::new(
            prism_protocol::Role::Assistant,
            vec![Part::Reasoning { text: "more thinking".into(), signature: None }, Part::Text { text: "ld!".into() }],
        );
        merge_continuation(&mut m, more);
        assert_eq!(m.text(), "Hello world!");
        assert_eq!(m.parts.len(), 2, "native copy and the continuation's reasoning gone: {:?}", m.parts);
        // Tool calls of a continuation come after, with the reasoning they need.
        let calls = Message::new(
            prism_protocol::Role::Assistant,
            vec![
                Part::Reasoning { text: "r".into(), signature: Some("s2".into()) },
                Part::ToolCall { id: "c1".into(), name: "read_file".into(), arguments: serde_json::json!({}) },
            ],
        );
        merge_continuation(&mut m, calls);
        assert!(matches!(m.parts.last(), Some(Part::ToolCall { .. })));
        assert!(matches!(m.parts[m.parts.len() - 2], Part::Reasoning { .. }));
        assert!(!continuable(&m));
    }

    /// The reply's numbers on a fake clock: instants built by hand.
    #[test]
    fn reply_numbers_add_up_over_continuations() {
        let t0 = tokio::time::Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let first = StepTiming { started: t0, first_token: Some(at(800)), first_text: Some(at(1_300)), ended: at(3_300) };
        let usage = |i: u64, o: u64| Usage { input_tokens: i, output_tokens: o, ..Default::default() };
        let mut acc = ReplyAcc::new(&first, &usage(1_000, 200));
        let m = Message::assistant_text("x");
        let s = acc.finish(&m);
        assert_eq!(s.first_token_ms, Some(800));
        assert_eq!(s.first_text_ms, Some(1_300));
        assert_eq!(s.total_ms, 3_300);
        assert_eq!((s.input_tokens, s.output_tokens), (1_000, 200));
        // 200 tokens over the 2.5 s after the first token.
        assert_eq!(s.tokens_per_sec, Some(80.0));
        // A continuation: 100 more tokens, decoding 1 s after its own first token.
        let cont = StepTiming { started: at(3_400), first_token: Some(at(3_900)), first_text: Some(at(3_900)), ended: at(4_900) };
        acc.add(&cont, &usage(1_250, 100));
        acc.continuations = 1;
        let s = acc.finish(&m);
        assert_eq!(s.total_ms, 4_900);
        assert_eq!(s.output_tokens, 300);
        assert_eq!(s.input_tokens, 1_000, "the first request's prompt");
        assert_eq!(s.tokens_per_sec, Some(300.0 / 3.5));
        assert_eq!(s.continuations, 1);
        // Nothing streamed (an empty reply): no speed.
        let empty = StepTiming { started: t0, first_token: None, first_text: None, ended: at(20) };
        assert_eq!(ReplyAcc::new(&empty, &usage(10, 0)).finish(&m).tokens_per_sec, None);
    }
}
