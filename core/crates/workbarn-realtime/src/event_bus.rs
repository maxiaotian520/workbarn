use serde_json::Value;
use tokio::sync::broadcast;
use workbarn_api_types::WebSocketMessage;

/// Sink for realtime events. Best effort: never blocks and never fails.
pub trait EventBroadcaster: Send + Sync {
    fn broadcast(&self, event: WebSocketMessage<Value>);
}

/// In-process fan-out event bus backed by a tokio broadcast channel.
pub struct BroadcastEventBus {
    sender: broadcast::Sender<WebSocketMessage<Value>>,
}

impl BroadcastEventBus {
    /// Create a bus whose subscribers may lag behind by at most `capacity` events.
    pub fn new(capacity: usize) -> Self {
        let (sender, _) = broadcast::channel(capacity);
        Self { sender }
    }

    /// Receive every event broadcast from now on.
    pub fn subscribe(&self) -> broadcast::Receiver<WebSocketMessage<Value>> {
        self.sender.subscribe()
    }
}

impl EventBroadcaster for BroadcastEventBus {
    fn broadcast(&self, event: WebSocketMessage<Value>) {
        if let Err(broadcast::error::SendError(event)) = self.sender.send(event) {
            tracing::warn!(event = %event.name, "realtime event dropped: no subscribers");
        }
    }
}
