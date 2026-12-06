//! Drives the logo route through the public router, the way the app mounts it.

use std::fs;
use std::path::{Path, PathBuf};

use axum::Router;
use axum::body::Body;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, ETAG, IF_NONE_MATCH};
use axum::http::{HeaderValue, Method, Request, StatusCode};
use axum::response::Response;
use http_body_util::BodyExt;
use tower::ServiceExt;
use workbarn_assets::{AssetRouterState, asset_routes};

const PREFIX: &str = "/api/assets/logos/";
const CLAUDE: &str = "ai-major/claude.svg";
const CACHE_POLICY: &str = "public, max-age=31536000, immutable";

const ACP_REGISTRY_LOGOS: [&str; 20] = [
    "amp-acp",
    "autohand",
    "cortex-code",
    "corust-agent",
    "deepagents",
    "devin",
    "dimcode",
    "dirac",
    "glm-acp-agent",
    "grok",
    "harn",
    "junie",
    "kilo",
    "mimo-code",
    "nova",
    "omp",
    "poolside",
    "sigit",
    "stakpak",
    "vtcode",
];

fn app() -> Router {
    asset_routes(AssetRouterState::default())
}

fn logo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("assets").join("logos")
}

async fn send(request: Request<Body>) -> Response {
    app().oneshot(request).await.expect("the router never fails")
}

/// `GET`s the logo route with `tail` appended verbatim after the prefix.
async fn get(tail: &str) -> Response {
    send(
        Request::builder()
            .uri(format!("{PREFIX}{tail}"))
            .body(Body::empty())
            .expect("valid request"),
    )
    .await
}

async fn get_if_none_match(tail: &str, if_none_match: impl Into<HeaderValue>) -> Response {
    send(
        Request::builder()
            .uri(format!("{PREFIX}{tail}"))
            .header(IF_NONE_MATCH, if_none_match.into())
            .body(Body::empty())
            .expect("valid request"),
    )
    .await
}

async fn body_bytes(response: Response) -> Vec<u8> {
    response
        .into_body()
        .collect()
        .await
        .expect("readable body")
        .to_bytes()
        .to_vec()
}

async fn error_code(response: Response) -> String {
    let body: serde_json::Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON error body");
    assert_eq!(body["success"], false);
    body["code"].as_str().expect("string code").to_owned()
}

fn header<'a>(response: &'a Response, name: &axum::http::HeaderName) -> &'a str {
    response
        .headers()
        .get(name)
        .unwrap_or_else(|| panic!("missing header {name}"))
        .to_str()
        .expect("ASCII header")
}

async fn etag_of(tail: &str) -> String {
    header(&get(tail).await, &ETAG).to_owned()
}

/// Every file under the logo directory as a `/`-separated relative path.
fn logo_files_on_disk() -> Vec<String> {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<String>) {
        for entry in fs::read_dir(dir).expect("readable logo directory") {
            let entry = entry.expect("readable directory entry");
            let name = entry.file_name().into_string().expect("UTF-8 file name");
            let relative = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            if entry.file_type().expect("file type").is_dir() {
                walk(&entry.path(), &relative, out);
            } else {
                out.push(relative);
            }
        }
    }

    let mut files = Vec::new();
    walk(&logo_root(), "", &mut files);
    files.sort();
    files
}

#[test]
fn router_state_is_default_constructible_and_cloneable() {
    let state = AssetRouterState::default();
    let _router = asset_routes(state.clone());
    let _other = asset_routes(state);
}

#[tokio::test]
async fn svg_logo_is_served_with_type_cache_policy_and_etag() {
    let response = get(CLAUDE).await;

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, &CONTENT_TYPE), "image/svg+xml");
    assert_eq!(header(&response, &CACHE_CONTROL), CACHE_POLICY);

    let etag = header(&response, &ETAG).to_owned();
    let digest = etag
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .expect("quoted ETag");
    assert_eq!(digest.len(), 64);
    assert!(digest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

    let body = body_bytes(response).await;
    assert!(!body.is_empty());
    assert_eq!(body, fs::read(logo_root().join(CLAUDE)).expect("source file"));
}

#[tokio::test]
async fn png_logo_is_served_as_png() {
    let response = get("ai-china/minimax.png").await;

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, &CONTENT_TYPE), "image/png");
    assert_eq!(
        body_bytes(response).await,
        fs::read(logo_root().join("ai-china/minimax.png")).expect("source file")
    );
}

#[tokio::test]
async fn etag_is_stable_per_file_and_differs_between_files() {
    let first = etag_of(CLAUDE).await;
    let second = etag_of(CLAUDE).await;
    let other = etag_of("ai-major/openai.svg").await;

    assert_eq!(first, second);
    assert_ne!(first, other);
}

#[tokio::test]
async fn matching_if_none_match_gives_empty_304_with_cache_headers() {
    let etag = etag_of(CLAUDE).await;

    let response = get_if_none_match(CLAUDE, HeaderValue::from_str(&etag).unwrap()).await;

    assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(header(&response, &CACHE_CONTROL), CACHE_POLICY);
    assert_eq!(header(&response, &ETAG), etag);
    assert!(response.headers().get(CONTENT_TYPE).is_none());
    assert!(body_bytes(response).await.is_empty());
}

#[tokio::test]
async fn wildcard_if_none_match_gives_304() {
    let response = get_if_none_match(CLAUDE, HeaderValue::from_static("*")).await;

    assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    assert!(body_bytes(response).await.is_empty());
}

#[tokio::test]
async fn if_none_match_list_containing_the_etag_gives_304() {
    let etag = etag_of(CLAUDE).await;
    let list = HeaderValue::from_str(&format!("\"something-else\", {etag}")).unwrap();

    assert_eq!(get_if_none_match(CLAUDE, list).await.status(), StatusCode::NOT_MODIFIED);
}

#[tokio::test]
async fn non_matching_if_none_match_gives_the_full_file() {
    let response = get_if_none_match(CLAUDE, HeaderValue::from_static("\"something-else\"")).await;

    assert_eq!(response.status(), StatusCode::OK);
    assert!(!body_bytes(response).await.is_empty());
}

#[tokio::test]
async fn weak_validator_does_not_match() {
    let etag = etag_of(CLAUDE).await;
    let weak = HeaderValue::from_str(&format!("W/{etag}")).unwrap();

    let response = get_if_none_match(CLAUDE, weak).await;

    assert_eq!(response.status(), StatusCode::OK);
    assert!(!body_bytes(response).await.is_empty());
}

#[tokio::test]
async fn non_ascii_if_none_match_is_ignored() {
    let value = HeaderValue::from_bytes(b"\"caf\xc3\xa9\", *").expect("opaque bytes are a legal header value");

    assert_eq!(get_if_none_match(CLAUDE, value).await.status(), StatusCode::OK);
}

#[tokio::test]
async fn missing_file_is_404_with_json_error() {
    let response = get("ai-major/missing.svg").await;

    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert!(response.headers().get(CACHE_CONTROL).is_none());
    let body: serde_json::Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON error body");
    assert_eq!(
        body,
        serde_json::json!({ "success": false, "error": "Logo asset not found", "code": "NOT_FOUND" })
    );
}

#[tokio::test]
async fn directory_is_404() {
    assert_eq!(get("ai-major").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(get("ai-major/").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(get("tools/coding").await.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn lookup_is_case_sensitive() {
    assert_eq!(get("AI-MAJOR/claude.svg").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(get("ai-major/Claude.svg").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(get("ai-major/claude.SVG").await.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn encoded_traversal_is_403_with_json_error() {
    let response = get("%2E%2E%2Fbrand%2Fworkbarn.svg").await;

    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(response.headers().get(CACHE_CONTROL).is_none());
    let body: serde_json::Value = serde_json::from_slice(&body_bytes(response).await).expect("JSON error body");
    assert_eq!(
        body,
        serde_json::json!({ "success": false, "error": "Forbidden.", "code": "FORBIDDEN" })
    );
}

#[tokio::test]
async fn unsafe_paths_are_403() {
    let unsafe_tails = [
        "ai-major/../brand/workbarn.svg",
        "../brand/workbarn.svg",
        "C:%5CWindows%5CSystem32",
        "C:/x",
        "a%5Cb",
        "x:y",
        "%2Fetc%2Fpasswd",
        ".",
        // Unsafe and also nonexistent: the safety check still wins.
        "missing/../nothing.svg",
    ];

    for tail in unsafe_tails {
        let response = get(tail).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "tail {tail:?}");
        assert_eq!(error_code(response).await, "FORBIDDEN", "tail {tail:?}");
    }
}

#[tokio::test]
async fn redundant_segments_resolve_to_the_same_file() {
    let canonical = body_bytes(get(CLAUDE).await).await;

    for tail in ["./ai-major/claude.svg", "ai-major//claude.svg", "ai-major/./claude.svg"] {
        let response = get(tail).await;
        assert_eq!(response.status(), StatusCode::OK, "tail {tail:?}");
        assert_eq!(body_bytes(response).await, canonical, "tail {tail:?}");
    }
}

#[tokio::test]
async fn missing_file_with_wildcard_if_none_match_is_still_404() {
    let response = get_if_none_match("ai-major/missing.svg", HeaderValue::from_static("*")).await;

    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(error_code(response).await, "NOT_FOUND");
}

#[tokio::test]
async fn unsafe_path_with_wildcard_if_none_match_is_still_403() {
    let response = get_if_none_match("ai-major/../brand/workbarn.svg", HeaderValue::from_static("*")).await;

    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn post_is_405() {
    let response = send(
        Request::builder()
            .method(Method::POST)
            .uri(format!("{PREFIX}{CLAUDE}"))
            .body(Body::empty())
            .expect("valid request"),
    )
    .await;

    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
}

#[tokio::test]
async fn head_has_the_get_headers_and_no_body() {
    let etag = etag_of(CLAUDE).await;

    let response = send(
        Request::builder()
            .method(Method::HEAD)
            .uri(format!("{PREFIX}{CLAUDE}"))
            .body(Body::empty())
            .expect("valid request"),
    )
    .await;

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, &CONTENT_TYPE), "image/svg+xml");
    assert_eq!(header(&response, &CACHE_CONTROL), CACHE_POLICY);
    assert_eq!(header(&response, &ETAG), etag);
    assert!(body_bytes(response).await.is_empty());
}

#[tokio::test]
async fn empty_wildcard_does_not_match_the_route() {
    assert_eq!(get("").await.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn every_acp_registry_logo_is_served_as_svg() {
    for name in ACP_REGISTRY_LOGOS {
        let tail = format!("acp-registry/{name}.svg");
        let response = get(&tail).await;
        assert_eq!(response.status(), StatusCode::OK, "tail {tail:?}");
        assert_eq!(header(&response, &CONTENT_TYPE), "image/svg+xml", "tail {tail:?}");
        assert!(!body_bytes(response).await.is_empty(), "tail {tail:?}");
    }
}

#[tokio::test]
async fn every_logo_file_on_disk_is_served_with_matching_bytes_and_type() {
    let files = logo_files_on_disk();
    assert_eq!(files.len(), 65);
    assert_eq!(files.iter().filter(|file| file.ends_with(".svg")).count(), 60);
    assert_eq!(files.iter().filter(|file| file.ends_with(".png")).count(), 5);

    for file in &files {
        let response = get(file).await;
        assert_eq!(response.status(), StatusCode::OK, "file {file:?}");

        let expected_type = if file.ends_with(".svg") {
            "image/svg+xml"
        } else {
            "image/png"
        };
        assert_eq!(header(&response, &CONTENT_TYPE), expected_type, "file {file:?}");
        assert_eq!(
            body_bytes(response).await,
            fs::read(logo_root().join(file)).expect("source file"),
            "file {file:?}"
        );
    }
}
