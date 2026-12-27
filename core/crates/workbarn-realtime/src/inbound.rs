use serde_json::{Value, json};
use workbarn_api_types::WebSocketMessage;

use crate::errors::RealtimeError;
use crate::manager::WebSocketManager;
use crate::router::MessageRouter;
use crate::types::ConnectionId;

const PONG: &str = "pong";
const SUBSCRIBE_SHOW_OPEN: &str = "subscribe-show-open";
const SHOW_OPEN_REQUEST: &str = "show-open-request";

/// Inbound message handling for one registered connection.
pub(crate) struct InboundContext<'a> {
    pub(crate) conn_id: ConnectionId,
    pub(crate) user_id: &'a str,
    pub(crate) manager: &'a WebSocketManager,
    pub(crate) router: &'a dyn MessageRouter,
}

impl InboundContext<'_> {
    /// Handle one text frame from the client.
    pub(crate) fn handle_text(&self, text: &str) {
        let Ok(WebSocketMessage { name, data }) = serde_json::from_str::<WebSocketMessage<Value>>(text) else {
            self.reply_error(RealtimeError::InvalidMessage);
            return;
        };
        if name.trim().is_empty() {
            self.reply_error(RealtimeError::InvalidMessage);
            return;
        }
        match name.as_str() {
            // Heartbeat reply; there is no server heartbeat, so nothing to update.
            PONG => {}
            SUBSCRIBE_SHOW_OPEN => {
                self.manager.send_to(
                    self.conn_id,
                    WebSocketMessage::new(SHOW_OPEN_REQUEST, show_open_reply(&data)),
                );
            }
            _ => {
                if !self.router.route(self.conn_id, self.user_id, &name, data) {
                    tracing::debug!(conn = %self.conn_id, event = %name, "realtime message not claimed by any router");
                    self.reply_error(RealtimeError::UnsupportedMessage);
                }
            }
        }
    }

    fn reply_error(&self, error: RealtimeError) {
        self.manager.send_to(self.conn_id, error.event());
    }
}

/// Build the `show-open-request` payload for a `subscribe-show-open` request.
fn show_open_reply(data: &Value) -> Value {
    let id = data.get("id").and_then(Value::as_str).unwrap_or_default();
    let properties = data
        .get("data")
        .and_then(|inner| inner.get("properties"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let has = |wanted: &str| properties.iter().any(|item| item.as_str() == Some(wanted));
    let is_file_mode = has("openFile") && !has("openDirectory");
    json!({
        "id": id,
        "properties": properties,
        "isFileMode": is_file_mode,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_mode_requires_open_file_without_open_directory() {
        let cases = [
            (json!(["openFile"]), true),
            (json!(["openFile", "multiSelections"]), true),
            (json!(["openDirectory"]), false),
            (json!(["openFile", "openDirectory"]), false),
            (json!([]), false),
        ];
        for (properties, expected) in cases {
            let reply = show_open_reply(&json!({ "id": "r1", "data": { "properties": properties.clone() } }));
            assert_eq!(reply["isFileMode"], expected, "properties {properties}");
            assert_eq!(reply["properties"], properties);
            assert_eq!(reply["id"], "r1");
        }
    }

    #[test]
    fn missing_fields_fall_back_to_empty_values() {
        let reply = show_open_reply(&json!({}));
        assert_eq!(reply, json!({ "id": "", "properties": [], "isFileMode": false }));

        let reply = show_open_reply(&json!({ "id": 7, "data": { "properties": "openFile" } }));
        assert_eq!(reply, json!({ "id": "", "properties": [], "isFileMode": false }));

        let reply = show_open_reply(&Value::Null);
        assert_eq!(reply, json!({ "id": "", "properties": [], "isFileMode": false }));
    }
}
