use serde_json::Value;

use crate::types::ConnectionId;

/// Handles inbound client messages that the realtime layer does not answer itself.
pub trait MessageRouter: Send + Sync {
    /// Offer a message to the router. Return `true` if it was claimed; the
    /// router then replies on its own through the connection manager.
    fn route(&self, conn_id: ConnectionId, user_id: &str, name: &str, data: Value) -> bool;

    /// Called exactly once when a registered connection ends, so the router
    /// can release per-connection resources.
    fn on_disconnect(&self, _conn_id: ConnectionId) {}
}

/// Router that claims nothing.
pub struct NoopMessageRouter;

impl MessageRouter for NoopMessageRouter {
    fn route(&self, _conn_id: ConnectionId, _user_id: &str, _name: &str, _data: Value) -> bool {
        false
    }
}
