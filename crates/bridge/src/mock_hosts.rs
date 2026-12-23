//! The mock's fake SSH hosts (`prism-devserver --mock`): Settings › SSH Hosts,
//! the host chips and remote turns can be exercised without a server.
//!
//! - `staging` connects; the first time it asks to trust its host key.
//! - Hosts whose address mentions `old` fail with a changed host key.
//! - A host with a key file asks for its passphrase on every connect.
//! - `PRISM_MOCK_SSH=offline` makes every host refuse the connection.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use prism_config::{Config, HostAccess, SshHost};
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::EventSink;

pub const FINGERPRINT: &str = "SHA256:Jq3k5vYb0pR4tWm2eXo9sN7uC1aZgHdLfQ8iKjT6yVw";

/// Hosts the sample config starts with.
pub fn sample_hosts() -> BTreeMap<String, SshHost> {
    let mut m = BTreeMap::new();
    m.insert(
        "staging".into(),
        SshHost { label: Some("Staging web".into()), alias: Some("staging".into()), default_dir: "/srv/app".into(), ..Default::default() },
    );
    m.insert(
        "old-box".into(),
        SshHost { label: Some("Old box".into()), hostname: Some("old-box.lan".into()), user: Some("root".into()), access: HostAccess::ReadOnly, ..Default::default() },
    );
    m
}

/// A remote file the mock agent changed: (host, path, before, after).
#[derive(Clone)]
struct Backup {
    host: String,
    path: String,
    before: String,
    after: String,
    /// The diff from `before` to `after` (when the change made one).
    diff: String,
}

pub struct MockHosts {
    sink: EventSink,
    status: Mutex<HashMap<String, Value>>,
    trusted: Mutex<HashSet<String>>,
    prompts: Mutex<HashMap<String, oneshot::Sender<Option<String>>>>,
    audit: Mutex<Vec<Value>>,
    backups: Mutex<HashMap<String, Backup>>,
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn facts() -> Value {
    json!({ "os": "Linux", "arch": "x86_64", "pretty": "Ubuntu 24.04 LTS", "shell": "/bin/bash", "tools": ["rg", "git", "sudo", "sha256sum", "systemctl"], "latency_ms": 184, "updated_at": now() })
}

fn err(code: &str, message: &str, detail: &str) -> Value {
    json!({ "code": code, "message": message, "detail": detail })
}

impl MockHosts {
    pub fn new(sink: EventSink) -> Self {
        MockHosts { sink, status: Mutex::new(HashMap::new()), trusted: Mutex::new(HashSet::new()), prompts: Mutex::new(HashMap::new()), audit: Mutex::new(Vec::new()), backups: Mutex::new(HashMap::new()) }
    }

    fn emit(&self, ev: Value) {
        (self.sink)(json!({ "thread_id": Value::Null, "event": ev }));
    }

    fn set_status(&self, id: &str, state: &str, latency: Option<u64>, error: Option<Value>) -> Value {
        let mut st = json!({ "host": id, "state": state });
        if let Some(l) = latency {
            st["latency_ms"] = json!(l);
        }
        if let Some(e) = error {
            st["error"] = e;
        }
        self.status.lock().unwrap().insert(id.to_string(), st.clone());
        let mut ev = st.clone();
        ev["type"] = json!("ssh_status");
        self.emit(ev);
        st
    }

    pub fn status(&self, id: &str) -> Value {
        self.status.lock().unwrap().get(id).cloned().unwrap_or_else(|| json!({ "host": id, "state": "idle" }))
    }

    pub fn connected(&self, id: &str) -> bool {
        self.status(id)["state"] == "connected"
    }

    /// Ask the UI (two minutes at most).
    async fn prompt(&self, id: &str, h: &SshHost, kind: &str, text: String, extra: Value) -> Option<String> {
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.prompts.lock().unwrap().insert(request_id.clone(), tx);
        let mut ev = json!({ "type": "ssh_prompt", "request_id": request_id, "host": id, "host_label": h.display_label(id), "target": h.target(), "kind": kind, "text": text });
        if let (Some(o), Some(x)) = (ev.as_object_mut(), extra.as_object()) {
            for (k, v) in x {
                o.insert(k.clone(), v.clone());
            }
        }
        self.emit(ev);
        let answer = tokio::time::timeout(Duration::from_secs(120), rx).await.ok().and_then(|r| r.ok()).flatten();
        self.prompts.lock().unwrap().remove(&request_id);
        self.emit(json!({ "type": "ssh_prompt_closed", "request_id": request_id }));
        answer
    }

    /// Connect a host the fake way (prompts included). `Err`: the error object.
    pub async fn connect(&self, id: &str, h: &SshHost) -> Result<Value, Value> {
        if self.connected(id) {
            return Ok(self.status(id));
        }
        self.set_status(id, "connecting", None, None);
        tokio::time::sleep(Duration::from_millis(500)).await;
        let addr = format!("{} {}", h.alias.as_deref().unwrap_or(""), h.hostname.as_deref().unwrap_or(""));
        let fail = |this: &Self, e: Value| {
            this.set_status(id, "failed", None, Some(e.clone()));
            Err(e)
        };
        if std::env::var("PRISM_MOCK_SSH").as_deref() == Ok("offline") {
            return fail(self, err("refused", "The host refused the connection: nothing listens for SSH on that port, or a firewall blocks it.", &format!("ssh: connect to host {} port 22: Connection refused", h.alias.as_deref().or(h.hostname.as_deref()).unwrap_or("?"))));
        }
        if addr.contains("old") {
            let mut e = err(
                "host_key_changed",
                "The host's key is not the one this computer knows. This can mean someone is intercepting the connection, or that the server was reinstalled. Prism won't connect; check with the server's admin, then remove the old key in a terminal (ssh-keygen -R <host>).",
                "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\nThe fingerprint for the ED25519 key sent by the remote host is\nSHA256:9bW2kQ0xR7mNcE4tYvH1pLsA8uDfJgZo3iKe5TqXyC6.\nOffending ED25519 key in /Users/you/.ssh/known_hosts:14\nHost key verification failed.",
            );
            e["known_hosts_line"] = json!("~/.ssh/known_hosts:14");
            return fail(self, e);
        }
        if !self.trusted.lock().unwrap().contains(id) {
            let host = h.alias.clone().or(h.hostname.clone()).unwrap_or_default();
            let text = format!("The authenticity of host '{host} (203.0.113.10)' can't be established.\nED25519 key fingerprint is {FINGERPRINT}.\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?");
            match self.prompt(id, h, "host_key", text, json!({ "fingerprint": FINGERPRINT, "key_type": "ED25519" })).await {
                Some(a) if a == "yes" || a == FINGERPRINT => {
                    self.trusted.lock().unwrap().insert(id.to_string());
                }
                _ => return fail(self, err("host_key_unknown", "The host's key wasn't trusted, so Prism didn't connect.", "Host key verification failed.")),
            }
        }
        if let Some(key) = &h.identity_file {
            let text = format!("Enter passphrase for key '{key}': ");
            match self.prompt(id, h, "passphrase", text, json!({ "key_path": key })).await {
                Some(a) if !a.is_empty() => {}
                _ => return fail(self, err("prompt_cancelled", "The login prompt was cancelled.", "")),
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        Ok(self.set_status(id, "connected", Some(184), None))
    }

    pub fn record(&self, mut entry: Value) {
        entry["ts"] = json!(now());
        let mut a = self.audit.lock().unwrap();
        a.insert(0, entry);
        a.truncate(500);
    }

    /// Keep a changed file's old content (and the diff that changed it); returns the backup id.
    pub fn backup(&self, host: &str, path: &str, before: &str, after: &str, diff: &str) -> String {
        let id = uuid::Uuid::new_v4().simple().to_string()[..16].to_string();
        self.backups.lock().unwrap().insert(id.clone(), Backup { host: host.into(), path: path.into(), before: before.into(), after: after.into(), diff: diff.into() });
        id
    }

    /// The same change backwards: `+`/`-` lines and hunk ranges swapped.
    fn reverse(diff: &str) -> String {
        let mut out = String::new();
        for l in diff.lines() {
            let r = if let Some(rest) = l.strip_prefix("--- a") {
                format!("--- a{rest}")
            } else if l.starts_with("+++ ") {
                l.to_string()
            } else if let Some(h) = l.strip_prefix("@@ ") {
                let parts: Vec<&str> = h.split_whitespace().collect();
                match parts.as_slice() {
                    [a, b, ..] => format!("@@ -{} +{} @@", b.trim_start_matches('+'), a.trim_start_matches('-')),
                    _ => l.to_string(),
                }
            } else if let Some(x) = l.strip_prefix('+') {
                format!("-{x}")
            } else if let Some(x) = l.strip_prefix('-') {
                format!("+{x}")
            } else {
                l.to_string()
            };
            out.push_str(&r);
            out.push('\n');
        }
        out
    }

    fn diff(path: &str, from: &str, to: &str) -> String {
        let mut d = format!("--- a{path}\n+++ b{path}\n@@ -1,{} +1,{} @@\n", from.lines().count(), to.lines().count());
        for l in from.lines() {
            d.push_str(&format!("-{l}\n"));
        }
        for l in to.lines() {
            d.push_str(&format!("+{l}\n"));
        }
        d
    }

    /// The host commands (`None`: not one).
    pub async fn call(&self, config: &Mutex<Config>, threads: &[prism_protocol::ThreadSummary], cmd: &str, args: &Value) -> Option<Result<Value, String>> {
        let s = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_string);
        let saved = || (self.sink)(crate::config_event("saved", None, None));
        let res = match cmd {
            "ssh_hosts" => {
                let cfg = config.lock().unwrap().clone();
                Ok(Value::Array(
                    cfg.ssh_hosts
                        .iter()
                        .map(|(id, h)| {
                            let st = self.status(id);
                            let f = (st["state"] == "connected" || self.trusted.lock().unwrap().contains(id)).then(facts);
                            crate::hosts::entry(id, h, st, f, crate::hosts::used_by(threads, id))
                        })
                        .collect(),
                ))
            }
            "save_ssh_host" => (|| {
                let (id, old, host) = crate::hosts::parse_save(args)?;
                let mut cfg = config.lock().unwrap();
                let id = crate::hosts::apply_save(&mut cfg, id, old, host)?;
                let h = cfg.ssh_hosts.get(&id).cloned();
                drop(cfg);
                saved();
                Ok(json!({ "id": id, "host": h }))
            })(),
            "delete_ssh_host" => {
                let id = s("id").unwrap_or_default();
                config.lock().unwrap().ssh_hosts.remove(&id);
                self.status.lock().unwrap().remove(&id);
                saved();
                Ok(Value::Null)
            }
            "save_ssh_settings" => match serde_json::from_value::<prism_config::SshConfig>(args.get("ssh").cloned().unwrap_or_default()) {
                Ok(v) => {
                    config.lock().unwrap().ssh = v;
                    saved();
                    Ok(Value::Null)
                }
                Err(e) => Err(format!("invalid settings: {e}")),
            },
            "ssh_import_candidates" => {
                let have: HashSet<String> = config.lock().unwrap().ssh_hosts.values().filter_map(|h| h.alias.clone()).collect();
                let c = |alias: &str, host: &str, user: &str, jump: Option<&str>| json!({ "alias": alias, "hostname": host, "user": user, "port": 22, "proxy_jump": jump, "already": have.contains(alias), "file": "~/.ssh/config" });
                Ok(json!([
                    c("staging", "203.0.113.10", "deploy", None),
                    c("bastion", "bastion.example.com", "ops", None),
                    c("db1", "10.0.2.15", "postgres", Some("bastion")),
                    c("pi", "raspberrypi.local", "pi", None),
                ]))
            }
            "ssh_test" => {
                let unsaved: Option<SshHost> = args.get("host").filter(|h| h.is_object()).and_then(|h| serde_json::from_value(h.clone()).ok());
                let id = s("id");
                let (tid, h) = match (&id, unsaved) {
                    (_, Some(h)) => {
                        if let Err((field, m)) = h.check() {
                            return Some(Ok(json!({ "ok": false, "effective": {}, "error": { "code": "other", "message": m, "field": field } })));
                        }
                        (format!("__test-{}", h.alias.clone().or(h.hostname.clone()).unwrap_or_default()), h)
                    }
                    (Some(id), None) => match config.lock().unwrap().ssh_hosts.get(id).cloned() {
                        Some(h) => (id.clone(), h),
                        None => return Some(Ok(json!({ "ok": false, "effective": {}, "error": err("other", "There is no such host.", "") }))),
                    },
                    _ => return Some(Err("missing id or host".into())),
                };
                let effective = json!({
                    "hostname": h.hostname.clone().unwrap_or_else(|| if h.alias.as_deref() == Some("staging") { "203.0.113.10".into() } else { h.alias.clone().unwrap_or_default() }),
                    "user": h.user.clone().unwrap_or_else(|| "deploy".into()),
                    "port": h.port.unwrap_or(22).to_string(),
                });
                if id.is_some() {
                    // A fresh measurement.
                    self.status.lock().unwrap().remove(&tid);
                }
                let r = self.connect(&tid, &h).await;
                if id.is_none() {
                    self.status.lock().unwrap().remove(&tid);
                }
                Ok(match r {
                    Ok(_) => json!({ "ok": true, "latency_ms": 184, "facts": facts(), "effective": effective }),
                    Err(e) => json!({ "ok": false, "effective": effective, "error": e }),
                })
            }
            "ssh_connect" => {
                let id = s("id").unwrap_or_default();
                let h = config.lock().unwrap().ssh_hosts.get(&id).cloned();
                match h {
                    Some(h) => Ok(match self.connect(&id, &h).await {
                        Ok(st) => st,
                        Err(e) => {
                            let mut st = self.status(&id);
                            st["error"] = e;
                            st
                        }
                    }),
                    None => Err(format!("no host {id}")),
                }
            }
            "ssh_disconnect" => {
                let id = s("id").unwrap_or_default();
                Ok(self.set_status(&id, "idle", None, None))
            }
            "ssh_prompt_answer" => {
                let rid = s("request_id").unwrap_or_default();
                let answer = s("answer");
                let tx = self.prompts.lock().unwrap().remove(&rid);
                Ok(Value::Bool(tx.map(|t| t.send(answer).is_ok()).unwrap_or(false)))
            }
            "ssh_status" => {
                let ids: Vec<String> = config.lock().unwrap().ssh_hosts.keys().cloned().collect();
                Ok(Value::Array(ids.iter().map(|id| self.status(id)).collect()))
            }
            "ssh_audit" => {
                let host = s("host").filter(|h| !h.is_empty());
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(200) as usize;
                Ok(Value::Array(self.audit.lock().unwrap().iter().filter(|e| host.as_deref().is_none_or_eq(e["host"].as_str())).take(limit).cloned().collect()))
            }
            "ssh_audit_clear" => {
                self.audit.lock().unwrap().clear();
                Ok(Value::Null)
            }
            "ssh_restore_preview" => {
                let b = self.backups.lock().unwrap().get(&s("backup").unwrap_or_default()).cloned();
                match b {
                    Some(b) => {
                        let label = config.lock().unwrap().ssh_hosts.get(&b.host).map(|h| h.display_label(&b.host).to_string()).unwrap_or(b.host.clone());
                        let diff = if b.diff.is_empty() { Self::diff(&b.path, &b.after, &b.before) } else { Self::reverse(&b.diff) };
                        Ok(json!({ "host": b.host, "host_label": label, "path": b.path, "diff": diff, "expect": "sha256:mock" }))
                    }
                    None => Err("That backup is no longer there.".into()),
                }
            }
            "ssh_restore" => {
                let b = self.backups.lock().unwrap().get(&s("backup").unwrap_or_default()).cloned();
                match b {
                    Some(b) => {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        let back = if b.diff.is_empty() { String::new() } else { Self::reverse(&b.diff) };
                        let undo = self.backup(&b.host, &b.path, &b.after, &b.before, &back);
                        self.record(json!({ "thread": s("thread_id"), "host": b.host, "tool": "ssh_restore", "path": b.path, "decision": "user", "exit": 0 }));
                        let diff = if back.is_empty() { Self::diff(&b.path, &b.after, &b.before) } else { back };
                        let added = diff.lines().filter(|l| l.starts_with('+') && !l.starts_with("+++")).count();
                        let removed = diff.lines().filter(|l| l.starts_with('-') && !l.starts_with("---")).count();
                        Ok(json!({ "path": b.path, "kind": "modified", "added": added, "removed": removed, "diff": diff, "host": b.host, "backup": undo }))
                    }
                    None => Err("That backup is no longer there.".into()),
                }
            }
            _ => return None,
        };
        Some(res)
    }
}

trait NoneOrEq {
    fn is_none_or_eq(&self, v: Option<&str>) -> bool;
}

impl NoneOrEq for Option<&str> {
    fn is_none_or_eq(&self, v: Option<&str>) -> bool {
        match self {
            None => true,
            Some(x) => Some(*x) == v,
        }
    }
}
