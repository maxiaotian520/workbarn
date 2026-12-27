use serde_json::{Value, json};
use workbarn_api_types::WebSocketMessage;

/// Event name of every error the realtime layer sends to clients.
const REALTIME_ERROR_EVENT: &str = "realtime.error";

/// Literal shape hint sent with `REALTIME_INVALID_MESSAGE`.
const EXPECTED_ENVELOPE: &str = r#"{ "name": "event-name", "data": {...} }"#;

/// Error conditions reported to clients through `realtime.error`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RealtimeError {
    AuthMissing,
    AuthExpired,
    InvalidMessage,
    UnsupportedMessage,
}

impl RealtimeError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::AuthMissing => "REALTIME_AUTH_MISSING",
            Self::AuthExpired => "REALTIME_AUTH_EXPIRED",
            Self::InvalidMessage => "REALTIME_INVALID_MESSAGE",
            Self::UnsupportedMessage => "REALTIME_UNSUPPORTED_MESSAGE",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::AuthMissing => "Authentication is required.",
            Self::AuthExpired => "Authentication has expired or is invalid.",
            Self::InvalidMessage => "Message must be a JSON object with a string name and a data field.",
            Self::UnsupportedMessage => "This message type is not supported.",
        }
    }

    fn recoverable(self) -> bool {
        matches!(self, Self::InvalidMessage | Self::UnsupportedMessage)
    }

    fn details(self) -> Value {
        match self {
            Self::InvalidMessage => json!({ "expected": EXPECTED_ENVELOPE }),
            _ => json!({}),
        }
    }

    /// Build the `realtime.error` event for this error.
    pub(crate) fn event(self) -> WebSocketMessage<Value> {
        WebSocketMessage::new(
            REALTIME_ERROR_EVENT,
            json!({
                "code": self.code(),
                "message": self.message(),
                "recoverable": self.recoverable(),
                "details": self.details(),
            }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_payload_shape() {
        let event = RealtimeError::InvalidMessage.event();
        assert_eq!(event.name, "realtime.error");
        assert_eq!(event.data["code"], "REALTIME_INVALID_MESSAGE");
        assert_eq!(event.data["recoverable"], true);
        assert_eq!(
            event.data["details"]["expected"],
            r#"{ "name": "event-name", "data": {...} }"#
        );
        assert_eq!(event.data.as_object().map(|o| o.len()), Some(4));

        for (error, recoverable) in [
            (RealtimeError::AuthMissing, false),
            (RealtimeError::AuthExpired, false),
            (RealtimeError::UnsupportedMessage, true),
        ] {
            let event = error.event();
            assert_eq!(event.data["code"], error.code());
            assert_eq!(event.data["recoverable"], recoverable);
            assert_eq!(event.data["details"], json!({}));
            assert!(event.data["message"].is_string());
        }
    }
}
