//! A model whose server takes no images: the turn goes on without them, and
//! the conversation isn't stuck on the picture afterwards.

#[path = "agent_support/mod.rs"]
mod support;

use prism_engine::protocol::*;
use support::*;

const NO: &str = r#"{"error":{"message":"this server does not take images for this model yet","type":"invalid_request_error","code":400}}"#;

fn picture() -> Op {
    Op::UserMessage { text: "what is this".into(), images: vec![ImageInput { mime: "image/png".into(), data: "AA==".into() }] }
}
fn pictures(r: &ModelRequest) -> usize {
    r.messages.iter().flat_map(|m| &m.parts).filter(|p| matches!(p, Part::Image { .. })).count()
}

#[tokio::test]
async fn the_turn_and_the_next_ones_go_on_without_the_picture() {
    let mut h = start(vec![Step::Refused(400, NO), Step::Events(text("I can't see it.")), Step::Events(text("two"))], Opts::default());
    h.next().await;
    h.send(picture());
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Completed);
    assert!(evs.iter().any(|e| matches!(e, Event::ImagesRefused { count: 1, .. })));
    assert!(!evs.iter().any(|e| matches!(e, Event::Error { .. })));
    h.say("and now");
    h.until_turn_complete().await;
    let reqs = h.provider.requests();
    assert_eq!(reqs.iter().map(pictures).collect::<Vec<_>>(), [1, 0, 0]);
    let sent = reqs[1].messages.last().unwrap().text();
    assert!(sent.starts_with("what is this") && sent.contains("1 picture(s)"), "{sent}");
    // The picture stays in the conversation (another model can see it), without the added line.
    let rec = h.record();
    assert_eq!(rec.messages[0].text(), "what is this");
    assert!(rec.messages[0].parts.iter().any(|p| matches!(p, Part::Image { .. })));
}

#[tokio::test]
async fn a_bad_picture_is_still_an_error() {
    let mut h = start(vec![Step::Refused(400, "image exceeds 5 MB maximum")], Opts::default());
    h.next().await;
    h.send(picture());
    let (evs, reason) = h.until_turn_complete().await;
    assert_eq!(reason, TurnEndReason::Error);
    assert!(!evs.iter().any(|e| matches!(e, Event::ImagesRefused { .. })));
    assert_eq!(h.provider.requests().len(), 1);
}
