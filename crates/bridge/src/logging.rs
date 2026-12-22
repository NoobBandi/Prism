//! Prism's own log: `<PRISM_HOME>/logs/prism.log`.
//!
//! Warnings and errors from the engine, the bridge and the app (provider and
//! stream errors with their status and the retry decisions, tool failures
//! that are Prism's, failed bridge commands, UI script errors, updater
//! failures, panics) go to one file, so a problem can be looked at after the
//! red notice is gone. `PRISM_LOG` (an `EnvFilter`, e.g. `info` or
//! `prism_engine=debug`) changes what is written; the default is `warn`.
//!
//! - Rotated by size: `prism.log` up to [`MAX_BYTES`], then `prism.log.1`,
//!   `prism.log.2`; [`KEEP`] files in all.
//! - Every entry goes through [`redact`] (API keys, bearer tokens,
//!   passwords, private keys, credentials in URLs) and is cut at
//!   [`MAX_ENTRY_BYTES`]. Callers log short error strings, never message
//!   text or tool output.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use regex::Regex;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer};

/// The log's file name in `<PRISM_HOME>/logs`.
pub const LOG_FILE: &str = "prism.log";
/// Size at which the log is rotated.
pub const MAX_BYTES: u64 = 5 * 1024 * 1024;
/// Files kept: `prism.log`, `prism.log.1`, `prism.log.2`.
pub const KEEP: usize = 3;
/// Longest entry written (a panic with its backtrace fits).
pub const MAX_ENTRY_BYTES: usize = 8 * 1024;

/// `<home>/logs`.
pub fn dir(home: &Path) -> PathBuf {
    home.join("logs")
}

/// A log file rotated by size. Writes are whole entries, redacted.
pub struct RotatingFile {
    dir: PathBuf,
    max_bytes: u64,
    keep: usize,
    state: Mutex<Option<(File, u64)>>,
}

impl RotatingFile {
    pub fn new(dir: PathBuf, max_bytes: u64, keep: usize) -> Self {
        Self { dir, max_bytes, keep: keep.max(1), state: Mutex::new(None) }
    }

    /// The current file.
    pub fn path(&self) -> PathBuf {
        self.dir.join(LOG_FILE)
    }

    fn numbered(&self, n: usize) -> PathBuf {
        if n == 0 {
            self.path()
        } else {
            self.dir.join(format!("{LOG_FILE}.{n}"))
        }
    }

    /// `prism.log` → `.1` → `.2` …, the oldest dropped.
    fn rotate(&self) {
        let last = self.keep - 1;
        let _ = std::fs::remove_file(self.numbered(last));
        for n in (0..last).rev() {
            let _ = std::fs::rename(self.numbered(n), self.numbered(n + 1));
        }
    }

    fn open(&self) -> Option<(File, u64)> {
        std::fs::create_dir_all(&self.dir).ok()?;
        let f = OpenOptions::new().create(true).append(true).open(self.path()).ok()?;
        let size = f.metadata().map(|m| m.len()).unwrap_or(0);
        Some((f, size))
    }

    /// Write one entry (redacted, cut to [`MAX_ENTRY_BYTES`], ending in a
    /// newline), rotating first when it would not fit.
    pub fn write_entry(&self, entry: &str) {
        let mut text = redact(entry.trim_end());
        if text.len() > MAX_ENTRY_BYTES {
            let cut = (0..=MAX_ENTRY_BYTES).rev().find(|&i| text.is_char_boundary(i)).unwrap_or(0);
            text.truncate(cut);
            text.push_str(" …[cut]");
        }
        text.push('\n');
        let Ok(mut state) = self.state.lock() else { return };
        if state.is_none() {
            *state = self.open();
        }
        if state.as_ref().is_some_and(|(_, size)| *size > 0 && size + text.len() as u64 > self.max_bytes) {
            *state = None; // close before renaming (Windows)
            self.rotate();
            *state = self.open();
        }
        if let Some((f, size)) = state.as_mut() {
            if f.write_all(text.as_bytes()).is_ok() {
                *size += text.len() as u64;
            }
        }
    }
}

/// What `tracing`'s formatter writes one event into: kept until the event
/// is complete, then written as one entry.
pub struct EntryWriter<'a> {
    file: &'a RotatingFile,
    buf: Vec<u8>,
}

impl Write for EntryWriter<'_> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Drop for EntryWriter<'_> {
    fn drop(&mut self) {
        if !self.buf.is_empty() {
            self.file.write_entry(&String::from_utf8_lossy(&self.buf));
        }
    }
}

/// `tracing`'s writer for the log.
#[derive(Clone)]
pub struct LogWriter(Arc<RotatingFile>);

impl<'a> MakeWriter<'a> for LogWriter {
    type Writer = EntryWriter<'a>;
    fn make_writer(&'a self) -> Self::Writer {
        EntryWriter { file: &self.0, buf: Vec::new() }
    }
}

static LOG: OnceLock<Arc<RotatingFile>> = OnceLock::new();

/// Start logging to `<home>/logs/prism.log` (and to stderr with `stderr`,
/// filtered by `RUST_LOG`, default `info`), and log panics. Once per
/// process; later calls only return the path. `None`: logging could not be
/// set up (another subscriber is installed).
pub fn init(home: &Path, stderr: bool) -> Option<PathBuf> {
    if let Some(f) = LOG.get() {
        return Some(f.path());
    }
    let file = Arc::new(RotatingFile::new(dir(home), MAX_BYTES, KEEP));
    let filter = EnvFilter::try_from_env("PRISM_LOG").unwrap_or_else(|_| EnvFilter::new("warn"));
    let file_layer = tracing_subscriber::fmt::layer()
        .with_ansi(false)
        .with_target(true)
        .with_writer(LogWriter(file.clone()))
        .with_filter(filter);
    let registry = tracing_subscriber::registry().with(file_layer);
    let installed = if stderr {
        let console = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
        registry.with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr).with_filter(console)).try_init()
    } else {
        registry.try_init()
    };
    if installed.is_err() {
        return None;
    }
    let _ = LOG.set(file.clone());
    file.write_entry(&format!(
        "{} ---- Prism {} started (pid {}, {} {})",
        chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ"),
        env!("CARGO_PKG_VERSION"),
        std::process::id(),
        std::env::consts::OS,
        std::env::consts::ARCH
    ));
    log_panics();
    Some(file.path())
}

/// Panics go to the log (message, place, a short backtrace), then to the
/// hook that was there before (stderr).
fn log_panics() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "(no message)".into());
        let place = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let thread = std::thread::current().name().unwrap_or("unnamed").to_string();
        let trace = backtrace_of_ours(&std::backtrace::Backtrace::force_capture().to_string());
        tracing::error!(target: "prism::panic", "panic in thread '{thread}' at {place}: {msg}\n{trace}");
        previous(info);
    }));
}

/// A backtrace without the frames of the standard library, the runtime and
/// this hook: the frames whose `at file:line` is in Prism's (or a crate's)
/// source, at most 20.
fn backtrace_of_ours(trace: &str) -> String {
    let lines: Vec<&str> = trace.lines().collect();
    let mut out = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        let Some(at) = lines.get(i + 1).map(|l| l.trim_start()).filter(|l| l.starts_with("at ")) else { continue };
        if line.trim_start().starts_with("at ") || at.contains("/rustc/") || at.contains("/library/std/") || at.contains("src/logging.rs") {
            continue;
        }
        out.push(format!("{line}\n{}", lines[i + 1]));
        if out.len() == 20 {
            break;
        }
    }
    out.join("\n")
}

/// A bridge command that failed, for the log (its name and short error;
/// never its arguments).
pub fn call_failed(cmd: &str, err: &str) {
    tracing::warn!(target: "prism::bridge", cmd, "command failed: {}", short(err, 400));
}

/// A warning from the desktop shell (`target` names the part: `updater`,
/// `app` …), for crates that don't use `tracing` themselves.
pub fn app_warning(part: &str, msg: &str) {
    tracing::warn!(target: "prism::app", part, "{}", short(msg, 1000));
}

/// The command the front end reports its script errors with (handled by
/// the transports, Tauri and the dev server, for every bridge).
pub const CLIENT_ERROR_CMD: &str = "log_client_error";

/// A UI script error reported by the front end (`log_client_error`).
pub fn client_error(args: &serde_json::Value) {
    let s = |k: &str| args.get(k).and_then(|v| v.as_str()).unwrap_or("");
    let at = match (s("source"), args.get("line").and_then(|v| v.as_u64())) {
        ("", _) => String::new(),
        (src, Some(line)) => format!(" at {}:{line}", short(src, 200)),
        (src, None) => format!(" at {}", short(src, 200)),
    };
    let kind = if s("kind").is_empty() { "error" } else { s("kind") };
    tracing::warn!(target: "prism::ui", "{} {kind}{at}: {}", short(s("transport"), 20), short(s("message"), 500));
}

/// `s` cut to about `max` bytes (on a char boundary).
pub fn short(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.len() <= max {
        return s.to_string();
    }
    let cut = (0..=max).rev().find(|&i| s.is_char_boundary(i)).unwrap_or(0);
    format!("{}…", &s[..cut])
}

/// `text` with secrets replaced by `[redacted]`: bearer tokens and
/// `Authorization` headers, `api_key=` / `"token": "…"` / `password:` style
/// values, well-known key formats (`sk-…`, `AIza…`, `ghp_…`, JWTs, AWS key
/// ids …), user and password in URLs, private-key blocks, and long
/// mixed-case random-looking strings.
pub fn redact(text: &str) -> String {
    static RULES: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    let rules = RULES.get_or_init(|| {
        [
            // PEM private keys, whole.
            (r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)", "[redacted private key]"),
            // user:password@ in URLs.
            (r"(?i)\b([a-z][a-z0-9+.\-]*://)[^\s/@:]+:[^\s/@]+@", "${1}[redacted]@"),
            // Authorization: Bearer x / Basic x, also as JSON or a header dump.
            (r#"(?i)\b(authorization|proxy-authorization)("?\s*[:=]\s*"?)(bearer\s+|basic\s+|token\s+)?[^\s",;}]+"#, "${1}${2}${3}[redacted]"),
            (r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/=\-]{8,}", "${1} [redacted]"),
            // key = value pairs whose name says secret (JSON, query strings, headers, env).
            (
                r#"(?i)\b([a-z0-9_\-]*(?:api[_\-]?key|apikey|secret|password|passwd|passphrase|access[_\-]?token|refresh[_\-]?token|id[_\-]?token|auth[_\-]?token|session[_\-]?token|private[_\-]?key|client[_\-]?secret|x-goog-api-key|cookie))("?\s*[:=]\s*"?)([^\s"&,;}]+)"#,
                "${1}${2}[redacted]",
            ),
            (r#"(?i)([?&](?:key|token|sig|signature|code)=)[^&\s"]+"#, "${1}[redacted]"),
            // Well-known key formats.
            (r"\bsk-[A-Za-z0-9_\-]{8,}", "[redacted]"),
            (r"\bAIza[0-9A-Za-z_\-]{20,}", "[redacted]"),
            (r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}", "[redacted]"),
            (r"\bgithub_pat_[A-Za-z0-9_]{20,}", "[redacted]"),
            (r"\bxox[abprs]-[A-Za-z0-9\-]{10,}", "[redacted]"),
            (r"\bhf_[A-Za-z0-9]{20,}", "[redacted]"),
            (r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "[redacted]"),
            (r"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]*", "[redacted jwt]"),
        ]
        .into_iter()
        .map(|(p, r)| (Regex::new(p).expect("redaction rule"), r))
        .collect()
    });
    let mut out = text.to_string();
    for (re, with) in rules {
        if re.is_match(&out) {
            out = re.replace_all(&out, *with).into_owned();
        }
    }
    redact_random(&out)
}

/// Long strings of letters and digits that mix upper case, lower case and
/// digits (keys and tokens of unknown formats). Hex hashes, UUIDs and words
/// are left alone.
fn redact_random(text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"[A-Za-z0-9_\-+/]{32,}={0,2}").expect("token rule"));
    re.replace_all(text, |c: &regex::Captures| {
        let t = &c[0];
        let upper = t.chars().filter(|c| c.is_ascii_uppercase()).count();
        let lower = t.chars().filter(|c| c.is_ascii_lowercase()).count();
        let digits = t.chars().filter(|c| c.is_ascii_digit()).count();
        let is_path = t.contains('/') && t.split('/').all(|p| p.len() < 32);
        if upper >= 3 && lower >= 3 && digits >= 3 && !is_path {
            "[redacted]".to_string()
        } else {
            t.to_string()
        }
    })
    .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_redacted() {
        // In two parts, so that secret scanners don't take these made-up ones for real.
        let cases = [
            ("Authorization: Bearer sk-ant-api03-AbC123xyz987", "sk-ant"),
            (r#"{"authorization":"Bearer abcdefgh12345678"}"#, "abcdefgh12345678"),
            ("x-api-key: sk-proj-0123456789abcdef", "0123456789abcdef"),
            (r#"{"api_key": "plainsecretvalue"}"#, "plainsecretvalue"),
            ("password=hunter2&user=me", "hunter2"),
            ("OPENAI_API_KEY=abc123def456", "abc123def456"),
            (concat!("GET https://generativelanguage.googleapis.com/v1/models?key=AIza", "SyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUvW"), "AIzaSyA1"),
            ("cloning https://bob:s3cr3t@github.com/x/y.git", "s3cr3t"),
            (concat!("token ghp_", "abcdefghijklmnopqrstuvwxyz0123456789 leaked"), "ghp_abcdef"),
            (concat!("id_token eyJh", "bGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl"), "eyJhbGci"),
            (concat!("aws AKIA", "IOSFODNN7EXAMPLE"), concat!("AKIA", "IOSFODNN7EXAMPLE")),
            ("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAA"),
            ("unknown key Xk9fQ2mZ7pL4vR8tW1yB6nC3hJ5dG0sA in a body", "Xk9fQ2mZ7pL4vR8tW1yB6nC3hJ5dG0sA"),
            ("sshpass passphrase: correct-horse", "correct-horse"),
        ];
        for (input, secret) in cases {
            let out = redact(input);
            assert!(!out.contains(secret), "{input:?} → {out:?}");
            assert!(out.contains("[redacted"), "{input:?} → {out:?}");
        }
    }

    #[test]
    fn ordinary_text_is_kept() {
        for s in [
            "provider error: http 429: rate limited (retry after 7s)",
            "checkpoint 674b3c50729ade57e1a8c3f9b2d4e6f8a0b1c2d3 restored",
            "thread 3b57e384-32c8-4bd1-9485-f9f78696995d: tool shell failed",
            "/Volumes/Data/Prism/worktrees/errs/crates/engine/src/provider/anthropic.rs:1283",
            "model qwen4-35b-a3b-fp8 on tenkstack: connection refused",
            "The API key is wrong or lacks permission.",
        ] {
            assert_eq!(redact(s), s);
        }
    }

    #[test]
    fn rotates_by_size_and_keeps_three_files() {
        let d = tempfile::tempdir().unwrap();
        let f = RotatingFile::new(d.path().join("logs"), 1000, 3);
        let line = "x".repeat(299);
        for i in 0..20 {
            f.write_entry(&format!("{i:02} {line}"));
        }
        let names: Vec<String> = {
            let mut v: Vec<String> = std::fs::read_dir(d.path().join("logs")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
            v.sort();
            v
        };
        assert_eq!(names, ["prism.log", "prism.log.1", "prism.log.2"]);
        for n in &names {
            let len = std::fs::metadata(d.path().join("logs").join(n)).unwrap().len();
            assert!(len <= 1000, "{n}: {len}");
        }
        let current = std::fs::read_to_string(f.path()).unwrap();
        assert!(current.starts_with("18 ") && current.contains("\n19 "), "{current}");
        assert!(std::fs::read_to_string(d.path().join("logs/prism.log.2")).unwrap().starts_with("12 "));
    }

    #[test]
    fn entries_are_redacted_and_cut() {
        let d = tempfile::tempdir().unwrap();
        let f = RotatingFile::new(d.path().to_path_buf(), MAX_BYTES, KEEP);
        f.write_entry("WARN provider: http 401 for key sk-live-abcdefghijklmnop");
        f.write_entry(&"y".repeat(MAX_ENTRY_BYTES * 2));
        let text = std::fs::read_to_string(f.path()).unwrap();
        assert!(!text.contains("abcdefghijklmnop") && text.contains("[redacted]"), "{text}");
        let long = text.lines().nth(1).unwrap();
        assert!(long.len() < MAX_ENTRY_BYTES + 20 && long.ends_with("…[cut]"));
    }

    #[test]
    fn client_errors_and_short() {
        assert_eq!(short("abcdef", 3), "abc…");
        assert_eq!(short("中文字", 4), "中…");
        // Doesn't panic on odd input.
        client_error(&serde_json::json!({"message": 3, "line": "x"}));
    }
}
