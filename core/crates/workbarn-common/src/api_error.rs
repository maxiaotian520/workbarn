//! The error type returned by HTTP handlers, and helpers for logging errors.

#![allow(clippy::disallowed_types)]

use std::error::Error;
use std::fmt;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde_json::{Map, Value, json};

/// An error at the HTTP boundary.
///
/// `Display` carries the full internal reason and is meant for logs only.
/// Clients receive [`ApiError::public_message`], which never echoes text that
/// may contain local paths, SQL errors, subprocess output or tokens.
#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("Not found: {0}")]
    NotFound(String),
    #[error("Bad request: {0}")]
    BadRequest(String),
    #[error("Payload too large: {0}")]
    PayloadTooLarge(String),
    #[error("Unsupported media type: {0}")]
    UnsupportedMediaType(String),
    #[error("Unauthorized: {0}")]
    Unauthorized(String),
    #[error("Forbidden: {0}")]
    Forbidden(String),
    #[error("Forbidden: {message}")]
    PathOutsideSandbox {
        message: String,
        field: Option<&'static str>,
        operation: Option<&'static str>,
    },
    #[error("CSRF invalid: {0}")]
    CsrfInvalid(String),
    #[error("Conflict: {0}")]
    Conflict(String),
    #[error("Rate limited")]
    RateLimited,
    #[error("Internal error: {0}")]
    Internal(String),
    #[error("Bad gateway: {0}")]
    BadGateway(String),
    #[error("Request timeout: {0}")]
    Timeout(String),
    /// An error with a caller-chosen status, code and optional details.
    #[error("{message}")]
    Coded {
        status: StatusCode,
        code: &'static str,
        message: String,
        details: Option<Value>,
    },
    #[error("Unprocessable entity: {0}")]
    UnprocessableEntity(String),
    #[error("Conversation archived: {0}")]
    ConversationArchived(String),
    /// The workspace path could not be used when it was first set up.
    #[error("Workspace path is unavailable: {0}")]
    WorkspacePathUnavailable(String),
    /// The workspace path stopped being usable while a turn was running.
    #[error("Workspace path is unavailable during execution: {0}")]
    WorkspacePathRuntimeUnavailable(String),
}

impl ApiError {
    /// Builds an [`ApiError::Coded`].
    pub fn coded(
        status: StatusCode,
        code: &'static str,
        message: impl Into<String>,
        details: impl Into<Option<Value>>,
    ) -> Self {
        Self::Coded {
            status,
            code,
            message: message.into(),
            details: details.into(),
        }
    }

    /// The HTTP status sent for this error.
    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::NotFound(_) => StatusCode::NOT_FOUND,
            Self::BadRequest(_) | Self::WorkspacePathUnavailable(_) | Self::WorkspacePathRuntimeUnavailable(_) => {
                StatusCode::BAD_REQUEST
            }
            Self::PayloadTooLarge(_) => StatusCode::PAYLOAD_TOO_LARGE,
            Self::UnsupportedMediaType(_) => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            Self::Forbidden(_) | Self::PathOutsideSandbox { .. } | Self::CsrfInvalid(_) => StatusCode::FORBIDDEN,
            Self::Conflict(_) => StatusCode::CONFLICT,
            Self::RateLimited => StatusCode::TOO_MANY_REQUESTS,
            Self::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
            Self::BadGateway(_) => StatusCode::BAD_GATEWAY,
            Self::Timeout(_) => StatusCode::GATEWAY_TIMEOUT,
            Self::Coded { status, .. } => *status,
            Self::UnprocessableEntity(_) => StatusCode::UNPROCESSABLE_ENTITY,
            Self::ConversationArchived(_) => StatusCode::GONE,
        }
    }

    /// The machine-readable code clients branch on. It depends only on the
    /// kind of error, never on the message text.
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "NOT_FOUND",
            Self::BadRequest(_) => "BAD_REQUEST",
            Self::PayloadTooLarge(_) => "PAYLOAD_TOO_LARGE",
            Self::UnsupportedMediaType(_) => "UNSUPPORTED_MEDIA_TYPE",
            Self::Unauthorized(_) => "UNAUTHORIZED",
            Self::Forbidden(_) => "FORBIDDEN",
            Self::PathOutsideSandbox { .. } => "PATH_OUTSIDE_SANDBOX",
            Self::CsrfInvalid(_) => "CSRF_INVALID",
            Self::Conflict(_) => "CONFLICT",
            Self::RateLimited => "RATE_LIMITED",
            Self::Internal(_) => "INTERNAL_ERROR",
            Self::BadGateway(_) => "BAD_GATEWAY",
            Self::Timeout(_) => "GATEWAY_TIMEOUT",
            Self::Coded { code, .. } => code,
            Self::UnprocessableEntity(_) => "UNPROCESSABLE_ENTITY",
            Self::ConversationArchived(_) => "CONVERSATION_ARCHIVED",
            Self::WorkspacePathUnavailable(_) => "WORKSPACE_PATH_UNAVAILABLE",
            Self::WorkspacePathRuntimeUnavailable(_) => "WORKSPACE_PATH_RUNTIME_UNAVAILABLE",
        }
    }

    /// Structured data that accompanies the error in the response body.
    pub fn error_details(&self) -> Option<Value> {
        match self {
            Self::PathOutsideSandbox { field, operation, .. } => {
                let mut details = Map::new();
                if let Some(field) = field {
                    details.insert("field".to_owned(), Value::from(*field));
                }
                if let Some(operation) = operation {
                    details.insert("operation".to_owned(), Value::from(*operation));
                }
                Some(Value::Object(details))
            }
            Self::Coded { details, .. } => details.clone(),
            Self::WorkspacePathUnavailable(path) => Some(workspace_path_details(path, "create")),
            Self::WorkspacePathRuntimeUnavailable(path) => Some(workspace_path_details(path, "runtime")),
            _ => None,
        }
    }

    /// The text that is safe to show to the client.
    pub fn public_message(&self) -> String {
        let fixed = match self {
            Self::NotFound(message)
            | Self::BadRequest(message)
            | Self::Unauthorized(message)
            | Self::CsrfInvalid(message)
            | Self::Conflict(message)
            | Self::UnprocessableEntity(message)
            | Self::ConversationArchived(message)
            | Self::Coded { message, .. } => return message.clone(),
            Self::PayloadTooLarge(_) => PAYLOAD_TOO_LARGE_MESSAGE,
            Self::UnsupportedMediaType(_) => UNSUPPORTED_MEDIA_TYPE_MESSAGE,
            Self::Forbidden(_) => "Forbidden.",
            Self::PathOutsideSandbox { .. } => "Path is outside the allowed sandbox.",
            Self::RateLimited => "Rate limited",
            Self::Internal(_) => "Internal server error.",
            Self::BadGateway(_) => "Upstream service unavailable.",
            Self::Timeout(_) => "Request timed out.",
            Self::WorkspacePathUnavailable(_) => "Workspace path is unavailable.",
            Self::WorkspacePathRuntimeUnavailable(_) => "Workspace path is unavailable at runtime.",
        };
        fixed.to_owned()
    }
}

const PAYLOAD_TOO_LARGE_MESSAGE: &str = "Request body is too large.";
const UNSUPPORTED_MEDIA_TYPE_MESSAGE: &str = "Unsupported media type.";
const INVALID_JSON_BODY_MESSAGE: &str = "Invalid JSON request body.";

fn workspace_path_details(path: &str, operation: &str) -> Value {
    json!({
        "field": "workspace",
        "workspace_path": path,
        "operation": operation,
    })
}

/// The extractor's own wording is dropped: it can quote parts of the request.
impl From<JsonRejection> for ApiError {
    fn from(rejection: JsonRejection) -> Self {
        match rejection.status() {
            StatusCode::PAYLOAD_TOO_LARGE => Self::PayloadTooLarge(PAYLOAD_TOO_LARGE_MESSAGE.to_owned()),
            StatusCode::UNSUPPORTED_MEDIA_TYPE => Self::UnsupportedMediaType(UNSUPPORTED_MEDIA_TYPE_MESSAGE.to_owned()),
            _ => Self::BadRequest(INVALID_JSON_BODY_MESSAGE.to_owned()),
        }
    }
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    success: bool,
    error: &'a str,
    code: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<Value>,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let code = self.error_code();
        let message = self.public_message();
        let body = ErrorBody {
            success: false,
            error: &message,
            code,
            details: self.error_details(),
        };
        let mut response = (self.status_code(), Json(body)).into_response();
        response.extensions_mut().insert(ApiErrorLogContext { code, message });
        response
    }
}

/// What the access log may record about a failed request. Stored in the
/// response extensions; holds only the client-facing code and message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiErrorLogContext {
    pub code: &'static str,
    pub message: String,
}

/// Displays an error followed by each of its sources, joined with `": "`.
pub struct ErrorChain<'a>(pub &'a (dyn Error + 'static));

impl fmt::Display for ErrorChain<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)?;
        let mut cause = self.0.source();
        while let Some(error) = cause {
            write!(f, ": {error}")?;
            cause = error.source();
        }
        Ok(())
    }
}
