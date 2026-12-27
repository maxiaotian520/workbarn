use std::fmt;

/// Capacity of the outbound queue created for every accepted connection.
pub const PER_CONNECTION_BUFFER: usize = 64;

/// Close code for authentication failures; clients refresh their session on it.
pub(crate) const CLOSE_POLICY_VIOLATION: u16 = 1008;

/// Close code for connections the server gave up on; clients reconnect on it.
pub(crate) const CLOSE_TRY_AGAIN_LATER: u16 = 1013;

/// Identifier of one registered WebSocket connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ConnectionId(pub u64);

impl fmt::Display for ConnectionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "conn-{}", self.0)
    }
}

/// One item in a connection's outbound queue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsOutbound {
    /// A serialized `{ "name", "data" }` JSON text frame.
    Text(String),
    /// A text frame immediately followed by a close frame. Kept as one item so
    /// nothing can be queued between the two and neither is enqueued alone.
    TextThenClose { text: String, code: u16, reason: String },
}
