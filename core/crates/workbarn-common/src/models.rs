//! Small data structures shared across crates.

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvVar {
    pub name: String,
    pub value: String,
}

/// A program to launch, with its arguments and environment.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandSpec {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<EnvVar>,
    pub cwd: Option<String>,
}

/// A model selection. Stored as JSON text; rows written before `use_model`
/// existed lack that key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderWithModel {
    pub provider_id: String,
    pub model: String,
    pub use_model: Option<String>,
}

/// A request for the user to approve or answer something mid-turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Confirmation {
    pub id: String,
    pub call_id: String,
    pub title: Option<String>,
    pub action: Option<String>,
    pub description: String,
    pub command_type: Option<String>,
    pub options: Vec<ConfirmationOption>,
    /// Structured questions, passed through untouched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfirmationOption {
    pub label: String,
    pub value: Value,
    pub params: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaginatedResult<T> {
    pub items: Vec<T>,
    pub total: u64,
    pub has_more: bool,
}
