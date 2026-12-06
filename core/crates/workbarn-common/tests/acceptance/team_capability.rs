use serde_json::{Value, json};
use workbarn_common::constants::{is_team_capable, supports_team_cli_fallback, supports_team_mcp};

const BACKENDS: [&str; 5] = ["claude", "custom", "", "   ", "Anything Else"];

fn mcp_for_every_backend(caps: Option<&Value>, expected: bool) {
    for backend in BACKENDS {
        assert_eq!(supports_team_mcp(backend, caps), expected, "{backend:?} with {caps:?}");
    }
}

#[test]
fn team_mcp_needs_an_optional_transport() {
    for caps in [
        json!({"mcp_capabilities": {"http": true, "sse": false}}),
        json!({"mcp_capabilities": {"http": false, "sse": true}}),
        json!({"mcpCapabilities": {"http": true, "sse": true}}),
        json!({"mcp": {"http": true}}),
        json!({"mcp": {"sse": true}}),
    ] {
        mcp_for_every_backend(Some(&caps), true);
    }

    for caps in [
        json!({"mcp_capabilities": {"http": false, "sse": false}}),
        json!({"mcp_capabilities": {"stdio": true}}),
        json!({"mcp_capabilities": {}}),
        json!({}),
        json!(null),
        json!("mcp"),
        json!([{"mcp": {"http": true}}]),
    ] {
        mcp_for_every_backend(Some(&caps), false);
    }
    mcp_for_every_backend(None, false);
}

#[test]
fn the_first_present_capability_key_decides() {
    mcp_for_every_backend(Some(&json!({"mcp_capabilities": null, "mcp": {"http": true}})), false);
    mcp_for_every_backend(
        Some(&json!({"mcp_capabilities": {"http": false}, "mcpCapabilities": {"http": true}})),
        false,
    );
    mcp_for_every_backend(
        Some(&json!({"mcpCapabilities": {"sse": true}, "mcp": {"sse": false}})),
        true,
    );
}

#[test]
fn transport_flags_must_be_real_booleans() {
    mcp_for_every_backend(Some(&json!({"mcp": {"http": "true"}})), false);
    mcp_for_every_backend(Some(&json!({"mcp": {"sse": 1}})), false);
    mcp_for_every_backend(Some(&json!({"mcp": true})), false);
}

#[test]
fn cli_fallback_is_assumed_unless_switched_off() {
    assert!(supports_team_cli_fallback(None));
    for caps in [
        json!({}),
        json!({"shell": true}),
        json!({"shell": "no"}),
        json!({"shell": null, "cli": 0}),
        json!({"execution": {"shell": true, "cli": "false"}}),
        json!({"execution": false}),
        json!({"other": {"shell": false}}),
        json!(null),
    ] {
        assert!(supports_team_cli_fallback(Some(&caps)), "{caps}");
    }

    for caps in [
        json!({"shell": false}),
        json!({"cli": false}),
        json!({"supports_shell": false}),
        json!({"supportsShell": false}),
        json!({"supports_cli": false}),
        json!({"supportsCli": false}),
        json!({"execution": {"shell": false}}),
        json!({"execution": {"cli": false}}),
        json!({"shell": true, "supportsCli": false}),
    ] {
        assert!(!supports_team_cli_fallback(Some(&caps)), "{caps}");
    }
}

#[test]
fn team_capable_when_either_route_works_and_backend_is_named() {
    assert!(is_team_capable("custom", None));
    assert!(is_team_capable("custom", Some(&json!({}))));
    assert!(is_team_capable("Claude", None));
    assert!(is_team_capable(
        "zed",
        Some(&json!({"mcp_capabilities": {"stdio": true}}))
    ));
    assert!(is_team_capable("cursor", Some(&json!({"mcp_capabilities": {}}))));

    assert!(!is_team_capable("custom", Some(&json!({"shell": false}))));
    assert!(is_team_capable(
        "custom",
        Some(&json!({"shell": false, "mcp": {"sse": true}}))
    ));

    assert!(!is_team_capable("", None));
    assert!(!is_team_capable("   ", None));
    assert!(!is_team_capable("", Some(&json!({"mcp": {"http": true}}))));
}
