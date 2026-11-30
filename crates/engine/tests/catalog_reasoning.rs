//! models.dev `reasoning_options` parsing and endpoint-exact catalog matching.

use prism_config::{ProviderConfig, ProviderKind};
use prism_engine::protocol::Effort::*;
use prism_engine::provider::catalog::{parse_reasoning, ModelCatalog};
use serde_json::json;

#[test]
fn parses_reasoning_options() {
    let p = |v| parse_reasoning(&v).map(|c| c.levels);
    assert_eq!(p(json!({"reasoning": true, "reasoning_options": [{"type":"effort","values":["low","medium","high","xhigh","max"]}]})), Some(vec![Low, Medium, High, XHigh, Max]));
    assert_eq!(p(json!({"reasoning": true, "reasoning_options": [{"type":"toggle"},{"type":"effort","values":["high","max"]}]})), Some(vec![Off, High, Max]));
    assert_eq!(p(json!({"reasoning": true, "reasoning_options": [{"type":"effort","values":["none","low","high","xhigh"]},{"type":"budget_tokens","min":1,"max":262144}]})), Some(vec![Off, Low, High, XHigh]));
    assert_eq!(p(json!({"reasoning": true, "reasoning_options": [{"type":"toggle"}]})), Some(vec![Off, Medium]), "plain toggle");
    let c = parse_reasoning(&json!({"reasoning": true, "reasoning_options": [{"type":"toggle"},{"type":"budget_tokens","min":1024}]})).unwrap();
    assert!(c.budget && c.levels.contains(&Off) && c.levels.contains(&XHigh));
    assert_eq!(p(json!({"reasoning": true, "reasoning_options": []})), None, "no information");
    assert_eq!(p(json!({"reasoning": false})), Some(vec![]), "no reasoning at all");
}

#[test]
fn exact_endpoint_entry_wins() {
    let doc = json!({
        "alibaba": {"id":"alibaba","api":"https://dashscope-intl.aliyuncs.com/compatible-mode/v1","models":{
            "qwen4-max":{"id":"qwen4-max","reasoning":true,"limit":{"context":1000000,"output":65536},
              "reasoning_options":[{"type":"toggle"}]}}},
        "alibaba-token-plan": {"id":"alibaba-token-plan","api":"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1","models":{
            "qwen4-max":{"id":"qwen4-max","reasoning":true,"limit":{"context":1000000,"output":262144},
              "reasoning_options":[{"type":"effort","values":["none","low","high","xhigh"]}]}}}
    });
    let cat = ModelCatalog::from_json(&doc.to_string()).unwrap();
    let cfg = ProviderConfig { kind: ProviderKind::OpenaiResponses, base_url: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/".into(), ..Default::default() };
    let m = cat.lookup_for("qwencloud", &cfg, "qwen4-max").unwrap();
    assert_eq!(m.max_output_tokens, Some(262144));
    assert_eq!(m.reasoning.unwrap().levels, vec![Off, Low, High, XHigh]);
    let cfg2 = ProviderConfig { base_url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1".into(), ..cfg };
    assert_eq!(cat.lookup_for("qwen", &cfg2, "qwen4-max").unwrap().reasoning.unwrap().levels, vec![Off, Medium]);
}
