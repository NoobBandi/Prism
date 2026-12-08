//! Host / base-URL normalisation table (plan M3 + 3.4 #8).

use prism_config::endpoint::{self, classify_host, EndpointSpec, HostClass};
use prism_config::{Location, ProviderKind};
use ProviderKind::*;

/// One case row: input, kind, server, location, stored base_url, request base.
type Row = (
    &'static str,
    ProviderKind,
    Option<&'static str>,
    Option<Location>,
    &'static str,
    &'static str,
);

fn spec(
    kind: ProviderKind,
    server: Option<&'static str>,
    location: Option<Location>,
) -> EndpointSpec<'static> {
    EndpointSpec {
        kind,
        server,
        location,
        api_path: None,
    }
}

#[test]
fn normalisation_table() {
    let local = Some(Location::Local);
    let lan = Some(Location::Lan);
    // (input, kind, server, location, stored base_url, request base)
    let rows: &[Row] = &[
        // Cloud, OpenAI-compatible: root stored, /v1 implied.
        ("https://api.openai.com/v1", OpenaiCompat, None, None, "https://api.openai.com", "https://api.openai.com/v1"),
        ("api.openai.com", OpenaiCompat, None, None, "https://api.openai.com", "https://api.openai.com/v1"),
        ("https://api.openai.com/v1/", OpenaiCompat, None, None, "https://api.openai.com", "https://api.openai.com/v1"),
        ("https://api.openai.com/v1/chat/completions", OpenaiCompat, None, None, "https://api.openai.com", "https://api.openai.com/v1"),
        ("https://openrouter.ai/api/v1/models", OpenaiCompat, None, None, "https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1"),
        ("https://dashscope-intl.aliyuncs.com/compatible-mode/v1", OpenaiCompat, None, None, "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
        ("https://api.z.ai/api/paas/v4", OpenaiCompat, None, None, "https://api.z.ai/api/paas/v4", "https://api.z.ai/api/paas/v4"),
        ("HTTPS://API.Example.com/V1#frag", OpenaiCompat, None, None, "https://api.example.com", "https://api.example.com/v1"),
        ("https://x.example/v1/responses", OpenaiResponses, None, None, "https://x.example", "https://x.example/v1"),
        // Anthropic: /v1 stripped (adapter appends /v1/messages).
        ("https://api.anthropic.com/v1", Anthropic, None, None, "https://api.anthropic.com", "https://api.anthropic.com"),
        ("https://api.deepseek.com/anthropic/v1/messages", Anthropic, None, None, "https://api.deepseek.com/anthropic", "https://api.deepseek.com/anthropic"),
        // Gemini: /v1beta implied.
        ("https://generativelanguage.googleapis.com/v1beta", Gemini, None, None, "https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com/v1beta"),
        ("https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent", Gemini, None, None, "https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com/v1beta"),
        // Hosts without scheme: private / single-label / .local → http, public → https.
        ("localhost:11434", OpenaiCompat, None, None, "http://127.0.0.1:11434", "http://127.0.0.1:11434/v1"),
        ("192.168.1.20:8000/v1", OpenaiCompat, None, None, "http://192.168.1.20:8000", "http://192.168.1.20:8000/v1"),
        ("gpu-box:8000", OpenaiCompat, None, None, "http://gpu-box:8000", "http://gpu-box:8000/v1"),
        ("studio.local:1234", OpenaiCompat, None, None, "http://studio.local:1234", "http://studio.local:1234/v1"),
        ("[::1]:8080", OpenaiCompat, None, None, "http://[::1]:8080", "http://[::1]:8080/v1"),
        // Self-hosted servers: host root stored, default port added, server's API path implied.
        ("", OpenaiCompat, Some("ollama"), local, "", ""),
        ("localhost", OpenaiCompat, Some("ollama"), local, "http://127.0.0.1:11434", "http://127.0.0.1:11434/v1"),
        ("0.0.0.0:11434/v1/chat/completions", OpenaiCompat, Some("ollama"), local, "http://127.0.0.1:11434", "http://127.0.0.1:11434/v1"),
        ("192.168.1.20", OpenaiCompat, Some("ollama"), lan, "http://192.168.1.20:11434", "http://192.168.1.20:11434/v1"),
        ("http://192.168.1.20:11434/api", OpenaiCompat, Some("ollama"), lan, "http://192.168.1.20:11434", "http://192.168.1.20:11434/v1"),
        ("10.0.0.5", OpenaiCompat, Some("lmstudio"), lan, "http://10.0.0.5:1234", "http://10.0.0.5:1234/v1"),
        ("127.0.0.1", OpenaiCompat, Some("llamacpp"), local, "http://127.0.0.1:9931", "http://127.0.0.1:9931/v1"),
        ("127.0.0.1:8080", OpenaiCompat, Some("llamacpp"), local, "http://127.0.0.1:8080", "http://127.0.0.1:8080/v1"),
        ("127.0.0.1", OpenaiCompat, Some("lemonade"), local, "http://127.0.0.1:13305", "http://127.0.0.1:13305/api/v1"),
        ("127.0.0.1", OpenaiCompat, Some("docker"), local, "http://127.0.0.1:12434", "http://127.0.0.1:12434/engines/v1"),
        ("workstation", OpenaiCompat, Some("vllm"), lan, "http://workstation:8000", "http://workstation:8000/v1"),
        ("https://ollama.com", OpenaiCompat, Some("ollama"), Some(Location::Cloud), "https://ollama.com", "https://ollama.com/v1"),
        // A public host for a self-hosted server keeps https and its port.
        ("llm.example.com", OpenaiCompat, Some("vllm"), lan, "https://llm.example.com:8000", "https://llm.example.com:8000/v1"),
    ];
    for (input, kind, server, location, stored, request) in rows {
        let s = spec(*kind, *server, *location);
        if input.is_empty() {
            assert_eq!(
                endpoint::self_hosted_base(server.unwrap(), Location::Local, "").unwrap(),
                "http://127.0.0.1:11434"
            );
            continue;
        }
        let (n, _) = endpoint::normalize(input, s).unwrap_or_else(|e| panic!("{input}: {e:?}"));
        assert_eq!(&n, stored, "stored form of {input:?}");
        assert_eq!(
            endpoint::request_base(&n, s),
            *request,
            "request base of {input:?}"
        );
        // Idempotent.
        assert_eq!(
            endpoint::normalize(&n, s).unwrap().0,
            n,
            "{input:?} not idempotent"
        );
    }
}

#[test]
fn invalid_inputs() {
    for bad in [
        "",
        "   ",
        "ftp://x.example",
        "http://user:pw@x.example",
        "http://",
        "http://exa mple.com",
        "file:///etc/passwd",
    ] {
        let e = endpoint::normalize(bad, spec(OpenaiCompat, None, None)).unwrap_err();
        assert_eq!(e.code, prism_protocol::ErrorCode::InvalidUrl, "{bad:?}");
    }
    let e = endpoint::self_hosted_base("ollama", Location::Lan, "").unwrap_err();
    assert_eq!(e.field.as_deref(), Some("host"));
    let e = endpoint::self_hosted_base("lmstudio", Location::Cloud, "").unwrap_err();
    assert_eq!(e.field.as_deref(), Some("location"));
}

/// Terminal commands pasted into the host field are still rejected, but marked
/// (`detail` starts with "terminal command:") so the UI can explain; other
/// inputs with spaces keep the generic "contains spaces" detail.
#[test]
fn pasted_terminal_commands() {
    let rows: &[(&str, bool)] = &[
        ("ollama run qwen3:14b", true),
        ("ollama serve", true),
        ("$ ollama pull qwen3:8b", true),
        ("OLLAMA_HOST=0.0.0.0:11434 ollama serve", true),
        ("lms server start", true),
        ("llama-server -m model.gguf --port 9931", true),
        ("vllm serve Qwen/Qwen3-8B", true),
        ("curl http://192.168.1.20:11434/api/tags", true),
        ("docker run -p 12434:12434 ai/smollm2", true),
        ("/usr/local/bin/ollama run qwen3", true),
        ("http://exa mple.com", false),
        ("192.168.1.20 11434", false),
        ("my server", false),
    ];
    for (input, cmd) in rows {
        assert_eq!(endpoint::looks_like_command(input), *cmd, "{input:?}");
        let e = endpoint::self_hosted_base("ollama", Location::Lan, input).unwrap_err();
        assert_eq!(e.code, prism_protocol::ErrorCode::InvalidUrl, "{input:?}");
        let detail = e.detail.unwrap_or_default();
        assert_eq!(
            detail.starts_with("terminal command:"),
            *cmd,
            "{input:?}: {detail}"
        );
        let e = endpoint::normalize(input, spec(OpenaiCompat, None, None)).unwrap_err();
        assert_eq!(e.code, prism_protocol::ErrorCode::InvalidUrl, "{input:?}");
    }
}

#[test]
fn warnings() {
    let codes = |input: &str, s: EndpointSpec<'static>| -> Vec<String> {
        endpoint::normalize(input, s)
            .unwrap()
            .1
            .into_iter()
            .map(|w| w.code)
            .collect()
    };
    assert!(codes(
        "https://api.openai.com/v1/chat/completions",
        spec(OpenaiCompat, None, None)
    )
    .contains(&"url_normalized".to_string()));
    assert!(
        codes("https://api.openai.com/v1", spec(OpenaiCompat, None, None)).is_empty(),
        "plain /v1 is not worth a warning"
    );
    assert!(
        codes("http://api.example.com", spec(OpenaiCompat, None, None))
            .contains(&"insecure_http".to_string())
    );
    assert!(
        codes("http://192.168.1.5:8000", spec(OpenaiCompat, None, None))
            .contains(&"unencrypted_lan".to_string())
    );
    assert!(codes("http://127.0.0.1:8000", spec(OpenaiCompat, None, None)).is_empty());
    assert!(
        codes("https://api.anthropic.com", spec(OpenaiCompat, None, None))
            .contains(&"kind_mismatch".to_string())
    );
    assert!(codes(
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
        spec(Anthropic, None, None)
    )
    .contains(&"kind_mismatch".to_string()));
    assert!(codes(
        "https://generativelanguage.googleapis.com/v1beta/openai",
        spec(Gemini, None, None)
    )
    .contains(&"kind_mismatch".to_string()));
}

#[test]
fn host_classes() {
    for (h, c) in [
        ("127.0.0.1", HostClass::Loopback),
        ("localhost", HostClass::Loopback),
        ("[::1]", HostClass::Loopback),
        ("10.1.2.3", HostClass::Private),
        ("172.16.0.1", HostClass::Private),
        ("172.32.0.1", HostClass::Public),
        ("192.168.0.10", HostClass::Private),
        ("100.64.1.1", HostClass::Private), // Tailscale / CGNAT
        ("169.254.3.4", HostClass::Private),
        ("[fd00::1]", HostClass::Private),
        ("mac-studio.local", HostClass::Private),
        ("nas.lan", HostClass::Private),
        ("gpu", HostClass::Private),
        ("api.openai.com", HostClass::Public),
        ("8.8.8.8", HostClass::Public),
    ] {
        assert_eq!(classify_host(h), c, "{h}");
    }
}

#[test]
fn resolve_shows_full_urls() {
    let r = endpoint::resolve(
        "192.168.1.20",
        spec(OpenaiCompat, Some("ollama"), Some(Location::Lan)),
    )
    .unwrap();
    assert_eq!(r.chat_url, "http://192.168.1.20:11434/v1/chat/completions");
    assert_eq!(r.models_url, "http://192.168.1.20:11434/v1/models");
    assert_eq!(r.native_url.as_deref(), Some("http://192.168.1.20:11434"));
    assert_eq!(r.host_class, HostClass::Private);
    let r = endpoint::resolve("https://api.anthropic.com", spec(Anthropic, None, None)).unwrap();
    assert_eq!(r.chat_url, "https://api.anthropic.com/v1/messages");
    let r = endpoint::resolve(
        "https://generativelanguage.googleapis.com",
        spec(Gemini, None, None),
    )
    .unwrap();
    assert_eq!(
        r.models_url,
        "https://generativelanguage.googleapis.com/v1beta/models"
    );
    // Perplexity: no implied /v1.
    let p = EndpointSpec {
        kind: OpenaiCompat,
        server: None,
        location: None,
        api_path: Some(""),
    };
    assert_eq!(
        endpoint::resolve("https://api.perplexity.ai", p)
            .unwrap()
            .chat_url,
        "https://api.perplexity.ai/chat/completions"
    );
}

#[test]
fn templates() {
    let mut vars = std::collections::BTreeMap::new();
    assert_eq!(
        endpoint::fill_template("https://{resource}.openai.azure.com/openai/v1", &vars)
            .unwrap_err(),
        "resource"
    );
    vars.insert("resource".to_string(), "my-res".to_string());
    assert_eq!(
        endpoint::fill_template("https://{resource}.openai.azure.com/openai/v1", &vars).unwrap(),
        "https://my-res.openai.azure.com/openai/v1"
    );
}
