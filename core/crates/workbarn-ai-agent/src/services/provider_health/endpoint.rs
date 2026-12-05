//! Resolve a stored provider row into the wire protocol and endpoint a model
//! request must use.
//!
//! The stored `base_url` is the user-controlled endpoint prefix; this module
//! decides which wire protocol a model speaks and which path is appended.

use std::collections::HashMap;

use workbarn_api_types::{BedrockConfig, ModelOpenAiApiMode, ModelSettings};
use serde_json::{Map, Value};

use crate::error::AgentError;

/// Wire protocol family a provider model is reached through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProviderProtocol {
    /// Anthropic Messages API.
    Anthropic,
    /// OpenAI-compatible API (Chat Completions or Responses).
    OpenAi,
    /// Anthropic models on AWS Bedrock (SigV4-signed).
    Bedrock,
    /// Anthropic models on Google Vertex AI.
    Vertex,
}

/// Which OpenAI wire API a request uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OpenAiApiMode {
    ChatCompletions,
    Responses,
}

/// Endpoint details resolved for one provider model.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ResolvedEndpoint {
    /// Endpoint prefix, or the complete URL when `api_path` is `Some("")`.
    pub(crate) base_url: Option<String>,
    /// Explicit OpenAI wire API; `None` means Chat Completions.
    pub(crate) openai_api_mode: Option<OpenAiApiMode>,
    /// Name of the output-token cap field for OpenAI Chat Completions.
    pub(crate) max_tokens_field: Option<String>,
    /// Path appended to `base_url`. `Some("")` means "use `base_url` as-is".
    pub(crate) api_path: Option<String>,
}

/// Map the stored platform/protocol settings to a wire protocol.
pub(crate) fn map_provider_protocol(
    platform: &str,
    model_id: &str,
    model_protocols: Option<&str>,
) -> Result<ProviderProtocol, AgentError> {
    match platform {
        "anthropic" => return Ok(ProviderProtocol::Anthropic),
        "bedrock" => return Ok(ProviderProtocol::Bedrock),
        "gemini" | "openai" => return Ok(ProviderProtocol::OpenAi),
        "gemini-vertex-ai" => return Ok(ProviderProtocol::Vertex),
        _ => {}
    }

    let protocol = resolve_model_protocol(model_id, model_protocols)?;
    match protocol.as_str() {
        "anthropic" => Ok(ProviderProtocol::Anthropic),
        "openai" | "gemini" => Ok(ProviderProtocol::OpenAi),
        other => Err(AgentError::bad_request(format!(
            "Unsupported model protocol '{other}' for model '{model_id}'"
        ))),
    }
}

/// Resolve the endpoint prefix and path for a provider model.
///
/// OpenAI-compatible providers use Chat Completions by default; official
/// OpenAI GPT-5.6 models use Responses. Anthropic-compatible providers append
/// `/v1/messages`.
pub(crate) fn resolve_endpoint(
    platform: &str,
    raw_base_url: &str,
    protocol: ProviderProtocol,
    model_id: &str,
    is_full_url: bool,
    openai_api_mode_override: Option<OpenAiApiMode>,
) -> ResolvedEndpoint {
    let mut endpoint = ResolvedEndpoint::default();
    let openai_api_mode = resolve_openai_api_mode(platform, protocol, model_id, openai_api_mode_override);
    let use_responses = openai_api_mode == Some(OpenAiApiMode::Responses);

    if is_full_url {
        let trimmed = raw_base_url.trim_end_matches('/');
        if let Some(mode) = openai_api_mode
            && let Some(resolved_url) = rewrite_openai_api_url(trimmed, mode)
        {
            endpoint.openai_api_mode = Some(mode);
            endpoint.api_path = Some(String::new());
            endpoint.base_url = Some(resolved_url);
            return endpoint;
        }
        // Automatic detection must not change the request body for an
        // unrecognized complete endpoint. An explicit user selection still
        // controls the wire format while preserving the user-owned URL.
        if openai_api_mode_override.is_some() {
            endpoint.openai_api_mode = openai_api_mode;
        }
        endpoint.api_path = Some(String::new());
        endpoint.base_url = Some(trimmed.to_owned());
        return endpoint;
    }

    endpoint.openai_api_mode = openai_api_mode;

    if platform == "gemini" {
        let trimmed = raw_base_url.trim_end_matches('/');
        endpoint.base_url = Some(format!("{trimmed}/v1beta/openai"));
        endpoint.api_path = Some("/chat/completions".to_owned());
        return endpoint;
    }

    let trimmed = raw_base_url.trim_end_matches('/');
    endpoint.base_url = Some(trimmed.to_owned()).filter(|u| !u.is_empty());

    match protocol {
        ProviderProtocol::OpenAi if endpoint.base_url.is_some() => {
            endpoint.api_path = Some(if use_responses {
                "/responses".to_owned()
            } else {
                "/chat/completions".to_owned()
            });
        }
        ProviderProtocol::Anthropic if endpoint.base_url.is_some() && platform != "anthropic" => {
            endpoint.api_path = Some("/v1/messages".to_owned());
        }
        _ => {}
    }

    if protocol == ProviderProtocol::OpenAi && is_openai_host(raw_base_url) {
        endpoint.max_tokens_field = Some("max_completion_tokens".to_owned());
    }

    endpoint
}

fn resolve_openai_api_mode(
    platform: &str,
    protocol: ProviderProtocol,
    model_id: &str,
    openai_api_mode_override: Option<OpenAiApiMode>,
) -> Option<OpenAiApiMode> {
    if protocol != ProviderProtocol::OpenAi || platform == "gemini" {
        return None;
    }

    openai_api_mode_override.or_else(|| uses_openai_responses_api(model_id).then_some(OpenAiApiMode::Responses))
}

fn uses_openai_responses_api(model_id: &str) -> bool {
    let model = model_id.to_ascii_lowercase();
    model == "gpt-5.6" || model.starts_with("gpt-5.6-")
}

fn rewrite_openai_api_url(url: &str, mode: OpenAiApiMode) -> Option<String> {
    match mode {
        OpenAiApiMode::ChatCompletions => url
            .strip_suffix("/responses")
            .map(|prefix| format!("{prefix}/chat/completions"))
            .or_else(|| url.ends_with("/chat/completions").then(|| url.to_owned())),
        OpenAiApiMode::Responses => url
            .strip_suffix("/chat/completions")
            .map(|prefix| format!("{prefix}/responses"))
            .or_else(|| url.ends_with("/responses").then(|| url.to_owned())),
    }
}

/// Read the user's explicit OpenAI wire-API choice for one model, if any.
pub(crate) fn resolve_openai_api_mode_override(
    model_id: &str,
    model_settings_json: &str,
) -> Result<Option<OpenAiApiMode>, AgentError> {
    let settings = serde_json::from_str::<HashMap<String, ModelSettings>>(model_settings_json).map_err(|error| {
        AgentError::bad_request(format!("Invalid model settings config for model '{model_id}': {error}"))
    })?;
    Ok(settings
        .get(model_id)
        .and_then(|settings| settings.openai_api_mode)
        .map(|value| match value {
            ModelOpenAiApiMode::ChatCompletions => OpenAiApiMode::ChatCompletions,
            ModelOpenAiApiMode::Responses => OpenAiApiMode::Responses,
        }))
}

fn resolve_model_protocol(model_id: &str, model_protocols: Option<&str>) -> Result<String, AgentError> {
    let Some(protocols_json) = model_protocols.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok("openai".to_owned());
    };
    let map = serde_json::from_str::<Map<String, Value>>(protocols_json).map_err(|error| {
        AgentError::bad_request(format!(
            "Invalid model protocols config for model '{model_id}': {error}"
        ))
    })?;
    match map.get(model_id) {
        Some(Value::String(protocol)) if !protocol.is_empty() => Ok(protocol.clone()),
        _ => Ok("openai".to_owned()),
    }
}

fn is_openai_host(url: &str) -> bool {
    let lower = url.to_lowercase();
    lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .map(|rest| rest == "api.openai.com" || rest.starts_with("api.openai.com/"))
        .unwrap_or(false)
}

/// Decode the stored Bedrock credential settings. Invalid JSON reads as absent.
pub(crate) fn resolve_bedrock_config(json: Option<&str>) -> Option<BedrockConfig> {
    serde_json::from_str(json?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ProtocolMappingCase<'a> {
        name: &'a str,
        platform: &'a str,
        model_id: &'a str,
        model_protocols: Option<&'a str>,
        expected: Option<ProviderProtocol>,
    }

    #[test]
    fn map_provider_protocol_table_driven_cases() {
        use ProviderProtocol::{Anthropic, Bedrock, OpenAi, Vertex};
        let case = |name, platform, model_id, model_protocols, expected| ProtocolMappingCase {
            name,
            platform,
            model_id,
            model_protocols,
            expected,
        };
        let cases = [
            case("anthropic platform", "anthropic", "m", None, Some(Anthropic)),
            case("bedrock platform", "bedrock", "m", None, Some(Bedrock)),
            case(
                "gemini platform is openai-compatible",
                "gemini",
                "m",
                None,
                Some(OpenAi),
            ),
            case("openai platform", "openai", "m", None, Some(OpenAi)),
            case("gemini vertex platform", "gemini-vertex-ai", "m", None, Some(Vertex)),
            case("custom without protocols", "custom", "gpt-4o", None, Some(OpenAi)),
            case("new-api without protocols", "new-api", "m", None, Some(OpenAi)),
            case("unknown without protocols", "unknown", "m", None, Some(OpenAi)),
            case(
                "new-api selects anthropic by model protocol",
                "new-api",
                "claude",
                Some(r#"{"claude":"anthropic"}"#),
                Some(Anthropic),
            ),
            case(
                "new-api selects openai by model protocol",
                "new-api",
                "gpt",
                Some(r#"{"gpt":"openai"}"#),
                Some(OpenAi),
            ),
            case(
                "gemini protocol is openai-compatible",
                "new-api",
                "gemini",
                Some(r#"{"gemini":"gemini"}"#),
                Some(OpenAi),
            ),
            case(
                "custom selects anthropic by model protocol",
                "custom",
                "claude",
                Some(r#"{"claude":"anthropic"}"#),
                Some(Anthropic),
            ),
            case(
                "missing model protocol defaults openai",
                "custom",
                "unknown-model",
                Some(r#"{"claude":"anthropic"}"#),
                Some(OpenAi),
            ),
            case(
                "empty protocol map defaults openai",
                "custom",
                "m",
                Some("{}"),
                Some(OpenAi),
            ),
            case(
                "empty protocol value defaults openai",
                "custom",
                "m",
                Some(r#"{"m":""}"#),
                Some(OpenAi),
            ),
            case(
                "non-string protocol value defaults openai",
                "custom",
                "m",
                Some(r#"{"m":123}"#),
                Some(OpenAi),
            ),
            case(
                "invalid protocol json is an error",
                "custom",
                "m",
                Some("not json"),
                None,
            ),
            case(
                "unsupported protocol is an error",
                "custom",
                "m",
                Some(r#"{"m":"unsupported"}"#),
                None,
            ),
            case(
                "known openai platform ignores anthropic protocol",
                "openai",
                "claude",
                Some(r#"{"claude":"anthropic"}"#),
                Some(OpenAi),
            ),
            case(
                "known anthropic platform ignores openai protocol",
                "anthropic",
                "gpt",
                Some(r#"{"gpt":"openai"}"#),
                Some(Anthropic),
            ),
        ];

        for case in cases {
            let result = map_provider_protocol(case.platform, case.model_id, case.model_protocols);
            match case.expected {
                Some(expected) => assert_eq!(result.unwrap(), expected, "{}", case.name),
                None => assert!(result.is_err(), "{}", case.name),
            }
        }
    }

    #[test]
    fn is_openai_host_detects_official_api() {
        assert!(is_openai_host("https://api.openai.com/v1"));
        assert!(is_openai_host("https://api.openai.com"));
        assert!(is_openai_host("https://API.OPENAI.COM/v1"));
        assert!(!is_openai_host("https://api.deepseek.com/v1"));
        assert!(!is_openai_host("https://openai.example.com/v1"));
        assert!(!is_openai_host(""));
        assert!(!is_openai_host("not-a-url"));
    }

    #[test]
    fn openai_protocol_gpt_5_6_family_uses_responses() {
        let cases = [
            ("openai", "https://api.openai.com/v1", "gpt-5.6"),
            ("custom", "https://api.openai.com/v1", "gpt-5.6-sol"),
            ("new-api", "https://proxy.example.com/v1", "GPT-5.6-SOL-2026-07-01"),
        ];

        for (platform, raw_base_url, model_id) in cases {
            let endpoint = resolve_endpoint(platform, raw_base_url, ProviderProtocol::OpenAi, model_id, false, None);

            assert_eq!(endpoint.base_url.as_deref(), Some(raw_base_url), "{model_id}");
            assert_eq!(endpoint.openai_api_mode, Some(OpenAiApiMode::Responses), "{model_id}");
            assert_eq!(endpoint.api_path.as_deref(), Some("/responses"), "{model_id}");
        }
    }

    #[test]
    fn responses_selection_does_not_leak_to_other_providers() {
        let cases = [
            ("gemini", ProviderProtocol::OpenAi, "gpt-5.6-sol"),
            ("bedrock", ProviderProtocol::Bedrock, "openai.gpt-5.6-sol"),
            ("openai", ProviderProtocol::OpenAi, "gpt-5.60-sol"),
        ];

        for (platform, protocol, model_id) in cases {
            let endpoint = resolve_endpoint(
                platform,
                "https://example.test/v1/chat/completions",
                protocol,
                model_id,
                false,
                None,
            );

            assert_eq!(endpoint.openai_api_mode, None, "{platform}/{model_id}");
        }
    }

    #[test]
    fn openai_protocol_gpt_5_6_full_url_is_rewritten_to_responses() {
        for raw_base_url in [
            "https://api.openai.com/v1/chat/completions",
            "https://proxy.example.com/v1/chat/completions/",
            "https://api.openai.com/v1/responses",
        ] {
            let endpoint = resolve_endpoint(
                "custom",
                raw_base_url,
                ProviderProtocol::OpenAi,
                "gpt-5.6-sol",
                true,
                None,
            );

            assert!(
                endpoint.base_url.as_deref().unwrap().ends_with("/responses"),
                "{raw_base_url}"
            );
            assert_eq!(
                endpoint.openai_api_mode,
                Some(OpenAiApiMode::Responses),
                "{raw_base_url}"
            );
            assert_eq!(endpoint.api_path.as_deref(), Some(""), "{raw_base_url}");
        }
    }

    #[test]
    fn unrelated_full_url_is_not_rewritten_for_gpt_5_6() {
        let endpoint = resolve_endpoint(
            "custom",
            "https://proxy.example.com/generate",
            ProviderProtocol::OpenAi,
            "gpt-5.6-sol",
            true,
            None,
        );

        assert_eq!(endpoint.base_url.as_deref(), Some("https://proxy.example.com/generate"));
        assert_eq!(endpoint.openai_api_mode, None);
        assert_eq!(endpoint.api_path.as_deref(), Some(""));
    }

    struct EndpointCase<'a> {
        name: &'a str,
        platform: &'a str,
        raw_base_url: &'a str,
        protocol: ProviderProtocol,
        is_full_url: bool,
        expected_base_url: Option<&'a str>,
        expected_api_path: Option<&'a str>,
        expected_max_tokens_field: Option<&'a str>,
    }

    #[test]
    fn resolve_endpoint_table_driven_cases() {
        use ProviderProtocol::{Anthropic, OpenAi};
        let cases = [
            EndpointCase {
                name: "official openai root appends chat completions",
                platform: "custom",
                raw_base_url: "https://api.openai.com",
                protocol: OpenAi,
                is_full_url: false,
                expected_base_url: Some("https://api.openai.com"),
                expected_api_path: Some("/chat/completions"),
                expected_max_tokens_field: Some("max_completion_tokens"),
            },
            EndpointCase {
                name: "official openai v1 trailing slash is trimmed",
                platform: "custom",
                raw_base_url: "https://api.openai.com/v1/",
                protocol: OpenAi,
                is_full_url: false,
                expected_base_url: Some("https://api.openai.com/v1"),
                expected_api_path: Some("/chat/completions"),
                expected_max_tokens_field: Some("max_completion_tokens"),
            },
            EndpointCase {
                name: "third-party openai-compatible prefix is preserved",
                platform: "custom",
                raw_base_url: "https://api.deepseek.com/v1",
                protocol: OpenAi,
                is_full_url: false,
                expected_base_url: Some("https://api.deepseek.com/v1"),
                expected_api_path: Some("/chat/completions"),
                expected_max_tokens_field: None,
            },
            EndpointCase {
                name: "local openai-compatible prefix is preserved",
                platform: "custom",
                raw_base_url: "http://localhost:11434/v1",
                protocol: OpenAi,
                is_full_url: false,
                expected_base_url: Some("http://localhost:11434/v1"),
                expected_api_path: Some("/chat/completions"),
                expected_max_tokens_field: None,
            },
            EndpointCase {
                name: "gemini uses openai-compatible endpoint prefix",
                platform: "gemini",
                raw_base_url: "https://generativelanguage.googleapis.com",
                protocol: OpenAi,
                is_full_url: false,
                expected_base_url: Some("https://generativelanguage.googleapis.com/v1beta/openai"),
                expected_api_path: Some("/chat/completions"),
                expected_max_tokens_field: None,
            },
            EndpointCase {
                name: "official anthropic keeps the default path",
                platform: "anthropic",
                raw_base_url: "https://api.anthropic.com/",
                protocol: Anthropic,
                is_full_url: false,
                expected_base_url: Some("https://api.anthropic.com"),
                expected_api_path: None,
                expected_max_tokens_field: None,
            },
            EndpointCase {
                name: "custom anthropic-compatible prefix appends versioned messages path",
                platform: "custom",
                raw_base_url: "https://proxy.example.com/anthropic",
                protocol: Anthropic,
                is_full_url: false,
                expected_base_url: Some("https://proxy.example.com/anthropic"),
                expected_api_path: Some("/v1/messages"),
                expected_max_tokens_field: None,
            },
            EndpointCase {
                name: "openai full url mode uses url as-is",
                platform: "custom",
                raw_base_url: "https://proxy.example.com/v1/chat/completions/",
                protocol: OpenAi,
                is_full_url: true,
                expected_base_url: Some("https://proxy.example.com/v1/chat/completions"),
                expected_api_path: Some(""),
                expected_max_tokens_field: None,
            },
            EndpointCase {
                name: "anthropic full url mode uses url as-is",
                platform: "custom",
                raw_base_url: "https://proxy.example.com/v1/messages",
                protocol: Anthropic,
                is_full_url: true,
                expected_base_url: Some("https://proxy.example.com/v1/messages"),
                expected_api_path: Some(""),
                expected_max_tokens_field: None,
            },
            EndpointCase {
                name: "empty base url leaves the endpoint unset",
                platform: "custom",
                raw_base_url: "",
                protocol: OpenAi,
                is_full_url: false,
                expected_base_url: None,
                expected_api_path: None,
                expected_max_tokens_field: None,
            },
        ];

        for case in cases {
            let endpoint = resolve_endpoint(
                case.platform,
                case.raw_base_url,
                case.protocol,
                "gpt-4o",
                case.is_full_url,
                None,
            );
            assert_eq!(endpoint.base_url.as_deref(), case.expected_base_url, "{}", case.name);
            assert_eq!(endpoint.api_path.as_deref(), case.expected_api_path, "{}", case.name);
            assert_eq!(
                endpoint.max_tokens_field.as_deref(),
                case.expected_max_tokens_field,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn model_settings_resolve_explicit_api_mode() {
        let mode = resolve_openai_api_mode_override(
            "gpt-5.6-sol",
            r#"{"gpt-5.6-sol":{"image_input":"supported","openai_api_mode":"chat_completions"}}"#,
        )
        .unwrap();
        assert_eq!(mode, Some(OpenAiApiMode::ChatCompletions));

        let mode = resolve_openai_api_mode_override("gpt-4o", r#"{"gpt-4o":{"openai_api_mode":"responses"}}"#).unwrap();
        assert_eq!(mode, Some(OpenAiApiMode::Responses));
    }

    #[test]
    fn missing_model_settings_keep_api_mode_automatic() {
        let mode =
            resolve_openai_api_mode_override("gpt-5.6-sol", r#"{"gpt-4o":{"image_input":"supported"}}"#).unwrap();
        assert_eq!(mode, None);
        assert_eq!(resolve_openai_api_mode_override("gpt-4o", "{}").unwrap(), None);
    }

    #[test]
    fn invalid_model_settings_are_rejected() {
        assert!(resolve_openai_api_mode_override("gpt-5.6-sol", "not-json").is_err());
    }

    #[test]
    fn explicit_chat_completions_overrides_gpt_5_6_responses_default() {
        let endpoint = resolve_endpoint(
            "openai",
            "https://api.openai.com/v1",
            ProviderProtocol::OpenAi,
            "gpt-5.6-sol",
            false,
            Some(OpenAiApiMode::ChatCompletions),
        );

        assert_eq!(endpoint.base_url.as_deref(), Some("https://api.openai.com/v1"));
        assert_eq!(endpoint.api_path.as_deref(), Some("/chat/completions"));
        assert_eq!(endpoint.openai_api_mode, Some(OpenAiApiMode::ChatCompletions));
    }

    #[test]
    fn explicit_responses_overrides_non_responses_model_default() {
        let endpoint = resolve_endpoint(
            "custom",
            "https://proxy.example.com/v1",
            ProviderProtocol::OpenAi,
            "gpt-4o",
            false,
            Some(OpenAiApiMode::Responses),
        );

        assert_eq!(endpoint.api_path.as_deref(), Some("/responses"));
        assert_eq!(endpoint.openai_api_mode, Some(OpenAiApiMode::Responses));
    }

    #[test]
    fn explicit_api_mode_rewrites_known_complete_endpoints_in_both_directions() {
        let chat = resolve_endpoint(
            "custom",
            "https://proxy.example.com/v1/responses",
            ProviderProtocol::OpenAi,
            "gpt-5.6-sol",
            true,
            Some(OpenAiApiMode::ChatCompletions),
        );
        let responses = resolve_endpoint(
            "custom",
            "https://proxy.example.com/v1/chat/completions",
            ProviderProtocol::OpenAi,
            "gpt-4o",
            true,
            Some(OpenAiApiMode::Responses),
        );

        assert_eq!(
            chat.base_url.as_deref(),
            Some("https://proxy.example.com/v1/chat/completions")
        );
        assert_eq!(chat.openai_api_mode, Some(OpenAiApiMode::ChatCompletions));
        assert_eq!(
            responses.base_url.as_deref(),
            Some("https://proxy.example.com/v1/responses")
        );
        assert_eq!(responses.openai_api_mode, Some(OpenAiApiMode::Responses));
    }

    #[test]
    fn explicit_api_mode_keeps_unrecognized_complete_url_but_controls_wire_format() {
        let endpoint = resolve_endpoint(
            "custom",
            "https://proxy.example.com/generate",
            ProviderProtocol::OpenAi,
            "gpt-4o",
            true,
            Some(OpenAiApiMode::Responses),
        );

        assert_eq!(endpoint.base_url.as_deref(), Some("https://proxy.example.com/generate"));
        assert_eq!(endpoint.api_path.as_deref(), Some(""));
        assert_eq!(endpoint.openai_api_mode, Some(OpenAiApiMode::Responses));
    }

    #[test]
    fn resolve_bedrock_config_reads_access_key_and_profile_shapes() {
        let access_key = resolve_bedrock_config(Some(
            r#"{"auth_method":"accessKey","region":"us-west-2","access_key_id":"AKIA123","secret_access_key":"secret456"}"#,
        ))
        .unwrap();
        assert_eq!(access_key.region, "us-west-2");
        assert_eq!(access_key.access_key_id.as_deref(), Some("AKIA123"));
        assert_eq!(access_key.secret_access_key.as_deref(), Some("secret456"));
        assert!(access_key.profile.is_none());

        let profile = resolve_bedrock_config(Some(
            r#"{"auth_method":"profile","region":"eu-west-1","profile":"my-profile"}"#,
        ))
        .unwrap();
        assert_eq!(profile.region, "eu-west-1");
        assert_eq!(profile.profile.as_deref(), Some("my-profile"));
        assert!(profile.access_key_id.is_none());
    }

    #[test]
    fn resolve_bedrock_config_none_when_json_missing_or_invalid() {
        assert!(resolve_bedrock_config(None).is_none());
        assert!(resolve_bedrock_config(Some("not-json")).is_none());
    }
}
