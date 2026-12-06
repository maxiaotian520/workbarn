use serde_json::{Value, json};
use workbarn_common::normalize_keys_to_snake_case;

fn normalized(mut value: Value) -> Value {
    normalize_keys_to_snake_case(&mut value);
    value
}

/// Runs one key through the conversion by wrapping it in an object.
fn key(input: &str) -> String {
    let mut object = serde_json::Map::new();
    object.insert(input.to_owned(), Value::Null);
    match normalized(Value::Object(object)) {
        Value::Object(map) => {
            assert_eq!(map.len(), 1);
            map.keys().next().unwrap().clone()
        }
        other => panic!("expected an object, got {other}"),
    }
}

#[test]
fn nested_objects_and_arrays_are_converted() {
    let input = json!({"currentModeId": "yolo", "availableModes": [{"id": "a", "nameLabel": "A"}]});
    let expected = json!({"current_mode_id": "yolo", "available_modes": [{"id": "a", "name_label": "A"}]});
    assert_eq!(normalized(input), expected);
}

#[test]
fn meta_is_passed_through_untouched() {
    let input = json!({
        "availableModes": [],
        "_meta": {"keepThisAsIs": true, "deeperLevel": {"stillCamelCase": [{"innerKey": 1}]}}
    });
    let expected = json!({
        "available_modes": [],
        "_meta": {"keepThisAsIs": true, "deeperLevel": {"stillCamelCase": [{"innerKey": 1}]}}
    });
    assert_eq!(normalized(input), expected);
}

#[test]
fn meta_is_protected_at_any_depth() {
    let input = json!({"outerKey": [{"_meta": {"innerKey": 1}, "someKey": 2}]});
    let expected = json!({"outer_key": [{"_meta": {"innerKey": 1}, "some_key": 2}]});
    assert_eq!(normalized(input), expected);
}

#[test]
fn values_that_are_not_keys_stay_as_they_are() {
    let array = json!([1, "twoWords", true, null]);
    assert_eq!(normalized(array.clone()), array);

    for scalar in [json!("camelCaseText"), json!(42), json!(1.5), json!(false), json!(null)] {
        assert_eq!(normalized(scalar.clone()), scalar);
    }

    assert_eq!(
        normalized(json!({"someKey": "valueStaysCamel"})),
        json!({"some_key": "valueStaysCamel"})
    );
}

#[test]
fn arrays_of_objects_of_arrays_are_walked() {
    let input = json!([{"outerList": [[{"deepKey": {"deeperKey": 1}}], 3]}]);
    let expected = json!([{"outer_list": [[{"deep_key": {"deeper_key": 1}}], 3]}]);
    assert_eq!(normalized(input), expected);
}

#[test]
fn single_key_conversion_rules() {
    let cases = [
        ("currentModelId", "current_model_id"),
        ("MCPServer", "mcp_server"),
        ("URLPath", "url_path"),
        ("sessionV2", "session_v2"),
        ("already_snake", "already_snake"),
        ("id", "id"),
        ("", ""),
        ("a_B", "a_b"),
        ("ABC", "abc"),
        ("Leading", "leading"),
        ("v2Api", "v2_api"),
        ("getHTTPResponse", "get_http_response"),
        ("with-dash", "with-dash"),
    ];
    for (input, expected) in cases {
        assert_eq!(key(input), expected, "{input:?}");
    }
}

#[test]
fn only_ascii_capitals_count_as_uppercase() {
    assert_eq!(key("nameÉcole"), "nameÉcole");
    assert_eq!(key("名前Key"), "名前key");
}

#[test]
fn empty_containers_are_left_empty() {
    assert_eq!(normalized(json!({})), json!({}));
    assert_eq!(normalized(json!([])), json!([]));
}
