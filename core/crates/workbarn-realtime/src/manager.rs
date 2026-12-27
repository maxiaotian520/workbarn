use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::Value;
use tokio::sync::mpsc::Sender;
use tokio::sync::mpsc::error::TrySendError;
use workbarn_api_types::WebSocketMessage;

use crate::errors::RealtimeError;
use crate::types::{CLOSE_POLICY_VIOLATION, ConnectionId, WsOutbound};

const DEFAULT_USER: &str = "system_default_user";

struct Client {
    user_id: String,
    tx: Sender<WsOutbound>,
}

/// What to do with a connection whose queue is full.
#[derive(Clone, Copy, PartialEq, Eq)]
enum OnFull {
    DropMessage,
    Disconnect,
}

/// Registry of live WebSocket connections and their outbound queues.
///
/// Every send is non-blocking: items are offered to the bounded queue with
/// `try_send`, and a closed queue unregisters its connection. Removing a
/// connection drops the registry's sender, which closes the queue so the
/// connection task can finish.
#[derive(Default)]
pub struct WebSocketManager {
    last_id: AtomicU64,
    clients: Mutex<HashMap<ConnectionId, Client>>,
}

impl WebSocketManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a connection for the default local user.
    pub fn add_client(&self, token: String, tx: Sender<WsOutbound>) -> ConnectionId {
        self.add_client_for_user(DEFAULT_USER.to_owned(), token, tx)
    }

    /// Register a connection owned by `user_id`.
    ///
    /// The token is not retained: it is only checked during the handshake.
    pub fn add_client_for_user(&self, user_id: String, _token: String, tx: Sender<WsOutbound>) -> ConnectionId {
        let conn_id = ConnectionId(self.last_id.fetch_add(1, Ordering::Relaxed) + 1);
        self.lock().insert(conn_id, Client { user_id, tx });
        conn_id
    }

    pub fn client_count(&self) -> usize {
        self.lock().len()
    }

    pub fn client_count_for_user(&self, user_id: &str) -> usize {
        self.lock().values().filter(|client| client.user_id == user_id).count()
    }

    /// Send to every connection; slow connections miss this message.
    pub fn broadcast_all(&self, msg: WebSocketMessage<Value>) {
        if let Some(text) = serialize(&msg) {
            self.deliver(|_| true, &text, &msg.name);
        }
    }

    /// Send to every connection of `user_id`; slow connections miss this message.
    pub fn broadcast_to_user(&self, user_id: &str, msg: WebSocketMessage<Value>) {
        if let Some(text) = serialize(&msg) {
            self.deliver(|client| client.user_id == user_id, &text, &msg.name);
        }
    }

    /// Send to one connection; a full queue drops this message.
    pub fn send_to(&self, conn_id: ConnectionId, msg: WebSocketMessage<Value>) {
        self.send_one(conn_id, &msg, OnFull::DropMessage);
    }

    /// Send to one connection; a full queue disconnects it instead of losing
    /// the message, for streams that must not skip items.
    pub fn send_to_or_disconnect(&self, conn_id: ConnectionId, msg: WebSocketMessage<Value>) {
        self.send_one(conn_id, &msg, OnFull::Disconnect);
    }

    /// Terminate every connection of `user_id` with an auth-expired error and a
    /// policy-violation close. Returns how many connections were removed.
    pub fn disconnect_user(&self, user_id: &str, reason: &str) -> usize {
        let Some(text) = serialize(&RealtimeError::AuthExpired.event()) else {
            return 0;
        };
        let mut clients = self.lock();
        let doomed: Vec<ConnectionId> = clients
            .iter()
            .filter(|(_, client)| client.user_id == user_id)
            .map(|(id, _)| *id)
            .collect();
        for id in &doomed {
            if let Some(client) = clients.remove(id) {
                let notice = WsOutbound::TextThenClose {
                    text: text.clone(),
                    code: CLOSE_POLICY_VIOLATION,
                    reason: reason.to_owned(),
                };
                if client.tx.try_send(notice).is_err() {
                    tracing::warn!(conn = %id, "could not queue disconnect notice; closing anyway");
                }
            }
        }
        doomed.len()
    }

    /// Unregister a connection; does nothing if it is already gone.
    pub(crate) fn remove_client(&self, conn_id: ConnectionId) {
        self.lock().remove(&conn_id);
    }

    fn send_one(&self, conn_id: ConnectionId, msg: &WebSocketMessage<Value>, on_full: OnFull) {
        let Some(text) = serialize(msg) else {
            return;
        };
        let mut clients = self.lock();
        let Some(client) = clients.get(&conn_id) else {
            return;
        };
        if !offer(conn_id, client, text, &msg.name, on_full) {
            clients.remove(&conn_id);
        }
    }

    fn deliver(&self, select: impl Fn(&Client) -> bool, text: &str, name: &str) {
        let mut clients = self.lock();
        let dead: Vec<ConnectionId> = clients
            .iter()
            .filter(|(_, client)| select(client))
            .filter(|(id, client)| !offer(**id, client, text.to_owned(), name, OnFull::DropMessage))
            .map(|(id, _)| *id)
            .collect();
        for id in dead {
            clients.remove(&id);
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<ConnectionId, Client>> {
        // The map stays consistent even if a holder panicked; keep serving.
        self.clients.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Offer one text frame to a client. Returns `false` if the connection must
/// be removed.
fn offer(conn_id: ConnectionId, client: &Client, text: String, name: &str, on_full: OnFull) -> bool {
    match client.tx.try_send(WsOutbound::Text(text)) {
        Ok(()) => true,
        Err(TrySendError::Full(_)) => {
            match on_full {
                OnFull::DropMessage => {
                    tracing::warn!(conn = %conn_id, event = %name, "outbound queue full; message dropped");
                }
                OnFull::Disconnect => {
                    tracing::warn!(conn = %conn_id, event = %name, "outbound queue full; disconnecting");
                }
            }
            on_full == OnFull::DropMessage
        }
        Err(TrySendError::Closed(_)) => false,
    }
}

pub(crate) fn serialize(msg: &WebSocketMessage<Value>) -> Option<String> {
    match serde_json::to_string(msg) {
        Ok(text) => Some(text),
        Err(err) => {
            tracing::warn!(event = %msg.name, error = %err, "failed to serialize realtime message");
            None
        }
    }
}
