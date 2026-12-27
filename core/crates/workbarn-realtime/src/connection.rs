use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::stream::SplitStream;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use tokio::sync::mpsc;

use crate::handler::WsHandlerState;
use crate::inbound::InboundContext;
use crate::types::{CLOSE_TRY_AGAIN_LATER, ConnectionId, PER_CONNECTION_BUFFER, WsOutbound};

/// How long to wait for the peer to complete the close handshake.
const CLOSE_HANDSHAKE_GRACE: Duration = Duration::from_secs(2);

/// How long a single frame may stay stuck in the socket once the manager has
/// dropped the connection.
const STALLED_WRITE_LIMIT: Duration = Duration::from_secs(10);

/// Close reason telling the client to reconnect and subscribe again.
const RESYNC_REASON: &str = "resync";

pub(crate) fn close_message(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

/// Unregisters the connection and notifies the router exactly once, even if
/// message handling panics.
struct Registration<'a> {
    state: &'a WsHandlerState,
    conn_id: ConnectionId,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.state.manager.remove_client(self.conn_id);
        self.state.router.on_disconnect(self.conn_id);
        tracing::debug!(conn = %self.conn_id, "realtime connection closed");
    }
}

/// Run an authenticated connection until either side ends it.
pub(crate) async fn run_session(socket: WebSocket, state: &WsHandlerState, user_id: String, token: String) {
    let (tx, rx) = mpsc::channel(PER_CONNECTION_BUFFER);
    let conn_id = state.manager.add_client_for_user(user_id.clone(), token, tx);
    let registration = Registration { state, conn_id };
    tracing::debug!(conn = %conn_id, "realtime connection opened");

    let (mut sink, mut stream) = socket.split();
    let inbound = InboundContext {
        conn_id,
        user_id: &user_id,
        manager: &state.manager,
        router: state.router.as_ref(),
    };
    tokio::select! {
        () = write_outbound(&mut sink, rx, STALLED_WRITE_LIMIT) => {}
        () = read_inbound(&mut stream, &inbound) => {}
    }

    // Release the connection's resources before lingering on the socket.
    drop(registration);
    finish_close_handshake(&mut stream).await;
}

/// Discard inbound frames until the socket ends or the grace period expires.
///
/// Reading on also flushes the reply to a close frame sent by the client.
pub(crate) async fn finish_close_handshake<S, E>(stream: &mut S)
where
    S: Stream<Item = Result<Message, E>> + Unpin,
{
    let drain = async { while let Some(Ok(_)) = stream.next().await {} };
    let _ = tokio::time::timeout(CLOSE_HANDSHAKE_GRACE, drain).await;
}

/// Write queued items to the socket in order.
///
/// Returns after a queued close frame was written, after a write failure, or
/// once the manager has dropped the connection and the queue is drained. In
/// the last case the client is told to reconnect with close code 1013;
/// otherwise it would hold on to a socket that never delivers anything again.
async fn write_outbound<S>(sink: &mut S, mut rx: mpsc::Receiver<WsOutbound>, stall_limit: Duration)
where
    S: Sink<Message> + Unpin,
{
    while let Some(item) = rx.recv().await {
        let (text, close) = match item {
            WsOutbound::Text(text) => (text, None),
            WsOutbound::TextThenClose { text, code, reason } => (text, Some(close_message(code, &reason))),
        };
        if !write_frame(sink, &rx, Message::Text(text.into()), stall_limit).await {
            return;
        }
        if let Some(close) = close {
            write_frame(sink, &rx, close, stall_limit).await;
            return;
        }
    }
    let close = close_message(CLOSE_TRY_AGAIN_LATER, RESYNC_REASON);
    write_frame(sink, &rx, close, stall_limit).await;
}

/// Write one frame. Returns `false` if the socket is no longer usable.
///
/// A peer that stops reading can block a write indefinitely. That is tolerated
/// while the connection is registered, but once the manager has dropped it the
/// write is abandoned so the connection can be torn down.
async fn write_frame<S>(sink: &mut S, rx: &mpsc::Receiver<WsOutbound>, frame: Message, stall_limit: Duration) -> bool
where
    S: Sink<Message> + Unpin,
{
    let send = sink.send(frame);
    tokio::pin!(send);
    loop {
        match tokio::time::timeout(stall_limit, &mut send).await {
            Ok(result) => return result.is_ok(),
            Err(_) if rx.is_closed() => {
                tracing::warn!("realtime write stalled on a dropped connection; aborting");
                return false;
            }
            Err(_) => {}
        }
    }
}

/// Handle inbound frames in order until the client closes or the socket fails.
async fn read_inbound(stream: &mut SplitStream<WebSocket>, inbound: &InboundContext<'_>) {
    while let Some(frame) = stream.next().await {
        match frame {
            Ok(Message::Text(text)) => inbound.handle_text(text.as_str()),
            Ok(Message::Close(_)) => break,
            // Binary frames are ignored; ping/pong is answered by the protocol layer.
            Ok(_) => {}
            Err(err) => {
                tracing::debug!(conn = %inbound.conn_id, error = %err, "realtime socket read failed");
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::routing::get;
    use tokio::time::timeout;
    use tokio_tungstenite::tungstenite;

    use super::*;
    use crate::{MessageRouter, WebSocketManager, ws_upgrade_handler};

    const LIMIT: Duration = Duration::from_millis(20);

    fn text(value: &str) -> WsOutbound {
        WsOutbound::Text(value.to_owned())
    }

    /// Run the writer to completion and return the frames it produced.
    async fn written(rx: mpsc::Receiver<WsOutbound>) -> Vec<Message> {
        let frames = Mutex::new(Vec::new());
        let sink = futures_util::sink::unfold((), |(), frame| {
            frames.lock().unwrap().push(frame);
            std::future::ready(Ok::<(), ()>(()))
        });
        tokio::pin!(sink);
        write_outbound(&mut sink, rx, LIMIT).await;
        frames.lock().unwrap().clone()
    }

    #[tokio::test]
    async fn dropped_queue_is_drained_then_closed_with_1013() {
        let (tx, rx) = mpsc::channel(4);
        tx.try_send(text("a")).unwrap();
        tx.try_send(text("b")).unwrap();
        drop(tx);

        assert_eq!(
            written(rx).await,
            [
                Message::Text("a".into()),
                Message::Text("b".into()),
                close_message(1013, "resync")
            ]
        );
    }

    #[tokio::test]
    async fn queued_close_is_final() {
        let (tx, rx) = mpsc::channel(4);
        tx.try_send(WsOutbound::TextThenClose {
            text: "bye".to_owned(),
            code: 1008,
            reason: "session revoked".to_owned(),
        })
        .unwrap();
        tx.try_send(text("late")).unwrap();
        drop(tx);

        assert_eq!(
            written(rx).await,
            [Message::Text("bye".into()), close_message(1008, "session revoked")]
        );
    }

    #[tokio::test]
    async fn stalled_write_is_abandoned_only_after_removal() {
        let mut stuck = Box::pin(futures_util::sink::unfold((), |(), _: Message| {
            std::future::pending::<Result<(), ()>>()
        }));
        let (tx, rx) = mpsc::channel(4);
        tx.try_send(text("a")).unwrap();

        let writer = write_outbound(&mut stuck, rx, LIMIT);
        tokio::pin!(writer);
        assert!(timeout(LIMIT * 5, &mut writer).await.is_err(), "still registered");
        drop(tx);
        timeout(Duration::from_secs(2), writer).await.expect("writer gives up");
    }

    #[derive(Default)]
    struct CountingRouter(AtomicUsize);

    impl MessageRouter for CountingRouter {
        fn route(&self, _: ConnectionId, _: &str, _: &str, _: serde_json::Value) -> bool {
            true
        }
        fn on_disconnect(&self, _: ConnectionId) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn connection_removed_from_manager_is_closed_with_1013() {
        let manager = Arc::new(WebSocketManager::new());
        let router = Arc::new(CountingRouter::default());
        let state = WsHandlerState {
            manager: manager.clone(),
            router: router.clone(),
            token_validator: Arc::new(|_| true),
            token_user_resolver: Arc::new(|_| Box::pin(async { Some("alice".to_owned()) })),
            token_extractor: Arc::new(|_| Some("tok".to_owned())),
        };
        let app = Router::new().route("/ws", get(ws_upgrade_handler)).with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });

        let (mut client, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .unwrap();
        timeout(Duration::from_secs(2), async {
            while manager.client_count() == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("registered");

        manager.remove_client(ConnectionId(1));
        let frame = timeout(Duration::from_secs(2), client.next())
            .await
            .expect("closed within two seconds");
        match frame {
            Some(Ok(tungstenite::Message::Close(Some(close)))) => {
                assert_eq!(u16::from(close.code), 1013);
                assert_eq!(close.reason.as_str(), "resync");
            }
            other => panic!("expected close frame, got {other:?}"),
        }
        assert_eq!(router.0.load(Ordering::SeqCst), 1);
    }
}
