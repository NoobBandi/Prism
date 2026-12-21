//! Per-model request settings (sampling parameters, extra system prompt) and
//! named prompt presets: saved in `config.toml`, normalised on save, resolved
//! for a conversation.

use prism_config::{edit, Config, ModelOverride, PromptPreset};
use prism_protocol::{ExtraPrompt, Sampling};
use serde_json::json;

const TOML: &str = r#"
[providers.vllm]
kind = "openai_compat"
preset = "vllm"
server = "vllm"
location = "lan"
base_url = "http://10.0.0.5:8000"
enabled_models = ["Qwen/Qwen3-32B"]

[providers.vllm.model_overrides."Qwen/Qwen3-32B"]
context = 32768
system_prompt = "請用繁體中文回答。"

[providers.vllm.model_overrides."Qwen/Qwen3-32B".sampling]
temperature = 0.7
top_k = 20
min_p = 0.05
max_tokens = 4096

[[system_prompts]]
id = "zh-tech"
name = "繁中技術寫作"
text = "用繁體中文，術語保留英文。"

[[system_prompts]]
id = "brief"
name = "精簡回答"
text = "Be brief."
"#;

#[test]
fn settings_load_and_save_back_unchanged() {
    let cfg: Config = toml::from_str(TOML).unwrap();
    let o = cfg.providers["vllm"].model_override("Qwen/Qwen3-32B").unwrap();
    assert_eq!(o.context, Some(32768));
    assert_eq!(o.sampling, Sampling { temperature: Some(0.7), top_k: Some(20), min_p: Some(0.05), max_tokens: Some(4096), ..Default::default() });
    assert_eq!(o.system_prompt.as_deref(), Some("請用繁體中文回答。"));
    assert_eq!(cfg.system_prompts.len(), 2);
    let text = toml::to_string(&cfg).unwrap();
    // Unset fields are not written.
    assert!(!text.contains("top_p") && !text.contains("seed"), "{text}");
    let again: Config = toml::from_str(&text).unwrap();
    assert_eq!(again, cfg);
    // A config without any of it writes none of it.
    let bare = toml::to_string(&Config::default()).unwrap();
    assert!(!bare.contains("system_prompts") && !bare.contains("sampling"));
}

#[test]
fn saving_normalises_out_of_range_values_and_blank_prompts() {
    let mut cfg: Config = toml::from_str(TOML).unwrap();
    {
        let o = cfg.providers.get_mut("vllm").unwrap().model_overrides.get_mut("Qwen/Qwen3-32B").unwrap();
        o.sampling.temperature = Some(9.0);
        o.sampling.top_p = Some(-1.0);
        o.sampling.presence_penalty = Some(5.0);
        o.sampling.top_k = Some(0);
        o.sampling.max_tokens = Some(0);
        o.system_prompt = Some("   ".into());
    }
    // A model whose only override was a blank prompt disappears.
    cfg.providers.get_mut("vllm").unwrap().model_overrides.insert("other".into(), ModelOverride { system_prompt: Some(" \n".into()), ..Default::default() });
    cfg.system_prompts.push(PromptPreset { id: "brief".into(), name: "dup".into(), text: String::new() });
    cfg.system_prompts.push(PromptPreset { id: " ".into(), name: "no id".into(), text: String::new() });
    cfg.validate().unwrap();
    let p = &cfg.providers["vllm"];
    let o = &p.model_overrides["Qwen/Qwen3-32B"];
    assert_eq!(o.sampling.temperature, Some(2.0));
    assert_eq!(o.sampling.top_p, Some(0.0));
    assert_eq!(o.sampling.presence_penalty, Some(2.0));
    assert_eq!(o.sampling.top_k, None);
    assert_eq!(o.sampling.max_tokens, None);
    assert_eq!(o.system_prompt, None);
    assert!(!p.model_overrides.contains_key("other"));
    let ids: Vec<&str> = cfg.system_prompts.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, vec!["zh-tech", "brief"]);
}

#[test]
fn the_ui_saves_settings_through_upsert() {
    let mut cfg: Config = toml::from_str(TOML).unwrap();
    let patch = json!({ "model_overrides": { "Qwen/Qwen3-32B": {
        "context": 32768,
        "sampling": { "temperature": 0.2, "repetition_penalty": 1.05, "seed": 7 },
        "system_prompt": "Answer in English."
    } } });
    edit::upsert(&mut cfg, Some("vllm"), &patch).unwrap();
    let s = cfg.sampling("vllm", "Qwen/Qwen3-32B");
    assert_eq!(s, Sampling { temperature: Some(0.2), repetition_penalty: Some(1.05), seed: Some(7), ..Default::default() });
    // Emptying every field (the UI sends null) leaves the model's defaults.
    edit::upsert(&mut cfg, Some("vllm"), &json!({ "model_overrides": null })).unwrap();
    assert!(cfg.sampling("vllm", "Qwen/Qwen3-32B").is_empty());
    assert_eq!(cfg.extra_prompt("vllm", "Qwen/Qwen3-32B", None), None);
}

#[test]
fn a_conversation_gets_its_pick_else_the_models_own_prompt() {
    let cfg: Config = toml::from_str(TOML).unwrap();
    let m = "Qwen/Qwen3-32B";
    assert_eq!(cfg.extra_prompt("vllm", m, None).as_deref(), Some("請用繁體中文回答。"));
    assert_eq!(cfg.extra_prompt("vllm", m, Some(&ExtraPrompt::Preset { id: "brief".into() })).as_deref(), Some("Be brief."));
    assert_eq!(cfg.extra_prompt("vllm", m, Some(&ExtraPrompt::Off)), None);
    // A preset deleted since: the model's own again.
    assert_eq!(cfg.extra_prompt("vllm", m, Some(&ExtraPrompt::Preset { id: "gone".into() })).as_deref(), Some("請用繁體中文回答。"));
    // Other models / providers have none.
    assert_eq!(cfg.extra_prompt("vllm", "other", None), None);
    assert_eq!(cfg.extra_prompt("missing", m, None), None);
    assert!(cfg.sampling("missing", m).is_empty());
}
