use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use uuid::Uuid;
use workbarn_common::{TimestampMs, generate_id, generate_prefixed_id, generate_short_id, now_ms};

fn assert_canonical_v7(text: &str) {
    assert_eq!(text.len(), 36, "{text}");
    let parsed = Uuid::parse_str(text).unwrap();
    assert_eq!(parsed.get_version_num(), 7, "{text}");
    assert_eq!(text, parsed.hyphenated().to_string(), "not canonical lowercase: {text}");
}

#[test]
fn generated_id_is_a_lowercase_uuid_v7() {
    let id = generate_id();
    assert_canonical_v7(&id);
    assert_eq!(id, id.to_lowercase());
    let dash_positions: Vec<usize> = id.match_indices('-').map(|(at, _)| at).collect();
    assert_eq!(dash_positions, [8, 13, 18, 23]);
}

#[test]
fn generated_ids_strictly_increase() {
    let ids: Vec<String> = (0..1000).map(|_| generate_id()).collect();
    for pair in ids.windows(2) {
        assert!(pair[1] > pair[0], "{} must sort after {}", pair[1], pair[0]);
    }
    assert_eq!(ids.iter().collect::<HashSet<_>>().len(), ids.len());
}

#[test]
fn prefixed_id_keeps_the_prefix_as_given() {
    let id = generate_prefixed_id("msg");
    assert!(id.starts_with("msg_"));
    assert_canonical_v7(&id[4..]);

    let long = "p".repeat(1000);
    for prefix in ["cron-owner", "skill_import_op", "", long.as_str()] {
        let id = generate_prefixed_id(prefix);
        let rest = id.strip_prefix(prefix).unwrap();
        let uuid = rest.strip_prefix('_').unwrap();
        assert_canonical_v7(uuid);
        assert_eq!(id.len(), prefix.len() + 1 + 36);
    }
}

#[test]
fn prefixed_ids_with_one_prefix_strictly_increase() {
    let ids: Vec<String> = (0..1000).map(|_| generate_prefixed_id("conv")).collect();
    for pair in ids.windows(2) {
        assert!(pair[1] > pair[0], "{} must sort after {}", pair[1], pair[0]);
    }
}

#[test]
fn ids_from_both_generators_share_one_ordering() {
    let first = generate_id();
    let second = generate_prefixed_id("x");
    let third = generate_id();
    assert!(second["x_".len()..] > *first);
    assert!(*third > second["x_".len()..]);
}

#[test]
fn short_id_is_eight_lowercase_hex_characters() {
    let ids: HashSet<String> = (0..1000).map(|_| generate_short_id()).collect();
    assert_eq!(ids.len(), 1000);
    for id in &ids {
        assert_eq!(id.len(), 8, "{id}");
        assert!(id.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')), "{id}");
    }
}

#[test]
fn now_ms_follows_the_system_clock() {
    let now: TimestampMs = now_ms();
    let reference = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();

    assert!(now > 1_577_836_800_000);
    assert!(now < 4_102_444_800_000);
    let drift = u128::try_from(now).unwrap().abs_diff(reference);
    assert!(drift < 1_000, "now_ms() is {drift} ms away from the system clock");
}
