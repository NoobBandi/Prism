//! A reply beyond one request: automatic continuation of a reply the output
//! limit cut off, cut-off tool calls, the reply's stats (time to first token,
//! speed, tokens, tool calls), and the per-model request settings (sampling,
//! extra system prompt, output budget) reaching the request.

mod agent_support;

use std::collections::BTreeMap;

use agent_support::*;
use prism_engine::config::{Config, ModelOverride, PromptPreset, ProviderConfig, ProviderKind};
use prism_engine::protocol::*;

fn cut(text: &str) -> Vec<StreamEvent> {
    vec![
        StreamEvent::TextDelta { text: text.into() },
        StreamEvent::Usage { usage: Usage { input_tokens: 100, output_tokens: 10, ..Default::default() } },
        StreamEvent::Done { stop_reason: StopReason::MaxTokens },
    ]
}

fn done(text: &str) -> Vec<StreamEvent> {
    vec![
        StreamEvent::TextDelta { text: text.into() },
        StreamEvent::Usage { usage: Usage { input_tokens: 120, output_tokens: 7, ..Default::default() } },
        StreamEvent::Done { stop_reason: StopReason::EndTurn },
    ]
}

fn last_assistant(rec: &ThreadRecord) -> &Message {
    rec.messages.iter().rev().find(|m| m.role == Role::Assistant).expect("an assistant message")
}

fn completes(evs: &[Event]) -> Vec<String> {
    evs.iter()
        .filter_map(|e| match e {
            Event::AssistantMessageComplete { text } => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn reply_stats(evs: &[Event]) -> Vec<ReplyStats> {
    evs.iter()
        .filter_map(|e| match e {
            Event::TokenUsage { reply: Some(r), .. } => Some(r.clone()),
            _ => None,
        })
        .collect()
}

/// Settings for the harness's provider `mock` / model `mock-model`.
fn config_with(o: ModelOverride, presets: Vec<PromptPreset>) -> Config {
    let mut cfg = Config::default();
    let mut overrides = BTreeMap::new();
    overrides.insert("mock-model".to_string(), o);
    cfg.providers.insert(
        "mock".into(),
        ProviderConfig { kind: ProviderKind::OpenaiCompat, base_url: "http://127.0.0.1:9/v1".into(), model_overrides: overrides, ..Default::default() },
    );
    cfg.system_prompts = presets;
    cfg
}

#[tokio::test]
async fn cut_off_text_is_continued_and_merged_into_one_message() {
    let mut h = start(vec![Step::Events(cut("Hello wor")), Step::Events(done("ld!"))], Opts::default());
    h.say("hi");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    // One message, merged; the UI got one text stream and one completion.
    assert_eq!(completes(&evs), vec!["Hello world!".to_string()]);
    let deltas: String = evs.iter().filter_map(|e| match e { Event::TextDelta { delta } => Some(delta.as_str()), _ => None }).collect();
    assert_eq!(deltas, "Hello world!");
    let rec = h.record();
    let m = last_assistant(&rec);
    assert_eq!(m.text(), "Hello world!");
    assert_eq!(rec.messages.iter().filter(|m| m.role == Role::Assistant).count(), 1);
    let stats = m.stats.as_ref().expect("stats saved on the message");
    assert_eq!(stats.continuations, 1);
    // The continuation request: the partial text, then the nudge.
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    let n = reqs[1].messages.len();
    assert_eq!(reqs[1].messages[n - 2].role, Role::Assistant);
    assert_eq!(reqs[1].messages[n - 2].text(), "Hello wor");
    assert_eq!(reqs[1].messages[n - 1].role, Role::User);
    assert!(reqs[1].messages[n - 1].text().contains("cut off by the output token limit"));
    assert!(!reqs[1].continue_final);
    // The nudge is not kept in the history.
    assert!(!rec.messages.iter().any(|m| m.text().contains("cut off by the output token limit")));
}

#[tokio::test]
async fn both_requests_count_for_usage_cost_and_the_reply() {
    let mut h = start(vec![Step::Events(cut("Part one, ")), Step::Events(done("part two."))], Opts::default());
    h.say("hi");
    let (evs, _) = h.until_turn_complete().await;
    // Every request is accounted (group budgets and Keep working read these).
    let usages = evs.iter().filter(|e| matches!(e, Event::TokenUsage { .. })).count();
    assert_eq!(usages, 2);
    let rec = h.record();
    assert_eq!(rec.total_usage.input_tokens, 220);
    assert_eq!(rec.total_usage.output_tokens, 17);
    // The reply's numbers come with the last request's usage.
    let r = reply_stats(&evs);
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].output_tokens, 17);
    assert_eq!(r[0].input_tokens, 100);
    assert_eq!(r[0].continuations, 1);
    // Cost counted both requests (prices 1 / 2 USD per Mtok in the harness).
    match evs.iter().rev().find_map(|e| match e { Event::TokenUsage { cost_usd, .. } => Some(*cost_usd), _ => None }) {
        Some(Some(c)) => assert!((c - (220.0 * 1.0 + 17.0 * 2.0) / 1e6).abs() < 1e-12, "{c}"),
        other => panic!("no cost: {other:?}"),
    }
}

#[tokio::test]
async fn at_most_three_continuations() {
    let steps = vec![Step::Events(cut("a1 ")), Step::Events(cut("a2 ")), Step::Events(cut("a3 ")), Step::Events(cut("a4 ")), Step::Events(done("never"))];
    let mut h = start(steps, Opts::default());
    h.say("go");
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert_eq!(h.provider.requests().len(), 4, "the first request and three continuations");
    let rec = h.record();
    let m = last_assistant(&rec);
    assert_eq!(m.text(), "a1 a2 a3 a4 ");
    assert_eq!(m.stats.as_ref().unwrap().continuations, 3);
    assert_eq!(completes(&evs).len(), 1);
}

#[tokio::test]
async fn a_repeat_of_the_cut_off_end_is_dropped() {
    let steps = vec![
        Step::Events(cut("The quick brown fox jumps over the la")),
        Step::Events(done("jumps over the lazy dog.")),
    ];
    let mut h = start(steps, Opts::default());
    h.say("go");
    h.until_turn_complete().await;
    assert_eq!(last_assistant(&h.record()).text(), "The quick brown fox jumps over the lazy dog.");
}

#[tokio::test]
async fn a_server_that_continues_the_final_message_gets_it_as_the_last_message() {
    // vLLM-like: no nudge; whatever streams (reasoning included) is the reply's text.
    let more = vec![
        StreamEvent::ReasoningDelta { text: "ld, ".into() },
        StreamEvent::TextDelta { text: "again".into() },
        StreamEvent::Usage { usage: Usage { input_tokens: 110, output_tokens: 3, ..Default::default() } },
        StreamEvent::Done { stop_reason: StopReason::EndTurn },
    ];
    let mut h = start(vec![Step::Events(cut("Hello wor")), Step::Events(more)], Opts { prefill: true, ..Default::default() });
    h.say("hi");
    let (evs, _) = h.until_turn_complete().await;
    assert!(!evs.iter().any(|e| matches!(e, Event::ReasoningDelta { .. })));
    let reqs = h.provider.requests();
    assert!(reqs[1].continue_final);
    let last = reqs[1].messages.last().unwrap();
    assert_eq!((last.role, last.text().as_str()), (Role::Assistant, "Hello wor"));
    assert_eq!(last_assistant(&h.record()).text(), "Hello world, again");
}

#[tokio::test]
async fn a_cut_off_tool_call_never_runs_and_the_next_request_gets_more_room() {
    let truncated = vec![
        StreamEvent::ToolCallStart { id: "c1".into(), name: "write_file".into() },
        StreamEvent::ToolCallArgsDelta { id: "c1".into(), delta: r#"{"path":"a.txt","content":"hel"#.into() },
        StreamEvent::Usage { usage: Usage { input_tokens: 100, output_tokens: 32_768, ..Default::default() } },
        StreamEvent::Done { stop_reason: StopReason::MaxTokens },
    ];
    let mut h = start(vec![Step::Events(truncated), Step::Events(done("I will write it in parts."))], Opts { policy: ApprovalPolicy::FullAuto, ..Default::default() });
    h.say("write a big file");
    let (_, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(h.writer.writes.lock().unwrap().is_empty(), "a truncated call must never run");
    let rec = h.record();
    assert_history_valid(&rec.messages);
    let results: Vec<_> = rec.messages.iter().filter(|m| m.role == Role::Tool).flat_map(tool_results).collect();
    assert_eq!(results.len(), 1);
    assert!(results[0].2, "an error result");
    assert!(results[0].1.contains("output token limit cut off"), "{}", results[0].1);
    // Not continued as text; retried with a larger budget (within the model's limit).
    let reqs = h.provider.requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].max_output_tokens, Some(32_768));
    assert_eq!(reqs[1].max_output_tokens, Some(65_536));
}

#[tokio::test]
async fn the_reply_is_timed_from_the_request() {
    let mut evs = calls(&[("c1", "echo", r#"{"text":"a"}"#), ("c2", "echo", r#"{"text":"b"}"#)]);
    evs.insert(0, StreamEvent::ReasoningDelta { text: "thinking".into() });
    evs.insert(1, StreamEvent::TextDelta { text: "Let me check.".into() });
    let mut h = start(vec![Step::Timed(evs, 120, 150), Step::Events(text("ok"))], Opts { policy: ApprovalPolicy::FullAuto, ..Default::default() });
    h.say("go");
    let (evs, _) = h.until_turn_complete().await;
    let r = reply_stats(&evs);
    assert_eq!(r.len(), 2, "one per model response");
    let s = &r[0];
    // Lower bounds only: sleeps never end early (no flaky upper bounds).
    let ft = s.first_token_ms.expect("first token");
    assert!(ft >= 120, "first token after the server's delay: {ft}");
    let fx = s.first_text_ms.expect("first text");
    assert!(fx >= ft + 150, "visible text after the reasoning: {fx}");
    assert!(s.total_ms >= fx);
    assert_eq!(s.output_tokens, 20);
    assert_eq!(s.input_tokens, 120);
    assert_eq!(s.tool_calls, 2);
    let tps = s.tokens_per_sec.expect("decode speed");
    assert!(tps > 0.0 && tps <= 20.0 * 1000.0 / 150.0 + 1e-9, "{tps}");
    // Saved on the messages (shown again when the conversation is reopened).
    let rec = h.record();
    let saved: Vec<_> = rec.messages.iter().filter(|m| m.role == Role::Assistant).map(|m| m.stats.clone()).collect();
    assert_eq!(saved.len(), 2);
    assert_eq!(saved[0].as_ref().unwrap().tool_calls, 2);
    assert_eq!(saved[1].as_ref().unwrap().tool_calls, 0);
    // An old record without stats still loads; stats never reach a request.
    assert!(h.provider.requests().iter().all(|r| r.messages.iter().all(|m| m.stats.is_none())));
}

#[tokio::test]
async fn sampling_settings_reach_the_request_and_unset_ones_stay_unset() {
    let o = ModelOverride {
        sampling: Sampling { temperature: Some(0.3), top_k: Some(20), max_tokens: Some(1000), ..Default::default() },
        ..Default::default()
    };
    let mut h = start(vec![Step::Events(text("ok"))], Opts { config: config_with(o, vec![]), ..Default::default() });
    h.say("hi");
    h.until_turn_complete().await;
    let r = &h.provider.requests()[0];
    assert_eq!(r.temperature, Some(0.3));
    assert_eq!(r.max_output_tokens, Some(1000));
    assert_eq!(r.sampling, Sampling { top_k: Some(20), ..Default::default() });
}

#[tokio::test]
async fn no_settings_send_nothing_extra() {
    let mut h = start(vec![Step::Events(text("ok"))], Opts::default());
    h.say("hi");
    h.until_turn_complete().await;
    let r = &h.provider.requests()[0];
    assert_eq!(r.temperature, None);
    assert!(r.sampling.is_empty());
    // The catalog's limit, capped (the harness model has 100k).
    assert_eq!(r.max_output_tokens, Some(32_768));
}

#[tokio::test]
async fn the_output_budget_fits_a_small_context_window() {
    let o = ModelOverride { sampling: Sampling { max_tokens: Some(32_000), ..Default::default() }, ..Default::default() };
    let mut h = start(vec![Step::Events(text("ok"))], Opts { config: config_with(o, vec![]), window: 8_192, ..Default::default() });
    h.say("hi");
    h.until_turn_complete().await;
    let r = &h.provider.requests()[0];
    let est = prism_engine::context::estimate_request_tokens(r.system.as_deref(), &r.tools, &r.messages);
    let max = r.max_output_tokens.unwrap() as u64;
    assert!(max + est <= 8_192, "max {max} + prompt {est} must fit the window");
    assert!(max >= 512);
}

#[tokio::test]
async fn the_extra_prompt_follows_prisms_own_and_can_be_picked_per_conversation() {
    let o = ModelOverride { system_prompt: Some("Answer in haiku.".into()), ..Default::default() };
    let presets = vec![PromptPreset { id: "p1".into(), name: "精簡回答".into(), text: "Be brief.".into() }];
    let steps = vec![Step::Events(text("a")), Step::Events(text("b")), Step::Events(text("c")), Step::Events(text("d"))];
    let mut h = start(steps, Opts { config: config_with(o, presets), ..Default::default() });
    // The model's own by default.
    h.say("one");
    h.until_turn_complete().await;
    // A preset for this conversation (stored on the thread).
    h.send(Op::SetExtraPrompt { choice: Some(ExtraPrompt::Preset { id: "p1".into() }) });
    let evs = h.until(|e| matches!(e, Event::SessionConfigured { .. })).await;
    assert!(matches!(evs.last(), Some(Event::SessionConfigured { extra_prompt: Some(ExtraPrompt::Preset { id }), .. }) if id == "p1"));
    h.say("two");
    h.until_turn_complete().await;
    assert_eq!(h.record().extra_prompt, Some(ExtraPrompt::Preset { id: "p1".into() }));
    // 「無」: none at all.
    h.send(Op::SetExtraPrompt { choice: Some(ExtraPrompt::Off) });
    h.say("three");
    h.until_turn_complete().await;
    // A preset deleted since: back to the model's own.
    h.send(Op::SetExtraPrompt { choice: Some(ExtraPrompt::Preset { id: "gone".into() }) });
    h.say("four");
    h.until_turn_complete().await;

    let systems: Vec<String> = h.provider.requests().iter().map(|r| r.system.clone().unwrap()).collect();
    for s in &systems {
        assert!(s.contains("Prism"), "Prism's own prompt stays");
    }
    assert!(systems[0].trim_end().ends_with("Answer in haiku."));
    assert!(systems[1].trim_end().ends_with("Be brief.") && !systems[1].contains("haiku"));
    assert!(!systems[2].contains("haiku") && !systems[2].contains("Be brief."));
    assert!(systems[3].trim_end().ends_with("Answer in haiku."));
}
