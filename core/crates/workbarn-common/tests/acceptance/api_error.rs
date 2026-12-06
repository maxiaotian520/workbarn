use std::error::Error;
use std::fmt;

use axum::Json;
use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::handler::Handler;
use axum::http::header::CONTENT_TYPE;
use axum::http::{Request, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use workbarn_common::{ApiError, ApiErrorLogContext, ErrorChain};

async fn read_json(response: Response) -> Value {
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn read_text(response: Response) -> String {
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    String::from_utf8(bytes.to_vec()).unwrap()
}

fn sandbox(field: Option<&'static str>, operation: Option<&'static str>) -> ApiError {
    ApiError::PathOutsideSandbox {
        message: "/etc/passwd escapes /home/u".to_owned(),
        field,
        operation,
    }
}

#[test]
fn every_value_reports_its_status_code_messages_and_display() {
    let m = || "why".to_owned();
    // (error, status, code, public message, display)
    let table: Vec<(ApiError, u16, &str, &str, &str)> = vec![
        (ApiError::NotFound(m()), 404, "NOT_FOUND", "why", "Not found: why"),
        (ApiError::BadRequest(m()), 400, "BAD_REQUEST", "why", "Bad request: why"),
        (
            ApiError::PayloadTooLarge(m()),
            413,
            "PAYLOAD_TOO_LARGE",
            "Request body is too large.",
            "Payload too large: why",
        ),
        (
            ApiError::UnsupportedMediaType(m()),
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "Unsupported media type.",
            "Unsupported media type: why",
        ),
        (
            ApiError::Unauthorized(m()),
            401,
            "UNAUTHORIZED",
            "why",
            "Unauthorized: why",
        ),
        (
            ApiError::Forbidden(m()),
            403,
            "FORBIDDEN",
            "Forbidden.",
            "Forbidden: why",
        ),
        (
            ApiError::PathOutsideSandbox {
                message: m(),
                field: None,
                operation: None,
            },
            403,
            "PATH_OUTSIDE_SANDBOX",
            "Path is outside the allowed sandbox.",
            "Forbidden: why",
        ),
        (
            ApiError::CsrfInvalid(m()),
            403,
            "CSRF_INVALID",
            "why",
            "CSRF invalid: why",
        ),
        (ApiError::Conflict(m()), 409, "CONFLICT", "why", "Conflict: why"),
        (
            ApiError::RateLimited,
            429,
            "RATE_LIMITED",
            "Rate limited",
            "Rate limited",
        ),
        (
            ApiError::Internal(m()),
            500,
            "INTERNAL_ERROR",
            "Internal server error.",
            "Internal error: why",
        ),
        (
            ApiError::BadGateway(m()),
            502,
            "BAD_GATEWAY",
            "Upstream service unavailable.",
            "Bad gateway: why",
        ),
        (
            ApiError::Timeout(m()),
            504,
            "GATEWAY_TIMEOUT",
            "Request timed out.",
            "Request timeout: why",
        ),
        (
            ApiError::Coded {
                status: StatusCode::IM_A_TEAPOT,
                code: "teapot",
                message: m(),
                details: None,
            },
            418,
            "teapot",
            "why",
            "why",
        ),
        (
            ApiError::UnprocessableEntity(m()),
            422,
            "UNPROCESSABLE_ENTITY",
            "why",
            "Unprocessable entity: why",
        ),
        (
            ApiError::ConversationArchived(m()),
            410,
            "CONVERSATION_ARCHIVED",
            "why",
            "Conversation archived: why",
        ),
        (
            ApiError::WorkspacePathUnavailable(m()),
            400,
            "WORKSPACE_PATH_UNAVAILABLE",
            "Workspace path is unavailable.",
            "Workspace path is unavailable: why",
        ),
        (
            ApiError::WorkspacePathRuntimeUnavailable(m()),
            400,
            "WORKSPACE_PATH_RUNTIME_UNAVAILABLE",
            "Workspace path is unavailable at runtime.",
            "Workspace path is unavailable during execution: why",
        ),
    ];
    assert_eq!(table.len(), 18);

    for (error, status, code, public, display) in table {
        assert_eq!(error.status_code().as_u16(), status, "status of {error:?}");
        assert_eq!(error.error_code(), code, "code of {error:?}");
        assert_eq!(error.public_message(), public, "public message of {error:?}");
        assert_eq!(error.to_string(), display, "display of {error:?}");
    }
}

#[test]
fn error_code_ignores_the_message_text() {
    let error = ApiError::Forbidden("path is outside the allowed sandbox".to_owned());
    assert_eq!(error.error_code(), "FORBIDDEN");
}

#[test]
fn is_a_std_error() {
    fn assert_error<E: Error + Send + Sync + 'static>(_: &E) {}
    assert_error(&ApiError::RateLimited);
}

#[tokio::test]
async fn internal_reason_never_reaches_the_response_body() {
    let response = ApiError::Internal("database password leaked".to_owned()).into_response();
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let text = read_text(response).await;
    assert!(!text.contains("password"), "{text}");
    let body: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(body["error"], "Internal server error.");
    assert_eq!(body["code"], "INTERNAL_ERROR");
}

#[tokio::test]
async fn forbidden_reason_never_reaches_the_response_body() {
    let response = ApiError::Forbidden("cannot read /tmp/private/x".to_owned()).into_response();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let text = read_text(response).await;
    assert!(!text.contains("/tmp/private"), "{text}");
    let body: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(body["error"], "Forbidden.");
    assert_eq!(body["code"], "FORBIDDEN");
}

#[tokio::test]
async fn not_found_response_has_the_shared_error_shape() {
    let response = ApiError::NotFound("user 42".to_owned()).into_response();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let content_type = response.headers()[CONTENT_TYPE].to_str().unwrap().to_owned();
    assert!(content_type.starts_with("application/json"), "{content_type}");

    let body = read_json(response).await;
    assert_eq!(body, json!({"success": false, "error": "user 42", "code": "NOT_FOUND"}));
    assert!(body.get("details").is_none());
}

#[tokio::test]
async fn rate_limited_response() {
    let response = ApiError::RateLimited.into_response();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let body = read_json(response).await;
    assert_eq!(body["success"], false);
    assert_eq!(body["error"], "Rate limited");
    assert_eq!(body["code"], "RATE_LIMITED");
    assert!(body.get("details").is_none());
}

#[tokio::test]
async fn path_outside_sandbox_details() {
    let both = sandbox(Some("workspace"), Some("create"));
    assert_eq!(
        both.error_details(),
        Some(json!({"field": "workspace", "operation": "create"}))
    );
    let response = both.into_response();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let body = read_json(response).await;
    assert_eq!(body["code"], "PATH_OUTSIDE_SANDBOX");
    assert_eq!(body["error"], "Path is outside the allowed sandbox.");
    assert_eq!(body["details"], json!({"field": "workspace", "operation": "create"}));

    let neither = sandbox(None, None);
    assert_eq!(neither.error_details(), Some(json!({})));
    let body = read_json(neither.into_response()).await;
    assert_eq!(body.get("details"), Some(&json!({})));

    assert_eq!(
        sandbox(Some("path"), None).error_details(),
        Some(json!({"field": "path"}))
    );
    assert_eq!(
        sandbox(None, Some("read")).error_details(),
        Some(json!({"operation": "read"}))
    );
}

#[tokio::test]
async fn workspace_path_errors_carry_the_path_only_in_details() {
    let response = ApiError::WorkspacePathUnavailable("/tmp/Archive ".to_owned()).into_response();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body = read_json(response).await;
    assert_eq!(body["code"], "WORKSPACE_PATH_UNAVAILABLE");
    assert_eq!(body["error"], "Workspace path is unavailable.");
    assert_eq!(
        body["details"],
        json!({"field": "workspace", "workspace_path": "/tmp/Archive ", "operation": "create"})
    );

    let response = ApiError::WorkspacePathRuntimeUnavailable("/tmp/Archive ".to_owned()).into_response();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body = read_json(response).await;
    assert_eq!(body["code"], "WORKSPACE_PATH_RUNTIME_UNAVAILABLE");
    assert_eq!(body["error"], "Workspace path is unavailable at runtime.");
    assert_eq!(
        body["details"],
        json!({"field": "workspace", "workspace_path": "/tmp/Archive ", "operation": "runtime"})
    );
}

#[tokio::test]
async fn coded_errors_use_the_callers_status_code_and_details() {
    let error = ApiError::coded(
        StatusCode::GATEWAY_TIMEOUT,
        "confirmation_timeout",
        "msg",
        Some(json!({"option_id": "mode"})),
    );
    assert!(matches!(
        error,
        ApiError::Coded {
            code: "confirmation_timeout",
            ..
        }
    ));
    assert_eq!(error.status_code(), StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(error.error_code(), "confirmation_timeout");
    assert_eq!(error.public_message(), "msg");
    assert_eq!(error.error_details().unwrap()["option_id"], "mode");
    let body = read_json(error.into_response()).await;
    assert_eq!(body["details"]["option_id"], "mode");

    let bare = ApiError::coded(StatusCode::CONFLICT, "busy", String::from("try later"), None);
    assert_eq!(bare.error_details(), None);
    let response = bare.into_response();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let body = read_json(response).await;
    assert_eq!(body, json!({"success": false, "error": "try later", "code": "busy"}));
}

#[test]
fn timeout_keeps_its_own_code_next_to_coded_timeouts() {
    let builtin = ApiError::Timeout("slow".to_owned());
    assert_eq!(builtin.error_code(), "GATEWAY_TIMEOUT");
    assert_eq!(builtin.status_code(), StatusCode::GATEWAY_TIMEOUT);

    let custom = ApiError::coded(StatusCode::GATEWAY_TIMEOUT, "confirmation_timeout", "slow", None);
    assert_eq!(custom.error_code(), "confirmation_timeout");
}

#[test]
fn responses_carry_a_log_context_with_public_text_only() {
    let response = ApiError::Internal("sqlite: disk I/O error at /var/db".to_owned()).into_response();
    let context = response.extensions().get::<ApiErrorLogContext>().unwrap();
    assert_eq!(
        context,
        &ApiErrorLogContext {
            code: "INTERNAL_ERROR",
            message: "Internal server error.".to_owned(),
        }
    );

    let response = ApiError::NotFound("user 42".to_owned()).into_response();
    let context = response.extensions().get::<ApiErrorLogContext>().unwrap().clone();
    assert_eq!(context.code, "NOT_FOUND");
    assert_eq!(context.message, "user 42");

    let response = ApiError::coded(StatusCode::BAD_REQUEST, "custom_code", "shown", None).into_response();
    let context = response.extensions().get::<ApiErrorLogContext>().unwrap();
    assert_eq!((context.code, context.message.as_str()), ("custom_code", "shown"));
}

#[derive(Deserialize)]
struct CountBody {
    count: u32,
}

async fn count_handler(body: Result<Json<CountBody>, JsonRejection>) -> Result<Json<Value>, ApiError> {
    let Json(body) = body.map_err(ApiError::from)?;
    Ok(Json(json!({"count": body.count})))
}

async fn post(content_type: Option<&str>, body: impl Into<Body>) -> Response {
    let mut request = Request::builder().method("POST").uri("/count");
    if let Some(content_type) = content_type {
        request = request.header(CONTENT_TYPE, content_type);
    }
    count_handler.call(request.body(body.into()).unwrap(), ()).await
}

#[tokio::test]
async fn json_rejections_become_fixed_api_errors() {
    let ok = post(Some("application/json"), r#"{"count": 3}"#).await;
    assert_eq!(ok.status(), StatusCode::OK);
    assert_eq!(read_json(ok).await, json!({"count": 3}));

    let syntax = post(Some("application/json"), r#"{"count": "#).await;
    assert_eq!(syntax.status(), StatusCode::BAD_REQUEST);
    let body = read_json(syntax).await;
    assert_eq!(body["error"], "Invalid JSON request body.");
    assert_eq!(body["code"], "BAD_REQUEST");

    // axum itself answers 422 here; the client still sees one fixed 400.
    let wrong_type = post(Some("application/json"), r#"{"count": "three"}"#).await;
    assert_eq!(wrong_type.status(), StatusCode::BAD_REQUEST);
    let text = read_text(wrong_type).await;
    assert!(!text.contains("three"), "{text}");
    let body: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(body["error"], "Invalid JSON request body.");
    assert_eq!(body["code"], "BAD_REQUEST");

    let no_content_type = post(None, r#"{"count": 3}"#).await;
    assert_eq!(no_content_type.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let body = read_json(no_content_type).await;
    assert_eq!(body["error"], "Unsupported media type.");
    assert_eq!(body["code"], "UNSUPPORTED_MEDIA_TYPE");

    // Larger than axum's default 2 MB body limit.
    let oversized = format!(r#"{{"count": 3, "padding": "{}"}}"#, "x".repeat(3 * 1024 * 1024));
    let too_large = post(Some("application/json"), oversized).await;
    assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let body = read_json(too_large).await;
    assert_eq!(body["error"], "Request body is too large.");
    assert_eq!(body["code"], "PAYLOAD_TOO_LARGE");
}

#[derive(Debug)]
struct Layer {
    text: &'static str,
    cause: Option<Box<Layer>>,
}

impl fmt::Display for Layer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.text)
    }
}

impl Error for Layer {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.cause.as_deref().map(|cause| cause as &(dyn Error + 'static))
    }
}

fn layer(text: &'static str, cause: Option<Layer>) -> Layer {
    Layer {
        text,
        cause: cause.map(Box::new),
    }
}

#[test]
fn error_chain_joins_every_source() {
    let single = layer("just this", None);
    assert_eq!(ErrorChain(&single).to_string(), single.to_string());

    let two = layer("outer: boom", Some(layer("inner cause", None)));
    assert_eq!(ErrorChain(&two).to_string(), "outer: boom: inner cause");

    let three = layer("top", Some(layer("middle", Some(layer("bottom", None)))));
    assert_eq!(format!("{}", ErrorChain(&three)), "top: middle: bottom");

    // Also usable through an existing reference, as callers do in log fields.
    let by_ref: &Layer = &two;
    assert_eq!(ErrorChain(by_ref).to_string(), "outer: boom: inner cause");
}
