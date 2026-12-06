//! Identifier generation and wall-clock timestamps.

use std::fmt::Write as _;
use std::time::{SystemTime, UNIX_EPOCH};

use uuid::Uuid;

/// Milliseconds since the Unix epoch.
pub type TimestampMs = i64;

/// The current system time. Follows the system clock, so it is not monotonic.
///
/// # Panics
/// If the system clock is set before the Unix epoch.
pub fn now_ms() -> TimestampMs {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock is set before the Unix epoch");
    TimestampMs::try_from(elapsed.as_millis()).expect("timestamp does not fit in i64 milliseconds")
}

/// A UUID v7 in its canonical lowercase hyphenated form.
///
/// Ids created later in the same process compare strictly greater as strings,
/// even within one millisecond; callers sort and copy rows relying on that.
pub fn generate_id() -> String {
    Uuid::now_v7().to_string()
}

/// `"{prefix}_{uuid v7}"`. The prefix is used as given.
pub fn generate_prefixed_id(prefix: &str) -> String {
    format!("{prefix}_{}", Uuid::now_v7())
}

/// Eight lowercase hex characters from the OS random source. Unordered; meant
/// for request ids and throwaway names.
///
/// # Panics
/// If the OS random source fails.
pub fn generate_short_id() -> String {
    let mut bytes = [0u8; 4];
    getrandom::getrandom(&mut bytes).expect("OS random source failed");
    let mut id = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(id, "{byte:02x}").expect("writing to a String cannot fail");
    }
    id
}
