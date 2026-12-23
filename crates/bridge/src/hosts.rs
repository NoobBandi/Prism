//! Settings › SSH Hosts and the host chips: the `ssh_*` bridge commands.
//!
//! | cmd | args | result |
//! | --- | --- | --- |
//! | `ssh_hosts` | – | `[{id, label, host, target, access, production, status, facts?, used_by}]` |
//! | `save_ssh_host` | `{id?, old_id?, host}` | `{id, host}` (validation errors name the `field`) |
//! | `delete_ssh_host` | `{id}` | `null` (closes its connection) |
//! | `save_ssh_settings` | `{ssh}` | `null` (`[ssh]`: idle close, audit, read list, deny list) |
//! | `ssh_import_candidates` | – | `[{alias, hostname, user, port, proxy_jump, already}]` |
//! | `ssh_test` | `{id}` or `{host}` | `{ok, latency_ms?, facts?, effective, error?}` |
//! | `ssh_connect` / `ssh_disconnect` | `{id}` | host status |
//! | `ssh_prompt_answer` | `{request_id, answer \| null}` | `bool` (still waiting) |
//! | `ssh_audit` | `{host?, limit?}` | audit entries, newest first |
//! | `ssh_audit_clear` | – | `null` |
//! | `ssh_restore_preview` | `{thread_id, backup}` | `{host, host_label, path, diff, expect}` |
//! | `ssh_restore` | `{thread_id, backup, expect}` | the `FileChange` (with a new backup to undo it) |
//!
//! Events (`thread_id: null`): `ssh_status`, `ssh_prompt`, `ssh_prompt_closed`.

use prism_config::{Config, SshHost};
use serde_json::{json, Value};

/// A free host id from `base` (a label, alias or host name).
pub fn allocate_host_id(cfg: &Config, base: &str) -> String {
    let mut slug: String = base
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' })
        .collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    slug = slug.trim_matches(|c| c == '-' || c == '.').to_string();
    if slug.is_empty() {
        slug = "host".into();
    }
    slug.truncate(56);
    if !cfg.ssh_hosts.contains_key(&slug) {
        return slug;
    }
    (2..).map(|n| format!("{slug}-{n}")).find(|id| !cfg.ssh_hosts.contains_key(id)).expect("unbounded")
}

/// `save_ssh_host` arguments: (id, old id, host).
pub fn parse_save(args: &Value) -> Result<(Option<String>, Option<String>, SshHost), String> {
    let s = |k: &str| args.get(k).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
    let mut host: SshHost = serde_json::from_value(args.get("host").cloned().unwrap_or_default()).map_err(|e| format!("invalid host: {e}"))?;
    host.normalize();
    Ok((s("id"), s("old_id"), host))
}

/// Put a saved host into `cfg` (renaming `old_id`); returns its id.
pub fn apply_save(cfg: &mut Config, id: Option<String>, old_id: Option<String>, host: SshHost) -> Result<String, String> {
    if let Err((field, msg)) = host.check() {
        return Err(json!({ "code": "invalid_config", "message": msg, "field": field }).to_string());
    }
    let id = match id {
        Some(id) => id,
        None => {
            let base = host.label.clone().or(host.alias.clone()).or(host.hostname.clone()).unwrap_or_default();
            match &old_id {
                Some(old) => old.clone(),
                None => allocate_host_id(cfg, &base),
            }
        }
    };
    if !prism_config::ssh::valid_host_id(&id) {
        return Err(json!({ "code": "invalid_config", "message": "Use letters, digits, '.', '_' or '-' in the id (at most 64).", "field": "id" }).to_string());
    }
    if old_id.as_deref() != Some(id.as_str()) && cfg.ssh_hosts.contains_key(&id) && old_id.is_some() {
        return Err(json!({ "code": "invalid_config", "message": format!("A host named {id} already exists."), "field": "id" }).to_string());
    }
    if let Some(old) = old_id.filter(|o| o != &id) {
        cfg.ssh_hosts.remove(&old);
    }
    cfg.ssh_hosts.insert(id.clone(), host);
    Ok(id)
}

/// How many saved conversations have each host attached.
pub fn used_by(threads: &[prism_protocol::ThreadSummary], id: &str) -> usize {
    threads.iter().filter(|t| t.ssh_hosts.iter().any(|h| h == id)).count()
}

/// One row of `ssh_hosts`.
pub fn entry(id: &str, h: &SshHost, status: Value, facts: Option<Value>, used: usize) -> Value {
    json!({
        "id": id,
        "label": h.display_label(id),
        "host": h,
        "target": h.target(),
        "access": h.access,
        "production": h.is_production(),
        "status": status,
        "facts": facts,
        "used_by": used,
    })
}

/// The real bridge's commands (`None`: not a host command).
#[cfg(feature = "engine")]
pub async fn call(engine: &prism_engine::Engine, sink: &crate::EventSink, cmd: &str, args: &Value) -> Option<Result<Value, String>> {
    let ssh = engine.ssh().clone();
    let str_arg = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_string).ok_or_else(|| format!("missing string argument '{k}'"));
    let saved = |sink: &crate::EventSink| sink(crate::config_event("saved", None, None));
    let res = match cmd {
        "ssh_hosts" => {
            let cfg = engine.config();
            let threads = engine.list_threads().unwrap_or_default();
            let statuses = ssh.statuses();
            Ok(Value::Array(
                cfg.ssh_hosts
                    .iter()
                    .map(|(id, h)| {
                        let st = statuses.iter().find(|s| &s.host == id).map(|s| serde_json::to_value(s).unwrap_or_default()).unwrap_or_else(|| json!({ "host": id, "state": "idle" }));
                        let facts = ssh.facts(id).map(|f| serde_json::to_value(f).unwrap_or_default());
                        entry(id, h, st, facts, used_by(&threads, id))
                    })
                    .collect(),
            ))
        }
        "save_ssh_host" => (|| {
            let (id, old, host) = parse_save(args)?;
            let mut next = engine.config();
            let id = apply_save(&mut next, id, old, host)?;
            engine.save_config(next).map_err(crate::info_err)?;
            saved(sink);
            let h = engine.config().ssh_hosts.get(&id).cloned();
            Ok(json!({ "id": id, "host": h }))
        })(),
        "delete_ssh_host" => (|| {
            let id = str_arg("id")?;
            let mut next = engine.config();
            next.ssh_hosts.remove(&id);
            engine.save_config(next).map_err(crate::info_err)?;
            saved(sink);
            Ok(Value::Null)
        })(),
        "save_ssh_settings" => (|| {
            let s: prism_config::SshConfig = serde_json::from_value(args.get("ssh").cloned().unwrap_or_default()).map_err(|e| format!("invalid settings: {e}"))?;
            let mut next = engine.config();
            next.ssh = s;
            engine.save_config(next).map_err(crate::info_err)?;
            saved(sink);
            Ok(Value::Null)
        })(),
        "ssh_import_candidates" => Ok(Value::Array(ssh.import_candidates(None).await)),
        "ssh_test" => {
            let unsaved: Option<SshHost> = args.get("host").filter(|h| h.is_object()).and_then(|h| serde_json::from_value(h.clone()).ok()).map(|mut h: SshHost| {
                h.normalize();
                h
            });
            let id = args.get("id").and_then(Value::as_str).filter(|s| !s.is_empty());
            Ok(serde_json::to_value(ssh.test(id, unsaved.as_ref()).await).unwrap_or_default())
        }
        "ssh_connect" => match str_arg("id") {
            Ok(id) => match ssh.connect(&id).await {
                Ok(st) => Ok(serde_json::to_value(st).unwrap_or_default()),
                Err(e) => Ok(serde_json::to_value(ssh.status(&id)).map(|mut v| {
                    v["error"] = serde_json::to_value(e).unwrap_or_default();
                    v
                }).unwrap_or_default()),
            },
            Err(e) => Err(e),
        },
        "ssh_disconnect" => match str_arg("id") {
            Ok(id) => {
                ssh.disconnect(&id).await;
                Ok(serde_json::to_value(ssh.status(&id)).unwrap_or_default())
            }
            Err(e) => Err(e),
        },
        "ssh_prompt_answer" => match str_arg("request_id") {
            Ok(rid) => {
                let answer = args.get("answer").and_then(Value::as_str).map(str::to_string);
                Ok(Value::Bool(ssh.answer_prompt(&rid, answer)))
            }
            Err(e) => Err(e),
        },
        "ssh_status" => Ok(serde_json::to_value(ssh.statuses()).unwrap_or_default()),
        "ssh_audit" => {
            let host = args.get("host").and_then(Value::as_str).filter(|s| !s.is_empty());
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(200).min(2000) as usize;
            Ok(serde_json::to_value(ssh.audit.list(host, limit)).unwrap_or_default())
        }
        "ssh_audit_clear" => {
            ssh.audit.clear();
            Ok(Value::Null)
        }
        "ssh_restore_preview" => match (str_arg("thread_id"), str_arg("backup")) {
            (Ok(t), Ok(b)) => prism_engine::tools::ssh::restore_preview(&ssh, &t, &b).await.map(|p| serde_json::to_value(p).unwrap_or_default()),
            (Err(e), _) | (_, Err(e)) => Err(e),
        },
        "ssh_restore" => match (str_arg("thread_id"), str_arg("backup"), str_arg("expect")) {
            (Ok(t), Ok(b), Ok(x)) => prism_engine::tools::ssh::restore(&ssh, &t, &b, &x).await.map(|fc| serde_json::to_value(fc).unwrap_or_default()),
            (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => Err(e),
        },
        _ => return None,
    };
    Some(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_saves() {
        let mut cfg = Config::default();
        assert_eq!(allocate_host_id(&cfg, "Staging Web"), "staging-web");
        assert_eq!(allocate_host_id(&cfg, "  "), "host");
        let h = SshHost { hostname: Some("203.0.113.10".into()), ..Default::default() };
        let id = apply_save(&mut cfg, None, None, h.clone()).unwrap();
        assert_eq!(id, "203.0.113.10");
        let id2 = apply_save(&mut cfg, None, None, h.clone()).unwrap();
        assert_eq!(id2, "203.0.113.10-2");
        // Rename keeps one entry.
        let id3 = apply_save(&mut cfg, Some("web".into()), Some(id2.clone()), h.clone()).unwrap();
        assert_eq!(id3, "web");
        assert!(!cfg.ssh_hosts.contains_key(&id2));
        // A rename onto another host's id is refused.
        assert!(apply_save(&mut cfg, Some("web".into()), Some(id.clone()), h).is_err());
        // Validation errors carry the field.
        let bad = SshHost { hostname: Some("-oProxyCommand=x".into()), ..Default::default() };
        let e = apply_save(&mut cfg, None, None, bad).unwrap_err();
        assert!(e.contains("\"field\":\"hostname\""), "{e}");
    }
}
