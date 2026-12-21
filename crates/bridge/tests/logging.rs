//! `prism.log` end to end: a process that starts logging writes its start
//! line, warnings (redacted), not info, failed commands and panics.

#[test]
fn warnings_failed_commands_and_panics_reach_the_log() {
    std::env::remove_var("PRISM_LOG");
    let home = tempfile::tempdir().unwrap();
    let path = prism_bridge::logging::init(home.path(), false).expect("logging starts");
    assert_eq!(path, home.path().join("logs").join("prism.log"));

    tracing::info!("routine detail that stays out of the log");
    tracing::warn!(target: "prism::provider", provider = "openai", status = 401, "the turn ended with an error: Authorization: Bearer sk-test-0123456789abcdef");
    prism_bridge::logging::call_failed("list_models", "http 404 from https://user:hunter2@example.com/v1/models");
    prism_bridge::logging::client_error(&serde_json::json!({"kind": "error", "message": "TypeError: x is undefined", "source": "chat.js", "line": 12, "transport": "ws"}));
    let _ = std::thread::Builder::new().name("worker".into()).spawn(|| panic!("boom in a worker")).unwrap().join();

    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains("---- Prism ") && text.contains(" started (pid "), "{text}");
    assert!(!text.contains("routine detail"), "{text}");
    assert!(text.contains("WARN prism::provider") && text.contains("status=401"), "{text}");
    assert!(!text.contains("0123456789abcdef") && !text.contains("hunter2"), "secrets must not reach the log: {text}");
    assert!(text.contains("command failed") && text.contains("list_models"), "{text}");
    assert!(text.contains("prism::ui") && text.contains("ws error at chat.js:12: TypeError: x is undefined"), "{text}");
    assert!(text.contains("ERROR prism::panic") && text.contains("panic in thread 'worker'") && text.contains("boom in a worker"), "{text}");
    // Once per process: a second call gives the same file.
    assert_eq!(prism_bridge::logging::init(home.path(), false), Some(path));
}
