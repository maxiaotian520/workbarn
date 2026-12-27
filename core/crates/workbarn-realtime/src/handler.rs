use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use axum::extract::{State, WebSocketUpgrade};
use axum::http::HeaderMap;
use axum::http::header::SEC_WEBSOCKET_PROTOCOL;
use axum::response::IntoResponse;

use crate::connection::{close_message, finish_close_handshake, run_session};
use crate::errors::RealtimeError;
use crate::manager::{WebSocketManager, serialize};
use crate::router::MessageRouter;
use crate::types::CLOSE_POLICY_VIOLATION;

/// Resolves a validated token to the id of the user it belongs to.
pub type TokenUserResolver = Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

type TokenExtractor = Arc<dyn Fn(&HeaderMap) -> Option<String> + Send + Sync>;

/// Everything the WebSocket endpoint needs, injected by the application.
#[derive(Clone)]
pub struct WsHandlerState {
    pub manager: Arc<WebSocketManager>,
    pub router: Arc<dyn MessageRouter>,
    pub token_validator: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    pub token_user_resolver: TokenUserResolver,
    pub token_extractor: TokenExtractor,
}

/// Axum handler for the realtime endpoint.
///
/// The upgrade is always accepted. Authentication failures are reported inside
/// the socket (an error event, then close code 1008) because clients decide
/// what to do next from those rather than from an HTTP status.
pub async fn ws_upgrade_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    State(state): State<WsHandlerState>,
) -> impl IntoResponse {
    let token = (state.token_extractor)(&headers);
    let ws = match first_subprotocol(&headers) {
        Some(protocol) => ws.protocols([protocol]),
        None => ws,
    };
    ws.on_upgrade(move |socket| serve(socket, state, token))
}

/// The subprotocol to echo back. Clients that carry their token as a
/// subprotocol fail the handshake unless the server selects it.
fn first_subprotocol(headers: &HeaderMap) -> Option<String> {
    headers
        .get(SEC_WEBSOCKET_PROTOCOL)?
        .to_str()
        .ok()?
        .split(',')
        .map(str::trim)
        .find(|protocol| !protocol.is_empty())
        .map(str::to_owned)
}

async fn serve(socket: WebSocket, state: WsHandlerState, token: Option<String>) {
    match authenticate(&state, token).await {
        Ok((user_id, token)) => run_session(socket, &state, user_id, token).await,
        Err(rejection) => reject(socket, rejection).await,
    }
}

struct Rejection {
    error: RealtimeError,
    reason: &'static str,
}

const AUTH_FAILED: Rejection = Rejection {
    error: RealtimeError::AuthExpired,
    reason: "authentication failed",
};

/// Returns the user id and the token it was resolved from.
async fn authenticate(state: &WsHandlerState, token: Option<String>) -> Result<(String, String), Rejection> {
    let token = token.ok_or(Rejection {
        error: RealtimeError::AuthMissing,
        reason: "authentication required",
    })?;
    if !(state.token_validator)(&token) {
        return Err(AUTH_FAILED);
    }
    let user_id = (state.token_user_resolver)(token.clone()).await.ok_or(AUTH_FAILED)?;
    Ok((user_id, token))
}

async fn reject(mut socket: WebSocket, Rejection { error, reason }: Rejection) {
    tracing::debug!(code = error.code(), "realtime connection rejected");
    if let Some(text) = serialize(&error.event())
        && socket.send(Message::Text(text.into())).await.is_err()
    {
        return;
    }
    if socket.send(close_message(CLOSE_POLICY_VIOLATION, reason)).await.is_ok() {
        finish_close_handshake(&mut socket).await;
    }
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderValue;

    use super::*;

    #[test]
    fn echoes_the_first_offered_subprotocol() {
        let select = |value: &'static str| {
            let mut headers = HeaderMap::new();
            headers.insert(SEC_WEBSOCKET_PROTOCOL, HeaderValue::from_static(value));
            first_subprotocol(&headers)
        };
        assert_eq!(first_subprotocol(&HeaderMap::new()), None);
        assert_eq!(select("tok").as_deref(), Some("tok"));
        assert_eq!(select("tok, other").as_deref(), Some("tok"));
        assert_eq!(select(" , other").as_deref(), Some("other"));
        assert_eq!(select(""), None);
    }
}
