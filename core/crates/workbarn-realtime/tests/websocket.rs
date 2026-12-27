//! Socket-level tests against a real axum server.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::http::HeaderMap;
use axum::routing::get;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};
use workbarn_api_types::WebSocketMessage;
use workbarn_realtime::{
    ConnectionId, MessageRouter, NoopMessageRouter, PER_CONNECTION_BUFFER, WebSocketManager, WsHandlerState,
    ws_upgrade_handler,
};

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Routed = (ConnectionId, String, String, Value);

const WAIT: Duration = Duration::from_secs(5);
const QUIET: Duration = Duration::from_millis(200);

#[derive(Default)]
struct RecordingRouter {
    routed: Mutex<Vec<Routed>>,
    disconnected: Mutex<Vec<ConnectionId>>,
}

impl RecordingRouter {
    fn routed(&self) -> Vec<Routed> {
        self.routed.lock().unwrap().clone()
    }

    fn disconnected(&self) -> Vec<ConnectionId> {
        self.disconnected.lock().unwrap().clone()
    }
}

impl MessageRouter for RecordingRouter {
    fn route(&self, conn_id: ConnectionId, user_id: &str, name: &str, data: Value) -> bool {
        self.routed
            .lock()
            .unwrap()
            .push((conn_id, user_id.to_owned(), name.to_owned(), data));
        true
    }

    fn on_disconnect(&self, conn_id: ConnectionId) {
        self.disconnected.lock().unwrap().push(conn_id);
    }
}

struct Server {
    url: String,
    manager: Arc<WebSocketManager>,
}

/// Outcome of each authentication step in the test server.
#[derive(Clone, Copy)]
struct Auth {
    token: Option<&'static str>,
    valid: bool,
    user: Option<&'static str>,
}

const ALICE: Auth = Auth {
    token: Some("tok"),
    valid: true,
    user: Some("alice"),
};

async fn start(auth: Auth, router: Arc<dyn MessageRouter>) -> Server {
    let manager = Arc::new(WebSocketManager::new());
    let state = WsHandlerState {
        manager: manager.clone(),
        router,
        token_validator: Arc::new(move |token: &str| auth.valid && Some(token) == auth.token),
        token_user_resolver: Arc::new(move |_| Box::pin(async move { auth.user.map(str::to_owned) })),
        token_extractor: Arc::new(move |_: &HeaderMap| auth.token.map(str::to_owned)),
    };
    let app = Router::new().route("/ws", get(ws_upgrade_handler)).with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    Server { url, manager }
}

impl Server {
    /// Connect and wait until the connection is registered.
    async fn connect(&self) -> Client {
        let before = self.manager.client_count();
        let (client, _) = connect_async(&self.url).await.expect("handshake");
        eventually(|| self.manager.client_count() == before + 1).await;
        client
    }
}

async fn eventually(condition: impl Fn() -> bool) {
    timeout(WAIT, async {
        while !condition() {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("condition not reached in time");
}

async fn next_message(client: &mut Client) -> Message {
    timeout(WAIT, client.next())
        .await
        .expect("no frame in time")
        .expect("stream ended")
        .expect("read error")
}

async fn next_json(client: &mut Client) -> Value {
    match next_message(client).await {
        Message::Text(text) => serde_json::from_str(text.as_str()).expect("valid json"),
        other => panic!("expected text, got {other:?}"),
    }
}

async fn expect_close(client: &mut Client) -> (u16, String) {
    match next_message(client).await {
        Message::Close(Some(frame)) => (frame.code.into(), frame.reason.to_string()),
        other => panic!("expected close, got {other:?}"),
    }
}

async fn expect_quiet(client: &mut Client) {
    if let Ok(frame) = timeout(QUIET, client.next()).await {
        panic!("expected no frame, got {frame:?}");
    }
}

async fn send(client: &mut Client, text: impl Into<String>) {
    client.send(Message::text(text.into())).await.expect("send");
}

fn event(name: &str) -> WebSocketMessage<Value> {
    WebSocketMessage::new(name, json!({ "n": name }))
}

/// `on_disconnect` ran once for the first connection, and does not run again
/// after the client has finished the close handshake.
async fn assert_disconnected_once(client: &mut Client, router: &RecordingRouter) {
    eventually(|| !router.disconnected().is_empty()).await;
    while let Ok(Some(Ok(_))) = timeout(WAIT, client.next()).await {}
    sleep(Duration::from_millis(50)).await;
    assert_eq!(router.disconnected(), [ConnectionId(1)]);
}

#[tokio::test]
async fn authenticated_client_is_registered_for_its_user() {
    let server = start(ALICE, Arc::new(NoopMessageRouter)).await;
    let _client = server.connect().await;
    assert_eq!(server.manager.client_count(), 1);
    assert_eq!(server.manager.client_count_for_user("alice"), 1);
}

#[tokio::test]
async fn failed_authentication_reports_error_then_closes_with_1008() {
    let cases = [
        (
            Auth { token: None, ..ALICE },
            "REALTIME_AUTH_MISSING",
            "authentication required",
        ),
        (
            Auth { valid: false, ..ALICE },
            "REALTIME_AUTH_EXPIRED",
            "authentication failed",
        ),
        (
            Auth { user: None, ..ALICE },
            "REALTIME_AUTH_EXPIRED",
            "authentication failed",
        ),
    ];
    for (auth, code, reason) in cases {
        let router = Arc::new(RecordingRouter::default());
        let server = start(auth, router.clone()).await;
        let (mut client, _) = connect_async(&server.url).await.expect("upgrade is accepted");
        send(&mut client, r#"{"name":"early","data":1}"#).await;

        let error = next_json(&mut client).await;
        assert_eq!(error["name"], "realtime.error");
        assert_eq!(error["data"]["code"], code);
        assert_eq!(error["data"]["recoverable"], false);
        assert_eq!(error["data"]["details"], json!({}));
        assert_eq!(expect_close(&mut client).await, (1008, reason.to_owned()));

        while let Ok(Some(Ok(_))) = timeout(WAIT, client.next()).await {}
        assert_eq!(server.manager.client_count(), 0);
        assert!(router.routed().is_empty());
        assert!(router.disconnected().is_empty());
    }
}

#[tokio::test]
async fn offered_subprotocol_is_echoed() {
    let server = start(ALICE, Arc::new(NoopMessageRouter)).await;
    for (offered, selected) in [("tok.en-1", "tok.en-1"), ("second, first", "second")] {
        let mut request = server.url.as_str().into_client_request().unwrap();
        request
            .headers_mut()
            .insert("Sec-WebSocket-Protocol", offered.parse().unwrap());
        let (_client, response) = connect_async(request).await.expect("handshake");
        assert_eq!(response.headers()["Sec-WebSocket-Protocol"], selected);
    }
}

#[tokio::test]
async fn malformed_messages_are_rejected_and_connection_stays() {
    let router = Arc::new(RecordingRouter::default());
    let server = start(ALICE, router.clone()).await;
    let mut client = server.connect().await;
    let inputs = [
        "not json",
        r#"{"foo":"bar"}"#,
        r#"{"name":7,"data":{}}"#,
        r#"{"name":"","data":{}}"#,
        r#"{"name":"   ","data":{}}"#,
        r#"{"name":"x"}"#,
    ];
    for input in inputs {
        send(&mut client, input).await;
        let error = next_json(&mut client).await;
        assert_eq!(error["name"], "realtime.error", "input {input}");
        assert_eq!(error["data"]["code"], "REALTIME_INVALID_MESSAGE", "input {input}");
        assert_eq!(error["data"]["recoverable"], true);
        assert_eq!(
            error["data"]["details"],
            json!({ "expected": r#"{ "name": "event-name", "data": {...} }"# })
        );
    }
    assert!(router.routed().is_empty());
    assert_eq!(server.manager.client_count(), 1);
}

#[tokio::test]
async fn claimed_messages_reach_the_router_without_a_reply() {
    let router = Arc::new(RecordingRouter::default());
    let server = start(ALICE, router.clone()).await;
    let mut client = server.connect().await;
    send(
        &mut client,
        r#"{"name":"conversation.send-message","data":{"text":"hi"},"extra":1}"#,
    )
    .await;
    send(&mut client, r#"{"name":" x ","data":null}"#).await;
    eventually(|| router.routed().len() == 2).await;
    let message = |name: &str, data: Value| (ConnectionId(1), "alice".to_owned(), name.to_owned(), data);
    assert_eq!(
        router.routed(),
        [
            message("conversation.send-message", json!({ "text": "hi" })),
            message(" x ", Value::Null)
        ]
    );
    expect_quiet(&mut client).await;
}

#[tokio::test]
async fn unclaimed_message_is_reported_as_unsupported() {
    let server = start(ALICE, Arc::new(NoopMessageRouter)).await;
    let mut client = server.connect().await;
    send(
        &mut client,
        r#"{"name":"conversation.send-message","data":{"text":"hi"}}"#,
    )
    .await;
    let error = next_json(&mut client).await;
    assert_eq!(error["name"], "realtime.error");
    assert_eq!(error["data"]["code"], "REALTIME_UNSUPPORTED_MESSAGE");
    assert_eq!(error["data"]["recoverable"], true);
    assert_eq!(error["data"]["details"], json!({}));
    assert_eq!(server.manager.client_count(), 1);
}

#[tokio::test]
async fn pong_and_binary_frames_are_swallowed() {
    let router = Arc::new(RecordingRouter::default());
    let server = start(ALICE, router.clone()).await;
    let mut client = server.connect().await;
    send(&mut client, r#"{"name":"pong","data":{}}"#).await;
    client.send(Message::binary(vec![1u8, 2, 3])).await.unwrap();
    expect_quiet(&mut client).await;
    assert!(router.routed().is_empty());
    assert_eq!(server.manager.client_count(), 1);
}

#[tokio::test]
async fn show_open_subscription_is_answered() {
    let server = start(ALICE, Arc::new(NoopMessageRouter)).await;
    let mut client = server.connect().await;
    let cases = [
        (
            json!({ "id": "r1", "data": { "properties": ["openFile", "multiSelections"] } }),
            json!({ "id": "r1", "properties": ["openFile", "multiSelections"], "isFileMode": true }),
        ),
        (
            json!({ "id": "r2", "data": { "properties": ["openDirectory"] } }),
            json!({ "id": "r2", "properties": ["openDirectory"], "isFileMode": false }),
        ),
        (
            json!({ "id": "r3", "data": { "properties": ["openFile", "openDirectory"] } }),
            json!({ "id": "r3", "properties": ["openFile", "openDirectory"], "isFileMode": false }),
        ),
        (
            json!({ "id": "r4", "data": { "properties": [] } }),
            json!({ "id": "r4", "properties": [], "isFileMode": false }),
        ),
        (
            json!({ "id": "r5", "data": {} }),
            json!({ "id": "r5", "properties": [], "isFileMode": false }),
        ),
        (
            json!({ "data": { "properties": ["openDirectory"] } }),
            json!({ "id": "", "properties": ["openDirectory"], "isFileMode": false }),
        ),
    ];
    for (data, expected) in cases {
        send(
            &mut client,
            json!({ "name": "subscribe-show-open", "data": data }).to_string(),
        )
        .await;
        assert_eq!(
            next_json(&mut client).await,
            json!({ "name": "show-open-request", "data": expected })
        );
    }
}

#[tokio::test]
async fn broadcast_reaches_all_and_unicast_only_one() {
    let server = start(ALICE, Arc::new(NoopMessageRouter)).await;
    let mut first = server.connect().await;
    let mut second = server.connect().await;

    server.manager.broadcast_all(event("to.all"));
    for client in [&mut first, &mut second] {
        assert_eq!(
            next_json(client).await,
            json!({ "name": "to.all", "data": { "n": "to.all" } })
        );
    }

    server.manager.send_to(ConnectionId(1), event("to.first"));
    assert_eq!(next_json(&mut first).await["name"], "to.first");
    expect_quiet(&mut second).await;
}

#[tokio::test]
async fn client_close_unregisters_and_notifies_router_once() {
    let router = Arc::new(RecordingRouter::default());
    let server = start(ALICE, router.clone()).await;
    let mut client = server.connect().await;
    client.close(None).await.unwrap();
    // The server answers the close handshake instead of dropping the socket.
    assert!(matches!(next_message(&mut client).await, Message::Close(_)));
    eventually(|| server.manager.client_count() == 0).await;
    assert_disconnected_once(&mut client, &router).await;
}

#[tokio::test]
async fn abrupt_client_loss_unregisters_and_notifies_router() {
    let router = Arc::new(RecordingRouter::default());
    let server = start(ALICE, router.clone()).await;
    drop(server.connect().await);
    eventually(|| router.disconnected() == [ConnectionId(1)]).await;
    assert_eq!(server.manager.client_count(), 0);
}

#[tokio::test]
async fn disconnect_user_closes_with_1008_and_reason() {
    let router = Arc::new(RecordingRouter::default());
    let server = start(ALICE, router.clone()).await;
    let mut client = server.connect().await;

    assert_eq!(server.manager.disconnect_user("alice", "session revoked"), 1);
    let error = next_json(&mut client).await;
    assert_eq!(error["name"], "realtime.error");
    assert_eq!(error["data"]["code"], "REALTIME_AUTH_EXPIRED");
    assert_eq!(expect_close(&mut client).await, (1008, "session revoked".to_owned()));
    assert_disconnected_once(&mut client, &router).await;
}

// Runs on a single-threaded runtime, so the send loop below never yields to
// the connection's writer and must overflow the queue.
#[tokio::test(flavor = "current_thread")]
async fn overflowing_a_lossless_stream_closes_with_1013() {
    let router = Arc::new(RecordingRouter::default());
    let server = start(ALICE, router.clone()).await;
    let mut client = server.connect().await;

    for seq in 0..PER_CONNECTION_BUFFER * 5 {
        server
            .manager
            .send_to_or_disconnect(ConnectionId(1), WebSocketMessage::new("fs", json!(seq)));
    }
    assert_eq!(server.manager.client_count(), 0);

    // Everything queued before the overflow arrives in order, without gaps.
    for seq in 0..PER_CONNECTION_BUFFER {
        assert_eq!(next_json(&mut client).await, json!({ "name": "fs", "data": seq }));
    }
    assert_eq!(expect_close(&mut client).await, (1013, "resync".to_owned()));
    assert_disconnected_once(&mut client, &router).await;
}

#[tokio::test]
async fn simultaneous_clients_get_distinct_ids() {
    let router = Arc::new(RecordingRouter::default());
    let server = start(ALICE, router.clone()).await;
    let clients = futures_util::future::join_all((0..10).map(|_| async {
        let (mut client, _) = connect_async(&server.url).await.expect("handshake");
        send(&mut client, r#"{"name":"hello","data":null}"#).await;
        client
    }))
    .await;
    eventually(|| router.routed().len() == 10).await;
    assert_eq!(server.manager.client_count(), 10);
    let mut ids: Vec<u64> = router.routed().iter().map(|(id, ..)| id.0).collect();
    ids.sort_unstable();
    assert_eq!(ids, (1..=10).collect::<Vec<u64>>());
    drop(clients);
}
