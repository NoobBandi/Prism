//! v0.1 `config.toml` files keep loading and are upgraded in place.

use prism_config::{edit, Config, Location, ModelRef, ProviderKind};
use serde_json::json;

const V01: &str = r#"
default_provider = "qwen"
default_model = "qwen4-max"
effort = "high"
language = "zh-TW"

[providers.qwen]
kind = "openai_compat"
name = "Qwen (DashScope)"
base_url = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
models = ["qwen4-max", "qwen3.8-flash"]

[providers.qwen.context_windows]
"qwen4-max" = 262144

[providers.ollama]
kind = "openai_compat"
name = "Ollama (local)"
base_url = "http://localhost:11434/v1"

[providers.claude]
kind = "anthropic"
base_url = "https://api.anthropic.com"
api_key_env = "ANTHROPIC_API_KEY"

[providers.proxy]
kind = "openai_compat"
base_url = "https://my-proxy.example.com/v1"
models = ["gpt-x"]

[translator]
provider = "qwen"
model = "qwen3.8-flash"
"#;

fn load(text: &str) -> (Config, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.toml");
    std::fs::write(&path, text).unwrap();
    (Config::load_from(&path).unwrap(), dir)
}

#[test]
fn v01_config_is_migrated() {
    let (c, dir) = load(V01);
    assert_eq!(
        c.default,
        Some(ModelRef {
            provider: "qwen".into(),
            model: "qwen4-max".into()
        })
    );
    assert!(c.default_provider.is_none() && c.default_model.is_none());
    let q = &c.providers["qwen"];
    assert_eq!(q.enabled_models, vec!["qwen4-max", "qwen3.8-flash"]);
    assert!(q.context_windows.is_empty());
    assert_eq!(q.model_overrides["qwen4-max"].context, Some(262144));
    assert_eq!(
        q.preset.as_deref(),
        Some("qwen"),
        "Token Plan host recognised"
    );
    assert_eq!(q.effective_image_generation().as_deref(), Some("dashscope"));
    assert_eq!(
        q.base_url, "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
        "URL untouched"
    );
    let o = &c.providers["ollama"];
    assert_eq!(
        (o.preset.as_deref(), o.server.as_deref(), o.location),
        (Some("ollama"), Some("ollama"), Some(Location::Local))
    );
    assert_eq!(c.providers["claude"].preset.as_deref(), Some("anthropic"));
    assert_eq!(c.providers["claude"].kind, ProviderKind::Anthropic);
    assert!(
        c.providers["proxy"].preset.is_none(),
        "unknown hosts stay custom"
    );
    assert_eq!(c.translator.as_ref().unwrap().provider, "qwen");

    // Save → only v0.2 fields are written; reload gives the same config.
    let path = dir.path().join("config.toml");
    c.save_to(&path).unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    for legacy in [
        "default_provider",
        "default_model",
        "context_windows",
        "\nmodels =",
    ] {
        assert!(!text.contains(legacy), "{legacy} still written:\n{text}");
    }
    assert!(text.contains("enabled_models"));
    let again = Config::load_from(&path).unwrap();
    assert_eq!(again, c);

    // Validation normalises URLs (localhost → 127.0.0.1, /v1 stripped) and passes.
    let mut v = c.clone();
    let warnings = v.validate().unwrap();
    assert_eq!(v.providers["ollama"].base_url, "http://127.0.0.1:11434");
    assert_eq!(
        v.providers["ollama"].request_base(),
        "http://127.0.0.1:11434/v1"
    );
    assert_eq!(
        v.providers["proxy"].base_url,
        "https://my-proxy.example.com"
    );
    assert_eq!(
        v.providers["proxy"].request_base(),
        "https://my-proxy.example.com/v1"
    );
    assert!(
        warnings.iter().all(|w| w.code != "url_normalized"),
        "plain /v1 is silent: {warnings:?}"
    );
}

#[test]
fn partial_legacy_defaults() {
    // Provider only: its first model.
    let (c, _d) = load("default_provider = \"a\"\n[providers.a]\nkind = \"openai_compat\"\nbase_url = \"https://a.example\"\nmodels = [\"m1\", \"m2\"]\n");
    assert_eq!(
        c.default,
        Some(ModelRef {
            provider: "a".into(),
            model: "m1".into()
        })
    );
    // Model only: the first provider.
    let (c, _d) = load("default_model = \"x\"\n[providers.a]\nkind = \"openai_compat\"\nbase_url = \"https://a.example\"\n");
    assert_eq!(
        c.default,
        Some(ModelRef {
            provider: "a".into(),
            model: "x".into()
        })
    );
    // Provider without models and no model: no default (never another provider's model).
    let (c, _d) = load("default_provider = \"a\"\n[providers.a]\nkind = \"openai_compat\"\nbase_url = \"https://a.example\"\n");
    assert!(c.default.is_none());
    // A dangling default loads, and `repair_references` clears it.
    let (mut c, _d) = load("default_provider = \"gone\"\ndefault_model = \"m\"\n[providers.a]\nkind = \"openai_compat\"\nbase_url = \"https://a.example\"\n");
    assert!(c.validate().is_err());
    let w = c.repair_references();
    assert_eq!(w[0].code, "default_cleared");
    assert!(c.validate().is_ok());
}

#[test]
fn empty_and_v02_configs() {
    let (c, _d) = load("");
    assert!(c.providers.is_empty() && c.default.is_none());
    let (c, _d) = load(
        "[default]\nprovider = \"o\"\nmodel = \"qwen3:8b\"\n[providers.o]\npreset = \"ollama\"\nserver = \"ollama\"\nlocation = \"lan\"\nkind = \"openai_compat\"\nbase_url = \"http://192.168.1.20:11434\"\nenabled_models = [\"qwen3:8b\"]\n[providers.o.model_overrides.\"qwen3:8b\"]\ncontext = 32768\ntools = true\n",
    );
    assert_eq!(c.default.as_ref().unwrap().model, "qwen3:8b");
    let o = &c.providers["o"];
    assert_eq!(o.location, Some(Location::Lan));
    assert_eq!(o.model_override("qwen3:8b").unwrap().tools, Some(true));
}

#[test]
fn upsert_allocates_ids_and_names() {
    let mut c = Config::default();
    let a = edit::upsert(
        &mut c,
        None,
        &json!({"preset": "ollama", "location": "lan", "host": "192.168.1.20"}),
    )
    .unwrap();
    let b = edit::upsert(
        &mut c,
        None,
        &json!({"preset": "ollama", "location": "lan", "host": "mac-studio.local:11500"}),
    )
    .unwrap();
    let cloud = edit::upsert(
        &mut c,
        None,
        &json!({"preset": "ollama", "location": "cloud"}),
    )
    .unwrap();
    assert_eq!(
        (a.id.as_str(), b.id.as_str(), cloud.id.as_str()),
        ("ollama", "ollama-2", "ollama-3")
    );
    assert_eq!(
        c.providers["ollama"].name.as_deref(),
        Some("Ollama · 192.168.1.20")
    );
    assert_eq!(c.providers["ollama"].base_url, "http://192.168.1.20:11434");
    assert_eq!(
        c.providers["ollama-2"].name.as_deref(),
        Some("Ollama · mac-studio.local:11500")
    );
    assert_eq!(
        c.providers["ollama-3"].name.as_deref(),
        Some("Ollama Cloud")
    );
    assert_eq!(c.providers["ollama-3"].base_url, "https://ollama.com");

    // Variants: default variant first, switching variant moves the URL.
    let q = edit::upsert(&mut c, None, &json!({"preset": "qwen"})).unwrap();
    assert_eq!(c.providers[&q.id].variant.as_deref(), Some("intl"));
    edit::upsert(&mut c, Some(&q.id), &json!({"variant": "cn"})).unwrap();
    assert!(
        c.providers[&q.id]
            .base_url
            .contains("dashscope.aliyuncs.com"),
        "{}",
        c.providers[&q.id].base_url
    );
    // Custom endpoint: named after the host, user picks the kind.
    let x = edit::upsert(&mut c, None, &json!({"preset": "custom-anthropic", "base_url": "https://api.example-proxy.com/anthropic"})).unwrap();
    assert_eq!(x.id, "example-proxy");
    assert_eq!(c.providers[&x.id].kind, ProviderKind::Anthropic);
    assert!(c.providers[&x.id].preset.is_none());
    // Changing location of an existing self-hosted provider.
    edit::upsert(
        &mut c,
        Some("ollama"),
        &json!({"location": "local", "host": ""}),
    )
    .unwrap();
    assert_eq!(c.providers["ollama"].base_url, "http://127.0.0.1:11434");
    // Null clears a field.
    edit::upsert(&mut c, Some("ollama"), &json!({"name": null})).unwrap();
    assert_eq!(
        c.providers["ollama"].name.as_deref(),
        Some("Ollama · 127.0.0.1")
    );
    // Azure template variables.
    let e = edit::upsert(&mut c, None, &json!({"preset": "azure-openai"})).unwrap_err();
    assert_eq!(e.field.as_deref(), Some("vars.resource"));
    let az = edit::upsert(
        &mut c,
        None,
        &json!({"preset": "azure-openai", "vars": {"resource": "contoso"}}),
    )
    .unwrap();
    assert_eq!(
        c.providers[&az.id].base_url,
        "https://contoso.openai.azure.com/openai/v1"
    );
}
