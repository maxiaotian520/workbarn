use std::sync::Arc;

use serde_json::json;
use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use workbarn_api_types::WebSocketMessage;
use workbarn_realtime::{BroadcastEventBus, EventBroadcaster};

#[tokio::test]
async fn every_subscriber_receives_the_event() {
    let bus = BroadcastEventBus::new(8);
    let mut first = bus.subscribe();
    let mut second = bus.subscribe();

    bus.broadcast(WebSocketMessage::new("team.updated", json!({"id": 1})));

    for rx in [&mut first, &mut second] {
        let event = rx.recv().await.expect("event");
        assert_eq!(event.name, "team.updated");
        assert_eq!(event.data, json!({"id": 1}));
    }
}

#[test]
fn broadcasting_without_subscribers_does_not_panic() {
    let bus = BroadcastEventBus::new(4);
    bus.broadcast(WebSocketMessage::new("nobody.listens", json!(null)));
}

#[test]
fn late_subscriber_misses_earlier_events() {
    let bus = BroadcastEventBus::new(4);
    bus.broadcast(WebSocketMessage::new("early", json!({})));
    let mut rx = bus.subscribe();
    assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
}

#[tokio::test]
async fn events_arrive_in_order() {
    let bus = BroadcastEventBus::new(16);
    let mut rx = bus.subscribe();
    for seq in 0..5 {
        bus.broadcast(WebSocketMessage::new("seq", json!(seq)));
    }
    for seq in 0..5 {
        assert_eq!(rx.recv().await.expect("event").data, json!(seq));
    }
}

#[tokio::test]
async fn slow_subscriber_lags_then_recovers() {
    let bus = BroadcastEventBus::new(2);
    let mut rx = bus.subscribe();
    for seq in 0..4 {
        bus.broadcast(WebSocketMessage::new("seq", json!(seq)));
    }

    match rx.recv().await {
        Err(RecvError::Lagged(skipped)) => assert_eq!(skipped, 2),
        other => panic!("expected lag, got {other:?}"),
    }
    assert_eq!(rx.recv().await.expect("event").data, json!(2));
    assert_eq!(rx.recv().await.expect("event").data, json!(3));

    bus.broadcast(WebSocketMessage::new("seq", json!(4)));
    assert_eq!(rx.recv().await.expect("event").data, json!(4));
}

#[tokio::test]
async fn bus_is_usable_as_trait_object() {
    let bus = Arc::new(BroadcastEventBus::new(4));
    let mut rx = bus.subscribe();
    let broadcaster: Arc<dyn EventBroadcaster> = bus.clone();
    broadcaster.broadcast(WebSocketMessage::new("via.dyn", json!({"ok": true})));
    assert_eq!(rx.recv().await.expect("event").name, "via.dyn");
}
