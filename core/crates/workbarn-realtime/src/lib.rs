//! Realtime channel between the backend and its clients.
//!
//! - [`EventBroadcaster`] / [`BroadcastEventBus`]: in-process event fan-out
//!   for producers that do not need to know about WebSockets.
//! - [`WebSocketManager`]: registry of live connections with non-blocking
//!   per-user, per-connection and global sends.
//! - [`ws_upgrade_handler`]: the axum endpoint that authenticates a
//!   connection, pumps frames, and hands inbound messages to a
//!   [`MessageRouter`].
//!
//! Every text frame in either direction is a `{ "name", "data" }` JSON object.

mod connection;
mod errors;
mod event_bus;
mod handler;
mod inbound;
mod manager;
mod router;
mod types;

pub use event_bus::{BroadcastEventBus, EventBroadcaster};
pub use handler::{TokenUserResolver, WsHandlerState, ws_upgrade_handler};
pub use manager::WebSocketManager;
pub use router::{MessageRouter, NoopMessageRouter};
pub use types::{ConnectionId, PER_CONNECTION_BUFFER, WsOutbound};
