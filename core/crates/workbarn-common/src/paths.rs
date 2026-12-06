//! Checks on workspace paths and per-user directory names.

use std::io::ErrorKind;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspacePathValidationError {
    Empty,
    DoesNotExist(String),
    NotDirectory(String),
    NotAccessible { path: String, reason: String },
}

/// Checks that `workspace` currently names a directory, following symlinks.
///
/// The string is handed to the OS exactly as given and returned unchanged on
/// success. Only an all-whitespace value is rejected up front.
pub fn validate_workspace_path_availability(workspace: &str) -> Result<String, WorkspacePathValidationError> {
    if workspace.trim().is_empty() {
        return Err(WorkspacePathValidationError::Empty);
    }
    match std::fs::metadata(workspace) {
        Ok(metadata) if metadata.is_dir() => Ok(workspace.to_owned()),
        Ok(_) => Err(WorkspacePathValidationError::NotDirectory(workspace.to_owned())),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            Err(WorkspacePathValidationError::DoesNotExist(workspace.to_owned()))
        }
        Err(error) => Err(WorkspacePathValidationError::NotAccessible {
            path: workspace.to_owned(),
            reason: error.to_string(),
        }),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum UserDirNameError {
    #[error("empty user id")]
    Empty,
    #[error("user id is not filename-safe: {0}")]
    Unsafe(String),
}

const USER_ID_PREFIX: &str = "user_";

/// Maps a user id to the name of that user's directory on disk.
///
/// The `user_` prefix is dropped once to keep paths short. Whatever remains
/// must be non-empty ASCII letters, digits, `-` or `_`, so it can never
/// escape its parent directory.
pub fn user_dir_name(user_id: &str) -> Result<String, UserDirNameError> {
    let trimmed = user_id.trim();
    if trimmed.is_empty() {
        return Err(UserDirNameError::Empty);
    }
    let name = trimmed.strip_prefix(USER_ID_PREFIX).unwrap_or(trimmed);
    let is_safe = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if is_safe {
        Ok(name.to_owned())
    } else {
        Err(UserDirNameError::Unsafe(user_id.to_owned()))
    }
}
