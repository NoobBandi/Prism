//! Self-hosted server types (appendix A of the v0.2.0 plan): default ports
//! and API paths. One table used by host normalisation, presets and the
//! engine's server fingerprinting / native metadata readers.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ServerSpec {
    /// Value of `ProviderConfig.server`.
    pub id: &'static str,
    pub name: &'static str,
    /// Port added when the user types a host without one.
    pub default_port: u16,
    /// Ports used by older releases (informational, shown as hints).
    pub legacy_ports: &'static [u16],
    /// OpenAI-compatible API path below the host root (`/v1`, `/api/v1` ...).
    pub api_path: &'static str,
    /// Hosted variant reachable with a key (only Ollama Cloud today).
    pub cloud_url: Option<&'static str>,
    /// Generic server: keep the user's path instead of using `api_path`.
    pub keep_path: bool,
}

pub const SERVERS: &[ServerSpec] = &[
    ServerSpec {
        id: "ollama",
        name: "Ollama",
        default_port: 11434,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: Some("https://ollama.com"),
        keep_path: false,
    },
    ServerSpec {
        id: "lmstudio",
        name: "LM Studio",
        default_port: 1234,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "llamacpp",
        name: "llama.cpp",
        default_port: 9931,
        legacy_ports: &[8080],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "vllm",
        name: "vLLM",
        default_port: 8000,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "sglang",
        name: "SGLang",
        default_port: 30000,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "jan",
        name: "Jan",
        default_port: 1337,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "localai",
        name: "LocalAI",
        default_port: 8080,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "koboldcpp",
        name: "KoboldCpp",
        default_port: 5001,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "lemonade",
        name: "Lemonade",
        default_port: 13305,
        legacy_ports: &[8000],
        api_path: "/api/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "docker",
        name: "Docker Model Runner",
        default_port: 12434,
        legacy_ports: &[],
        api_path: "/engines/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "mlx-lm",
        name: "mlx-lm",
        default_port: 8080,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "textgen",
        name: "text-generation-webui",
        default_port: 5000,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "gpt4all",
        name: "GPT4All",
        default_port: 4891,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: false,
    },
    ServerSpec {
        id: "openai-compatible",
        name: "OpenAI-compatible server",
        default_port: 8080,
        legacy_ports: &[],
        api_path: "/v1",
        cloud_url: None,
        keep_path: true,
    },
];

pub fn spec(id: &str) -> Option<&'static ServerSpec> {
    SERVERS.iter().find(|s| s.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_server_can_be_told_apart_and_joined_to_a_host() {
        let mut ids: Vec<_> = SERVERS.iter().map(|s| s.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), SERVERS.len());
        for s in SERVERS {
            assert!(s.api_path.starts_with('/') && !s.api_path.ends_with('/'), "{}", s.id);
            assert!(s.default_port > 1023 && !s.legacy_ports.contains(&s.default_port), "{}", s.id);
            assert!(s.cloud_url.is_none_or(|u| u.starts_with("https://") && !u.ends_with('/')), "{}", s.id);
        }
    }

    #[test]
    fn found_by_its_exact_id() {
        assert_eq!(spec("lmstudio").unwrap().default_port, 1234);
        assert!(spec("openai-compatible").unwrap().keep_path);
        assert!(spec("LMStudio").is_none() && spec("").is_none());
    }
}
