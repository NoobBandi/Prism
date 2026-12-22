//! Driving context compaction from the thread (needs a model call).

use prism_protocol::Event;

use super::{collect_text, Cancelled, Thread};
use crate::context::{self, compact as cc};

impl Thread {
    /// Compact the history. `forced` (Op::Compact / context overflow) always
    /// summarizes; otherwise trimming old tool outputs may be enough.
    /// Failures only emit warnings. `Err(Cancelled)` if interrupted.
    pub(crate) async fn compact(&mut self, forced: bool) -> Result<(), Cancelled> {
        let window = self.context_window();
        let before_est = {
            let req_est = self.full_request_estimate();
            self.current_context_estimate().max(req_est)
        };

        let mut msgs = self.rec.messages.clone();
        let protect = (window / 4).max(4_000);
        let trimmed = cc::trim_old_tool_outputs(&mut msgs, protect);
        let after_trim = self.request_estimate_for(&msgs);
        let target = window / 2;

        let mut changed = trimmed;
        if forced || after_trim > target {
            match cc::choose_boundary(&msgs, (window / 5).max(2_000)) {
                None => {
                    if !trimmed && forced {
                        self.warn("nothing to compact yet");
                    }
                }
                Some(boundary) => match self.summarize(&msgs[..boundary], window).await? {
                    Ok(summary) if !summary.trim().is_empty() => {
                        // A group's room still shows what the summary replaces.
                        self.archive_room(&msgs[..boundary]);
                        // The latest prompt that goes is kept as it was, with
                        // what came before it (a chat's; a room keeps its own).
                        // None in this part: what was kept before stays.
                        if self.group.is_none() && self.subagent.is_none() {
                            if let Some(at) = super::user_prompt_index(&self.rec.messages[..boundary], 0) {
                                self.rec.folded = self.rec.messages[..=at].to_vec();
                            }
                        }
                        let old_len = msgs.len();
                        msgs = cc::apply_summary(&msgs, boundary, &summary);
                        changed = true;
                        // Notices of the summarized turns go with them; the
                        // rest move with the turns they follow.
                        let head = msgs.len() - (old_len - boundary);
                        self.rec.notices.retain(|n| n.at >= boundary);
                        for n in &mut self.rec.notices {
                            n.at = n.at - boundary + head;
                        }
                        self.rec.shift_replies(boundary, head);
                        self.adjust = self.adjust.and_then(|(at, a)| (at >= boundary).then(|| (at - boundary + head, a)));
                    }
                    Ok(_) => self.warn("compaction summary was empty; kept history"),
                    Err(e) => self.warn(format!("compaction summary failed: {e}")),
                },
            }
        }
        if !changed {
            return Ok(());
        }
        self.rec.messages = msgs;
        let after = self.full_request_estimate();
        self.rec.context_tokens = after;
        self.msgs_at_usage = self.rec.messages.len();
        self.emit(Event::Compacted {
            tokens_before: before_est,
            tokens_after: after,
        });
        self.emit_token_usage();
        self.save();
        Ok(())
    }

    fn request_estimate_for(&self, msgs: &[prism_protocol::Message]) -> u64 {
        // System prompt + tool specs are roughly constant; estimate them once per call.
        let sys = super::prompt::system_prompt(&self.cwd, self.mode(), None);
        let tools = self.tools.specs(self.mode());
        context::estimate_request_tokens(Some(&sys), &tools, msgs)
    }

    pub(super) fn full_request_estimate(&self) -> u64 {
        self.request_estimate_for(&self.rec.messages)
    }

    /// Ask the model for a summary of `old`. Outer `Err` = cancelled.
    async fn summarize(
        &mut self,
        old: &[prism_protocol::Message],
        window: u64,
    ) -> Result<Result<String, String>, Cancelled> {
        let provider = match self.ensure_provider().await {
            Ok(p) => p,
            Err(e) => return Ok(Err(e.message)),
        };
        // Leave room for the summary itself: transcript ~50% of the window (~3 chars/token).
        let max_chars = ((window / 2) * 3).clamp(8_000, 1_500_000) as usize;
        let req = cc::summary_request(&self.rec.model, old, max_chars);
        let input_est = context::estimate_request_tokens(req.system.as_deref(), &[], &req.messages);
        match self.drive(collect_text(provider, req)).await? {
            Ok((text, usage)) => {
                let mut u = usage.unwrap_or_default();
                if u.input_tokens == 0 {
                    u.input_tokens = input_est;
                }
                if u.output_tokens == 0 {
                    u.output_tokens = context::estimate_text_tokens(&text);
                }
                self.rec.total_usage.add(&u);
                if let Some(c) = context::cost_usd(&u, self.model_info.as_ref()) {
                    self.cost = Some(self.cost.unwrap_or(0.0) + c);
                }
                Ok(Ok(text))
            }
            Err(e) => Ok(Err(e.to_string())),
        }
    }
}
