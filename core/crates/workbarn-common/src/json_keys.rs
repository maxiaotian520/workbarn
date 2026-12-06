//! Converts JSON object keys from camelCase to snake_case.

use serde_json::Value;

/// Protocol-reserved passthrough metadata: neither the key nor anything
/// beneath it is touched.
const PASSTHROUGH_KEY: &str = "_meta";

/// Rewrites every object key in `value` to snake_case, in place and at any
/// depth. String values are left alone.
pub fn normalize_keys_to_snake_case(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, mut child) in std::mem::take(map) {
                if key == PASSTHROUGH_KEY {
                    map.insert(key, child);
                    continue;
                }
                normalize_keys_to_snake_case(&mut child);
                map.insert(snake_case(&key), child);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(normalize_keys_to_snake_case),
        _ => {}
    }
}

/// Lowercases ASCII capitals, inserting `_` at word starts: after a lowercase
/// letter or digit, and before the last capital of an acronym that is followed
/// by a lowercase letter (`URLPath` -> `url_path`).
fn snake_case(key: &str) -> String {
    let mut out = String::with_capacity(key.len() + 4);
    let mut previous: Option<char> = None;
    let mut rest = key.chars().peekable();
    while let Some(current) = rest.next() {
        if current.is_ascii_uppercase() {
            let after_word = previous.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit());
            let closes_acronym = previous.is_some_and(|p| p.is_ascii_uppercase())
                && rest.peek().is_some_and(|next| next.is_ascii_lowercase());
            if after_word || closes_acronym {
                out.push('_');
            }
            out.push(current.to_ascii_lowercase());
        } else {
            out.push(current);
        }
        previous = Some(current);
    }
    out
}
