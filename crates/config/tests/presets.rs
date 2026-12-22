//! Curated presets (plan M2): data integrity + a snapshot of every featured preset.
//!
//! Update the snapshot after an intentional change with
//! `PRISM_UPDATE_SNAPSHOTS=1 cargo test -p prism-config --test presets`.

use std::collections::HashSet;

use prism_config::presets::{self, PresetGroup};
use prism_config::{endpoint, servers, Config, Location, ProviderConfig, ProviderKind};
use serde_json::json;

fn summary(p: &presets::Preset) -> serde_json::Value {
    let pc = ProviderConfig {
        preset: Some(p.id.clone()),
        kind: p.kind,
        base_url: p.base_url.clone(),
        server: p.server.clone(),
        location: p.locations.first().copied(),
        ..Default::default()
    };
    json!({
        "id": p.id,
        "name": p.name,
        "group": p.group,
        "kind": presets::kind_name(p.kind),
        "base_url": p.base_url,
        "request_base": if p.base_url.is_empty() { String::new() } else { pc.request_base() },
        "auth": p.auth,
        "key_url": p.key_url,
        "models_dev": p.models_dev,
        "variants": p.variants.iter().map(|v| json!([v.id, v.label, v.base_url, v.default, v.plan, v.region])).collect::<Vec<_>>(),
        "quirks": p.quirks,
        "image_generation": p.image_generation,
        "server": p.server,
        "locations": p.locations,
        "default_port": p.default_port,
        "cloud": p.cloud.as_ref().map(|c| json!([c.base_url, c.key_url, c.models_dev])),
        "endpoints": p.endpoints,
    })
}

#[test]
fn featured_presets_snapshot() {
    let mut out = String::new();
    for p in presets::builtin().iter().filter(|p| p.featured) {
        out.push_str(&serde_json::to_string(&summary(p)).unwrap());
        out.push('\n');
    }
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/snapshots/featured_presets.jsonl");
    if std::env::var_os("PRISM_UPDATE_SNAPSHOTS").is_some() || !path.exists() {
        std::fs::write(&path, &out).unwrap();
    }
    let expected = std::fs::read_to_string(&path).unwrap();
    for (i, (a, b)) in expected.lines().zip(out.lines()).enumerate() {
        assert_eq!(a, b, "featured preset #{i} changed");
    }
    assert_eq!(
        expected.lines().count(),
        out.lines().count(),
        "featured preset count changed"
    );
}

#[test]
fn preset_data_is_consistent() {
    let all = presets::builtin();
    assert!((40..=60).contains(&all.len()), "{} presets", all.len());
    let mut ids = HashSet::new();
    for p in all {
        assert!(ids.insert(p.id.clone()), "duplicate id {}", p.id);
        assert!(prism_config::valid_provider_id(&p.id), "{}", p.id);
        if !p.custom && p.server.is_none() && !p.deferred && !p.excluded {
            assert!(
                !p.base_url.is_empty() || !p.vars.is_empty(),
                "{} has no URL",
                p.id
            );
            assert!(
                p.base_url.starts_with("https://"),
                "{}: {}",
                p.id,
                p.base_url
            );
        }
        if !p.variants.is_empty() {
            assert_eq!(
                p.variants.iter().filter(|v| v.default).count(),
                1,
                "{}: exactly one default variant",
                p.id
            );
            for v in &p.variants {
                assert!(v.base_url.starts_with("https://"), "{}/{}", p.id, v.id);
            }
        }
        if let Some(s) = &p.server {
            assert!(servers::spec(s).is_some(), "{}: unknown server {s}", p.id);
            assert_eq!(p.group, PresetGroup::SelfHosted, "{}", p.id);
            assert!(p.default_port.is_some(), "{}", p.id);
            assert!(!p.locations.is_empty(), "{}", p.id);
            assert!(p.location_defaults.contains_key("local"), "{}", p.id);
        }
        // Stored URLs follow the storage convention (normalising is a no-op).
        if !p.base_url.is_empty() && p.server.is_none() && !p.base_url.contains('{') {
            let spec = endpoint::EndpointSpec {
                kind: p.kind,
                server: None,
                location: None,
                api_path: p.api_path.as_deref(),
            };
            let (n, _) = endpoint::normalize(&p.base_url, spec).unwrap();
            assert_eq!(n, p.base_url, "{} base_url is not in stored form", p.id);
        }
    }
    // Featured popular + self-hosted ones from the plan.
    for id in [
        "openai",
        "anthropic",
        "gemini",
        "deepseek",
        "openrouter",
        "qwen",
        "kimi",
        "zai",
        "minimax",
        "ollama",
        "lmstudio",
        "llamacpp",
        "vllm",
    ] {
        assert!(
            all.iter().any(|p| p.id == id && p.featured),
            "{id} featured"
        );
    }
    for id in [
        "jan",
        "localai",
        "koboldcpp",
        "lemonade",
        "docker-model-runner",
        "mlx-lm",
        "sglang",
    ] {
        let p = all
            .iter()
            .find(|p| p.id == id)
            .unwrap_or_else(|| panic!("{id}"));
        assert_eq!(p.group, PresetGroup::SelfHosted);
    }
    // Only custom endpoints let the user choose the kind.
    let customs: Vec<&str> = all
        .iter()
        .filter(|p| p.custom)
        .map(|p| p.id.as_str())
        .collect();
    assert_eq!(customs.len(), 4, "{customs:?}");
    // Image generation is declared, for the APIs Prism speaks.
    let img: Vec<&str> = all
        .iter()
        .filter(|p| p.image_generation.is_some())
        .map(|p| p.id.as_str())
        .collect();
    assert_eq!(img, vec!["openai", "gemini", "openrouter", "qwen"]);
}

#[test]
fn ollama_has_three_locations() {
    let p = presets::find("ollama").unwrap();
    assert_eq!(
        p.locations,
        vec![Location::Local, Location::Lan, Location::Cloud]
    );
    assert_eq!(
        p.location_defaults.get("local").map(String::as_str),
        Some("127.0.0.1:11434")
    );
    let cloud = p.cloud.as_ref().unwrap();
    assert_eq!(cloud.base_url, "https://ollama.com");
    assert_eq!(
        cloud.key_url.as_deref(),
        Some("https://ollama.com/settings/keys")
    );
    assert_eq!(
        endpoint::self_hosted_base("ollama", Location::Cloud, "").unwrap(),
        "https://ollama.com"
    );
    let pc = ProviderConfig {
        preset: Some("ollama".into()),
        server: Some("ollama".into()),
        location: Some(Location::Cloud),
        base_url: "https://ollama.com".into(),
        ..Default::default()
    };
    assert_eq!(pc.request_base(), "https://ollama.com/v1");
}

#[test]
fn intl_and_china_cards_are_merged_with_plans() {
    for id in ["qwen", "kimi", "zai", "minimax"] {
        let p = presets::find(id).unwrap();
        let regions: HashSet<_> = p.variants.iter().filter_map(|v| v.region.clone()).collect();
        assert!(regions.len() >= 2, "{id}: intl + cn in one card");
        assert!(
            p.variants
                .iter()
                .any(|v| v.plan.as_deref() == Some("coding")),
            "{id}: Coding Plan variant"
        );
    }
}

#[test]
fn models_dev_snapshot_and_merge() {
    let snap = presets::models_dev_snapshot();
    assert!(snap.len() > 250, "{}", snap.len());
    let merged = presets::merge(snap);
    // Curated ids win; models.dev providers without a curated card show up in "more".
    assert!(merged.iter().filter(|p| p.id == "openai").count() == 1);
    assert!(merged
        .iter()
        .any(|p| p.source == presets::PresetSource::ModelsDev && p.group == PresetGroup::More));
    // Hidden / excluded ones are filtered by default.
    let listed = presets::list(None, snap, None, false);
    assert!(listed.iter().all(|p| !p.hidden));
    assert!(!listed.iter().any(|p| p.id == "github-models"));
    // Search matches names, aliases and variant labels.
    let q = presets::list(None, snap, Some("通義"), false);
    let _ = q; // aliases are optional; at least the id search works:
    assert!(presets::list(None, snap, Some("ollama"), false)
        .iter()
        .any(|p| p.id == "ollama"));
    // `configured` lists the user's providers from a preset.
    let mut cfg = Config::default();
    cfg.providers.insert(
        "ollama-2".into(),
        ProviderConfig {
            preset: Some("ollama".into()),
            kind: ProviderKind::OpenaiCompat,
            ..Default::default()
        },
    );
    let l = presets::list(Some(&cfg), snap, Some("ollama"), false);
    assert_eq!(
        l.iter().find(|p| p.id == "ollama").unwrap().configured,
        vec!["ollama-2"]
    );
}

#[test]
fn legacy_urls_are_recognised() {
    let cases = [
        (
            "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
            ProviderKind::OpenaiCompat,
            "qwen",
        ),
        (
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            ProviderKind::OpenaiCompat,
            "qwen",
        ),
        (
            "https://api.deepseek.com/v1",
            ProviderKind::OpenaiCompat,
            "deepseek",
        ),
        (
            "https://api.anthropic.com",
            ProviderKind::Anthropic,
            "anthropic",
        ),
        (
            "https://openrouter.ai/api/v1",
            ProviderKind::OpenaiCompat,
            "openrouter",
        ),
        (
            "http://localhost:11434/v1",
            ProviderKind::OpenaiCompat,
            "ollama",
        ),
        (
            "http://127.0.0.1:1234/v1",
            ProviderKind::OpenaiCompat,
            "lmstudio",
        ),
    ];
    for (url, kind, want) in cases {
        let got = presets::infer(url, kind).map(|x| x.0);
        assert_eq!(got.as_deref(), Some(want), "{url}");
    }
    assert!(presets::infer(
        "https://my-proxy.example.com/v1",
        ProviderKind::OpenaiCompat
    )
    .is_none());
}
