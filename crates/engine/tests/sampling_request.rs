//! Per-model sampling settings in each adapter's request body: only the ones
//! set are sent, and only those the API takes (mapped to its names, the rest
//! dropped) — a setting must never cause a 400.

use prism_engine::config::{presets, ProviderConfig, ProviderKind};
use prism_engine::protocol::*;
use prism_engine::provider::openai_compat::{self, CompatOptions, SamplingRules};
use prism_engine::provider::{anthropic, gemini, openai_responses, request_body};
use serde_json::{json, Value};

const ALL_KEYS: &[&str] = &[
    "temperature", "top_p", "top_k", "min_p", "repetition_penalty", "repeat_penalty", "presence_penalty", "frequency_penalty", "seed", "random_seed",
];

fn every_setting() -> Sampling {
    Sampling {
        temperature: None, // carried by ModelRequest::temperature
        top_p: Some(0.9),
        top_k: Some(40),
        min_p: Some(0.05),
        repetition_penalty: Some(1.1),
        presence_penalty: Some(0.5),
        frequency_penalty: Some(0.25),
        max_tokens: None, // carried by ModelRequest::max_output_tokens
        seed: Some(42),
    }
}

fn req(model: &str, temperature: Option<f64>, sampling: Sampling) -> ModelRequest {
    ModelRequest {
        model: model.into(),
        system: Some("sys".into()),
        messages: vec![Message::user_text("hi")],
        temperature,
        sampling,
        max_output_tokens: Some(1000),
        ..Default::default()
    }
}

fn keys(body: &Value, within: Option<&str>) -> Vec<String> {
    let obj = match within {
        Some(k) => body.get(k).and_then(Value::as_object).cloned().unwrap_or_default(),
        None => body.as_object().cloned().unwrap_or_default(),
    };
    let mut v: Vec<String> = obj.keys().filter(|k| ALL_KEYS.contains(&k.as_str()) || ["topP", "topK", "presencePenalty", "frequencyPenalty"].contains(&k.as_str())).cloned().collect();
    v.sort();
    v
}

fn preset_cfg(id: &str) -> ProviderConfig {
    let p = presets::find_builtin(id).unwrap_or_else(|| panic!("preset {id}"));
    let mut pc = prism_engine::config::edit::provider_from_preset(p, None, None);
    if pc.base_url.is_empty() {
        pc.base_url = "http://127.0.0.1:8000".into();
    }
    pc
}

// ── OpenAI-compatible ───────────────────────────────────────────────────────

#[test]
fn openai_compat_sends_nothing_when_nothing_is_set() {
    let body = openai_compat::build_request_body(&req("m", None, Sampling::default()), &CompatOptions::new());
    assert!(keys(&body, None).is_empty(), "{body}");
    assert_eq!(body["max_tokens"], 1000);
}

#[test]
fn a_custom_or_self_hosted_endpoint_gets_every_setting() {
    let body = openai_compat::build_request_body(&req("qwen3", Some(0.7), every_setting()), &CompatOptions::new());
    assert_eq!(body["temperature"], json!(0.7));
    assert_eq!(body["top_p"], json!(0.9));
    assert_eq!(body["top_k"], json!(40));
    assert_eq!(body["min_p"], json!(0.05));
    assert_eq!(body["repetition_penalty"], json!(1.1));
    assert_eq!(body["presence_penalty"], json!(0.5));
    assert_eq!(body["frequency_penalty"], json!(0.25));
    assert_eq!(body["seed"], json!(42));
}

#[test]
fn only_the_settings_that_are_set_are_sent() {
    let s = Sampling { top_k: Some(20), ..Default::default() };
    let body = openai_compat::build_request_body(&req("qwen3", None, s), &CompatOptions::new());
    assert_eq!(keys(&body, None), vec!["top_k"]);
}

#[test]
fn official_openai_gets_only_standard_fields() {
    let opts = CompatOptions::new().with_sampling(SamplingRules::openai());
    let body = openai_compat::build_request_body(&req("gpt-4.1", Some(0.7), every_setting()), &opts);
    assert_eq!(keys(&body, None), vec!["frequency_penalty", "presence_penalty", "seed", "temperature", "top_p"]);
}

#[test]
fn openai_reasoning_models_get_no_temperature_top_p_or_penalties() {
    let opts = CompatOptions::new().with_sampling(SamplingRules::openai());
    for model in ["gpt-5.2", "o3-mini", "openai/o4-mini"] {
        let body = openai_compat::build_request_body(&req(model, Some(0.7), every_setting()), &opts);
        assert_eq!(keys(&body, None), vec!["seed"], "{model}: {body}");
    }
    // A model the catalog says reasons counts too.
    let mut r = req("some-new-model", Some(0.7), every_setting());
    r.reasoning = Some(ReasoningCaps { levels: vec![Effort::Low, Effort::High], ..Default::default() });
    let body = openai_compat::build_request_body(&r, &opts);
    assert_eq!(keys(&body, None), vec!["seed"]);
}

#[test]
fn presets_map_and_drop_per_endpoint() {
    let body_for = |id: &str, model: &str| {
        let cfg = preset_cfg(id);
        assert_eq!(cfg.kind, ProviderKind::OpenaiCompat, "{id}");
        request_body(&cfg, &req(model, Some(0.6), every_setting()))
    };
    // OpenAI itself: standard fields, max_completion_tokens.
    let b = body_for("openai", "gpt-4.1");
    assert_eq!(keys(&b, None), vec!["frequency_penalty", "presence_penalty", "seed", "temperature", "top_p"]);
    assert_eq!(b["max_completion_tokens"], 1000);
    // vLLM (self-hosted): everything, standard names.
    let b = body_for("vllm", "Qwen/Qwen3-32B");
    assert_eq!(keys(&b, None), vec!["frequency_penalty", "min_p", "presence_penalty", "repetition_penalty", "seed", "temperature", "top_k", "top_p"]);
    // Ollama / LM Studio / llama.cpp call it repeat_penalty.
    for id in ["ollama", "lmstudio", "llamacpp"] {
        let b = body_for(id, "qwen3:8b");
        assert_eq!(b["repeat_penalty"], json!(1.1), "{id}");
        assert!(b.get("repetition_penalty").is_none(), "{id}");
        assert_eq!(b["top_k"], json!(40), "{id}");
    }
    // Mistral: random_seed.
    let b = body_for("mistral", "mistral-large-latest");
    assert_eq!(b["random_seed"], json!(42));
    assert!(b.get("seed").is_none() && b.get("top_k").is_none());
    // Cerebras rejects the penalties.
    let b = body_for("cerebras", "llama-4-scout");
    assert!(b.get("presence_penalty").is_none() && b.get("frequency_penalty").is_none());
    assert_eq!(b["temperature"], json!(0.6));
    // A cloud preset without extras (DeepSeek): no top_k / min_p / repetition_penalty.
    let b = body_for("deepseek", "deepseek-chat");
    assert_eq!(keys(&b, None), vec!["frequency_penalty", "presence_penalty", "seed", "temperature", "top_p"]);
    // DashScope takes top_k and repetition_penalty, not min_p.
    let b = body_for("qwen", "qwen-plus");
    assert_eq!(b["top_k"], json!(40));
    assert_eq!(b["repetition_penalty"], json!(1.1));
    assert!(b.get("min_p").is_none());
    // OpenRouter takes all three.
    let b = body_for("openrouter", "meta-llama/llama-4");
    assert!(b.get("top_k").is_some() && b.get("min_p").is_some() && b.get("repetition_penalty").is_some());
    // xAI reasoning models reject the penalties; others keep them.
    let b = body_for("xai", "grok-4");
    assert!(b.get("presence_penalty").is_none() && b.get("frequency_penalty").is_none());
    assert_eq!(b["temperature"], json!(0.6));
    let b = body_for("xai", "grok-3");
    assert_eq!(b["presence_penalty"], json!(0.5));
}

#[test]
fn a_custom_endpoint_without_preset_takes_every_field() {
    let cfg = ProviderConfig { kind: ProviderKind::OpenaiCompat, base_url: "http://10.0.0.5:8000".into(), ..Default::default() };
    let b = request_body(&cfg, &req("my-model", Some(0.6), every_setting()));
    assert!(b.get("top_k").is_some() && b.get("min_p").is_some() && b.get("repetition_penalty").is_some());
}

#[test]
fn only_vllm_continues_the_final_message() {
    let mut r = req("Qwen/Qwen3-32B", None, Sampling::default());
    r.continue_final = true;
    let b = request_body(&preset_cfg("vllm"), &r);
    assert_eq!(b["continue_final_message"], json!(true));
    assert_eq!(b["add_generation_prompt"], json!(false));
    for id in ["ollama", "lmstudio", "openai"] {
        let b = request_body(&preset_cfg(id), &r);
        assert!(b.get("continue_final_message").is_none(), "{id}");
    }
    // Not asked: never sent.
    let b = request_body(&preset_cfg("vllm"), &req("Qwen/Qwen3-32B", None, Sampling::default()));
    assert!(b.get("continue_final_message").is_none());
}

// ── Anthropic ───────────────────────────────────────────────────────────────

const ANTHROPIC: &str = "https://api.anthropic.com";

#[test]
fn anthropic_takes_temperature_top_p_and_top_k_only() {
    // A budget-shape model without thinking (effort None).
    let b = anthropic::build_request_body_with(&req("qwen4-max", Some(0.7), every_setting()), "https://dashscope.aliyuncs.com/apps/anthropic", anthropic::ThinkingStyle::Budget);
    assert_eq!(keys(&b, None), vec!["temperature", "top_k", "top_p"]);
    assert_eq!(b["max_tokens"], 1000);
}

#[test]
fn anthropic_sends_nothing_when_nothing_is_set() {
    let b = anthropic::build_request_body_with(&req("claude-3-7-sonnet", None, Sampling::default()), ANTHROPIC, anthropic::ThinkingStyle::Budget);
    assert!(keys(&b, None).is_empty(), "{b}");
}

#[test]
fn claude_never_gets_temperature_and_top_p_together() {
    let b = anthropic::build_request_body_with(&req("claude-3-7-sonnet-20250219", Some(0.5), every_setting()), ANTHROPIC, anthropic::ThinkingStyle::Budget);
    assert_eq!(keys(&b, None), vec!["temperature", "top_k"]);
    // top_p alone is fine.
    let b = anthropic::build_request_body_with(&req("claude-3-7-sonnet-20250219", None, Sampling { top_p: Some(0.8), ..Default::default() }), ANTHROPIC, anthropic::ThinkingStyle::Budget);
    assert_eq!(keys(&b, None), vec!["top_p"]);
}

#[test]
fn anthropic_temperature_is_clamped_to_its_range() {
    let b = anthropic::build_request_body_with(&req("claude-3-7-sonnet", Some(1.6), Sampling::default()), ANTHROPIC, anthropic::ThinkingStyle::Budget);
    assert_eq!(b["temperature"], json!(1.0));
}

#[test]
fn anthropic_thinking_and_adaptive_models_get_no_sampling() {
    let mut r = req("claude-3-7-sonnet", Some(0.5), every_setting());
    r.effort = Some(Effort::High);
    let b = anthropic::build_request_body_with(&r, ANTHROPIC, anthropic::ThinkingStyle::Budget);
    assert!(keys(&b, None).is_empty(), "thinking on: {b}");
    let b = anthropic::build_request_body(&req("claude-opus-5-5", Some(0.5), every_setting()), ANTHROPIC);
    assert!(keys(&b, None).is_empty(), "adaptive: {b}");
}

// ── Gemini ──────────────────────────────────────────────────────────────────

#[test]
fn gemini_maps_to_generation_config_names() {
    let b = gemini::build_request_body(&req("gemini-3-pro", Some(0.4), every_setting()));
    let g = &b["generationConfig"];
    assert_eq!(g["temperature"], json!(0.4));
    assert_eq!(g["topP"], json!(0.9));
    assert_eq!(g["topK"], json!(40));
    assert_eq!(g["seed"], json!(42));
    assert_eq!(g["maxOutputTokens"], json!(1000));
    for k in ["presencePenalty", "frequencyPenalty", "min_p", "repetition_penalty", "top_p", "top_k"] {
        assert!(g.get(k).is_none(), "{k} dropped");
    }
    assert!(keys(&b, None).is_empty(), "nothing at the top level");
}

#[test]
fn gemini_seed_fits_an_int32_and_nothing_set_sends_nothing() {
    let b = gemini::build_request_body(&req("gemini-2.5-flash", None, Sampling { seed: Some(u32::MAX as u64 + 5), ..Default::default() }));
    let seed = b["generationConfig"]["seed"].as_u64().unwrap();
    assert!(seed <= i32::MAX as u64);
    let b = gemini::build_request_body(&req("gemini-2.5-flash", None, Sampling::default()));
    assert_eq!(b["generationConfig"], json!({"maxOutputTokens": 1000}));
}

// ── OpenAI Responses ────────────────────────────────────────────────────────

#[test]
fn responses_takes_temperature_and_top_p_for_non_reasoning_models_only() {
    let b = openai_responses::build_request_body(&req("gpt-4.1", Some(0.3), every_setting()));
    assert_eq!(keys(&b, None), vec!["temperature", "top_p"]);
    let b = openai_responses::build_request_body(&req("gpt-5.2", Some(0.3), every_setting()));
    assert!(keys(&b, None).is_empty(), "{b}");
    let b = openai_responses::plan_request_body(&req("gpt-4.1", Some(0.3), every_setting()));
    assert!(keys(&b, None).is_empty(), "the ChatGPT plan takes none: {b}");
    let b = openai_responses::build_request_body(&req("gpt-4.1", None, Sampling::default()));
    assert!(keys(&b, None).is_empty());
}

// ── Dispatch ────────────────────────────────────────────────────────────────

#[test]
fn request_body_picks_the_adapter_by_kind() {
    let r = req("m", Some(0.5), Sampling::default());
    for (kind, url) in [
        (ProviderKind::OpenaiCompat, "http://127.0.0.1:1234"),
        (ProviderKind::Anthropic, ANTHROPIC),
        (ProviderKind::Gemini, "https://generativelanguage.googleapis.com"),
        (ProviderKind::OpenaiResponses, "https://api.openai.com"),
    ] {
        let cfg = ProviderConfig { kind, base_url: url.into(), ..Default::default() };
        let b = request_body(&cfg, &r);
        let t = b.get("temperature").or_else(|| b.pointer("/generationConfig/temperature"));
        assert_eq!(t, Some(&json!(0.5)), "{kind:?}: {b}");
    }
}
