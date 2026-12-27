use std::sync::Arc;

use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TryRecvError;
use workbarn_api_types::WebSocketMessage;
use workbarn_realtime::{ConnectionId, WebSocketManager, WsOutbound};

fn queue(capacity: usize) -> (mpsc::Sender<WsOutbound>, mpsc::Receiver<WsOutbound>) {
    mpsc::channel(capacity)
}

fn event(name: &str) -> WebSocketMessage<Value> {
    WebSocketMessage::new(name, json!({"n": name}))
}

fn expect_text(rx: &mut mpsc::Receiver<WsOutbound>) -> Value {
    match rx.try_recv() {
        Ok(WsOutbound::Text(text)) => serde_json::from_str(&text).expect("valid json"),
        other => panic!("expected text, got {other:?}"),
    }
}

fn assert_empty(rx: &mut mpsc::Receiver<WsOutbound>) {
    assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
}

#[test]
fn ids_start_at_one_and_increase() {
    let manager = WebSocketManager::new();
    assert_eq!(manager.client_count(), 0);
    let ids: Vec<_> = (0..3).map(|_| manager.add_client("tok".into(), queue(4).0)).collect();
    assert_eq!(ids, [ConnectionId(1), ConnectionId(2), ConnectionId(3)]);
    assert_eq!(manager.client_count(), 3);
}

#[test]
fn add_client_uses_default_user() {
    let manager = WebSocketManager::new();
    let (tx, _rx) = queue(4);
    manager.add_client("tok".into(), tx);
    let (tx, _rx2) = queue(4);
    manager.add_client_for_user("alice".into(), "tok".into(), tx);
    assert_eq!(manager.client_count_for_user("system_default_user"), 1);
    assert_eq!(manager.client_count_for_user("alice"), 1);
    assert_eq!(manager.client_count_for_user("bob"), 0);
}

#[test]
fn broadcast_all_reaches_every_connection() {
    let manager = WebSocketManager::new();
    let mut receivers = Vec::new();
    for user in ["a", "b", "c"] {
        let (tx, rx) = queue(4);
        manager.add_client_for_user(user.into(), "tok".into(), tx);
        receivers.push(rx);
    }
    manager.broadcast_all(event("hub.state-changed"));
    for rx in &mut receivers {
        let value = expect_text(rx);
        assert_eq!(
            value,
            json!({"name": "hub.state-changed", "data": {"n": "hub.state-changed"}})
        );
        assert_empty(rx);
    }
}

#[test]
fn broadcast_to_user_only_reaches_that_user() {
    let manager = WebSocketManager::new();
    let (tx_a1, mut rx_a1) = queue(4);
    let (tx_a2, mut rx_a2) = queue(4);
    let (tx_b, mut rx_b) = queue(4);
    manager.add_client_for_user("a".into(), "t".into(), tx_a1);
    manager.add_client_for_user("a".into(), "t".into(), tx_a2);
    manager.add_client_for_user("b".into(), "t".into(), tx_b);

    manager.broadcast_to_user("a", event("for.a"));
    assert_eq!(expect_text(&mut rx_a1)["name"], "for.a");
    assert_eq!(expect_text(&mut rx_a2)["name"], "for.a");
    assert_empty(&mut rx_b);
}

#[test]
fn send_to_targets_one_connection() {
    let manager = WebSocketManager::new();
    let (tx1, mut rx1) = queue(4);
    let (tx2, mut rx2) = queue(4);
    let first = manager.add_client("t".into(), tx1);
    manager.add_client("t".into(), tx2);

    manager.send_to(first, event("unicast"));
    assert_eq!(expect_text(&mut rx1)["name"], "unicast");
    assert_empty(&mut rx2);

    manager.send_to(ConnectionId(999), event("nowhere"));
    manager.send_to_or_disconnect(ConnectionId(999), event("nowhere"));
    assert_eq!(manager.client_count(), 2);
}

#[test]
fn full_queue_drops_message_but_keeps_connection() {
    let manager = WebSocketManager::new();
    let (tx, mut rx) = queue(1);
    let conn = manager.add_client("t".into(), tx);
    manager.send_to(conn, event("first"));

    manager.broadcast_all(event("dropped.broadcast"));
    manager.broadcast_to_user("system_default_user", event("dropped.user"));
    manager.send_to(conn, event("dropped.unicast"));

    assert_eq!(manager.client_count(), 1);
    assert_eq!(expect_text(&mut rx)["name"], "first");
    assert_empty(&mut rx);
}

#[test]
fn closed_queue_unregisters_connection() {
    let manager = WebSocketManager::new();
    let (tx, rx) = queue(4);
    manager.add_client("t".into(), tx);
    drop(rx);
    manager.broadcast_all(event("x"));
    assert_eq!(manager.client_count(), 0);

    let (tx, rx) = queue(4);
    let conn = manager.add_client("t".into(), tx);
    drop(rx);
    manager.send_to(conn, event("x"));
    assert_eq!(manager.client_count(), 0);

    let (tx, rx) = queue(4);
    manager.add_client_for_user("a".into(), "t".into(), tx);
    drop(rx);
    manager.broadcast_to_user("a", event("x"));
    assert_eq!(manager.client_count(), 0);
}

#[test]
fn send_to_or_disconnect_delivers_when_there_is_room() {
    let manager = WebSocketManager::new();
    let (tx, mut rx) = queue(4);
    let conn = manager.add_client("t".into(), tx);
    manager.send_to_or_disconnect(conn, event("fs"));
    assert_eq!(expect_text(&mut rx)["name"], "fs");
    assert_eq!(manager.client_count(), 1);
}

#[test]
fn send_to_or_disconnect_drops_connection_when_full() {
    let manager = WebSocketManager::new();
    let (tx, mut rx) = queue(1);
    let conn = manager.add_client("t".into(), tx);
    manager.send_to_or_disconnect(conn, event("one"));
    assert_eq!(manager.client_count(), 1);
    manager.send_to_or_disconnect(conn, event("two"));
    assert_eq!(manager.client_count(), 0);

    assert_eq!(expect_text(&mut rx)["name"], "one");
    assert!(matches!(rx.try_recv(), Err(TryRecvError::Disconnected)));
}

#[test]
fn send_to_or_disconnect_drops_connection_when_closed() {
    let manager = WebSocketManager::new();
    let (tx, rx) = queue(4);
    let conn = manager.add_client("t".into(), tx);
    drop(rx);
    manager.send_to_or_disconnect(conn, event("fs"));
    assert_eq!(manager.client_count(), 0);
}

fn assert_auth_expired_close(rx: &mut mpsc::Receiver<WsOutbound>, expected_reason: &str) {
    match rx.try_recv() {
        Ok(WsOutbound::TextThenClose { text, code, reason }) => {
            let value: Value = serde_json::from_str(&text).expect("json");
            assert_eq!(value["name"], "realtime.error");
            assert_eq!(value["data"]["code"], "REALTIME_AUTH_EXPIRED");
            assert_eq!(value["data"]["recoverable"], false);
            assert_eq!(code, 1008);
            assert_eq!(reason, expected_reason);
        }
        other => panic!("expected terminal notice, got {other:?}"),
    }
}

#[test]
fn disconnect_user_terminates_only_that_user() {
    let manager = WebSocketManager::new();
    let (tx_a1, mut rx_a1) = queue(4);
    let (tx_a2, mut rx_a2) = queue(4);
    let (tx_b, mut rx_b) = queue(4);
    manager.add_client_for_user("a".into(), "t".into(), tx_a1);
    manager.add_client_for_user("a".into(), "t".into(), tx_a2);
    manager.add_client_for_user("b".into(), "t".into(), tx_b);

    assert_eq!(manager.disconnect_user("a", "session revoked"), 2);
    assert_eq!(manager.client_count(), 1);
    assert_eq!(manager.client_count_for_user("b"), 1);

    for rx in [&mut rx_a1, &mut rx_a2] {
        assert_auth_expired_close(rx, "session revoked");
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Disconnected)));
    }
    assert_empty(&mut rx_b);

    // Removed connections receive nothing further.
    manager.broadcast_all(event("after"));
    assert!(matches!(rx_a1.try_recv(), Err(TryRecvError::Disconnected)));
    assert_eq!(expect_text(&mut rx_b)["name"], "after");

    assert_eq!(manager.disconnect_user("nobody", "x"), 0);
}

#[test]
fn disconnect_user_removes_even_when_queue_is_full() {
    let manager = WebSocketManager::new();
    let (tx, mut rx) = queue(1);
    let conn = manager.add_client_for_user("a".into(), "t".into(), tx);
    manager.send_to(conn, event("pending"));

    assert_eq!(manager.disconnect_user("a", "session revoked"), 1);
    assert_eq!(manager.client_count(), 0);
    assert_eq!(expect_text(&mut rx)["name"], "pending");
    assert!(matches!(rx.try_recv(), Err(TryRecvError::Disconnected)));
}

#[tokio::test]
async fn removed_connection_queue_closes_after_draining() {
    let manager = WebSocketManager::new();
    let (tx, mut rx) = queue(4);
    let conn = manager.add_client("t".into(), tx);
    manager.send_to(conn, event("a"));
    manager.send_to(conn, event("b"));
    manager.disconnect_user("system_default_user", "bye");

    assert!(matches!(rx.recv().await, Some(WsOutbound::Text(_))));
    assert!(matches!(rx.recv().await, Some(WsOutbound::Text(_))));
    assert!(matches!(rx.recv().await, Some(WsOutbound::TextThenClose { .. })));
    assert!(rx.recv().await.is_none());
}

#[test]
fn concurrent_registration_and_broadcast() {
    let manager = Arc::new(WebSocketManager::new());
    let mut handles = Vec::new();
    for worker in 0..8 {
        let manager = Arc::clone(&manager);
        handles.push(std::thread::spawn(move || {
            let mut kept = Vec::new();
            for i in 0..200 {
                let (tx, rx) = mpsc::channel(2);
                let user = format!("user-{}", worker % 3);
                let conn = manager.add_client_for_user(user.clone(), "t".into(), tx);
                manager.broadcast_all(event("all"));
                manager.broadcast_to_user(&user, event("user"));
                manager.send_to_or_disconnect(conn, event("one"));
                if i % 2 == 0 {
                    drop(rx);
                } else {
                    kept.push(rx);
                }
                if i % 50 == 0 {
                    manager.disconnect_user(&user, "rotate");
                }
                let _ = manager.client_count();
            }
            kept.len()
        }));
    }
    for handle in handles {
        handle.join().expect("worker must not panic");
    }
    // Whatever remains registered must be consistent with the per-user counts.
    assert_eq!(
        manager.client_count(),
        (0..3)
            .map(|u| manager.client_count_for_user(&format!("user-{u}")))
            .sum::<usize>()
    );
}
