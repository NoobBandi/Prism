//! The Anthropic adapter switches thinking shape when an endpoint answers 400
//! naming the other one, and remembers it for the model.

use std::sync::{Arc, Mutex};

use futures::StreamExt;
use prism_config::{ProviderConfig, ProviderKind};
use prism_engine::protocol::{Effort, Message, ModelRequest, Part, Role, StreamEvent};
use prism_engine::provider::{anthropic::AnthropicProvider, Provider};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const REJECT: &str = r#"{"type":"error","error":{"type":"invalid_request_error","message":"\"thinking.type.enabled\" is not supported for this model. Use \"thinking.type.adaptive\" and \"output_config.effort\" to control thinking behavior."}}"#;

const SSE: &str = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3,\"output_tokens\":0}}}\n\n\
event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n\
event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\n\
event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n\
event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":1}}\n\n\
event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";

/// Minimal HTTP/1.1 server: answers 400 while the body still asks for `budget_tokens`.
async fn serve(bodies: Arc<Mutex<Vec<String>>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            let bodies = bodies.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 8192];
                // read headers + body (Content-Length)
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    if let Some(h) = text.find("\r\n\r\n") {
                        let len = text[..h]
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if buf.len() >= h + 4 + len {
                            let body =
                                String::from_utf8_lossy(&buf[h + 4..h + 4 + len]).to_string();
                            let reject = body.contains("budget_tokens");
                            bodies.lock().unwrap().push(body);
                            let resp = if reject {
                                format!("HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", REJECT.len(), REJECT)
                            } else {
                                format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", SSE.len(), SSE)
                            };
                            let _ = sock.write_all(resp.as_bytes()).await;
                            return;
                        }
                    }
                }
            });
        }
    });
    format!("http://{addr}")
}

fn req() -> ModelRequest {
    ModelRequest {
        // Not a Claude id, so the adapter starts with the budget shape.
        model: "proxy-claude-alias".into(),
        system: None,
        messages: vec![Message {
            role: Role::User,
            parts: vec![Part::Text {
                text: "hello".into(),
            }],
            stats: None,
        }],
        tools: vec![],
        effort: Some(Effort::High),
        max_output_tokens: Some(4096),
        temperature: None,
        reasoning: None,
        compat: None,
        web_search: false,
        sampling: Default::default(),
        continue_final: false,
        ..Default::default()
    }
}

async fn text_of(p: &AnthropicProvider) -> String {
    let mut s = p.stream(req()).await.expect("stream");
    let mut out = String::new();
    while let Some(ev) = s.next().await {
        if let Ok(StreamEvent::TextDelta { text }) = ev {
            out.push_str(&text);
        }
    }
    out
}

#[tokio::test]
async fn switches_to_adaptive_after_400_and_remembers() {
    let bodies = Arc::new(Mutex::new(Vec::new()));
    let base = serve(bodies.clone()).await;
    let cfg = ProviderConfig {
        kind: ProviderKind::Anthropic,
        base_url: base,
        ..Default::default()
    };
    let p = AnthropicProvider::new("t", &cfg, Some("k".into()));

    assert_eq!(text_of(&p).await, "hi");
    {
        let b = bodies.lock().unwrap();
        assert_eq!(b.len(), 2, "rejected once, resent once");
        assert!(b[0].contains("budget_tokens"));
        assert!(
            b[1].contains("\"adaptive\"")
                && b[1].contains("output_config")
                && !b[1].contains("budget_tokens")
        );
    }
    // Second turn goes straight to the learned shape.
    assert_eq!(text_of(&p).await, "hi");
    assert_eq!(bodies.lock().unwrap().len(), 3);
}
