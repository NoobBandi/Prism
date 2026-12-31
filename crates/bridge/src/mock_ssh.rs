//! The mock's remote turn: the agent works on the conversation's attached
//! SSH host like the engine's `ssh_*` tools would (part of `mock`).

use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use prism_protocol::{ApprovalDecision, ApprovalKind, ApprovalPolicy, Event, FileChangeKind, Part, TurnEndReason};

use super::{fc, MockBridge};

impl MockBridge {
    /// Ask about a call on an SSH host like the engine's remote policy:
    /// read-only hosts refuse, Full auto runs only on trusted (not
    /// production) hosts, everything else asks. `None`: cancelled.
    async fn remote_ok(&self, tid: &str, call_id: &str, tool: &str, kind: ApprovalKind, h: &prism_config::SshHost) -> Option<Result<ApprovalDecision, String>> {
        let policy = self.with_thread(tid, |t| t.record.approval_policy)?;
        if h.access == prism_config::HostAccess::ReadOnly {
            return Some(Err("read only".into()));
        }
        if h.access == prism_config::HostAccess::Trusted && policy == ApprovalPolicy::FullAuto && !h.is_production() {
            return Some(Ok(ApprovalDecision::Approve));
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.with_thread(tid, |t| t.approvals.insert(request_id.clone(), tx));
        self.emit(tid, Event::ApprovalRequest { request_id, call_id: call_id.into(), tool: tool.into(), approval: kind, subagent: None });
        rx.await.ok().map(Ok)
    }

    fn remote_end(&self, tid: &str, call: &str, output: &str, is_error: bool, ms: u64) {
        self.emit(tid, Event::ToolCallEnd { call_id: call.into(), output: output.into(), is_error, truncated: false, duration_ms: ms });
    }

    async fn say(&self, tid: &str, text: &str, cancel: &mut watch::Receiver<bool>) -> Option<()> {
        if !self.stream_text(tid, text, false, cancel).await {
            return None;
        }
        self.emit(tid, Event::AssistantMessageComplete { text: text.into() });
        Some(())
    }

    async fn say_last(&self, tid: &str, text: &str, cancel: &mut watch::Receiver<bool>) -> Option<TurnEndReason> {
        self.say(tid, text, cancel).await?;
        self.record_assistant(tid, vec![Part::Text { text: text.into() }]);
        Some(TurnEndReason::Completed)
    }

    /// The agent works on the conversation's attached host: reads a log and
    /// a service's state (no approval), changes a config file (diff
    /// approval, with a backup to restore) and reloads the service (asks).
    pub(super) async fn ssh_script(&self, tid: &str, cancel: &mut watch::Receiver<bool>) -> Option<TurnEndReason> {
        if !Self::pause(cancel, 300).await {
            return None;
        }
        let attached = self.with_thread(tid, |t| t.record.ssh_hosts.clone()).unwrap_or_default();
        let cfg = self.inner.config.lock().unwrap().clone();
        let Some((id, h)) = attached.iter().find_map(|id| cfg.ssh_hosts.get(id).map(|h| (id.clone(), h.clone()))) else {
            return self.say_last(tid, "這個對話還沒有接上遠端主機。按輸入框左邊的「+」› 遠端主機，勾選一台主機後再說一次，我就能在那台主機上查看和修改。", cancel).await;
        };
        let label = h.display_label(&id).to_string();
        let target = h.target();
        let hosts = &self.inner.hosts;
        if !self.stream_text(tid, "使用者想知道遠端的 nginx 為什麼回 504。先看服務狀態和錯誤日誌（唯讀指令不用詢問），再決定要不要改設定。", true, cancel).await {
            return None;
        }
        self.say(tid, &format!("我先看一下 {label} 上 nginx 的狀態和錯誤日誌。"), cancel).await?;

        // 1. A read command runs without asking (it connects first).
        let c1 = "systemctl status nginx --no-pager";
        let a1 = json!({ "host": id, "command": c1 });
        self.emit(tid, Event::ToolCallBegin { call_id: "call_ssh1".into(), name: "ssh_exec".into(), arguments: a1.clone(), read_only: false });
        if let Err(e) = hosts.connect(&id, &h).await {
            let why = e["message"].as_str().unwrap_or("failed").to_string();
            let msg = format!("[{id}] could not connect: {why}");
            self.remote_end(tid, "call_ssh1", &msg, true, 600);
            hosts.record(json!({ "thread": tid, "host": id, "target": target, "tool": "ssh_exec", "command": c1, "decision": "auto", "error": e["code"] }));
            self.record_tools(tid, &[("call_ssh1", "ssh_exec", a1, &msg)]);
            return self.say_last(tid, &format!("連不上 {label}：{why} 請到「設定 › 遠端主機」檢查這台主機後再試一次。"), cancel).await;
        }
        if !Self::pause(cancel, 350).await {
            return None;
        }
        let o1 = format!(
            "[{id}] exit 0 · 0.21 s\n● nginx.service - A high performance web server and a reverse proxy server\n     Loaded: loaded (/lib/systemd/system/nginx.service; enabled)\n     Active: active (running) since Wed 2026-12-16 09:12:44 UTC; 2 days ago\n   Main PID: 812 (nginx)\n      Tasks: 3 (limit: 2307)\n     Memory: 9.8M"
        );
        self.remote_end(tid, "call_ssh1", &o1, false, 210);
        hosts.record(json!({ "thread": tid, "host": id, "target": target, "tool": "ssh_exec", "command": c1, "cwd": h.default_dir, "decision": "auto", "exit": 0, "ms": 210, "bytes": 412 }));

        // 2. Read the error log (a normal path: no approval).
        let a2 = json!({ "host": id, "path": "/var/log/nginx/error.log", "start_line": 1840 });
        self.emit(tid, Event::ToolCallBegin { call_id: "call_ssh2".into(), name: "ssh_read_file".into(), arguments: a2.clone(), read_only: false });
        if !Self::pause(cancel, 300).await {
            return None;
        }
        let o2 = format!(
            "[{id}] /var/log/nginx/error.log\n1840\t2026/12/18 09:41:02 [error] 814#814: *5121 upstream timed out (110: Connection timed out) while reading response header from upstream, client: 198.51.100.23, server: app.example.com, request: \"GET /api/report HTTP/1.1\", upstream: \"http://127.0.0.1:8000/api/report\"\n1841\t2026/12/18 09:42:15 [error] 814#814: *5188 upstream timed out (110: Connection timed out) while reading response header from upstream, request: \"GET /api/report HTTP/1.1\"\n\n[showing lines 1840-1841 of 1841]"
        );
        self.remote_end(tid, "call_ssh2", &o2, false, 140);
        hosts.record(json!({ "thread": tid, "host": id, "target": target, "tool": "ssh_read_file", "path": "/var/log/nginx/error.log", "decision": "auto", "ms": 140, "bytes": 184_320 }));
        self.record_tools(tid, &[("call_ssh1", "ssh_exec", a1, &o1), ("call_ssh2", "ssh_read_file", a2, &o2)]);
        self.usage(tid, 21_300, 310);
        self.say(tid, "報表 API 要跑 60 秒以上，nginx 預設 60 秒就放棄。我把這個站台的 `proxy_read_timeout` 調到 180 秒，再重新載入 nginx。", cancel).await?;

        // 3. A write: diff approval, and a backup to restore.
        let path = "/etc/nginx/conf.d/app.conf";
        let before = "server {\n    listen 80;\n    server_name app.example.com;\n    location /api/ {\n        proxy_pass http://127.0.0.1:8000;\n        proxy_read_timeout 60s;\n    }\n}\n";
        let after = "server {\n    listen 80;\n    server_name app.example.com;\n    location /api/ {\n        proxy_pass http://127.0.0.1:8000;\n        proxy_read_timeout 180s;\n        proxy_send_timeout 180s;\n    }\n}\n";
        let diff = format!(
            "--- a{path}\n+++ b{path}\n@@ -3,6 +3,7 @@\n     server_name app.example.com;\n     location /api/ {{\n         proxy_pass http://127.0.0.1:8000;\n-        proxy_read_timeout 60s;\n+        proxy_read_timeout 180s;\n+        proxy_send_timeout 180s;\n     }}\n }}\n"
        );
        let a3 = json!({ "host": id, "path": path, "content": after });
        self.emit(tid, Event::ToolCallBegin { call_id: "call_ssh3".into(), name: "ssh_write_file".into(), arguments: a3.clone(), read_only: false });
        let kind = ApprovalKind::RemoteFileChange { host: id.clone(), host_label: label.clone(), target: target.clone(), path: path.into(), diff: diff.clone(), session_ok: !h.is_production() };
        let d3 = self.remote_ok(tid, "call_ssh3", "ssh_write_file", kind, &h).await?;
        let wrote = matches!(d3, Ok(ApprovalDecision::Approve | ApprovalDecision::ApproveForSession));
        let o3 = match &d3 {
            Err(_) => format!("Rejected by policy: {id} is read only: the agent may read files and run read commands there, nothing else."),
            Ok(ApprovalDecision::Deny) => super::DENIED_TEXT.to_string(),
            Ok(_) => format!("[{id}] Overwrote {path} (162 bytes, 9 lines). The old content is kept; the user can restore it."),
        };
        if wrote {
            if !Self::pause(cancel, 300).await {
                return None;
            }
            let backup = hosts.backup(&id, path, before, after, &diff);
            let mut change = fc(path, FileChangeKind::Modified, 2, 1);
            change.diff = diff.clone();
            change.host = Some(id.clone());
            change.backup = Some(backup);
            self.file_changes(tid, "call_ssh3", vec![change]);
        }
        self.remote_end(tid, "call_ssh3", &o3, !wrote, 320);
        let decision = match &d3 {
            Err(_) => "refused",
            Ok(ApprovalDecision::Deny) => "denied",
            Ok(ApprovalDecision::ApproveForSession) => "approved_session",
            Ok(_) => "approved",
        };
        hosts.record(json!({ "thread": tid, "host": id, "target": target, "tool": "ssh_write_file", "path": path, "decision": decision, "bytes": 162, "old_hash": "sha256:5f1c…", "new_hash": "sha256:a93e…" }));
        self.record_tools(tid, &[("call_ssh3", "ssh_write_file", a3, &o3)]);
        if !wrote {
            return self.say_last(tid, "好，設定檔沒有改。要我改用其他方式處理嗎？", cancel).await;
        }

        // 4. Reload: a command that changes the system asks.
        let c4 = "systemctl reload nginx";
        let a4 = json!({ "host": id, "command": c4 });
        self.emit(tid, Event::ToolCallBegin { call_id: "call_ssh4".into(), name: "ssh_exec".into(), arguments: a4.clone(), read_only: false });
        let cwd = if h.default_dir.is_empty() { "~".to_string() } else { h.default_dir.clone() };
        let kind = ApprovalKind::RemoteCommand { host: id.clone(), host_label: label.clone(), target: target.clone(), command: c4.into(), cwd, session_ok: !h.is_production(), asks_password: false };
        let d4 = self.remote_ok(tid, "call_ssh4", "ssh_exec", kind, &h).await?;
        let ok4 = matches!(d4, Ok(ApprovalDecision::Approve | ApprovalDecision::ApproveForSession));
        if ok4 && !Self::pause(cancel, 400).await {
            return None;
        }
        let o4 = if ok4 { format!("[{id}] exit 0 · 0.31 s\n(no output)") } else { super::DENIED_TEXT.to_string() };
        self.remote_end(tid, "call_ssh4", &o4, !ok4, 310);
        let exit: Value = if ok4 { json!(0) } else { Value::Null };
        hosts.record(json!({ "thread": tid, "host": id, "target": target, "tool": "ssh_exec", "command": c4, "cwd": h.default_dir, "decision": if ok4 { "approved" } else { "denied" }, "exit": exit, "ms": 310 }));
        self.record_tools(tid, &[("call_ssh4", "ssh_exec", a4, &o4)]);
        self.usage(tid, 23_900, 420);
        let answer = if ok4 {
            format!("改好了：{label} 上的 `{path}` 把 `proxy_read_timeout` 調到 180 秒，nginx 已重新載入。\n\n舊的設定檔留了一份備份，在下面的變更卡片按「還原」就能放回去。")
        } else {
            format!("設定檔改好了，但 nginx 還沒重新載入，新設定還沒生效。你可以之後在 {label} 上執行 `sudo systemctl reload nginx`。")
        };
        self.say_last(tid, &answer, cancel).await
    }
}
