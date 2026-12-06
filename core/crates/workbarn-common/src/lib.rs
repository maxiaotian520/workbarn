//! Shared building blocks for every Workbarn crate.
//!
//! This crate sits at the bottom of the workspace: it depends on no other
//! workspace crate and holds no global state. Everything here is plain data or
//! synchronous logic that is safe to call from any thread.

mod api_error;
mod backend_caps;
pub mod constants;
mod crypto;
pub mod error_extract;
mod hooks;
mod ids;
mod json_keys;
mod models;
mod paths;
mod wire;

#[allow(clippy::disallowed_types)]
pub use api_error::ApiError;
pub use api_error::{ApiErrorLogContext, ErrorChain};
pub use backend_caps::{CapabilityOrigin, McpTransportCapabilities, ResolvedBackendCapabilities};
pub use crypto::{CryptoError, decrypt_string, encrypt_string};
pub use hooks::{OnConversationDelete, OnConversationTurnCancelled, TurnCancelCause};
pub use ids::{TimestampMs, generate_id, generate_prefixed_id, generate_short_id, now_ms};
pub use json_keys::normalize_keys_to_snake_case;
pub use models::{CommandSpec, Confirmation, ConfirmationOption, EnvVar, PaginatedResult, ProviderWithModel};
pub use paths::{UserDirNameError, WorkspacePathValidationError, user_dir_name, validate_workspace_path_availability};
pub use wire::{
    AgentKillReason, AgentType, ConversationSource, ConversationStatus, FileChangeOperation, McpServerStatus,
    McpSource, MessagePosition, MessageStatus, MessageType, ProtocolType, RemoteAgentAuthType, RemoteAgentProtocol,
    RemoteAgentStatus,
};
