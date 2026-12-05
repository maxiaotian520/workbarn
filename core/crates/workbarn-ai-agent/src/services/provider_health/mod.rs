mod endpoint;
mod probe;

use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::error::AgentError;
use workbarn_api_types::{
    HealthStatus, ProviderHealthCheckErrorKind, ProviderHealthCheckRequest, ProviderHealthCheckResponse,
};
use workbarn_db::{IProviderRepository, models::Provider};
use regex::Regex;
use tracing::{info, warn};

use self::endpoint::{
    ProviderProtocol, map_provider_protocol, resolve_bedrock_config, resolve_endpoint, resolve_openai_api_mode_override,
};
use self::probe::{ProbeError, ProbeTarget, send_probe};

const HEALTH_CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// `timeout_stage` reported when the provider request exceeds the timeout.
const TIMEOUT_STAGE_PROVIDER_REQUEST: &str = "provider_request";

pub struct ProviderHealthCheckService {
    provider_repo: Arc<dyn IProviderRepository>,
    encryption_key: [u8; 32],
    http_client: reqwest::Client,
}

impl ProviderHealthCheckService {
    pub fn new(provider_repo: Arc<dyn IProviderRepository>, encryption_key: [u8; 32]) -> Self {
        Self {
            provider_repo,
            encryption_key,
            http_client: reqwest::Client::new(),
        }
    }

    pub async fn health_check(
        &self,
        user_id: &str,
        req: ProviderHealthCheckRequest,
    ) -> Result<ProviderHealthCheckResponse, AgentError> {
        if req.provider_id.trim().is_empty() {
            return Err(AgentError::bad_request("provider_id is required"));
        }
        if req.model.trim().is_empty() {
            return Err(AgentError::bad_request("model is required"));
        }

        let provider_id = req.provider_id.trim();
        let model = req.model.trim();
        let row = self
            .provider_repo
            .find_by_id(user_id, provider_id)
            .await
            .map_err(|e| AgentError::internal(format!("Failed to load provider config: {e}")))?
            .ok_or_else(|| AgentError::bad_request(format!("Provider '{provider_id}' not found")))?;

        let target = self.resolve_probe_target(&row, model)?;
        Ok(run_probe(&self.http_client, row.id, row.platform, target).await)
    }

    fn resolve_probe_target(&self, row: &Provider, model_id: &str) -> Result<ProbeTarget, AgentError> {
        let api_key = workbarn_common::decrypt_string(&row.api_key_encrypted, &self.encryption_key)
            .map_err(|e| AgentError::internal(e.to_string()))?;
        let protocol = map_provider_protocol(&row.platform, model_id, row.model_protocols.as_deref())?;
        let openai_api_mode_override = resolve_openai_api_mode_override(model_id, &row.model_settings)?;
        let endpoint = resolve_endpoint(
            &row.platform,
            &row.base_url,
            protocol,
            model_id,
            row.is_full_url,
            openai_api_mode_override,
        );
        let bedrock = if protocol == ProviderProtocol::Bedrock {
            resolve_bedrock_config(row.bedrock_config.as_deref())
        } else {
            None
        };

        Ok(ProbeTarget {
            protocol,
            api_key,
            model: model_id.to_owned(),
            endpoint,
            bedrock,
        })
    }
}

async fn run_probe(
    client: &reqwest::Client,
    provider_id: String,
    platform: String,
    target: ProbeTarget,
) -> ProviderHealthCheckResponse {
    let started = Instant::now();
    let model = target.model.clone();

    info!(
        provider_id = %provider_id,
        platform = %platform,
        model = %model,
        "Provider health check started"
    );

    let response = match tokio::time::timeout(HEALTH_CHECK_TIMEOUT, send_probe(client, &target)).await {
        Ok(Ok(())) => ProviderHealthCheckResponse {
            provider_id,
            platform,
            model,
            status: HealthStatus::Healthy,
            elapsed_ms: elapsed_ms(started.elapsed()),
            message: None,
            error_kind: None,
            http_status: None,
            timeout_stage: None,
        },
        Ok(Err(ProbeError::Failed(message))) => {
            unhealthy_response(provider_id, platform, model, started.elapsed(), message, None)
        }
        Ok(Err(ProbeError::Unsupported(message))) => ProviderHealthCheckResponse {
            provider_id,
            platform,
            model,
            status: HealthStatus::Unknown,
            elapsed_ms: elapsed_ms(started.elapsed()),
            message: Some(message),
            error_kind: None,
            http_status: None,
            timeout_stage: None,
        },
        Err(_) => unhealthy_response(
            provider_id,
            platform,
            model,
            started.elapsed(),
            format!("Health check timeout ({}s)", HEALTH_CHECK_TIMEOUT.as_secs()),
            Some(TIMEOUT_STAGE_PROVIDER_REQUEST.into()),
        ),
    };
    log_health_check_result(&response);
    response
}

fn log_health_check_result(response: &ProviderHealthCheckResponse) {
    match response.status {
        HealthStatus::Healthy => info!(
            provider_id = %response.provider_id,
            platform = %response.platform,
            model = %response.model,
            elapsed_ms = response.elapsed_ms,
            "Provider health check succeeded"
        ),
        HealthStatus::Unhealthy | HealthStatus::Unknown => warn!(
            provider_id = %response.provider_id,
            platform = %response.platform,
            model = %response.model,
            elapsed_ms = response.elapsed_ms,
            error_kind = ?response.error_kind,
            http_status = ?response.http_status,
            timeout_stage = ?response.timeout_stage,
            "Provider health check failed"
        ),
    }
}

fn unhealthy_response(
    provider_id: String,
    platform: String,
    model: String,
    elapsed: Duration,
    message: String,
    timeout_stage: Option<String>,
) -> ProviderHealthCheckResponse {
    let error_kind = classify_error(&message, timeout_stage.is_some());
    let http_status = extract_http_status(&message);
    ProviderHealthCheckResponse {
        provider_id,
        platform,
        model,
        status: HealthStatus::Unhealthy,
        elapsed_ms: elapsed_ms(elapsed),
        message: Some(message),
        error_kind: Some(error_kind),
        http_status,
        timeout_stage,
    }
}

fn elapsed_ms(duration: Duration) -> u64 {
    duration.as_millis().try_into().unwrap_or(u64::MAX)
}

pub(crate) fn classify_error(message: &str, is_timeout: bool) -> ProviderHealthCheckErrorKind {
    if is_timeout {
        return ProviderHealthCheckErrorKind::Timeout;
    }

    let lower = message.to_lowercase();
    if lower.contains("invalid authorization header") || lower.contains("invalid x-api-key header") {
        return ProviderHealthCheckErrorKind::InvalidAuthorizationHeader;
    }
    if lower.contains("rate limited") || lower.contains(" 429") || lower.contains("api error 429") {
        return ProviderHealthCheckErrorKind::RateLimited;
    }
    if lower.contains("insufficient_quota")
        || lower.contains("insufficient quota")
        || lower.contains("credit balance is too low")
        || lower.contains("billing")
    {
        return ProviderHealthCheckErrorKind::InsufficientQuota;
    }
    if lower.contains("aws credential")
        || lower.contains("loading credentials")
        || lower.contains("invalid refresh token")
        || lower.contains("session token not found")
    {
        return ProviderHealthCheckErrorKind::AwsCredentials;
    }
    if lower.contains("api error 401") || lower.contains("unauthorized") || lower.contains("invalid api key") {
        return ProviderHealthCheckErrorKind::Unauthorized;
    }
    if lower.contains("api error 403") || lower.contains("forbidden") {
        return ProviderHealthCheckErrorKind::Forbidden;
    }
    if lower.contains("api error 404") || lower.contains("not found") {
        return ProviderHealthCheckErrorKind::NotFound;
    }
    if lower.contains("api error 400") || lower.contains("invalid_request") || lower.contains("invalid request") {
        return ProviderHealthCheckErrorKind::InvalidRequest;
    }
    if lower.contains("connection error") || lower.contains("http error") {
        return ProviderHealthCheckErrorKind::ConnectionError;
    }
    if lower.contains("api error") || lower.contains("provider error") {
        return ProviderHealthCheckErrorKind::ApiError;
    }

    ProviderHealthCheckErrorKind::Unknown
}

pub(crate) fn extract_http_status(message: &str) -> Option<u16> {
    let re = Regex::new(r"(?i)api error\s+(\d{3})").ok()?;
    re.captures(message)
        .and_then(|captures| captures.get(1))
        .and_then(|matched| matched.as_str().parse().ok())
}

#[cfg(test)]
mod tests {
    use super::endpoint::OpenAiApiMode;
    use super::*;
    use workbarn_common::encrypt_string;
    use workbarn_db::{CreateProviderParams, DbError, UpdateProviderParams};

    const TEST_KEY: [u8; 32] = [0xAB; 32];
    const TEST_USER_ID: &str = "user-1";

    struct UnusedProviderRepository;

    #[async_trait::async_trait]
    impl IProviderRepository for UnusedProviderRepository {
        async fn list(&self, _user_id: &str) -> Result<Vec<Provider>, DbError> {
            unreachable!("provider repo is not used by resolve_probe_target")
        }

        async fn find_by_id(&self, _user_id: &str, _id: &str) -> Result<Option<Provider>, DbError> {
            unreachable!("provider repo is not used by resolve_probe_target")
        }

        async fn create(&self, _params: CreateProviderParams<'_>) -> Result<Provider, DbError> {
            unreachable!("provider repo is not used by resolve_probe_target")
        }

        async fn update(
            &self,
            _user_id: &str,
            _id: &str,
            _params: UpdateProviderParams<'_>,
        ) -> Result<Provider, DbError> {
            unreachable!("provider repo is not used by resolve_probe_target")
        }

        async fn delete(&self, _user_id: &str, _id: &str) -> Result<(), DbError> {
            unreachable!("provider repo is not used by resolve_probe_target")
        }
    }

    fn test_service() -> ProviderHealthCheckService {
        ProviderHealthCheckService::new(Arc::new(UnusedProviderRepository), TEST_KEY)
    }

    fn test_provider() -> Provider {
        Provider {
            id: "provider-1".to_owned(),
            user_id: TEST_USER_ID.to_owned(),
            platform: "anthropic".to_owned(),
            name: "Test Anthropic".to_owned(),
            base_url: "https://api.anthropic.com".to_owned(),
            api_key_encrypted: encrypt_string("sk-test", &TEST_KEY).unwrap(),
            models: r#"["claude-sonnet-4-20250514"]"#.to_owned(),
            enabled: true,
            capabilities: "[]".to_owned(),
            context_limit: None,
            model_protocols: None,
            model_enabled: None,
            model_health: None,
            model_settings: "{}".into(),
            bedrock_config: None,
            is_full_url: false,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn resolve_probe_target_decrypts_key_and_maps_anthropic_platform() {
        let target = test_service()
            .resolve_probe_target(&test_provider(), "claude-sonnet-4-20250514")
            .unwrap();

        assert_eq!(target.protocol, ProviderProtocol::Anthropic);
        assert_eq!(target.api_key, "sk-test");
        assert_eq!(target.model, "claude-sonnet-4-20250514");
        assert_eq!(target.endpoint.base_url.as_deref(), Some("https://api.anthropic.com"));
        assert!(target.bedrock.is_none());
    }

    #[test]
    fn resolve_probe_target_uses_responses_for_openai_gpt_5_6() {
        let mut provider = test_provider();
        provider.platform = "openai".to_owned();
        provider.base_url = "https://api.openai.com/v1".to_owned();

        let target = test_service().resolve_probe_target(&provider, "gpt-5.6-sol").unwrap();

        assert_eq!(target.endpoint.openai_api_mode, Some(OpenAiApiMode::Responses));
        assert_eq!(target.endpoint.api_path.as_deref(), Some("/responses"));
    }

    #[test]
    fn resolve_probe_target_carries_bedrock_config_only_for_bedrock() {
        let mut provider = test_provider();
        provider.platform = "bedrock".to_owned();
        provider.bedrock_config = Some(r#"{"auth_method":"profile","region":"eu-west-1","profile":"p"}"#.to_owned());

        let target = test_service()
            .resolve_probe_target(&provider, "anthropic.claude-v2")
            .unwrap();

        assert_eq!(target.protocol, ProviderProtocol::Bedrock);
        assert_eq!(target.bedrock.unwrap().region, "eu-west-1");
    }

    #[tokio::test]
    async fn vertex_provider_reports_unknown_status_with_explanation() {
        let target = ProbeTarget {
            protocol: ProviderProtocol::Vertex,
            api_key: String::new(),
            model: "claude".to_owned(),
            endpoint: Default::default(),
            bedrock: None,
        };

        let response = run_probe(
            &reqwest::Client::new(),
            "provider-1".to_owned(),
            "gemini-vertex-ai".to_owned(),
            target,
        )
        .await;

        assert_eq!(response.status, HealthStatus::Unknown);
        assert!(response.message.is_some());
        assert_eq!(response.error_kind, None);
    }

    #[test]
    fn classify_error_detects_quota_message() {
        let message = r#"Provider error: API error 400: {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low"}}"#;
        assert_eq!(
            classify_error(message, false),
            ProviderHealthCheckErrorKind::InsufficientQuota
        );
        assert_eq!(extract_http_status(message), Some(400));
    }

    #[test]
    fn classify_error_detects_invalid_header() {
        assert_eq!(
            classify_error(
                "Connection error: Invalid authorization header: invalid header value",
                false
            ),
            ProviderHealthCheckErrorKind::InvalidAuthorizationHeader
        );
    }

    #[test]
    fn classify_error_detects_aws_credentials() {
        assert_eq!(
            classify_error(
                "Provider error: Connection error: AWS credential error: an error occurred while loading credentials",
                false
            ),
            ProviderHealthCheckErrorKind::AwsCredentials
        );
        assert_eq!(
            classify_error(
                "service error: UnauthorizedException: Session token not found or invalid",
                false
            ),
            ProviderHealthCheckErrorKind::AwsCredentials
        );
    }

    #[test]
    fn classify_error_detects_timeout() {
        assert_eq!(
            classify_error("Health check timeout (30s)", true),
            ProviderHealthCheckErrorKind::Timeout
        );
    }
}
