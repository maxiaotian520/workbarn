//! Minimal one-shot model request used by the provider health check.
//!
//! Sends a tiny "reply OK" prompt straight to the provider endpoint and
//! reports whether the provider accepted it. Failures are returned as plain
//! messages in the `Provider error: ...` shape the classifier in the parent
//! module understands.

use std::time::SystemTime;

use workbarn_api_types::BedrockConfig;
use aws_credential_types::Credentials;
use aws_credential_types::provider::ProvideCredentials;
use aws_sigv4::http_request::{
    self as sigv4_http, PayloadChecksumKind, SignableBody, SignableRequest, SignatureLocation, SigningSettings,
};
use aws_sigv4::sign::v4::SigningParams;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::{Value, json};

use super::endpoint::{OpenAiApiMode, ProviderProtocol, ResolvedEndpoint};

const PROBE_SYSTEM_PROMPT: &str = "You are a provider health probe. Reply with exactly OK and do not use tools.";
const PROBE_USER_PROMPT: &str = "Reply with exactly OK.";
const PROBE_MAX_TOKENS: u32 = 16;

const DEFAULT_ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com";
const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
const ANTHROPIC_API_VERSION: &str = "2023-06-01";
const BEDROCK_ANTHROPIC_VERSION: &str = "bedrock-2023-05-31";
const DEFAULT_BEDROCK_REGION: &str = "us-east-1";
/// Header name AWS event-stream frames carry when the stream reports a failure.
const BEDROCK_STREAM_EXCEPTION_MARKER: &[u8] = b":exception-type";

/// Everything needed to send one probe request.
#[derive(Debug, Clone)]
pub(crate) struct ProbeTarget {
    pub(crate) protocol: ProviderProtocol,
    pub(crate) api_key: String,
    pub(crate) model: String,
    pub(crate) endpoint: ResolvedEndpoint,
    pub(crate) bedrock: Option<BedrockConfig>,
}

/// Outcome of a probe that could not even be attempted for this platform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProbeError {
    /// The provider answered (or could not be reached); the message explains why.
    Failed(String),
    /// This build has no way to probe the platform.
    Unsupported(String),
}

/// Send the probe and report whether the provider accepted it.
pub(crate) async fn send_probe(client: &reqwest::Client, target: &ProbeTarget) -> Result<(), ProbeError> {
    match target.protocol {
        ProviderProtocol::OpenAi => probe_openai(client, target).await.map_err(ProbeError::Failed),
        ProviderProtocol::Anthropic => probe_anthropic(client, target).await.map_err(ProbeError::Failed),
        ProviderProtocol::Bedrock => probe_bedrock(client, target).await.map_err(ProbeError::Failed),
        ProviderProtocol::Vertex => Err(ProbeError::Unsupported(
            "Health check is not available for Google Vertex AI providers.".to_owned(),
        )),
    }
}

async fn probe_openai(client: &reqwest::Client, target: &ProbeTarget) -> Result<(), String> {
    let mode = target
        .endpoint
        .openai_api_mode
        .unwrap_or(OpenAiApiMode::ChatCompletions);
    let url = openai_request_url(&target.endpoint, mode);
    let body = match mode {
        OpenAiApiMode::ChatCompletions => {
            let max_tokens_field = target.endpoint.max_tokens_field.as_deref().unwrap_or("max_tokens");
            let mut body = json!({
                "model": target.model,
                "messages": [
                    { "role": "system", "content": PROBE_SYSTEM_PROMPT },
                    { "role": "user", "content": PROBE_USER_PROMPT },
                ],
                "stream": false,
            });
            body[max_tokens_field] = json!(PROBE_MAX_TOKENS);
            body
        }
        OpenAiApiMode::Responses => json!({
            "model": target.model,
            "instructions": PROBE_SYSTEM_PROMPT,
            "input": PROBE_USER_PROMPT,
            "max_output_tokens": PROBE_MAX_TOKENS,
            "stream": false,
            "store": false,
        }),
    };

    let mut headers = HeaderMap::new();
    let bearer = HeaderValue::from_str(&format!("Bearer {}", target.api_key))
        .map_err(|error| format!("Provider error: Connection error: Invalid authorization header: {error}"))?;
    headers.insert(AUTHORIZATION, bearer);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    send_json(client, &url, headers, &body).await
}

async fn probe_anthropic(client: &reqwest::Client, target: &ProbeTarget) -> Result<(), String> {
    let base_url = target
        .endpoint
        .base_url
        .as_deref()
        .unwrap_or(DEFAULT_ANTHROPIC_BASE_URL);
    let api_path = target.endpoint.api_path.as_deref().unwrap_or("/v1/messages");
    let url = join_base_url_and_api_path(base_url, api_path);
    let body = json!({
        "model": target.model,
        "max_tokens": PROBE_MAX_TOKENS,
        "system": PROBE_SYSTEM_PROMPT,
        "messages": [{ "role": "user", "content": PROBE_USER_PROMPT }],
    });

    let mut headers = HeaderMap::new();
    let api_key = HeaderValue::from_str(&target.api_key)
        .map_err(|error| format!("Provider error: Connection error: Invalid x-api-key header: {error}"))?;
    headers.insert("x-api-key", api_key);
    headers.insert("anthropic-version", HeaderValue::from_static(ANTHROPIC_API_VERSION));
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    send_json(client, &url, headers, &body).await
}

async fn probe_bedrock(client: &reqwest::Client, target: &ProbeTarget) -> Result<(), String> {
    let region = target
        .bedrock
        .as_ref()
        .map(|config| config.region.trim().to_owned())
        .filter(|region| !region.is_empty())
        .or_else(|| std::env::var("AWS_REGION").ok())
        .or_else(|| std::env::var("AWS_DEFAULT_REGION").ok())
        .unwrap_or_else(|| DEFAULT_BEDROCK_REGION.to_owned());
    let credentials = resolve_bedrock_credentials(target.bedrock.as_ref()).await?;

    let url = format!(
        "https://bedrock-runtime.{region}.amazonaws.com/model/{}/invoke-with-response-stream",
        target.model
    );
    let body = json!({
        "anthropic_version": BEDROCK_ANTHROPIC_VERSION,
        "max_tokens": PROBE_MAX_TOKENS,
        "system": PROBE_SYSTEM_PROMPT,
        "messages": [{ "role": "user", "content": PROBE_USER_PROMPT }],
    });
    let body_bytes = serde_json::to_vec(&body)
        .map_err(|error| format!("Provider error: Connection error: JSON serialize error: {error}"))?;

    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let signed_headers = sign_bedrock_request(&url, &headers, &body_bytes, &credentials, &region)?;

    let response = client
        .post(&url)
        .headers(signed_headers)
        .body(body_bytes)
        .send()
        .await
        .map_err(|error| format!("Provider error: HTTP error: {error}"))?;
    let status = response.status();
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("Provider error: HTTP error: {error}"))?;
    if !status.is_success() {
        return Err(api_error_message(status.as_u16(), &String::from_utf8_lossy(&bytes)));
    }
    // A 200 response can still carry a failure inside the event stream.
    if bytes
        .windows(BEDROCK_STREAM_EXCEPTION_MARKER.len())
        .any(|window| window == BEDROCK_STREAM_EXCEPTION_MARKER)
    {
        return Err("Provider error: Bedrock response stream reported an exception".to_owned());
    }
    Ok(())
}

async fn resolve_bedrock_credentials(config: Option<&BedrockConfig>) -> Result<Credentials, String> {
    if let Some(config) = config
        && let (Some(access_key_id), Some(secret_access_key)) = (&config.access_key_id, &config.secret_access_key)
    {
        return Ok(Credentials::new(
            access_key_id,
            secret_access_key,
            None,
            None,
            "provider-health-check",
        ));
    }

    let mut loader = aws_config::defaults(aws_config::BehaviorVersion::latest());
    if let Some(profile) = config.and_then(|config| config.profile.as_deref()) {
        loader = loader.profile_name(profile);
    }
    let sdk_config = loader.load().await;
    let provider = sdk_config.credentials_provider().ok_or_else(|| {
        "Provider error: Connection error: No AWS credentials found. Set AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, \
         AWS_PROFILE, or configure credentials in ~/.aws/credentials"
            .to_owned()
    })?;
    provider
        .provide_credentials()
        .await
        .map_err(|error| format!("Provider error: Connection error: AWS credential error: {error}"))
}

fn sign_bedrock_request(
    url: &str,
    headers: &HeaderMap,
    body: &[u8],
    credentials: &Credentials,
    region: &str,
) -> Result<HeaderMap, String> {
    let connection_error = |detail: String| format!("Provider error: Connection error: {detail}");

    let mut signing_settings = SigningSettings::default();
    signing_settings.payload_checksum_kind = PayloadChecksumKind::XAmzSha256;
    signing_settings.signature_location = SignatureLocation::Headers;

    let identity = credentials.clone().into();
    let signing_params = SigningParams::builder()
        .identity(&identity)
        .region(region)
        .name("bedrock")
        .time(SystemTime::now())
        .settings(signing_settings)
        .build()
        .map_err(|error| connection_error(format!("SigV4 params error: {error}")))?;

    let header_pairs: Vec<(&str, &str)> = headers
        .iter()
        .filter_map(|(name, value)| value.to_str().ok().map(|value| (name.as_str(), value)))
        .collect();
    let signable_request = SignableRequest::new("POST", url, header_pairs.into_iter(), SignableBody::Bytes(body))
        .map_err(|error| connection_error(format!("Signable request error: {error}")))?;
    let (signing_instructions, _signature) = sigv4_http::sign(signable_request, &signing_params.into())
        .map_err(|error| connection_error(format!("SigV4 signing error: {error}")))?
        .into_parts();

    let mut signed_headers = headers.clone();
    for (name, value) in signing_instructions.headers() {
        signed_headers.insert(
            HeaderName::from_bytes(name.as_bytes())
                .map_err(|error| connection_error(format!("Header name error: {error}")))?,
            HeaderValue::from_str(value).map_err(|error| connection_error(format!("Header value error: {error}")))?,
        );
    }
    Ok(signed_headers)
}

async fn send_json(client: &reqwest::Client, url: &str, headers: HeaderMap, body: &Value) -> Result<(), String> {
    let response = client
        .post(url)
        .headers(headers)
        .json(body)
        .send()
        .await
        .map_err(|error| format!("Provider error: HTTP error: {error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("Provider error: HTTP error: {error}"))?;

    if !status.is_success() {
        return Err(api_error_message(status.as_u16(), &text));
    }
    // Some gateways report a failure as a JSON error body with HTTP 200.
    if let Ok(json) = serde_json::from_str::<Value>(&text)
        && let Some(message) = json_error_body_message(&json)
    {
        return Err(message);
    }
    Ok(())
}

fn api_error_message(status: u16, body: &str) -> String {
    if status == 429 {
        return "Provider error: Rate limited, retry after 5000ms".to_owned();
    }
    format!("Provider error: API error {status}: {body}")
}

/// Detect an error payload delivered with a successful HTTP status.
///
/// `"error": null` is treated as absent: some gateways include it in normal
/// responses.
fn json_error_body_message(body: &Value) -> Option<String> {
    let error = body.get("error").filter(|error| !error.is_null())?;
    let status = [
        error.get("code"),
        error.get("status"),
        body.get("code"),
        body.get("status"),
    ]
    .into_iter()
    .flatten()
    .find_map(json_http_status_code);
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.as_str())
        .or_else(|| body.get("message").and_then(Value::as_str))
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .unwrap_or("Provider returned a JSON error response without a message");

    Some(match status {
        Some(status) => api_error_message(status, message),
        None => format!("Provider error: Provider returned a JSON error response without an HTTP status: {message}"),
    })
}

fn json_http_status_code(value: &Value) -> Option<u16> {
    value
        .as_u64()
        .and_then(|status| u16::try_from(status).ok())
        .or_else(|| value.as_str().and_then(|status| status.parse().ok()))
        .filter(|status| (400..=599).contains(status))
}

fn openai_request_url(endpoint: &ResolvedEndpoint, mode: OpenAiApiMode) -> String {
    let base_url = normalize_openai_base_url(endpoint.base_url.as_deref().unwrap_or(DEFAULT_OPENAI_BASE_URL));
    let api_path = match mode {
        OpenAiApiMode::ChatCompletions => endpoint.api_path.as_deref().unwrap_or("/chat/completions"),
        OpenAiApiMode::Responses => match endpoint.api_path.as_deref() {
            Some(path) if path != "/chat/completions" => path,
            _ => "/responses",
        },
    };
    join_base_url_and_api_path(&base_url, api_path)
}

/// The bare official OpenAI host needs its `/v1` prefix.
fn normalize_openai_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if trimmed.eq_ignore_ascii_case("https://api.openai.com") || trimmed.eq_ignore_ascii_case("http://api.openai.com") {
        return format!("{trimmed}/v1");
    }
    base_url.to_owned()
}

fn join_base_url_and_api_path(base_url: &str, api_path: &str) -> String {
    let base = base_url.trim_end_matches('/');
    let path = api_path.trim_start_matches('/');
    if path.is_empty() {
        base.to_owned()
    } else {
        format!("{base}/{path}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// One captured HTTP request of the single-shot test server.
    struct CapturedRequest {
        request_line: String,
        headers: String,
        body: Value,
    }

    /// Serve exactly one HTTP request with a canned response and return what
    /// the client sent.
    async fn serve_once(
        status_line: &'static str,
        response_body: &'static str,
    ) -> (String, tokio::task::JoinHandle<CapturedRequest>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = Vec::new();
            let mut chunk = [0u8; 4096];
            let (head, body) = loop {
                let read = stream.read(&mut chunk).await.unwrap();
                assert!(read > 0, "client closed the connection before sending a full request");
                buffer.extend_from_slice(&chunk[..read]);
                let Some(head_end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") else {
                    continue;
                };
                let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
                let content_length = head
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                let body_start = head_end + 4;
                if buffer.len() >= body_start + content_length {
                    break (head, buffer[body_start..body_start + content_length].to_vec());
                }
            };
            let response = format!(
                "HTTP/1.1 {status_line}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{response_body}",
                response_body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.ok();

            let (request_line, headers) = head.split_once("\r\n").unwrap();
            CapturedRequest {
                request_line: request_line.to_owned(),
                headers: headers.to_ascii_lowercase(),
                body: serde_json::from_slice(&body).unwrap(),
            }
        });
        (base_url, handle)
    }

    fn target(protocol: ProviderProtocol, endpoint: ResolvedEndpoint) -> ProbeTarget {
        ProbeTarget {
            protocol,
            api_key: "sk-test".to_owned(),
            model: "test-model".to_owned(),
            endpoint,
            bedrock: None,
        }
    }

    #[tokio::test]
    async fn openai_chat_probe_posts_to_chat_completions_with_bearer_key() {
        let (base_url, server) = serve_once("200 OK", r#"{"choices":[{"message":{"content":"OK"}}]}"#).await;
        let endpoint = ResolvedEndpoint {
            base_url: Some(format!("{base_url}/v1")),
            api_path: Some("/chat/completions".to_owned()),
            ..Default::default()
        };

        send_probe(&reqwest::Client::new(), &target(ProviderProtocol::OpenAi, endpoint))
            .await
            .unwrap();

        let request = server.await.unwrap();
        assert_eq!(request.request_line, "POST /v1/chat/completions HTTP/1.1");
        assert!(request.headers.contains("authorization: bearer sk-test"));
        assert_eq!(request.body["model"], "test-model");
        assert_eq!(request.body["max_tokens"], PROBE_MAX_TOKENS);
        assert_eq!(request.body["stream"], false);
        assert_eq!(request.body["messages"][1]["content"], PROBE_USER_PROMPT);
    }

    #[tokio::test]
    async fn openai_chat_probe_honors_max_tokens_field_override() {
        let (base_url, server) = serve_once("200 OK", "{}").await;
        let endpoint = ResolvedEndpoint {
            base_url: Some(base_url),
            api_path: Some("/chat/completions".to_owned()),
            max_tokens_field: Some("max_completion_tokens".to_owned()),
            ..Default::default()
        };

        send_probe(&reqwest::Client::new(), &target(ProviderProtocol::OpenAi, endpoint))
            .await
            .unwrap();

        let request = server.await.unwrap();
        assert_eq!(request.body["max_completion_tokens"], PROBE_MAX_TOKENS);
        assert!(request.body.get("max_tokens").is_none());
    }

    #[tokio::test]
    async fn openai_responses_probe_posts_to_responses() {
        let (base_url, server) = serve_once("200 OK", r#"{"output":[]}"#).await;
        let endpoint = ResolvedEndpoint {
            base_url: Some(format!("{base_url}/v1")),
            api_path: Some("/responses".to_owned()),
            openai_api_mode: Some(OpenAiApiMode::Responses),
            ..Default::default()
        };

        send_probe(&reqwest::Client::new(), &target(ProviderProtocol::OpenAi, endpoint))
            .await
            .unwrap();

        let request = server.await.unwrap();
        assert_eq!(request.request_line, "POST /v1/responses HTTP/1.1");
        assert_eq!(request.body["input"], PROBE_USER_PROMPT);
        assert_eq!(request.body["max_output_tokens"], PROBE_MAX_TOKENS);
        assert!(request.body.get("messages").is_none());
    }

    #[tokio::test]
    async fn full_url_endpoint_is_used_as_is() {
        let (base_url, server) = serve_once("200 OK", "{}").await;
        let endpoint = ResolvedEndpoint {
            base_url: Some(format!("{base_url}/custom/generate")),
            api_path: Some(String::new()),
            ..Default::default()
        };

        send_probe(&reqwest::Client::new(), &target(ProviderProtocol::OpenAi, endpoint))
            .await
            .unwrap();

        assert_eq!(server.await.unwrap().request_line, "POST /custom/generate HTTP/1.1");
    }

    #[tokio::test]
    async fn anthropic_probe_posts_to_messages_with_api_key_header() {
        let (base_url, server) = serve_once("200 OK", r#"{"content":[{"type":"text","text":"OK"}]}"#).await;
        let endpoint = ResolvedEndpoint {
            base_url: Some(base_url),
            ..Default::default()
        };

        send_probe(&reqwest::Client::new(), &target(ProviderProtocol::Anthropic, endpoint))
            .await
            .unwrap();

        let request = server.await.unwrap();
        assert_eq!(request.request_line, "POST /v1/messages HTTP/1.1");
        assert!(request.headers.contains("x-api-key: sk-test"));
        assert!(request.headers.contains("anthropic-version: 2023-06-01"));
        assert_eq!(request.body["max_tokens"], PROBE_MAX_TOKENS);
        assert_eq!(request.body["system"], PROBE_SYSTEM_PROMPT);
    }

    #[tokio::test]
    async fn http_error_status_is_reported_with_status_and_body() {
        let (base_url, server) = serve_once("401 Unauthorized", r#"{"error":{"message":"invalid x-api-key"}}"#).await;
        let endpoint = ResolvedEndpoint {
            base_url: Some(base_url),
            ..Default::default()
        };

        let error = send_probe(&reqwest::Client::new(), &target(ProviderProtocol::Anthropic, endpoint))
            .await
            .unwrap_err();

        server.await.unwrap();
        assert_eq!(
            error,
            ProbeError::Failed(
                r#"Provider error: API error 401: {"error":{"message":"invalid x-api-key"}}"#.to_owned()
            )
        );
    }

    #[tokio::test]
    async fn rate_limit_status_is_reported_as_rate_limited() {
        let (base_url, server) = serve_once("429 Too Many Requests", "{}").await;
        let endpoint = ResolvedEndpoint {
            base_url: Some(base_url),
            ..Default::default()
        };

        let error = send_probe(&reqwest::Client::new(), &target(ProviderProtocol::OpenAi, endpoint))
            .await
            .unwrap_err();

        server.await.unwrap();
        assert_eq!(
            error,
            ProbeError::Failed("Provider error: Rate limited, retry after 5000ms".to_owned())
        );
    }

    #[tokio::test]
    async fn json_error_body_with_success_status_is_a_failure() {
        let (base_url, server) =
            serve_once("200 OK", r#"{"error":{"code":403,"message":"model access denied"}}"#).await;
        let endpoint = ResolvedEndpoint {
            base_url: Some(base_url),
            ..Default::default()
        };

        let error = send_probe(&reqwest::Client::new(), &target(ProviderProtocol::OpenAi, endpoint))
            .await
            .unwrap_err();

        server.await.unwrap();
        assert_eq!(
            error,
            ProbeError::Failed("Provider error: API error 403: model access denied".to_owned())
        );
    }

    #[tokio::test]
    async fn unreachable_endpoint_is_reported_as_http_error() {
        // Bind then drop to get a port nothing listens on.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let endpoint = ResolvedEndpoint {
            base_url: Some(base_url),
            ..Default::default()
        };

        let error = send_probe(&reqwest::Client::new(), &target(ProviderProtocol::OpenAi, endpoint))
            .await
            .unwrap_err();

        assert!(
            matches!(&error, ProbeError::Failed(message) if message.starts_with("Provider error: HTTP error: ")),
            "unexpected error: {error:?}"
        );
    }

    #[tokio::test]
    async fn vertex_probe_is_reported_as_unsupported() {
        let error = send_probe(
            &reqwest::Client::new(),
            &target(ProviderProtocol::Vertex, ResolvedEndpoint::default()),
        )
        .await
        .unwrap_err();

        assert!(matches!(error, ProbeError::Unsupported(_)));
    }

    #[test]
    fn null_error_field_is_not_an_error() {
        assert_eq!(json_error_body_message(&json!({ "error": null, "choices": [] })), None);
        assert_eq!(json_error_body_message(&json!({ "choices": [] })), None);
    }

    #[test]
    fn openai_request_url_normalizes_the_bare_official_host() {
        let endpoint = ResolvedEndpoint {
            base_url: Some("https://api.openai.com".to_owned()),
            api_path: Some("/chat/completions".to_owned()),
            ..Default::default()
        };
        assert_eq!(
            openai_request_url(&endpoint, OpenAiApiMode::ChatCompletions),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            openai_request_url(&ResolvedEndpoint::default(), OpenAiApiMode::Responses),
            "https://api.openai.com/v1/responses"
        );
    }

    #[test]
    fn bedrock_request_is_signed_with_sigv4_headers() {
        let credentials = Credentials::new("AKIDEXAMPLE", "secret", None, None, "test");
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

        let signed = sign_bedrock_request(
            "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-v2:1/invoke-with-response-stream",
            &headers,
            b"{}",
            &credentials,
            "us-east-1",
        )
        .unwrap();

        let authorization = signed.get(AUTHORIZATION).unwrap().to_str().unwrap();
        assert!(authorization.starts_with("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/"));
        assert!(authorization.contains("/us-east-1/bedrock/aws4_request"));
        assert!(signed.contains_key("x-amz-date"));
        assert!(signed.contains_key("x-amz-content-sha256"));
    }
}
