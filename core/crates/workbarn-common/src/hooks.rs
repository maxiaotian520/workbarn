//! Callbacks that let lower-level crates react to conversation events without
//! depending on the crate that raises them.
//!
//! Callers invoke registered hooks one by one in registration order.
//! Implementations record their own failures instead of propagating them.

use async_trait::async_trait;

#[async_trait]
pub trait OnConversationDelete: Send + Sync {
    /// Called before the conversation row is removed, so per-conversation
    /// state can be torn down while the conversation still exists.
    async fn on_conversation_deleted(&self, user_id: &str, conversation_id: &str);
}

/// Why a running turn was cancelled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnCancelCause {
    /// The user pressed stop.
    UserRequested,
    /// The turn was cancelled to restart the process. Work queued for the
    /// conversation is still wanted and must not be dropped.
    RuntimeRestart,
}

#[async_trait]
pub trait OnConversationTurnCancelled: Send + Sync {
    /// Called only when a cancel actually took effect on `turn_id`.
    async fn on_turn_cancelled(&self, user_id: &str, conversation_id: &str, turn_id: &str, cause: TurnCancelCause);
}
