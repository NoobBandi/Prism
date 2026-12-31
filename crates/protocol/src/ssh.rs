//! SSH hosts: connection state, login prompts and errors the front-end shows
//! (Settings › SSH Hosts, the host chips under the composer, prompt dialogs).
//!
//! These events belong to a connection, not a conversation: the bridge sends
//! them with `thread_id: null`.

use serde::{Deserialize, Serialize};

/// Why an SSH connection or command failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SshErrorCode {
    /// No `ssh` program was found.
    SshNotFound,
    /// The host name could not be resolved.
    Dns,
    /// Nothing listens on that port (or a firewall said no).
    Refused,
    /// No answer in time.
    Timeout,
    /// The server refused every key / password.
    AuthFailed,
    /// The host's key is not in known_hosts and wasn't trusted.
    HostKeyUnknown,
    /// The host's key is not the one known_hosts has: possibly an attack.
    HostKeyChanged,
    /// The user cancelled a login prompt.
    PromptCancelled,
    /// The connection went away (network change, sleep, server restart).
    ConnectionLost,
    /// Not a POSIX host (Prism needs `sh`, `uname`, `cat`, …).
    UnsupportedOs,
    Other,
}

impl SshErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            SshErrorCode::SshNotFound => "ssh_not_found",
            SshErrorCode::Dns => "dns",
            SshErrorCode::Refused => "refused",
            SshErrorCode::Timeout => "timeout",
            SshErrorCode::AuthFailed => "auth_failed",
            SshErrorCode::HostKeyUnknown => "host_key_unknown",
            SshErrorCode::HostKeyChanged => "host_key_changed",
            SshErrorCode::PromptCancelled => "prompt_cancelled",
            SshErrorCode::ConnectionLost => "connection_lost",
            SshErrorCode::UnsupportedOs => "unsupported_os",
            SshErrorCode::Other => "other",
        }
    }
}

/// A failure with a stable code; `detail` is ssh's own text (shown under Details).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshErrorInfo {
    pub code: SshErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// `host_key_changed`: the offending line, e.g. `/Users/me/.ssh/known_hosts:12`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub known_hosts_line: Option<String>,
}

impl SshErrorInfo {
    pub fn new(code: SshErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), detail: None, known_hosts_line: None }
    }
    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        let d: String = detail.into();
        self.detail = (!d.trim().is_empty()).then_some(d);
        self
    }
}

impl std::fmt::Display for SshErrorInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SshErrorInfo {}

/// Connection state of a host.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SshState {
    /// No connection (never opened, closed when idle, or it went away).
    #[default]
    Idle,
    Connecting,
    Connected,
    Failed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshHostStatus {
    pub host: String,
    pub state: SshState,
    /// Time the last connection took.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<SshErrorInfo>,
}

/// What ssh asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SshPromptKind {
    /// "The authenticity of host … can't be established": trust its key?
    HostKey,
    /// The passphrase of a key file.
    Passphrase,
    Password,
    /// A one-time code (keyboard-interactive).
    Otp,
    /// The user's password for `sudo`, which runs the command in `text`.
    Sudo,
    /// Anything else ssh asks; `text` is its own words.
    Other,
}

/// A login prompt waiting for the user (answer with `ssh_prompt_answer`).
/// The answer goes straight to ssh: it is never stored, logged or shown to
/// the model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshPrompt {
    pub request_id: String,
    pub host: String,
    pub host_label: String,
    /// `user@host:port` as configured.
    pub target: String,
    pub kind: SshPromptKind,
    /// ssh's prompt text.
    pub text: String,
    /// `sudo`: the conversation whose command needs it (asked there).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    /// `sudo`: the password typed before was wrong (the same `request_id`
    /// asks again; it is closed when a password was right or none came).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retry: bool,
    /// `host_key`: `SHA256:…`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// `host_key`: `ED25519`, `ECDSA`, `RSA` …
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_type: Option<String>,
    /// `passphrase`: the key file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_path: Option<String>,
}

/// What Prism learned about a host on its first connection (cached in
/// `$PRISM_HOME/ssh/facts.json`; the tool descriptions show it).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshFacts {
    /// `uname -s`: `Linux`, `Darwin`, `FreeBSD` …
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub arch: String,
    /// `PRETTY_NAME` from /etc/os-release (or `macOS 15.2`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pretty: Option<String>,
    /// The login shell (`$SHELL`).
    #[serde(default)]
    pub shell: String,
    /// Which of rg, git, sudo, bash, sha256sum, python3 … it has.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<String>,
    /// `PATH` as the user's interactive login shell sets it (nvm, pyenv,
    /// ~/.local/bin …): commands run with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_path: Option<String>,
    /// `sudo` was seen to need a password here (Prism asks the user for it).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sudo_password: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    /// RFC 3339.
    #[serde(default)]
    pub updated_at: String,
}

impl SshFacts {
    /// `Ubuntu 24.04 x86_64, bash`.
    pub fn summary(&self) -> String {
        let os = self.pretty.clone().unwrap_or_else(|| self.os.clone());
        let shell = self.shell.rsplit('/').next().unwrap_or("").to_string();
        [format!("{os} {}", self.arch).trim().to_string(), shell].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")
    }
}

/// Events about connections (sent with `thread_id: null`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SshEvent {
    /// A host connected, started connecting, went idle or failed.
    SshStatus {
        #[serde(flatten)]
        status: SshHostStatus,
    },
    /// ssh asks for something (host key, passphrase, password, code).
    SshPrompt {
        #[serde(flatten)]
        prompt: SshPrompt,
    },
    /// A prompt is no longer waiting (answered, cancelled or timed out).
    SshPromptClosed { request_id: String },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_are_flat_json() {
        let ev = SshEvent::SshStatus { status: SshHostStatus { host: "web".into(), state: SshState::Connected, latency_ms: Some(180), error: None } };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["type"], "ssh_status");
        assert_eq!(v["host"], "web");
        assert_eq!(v["state"], "connected");
        let back: SshEvent = serde_json::from_value(v).unwrap();
        assert_eq!(back, ev);
        let f = SshFacts { os: "Linux".into(), arch: "x86_64".into(), pretty: Some("Ubuntu 24.04".into()), shell: "/bin/bash".into(), ..Default::default() };
        assert_eq!(f.summary(), "Ubuntu 24.04 x86_64, bash");
    }
}
