//! The public HTTP route that serves embedded logos.

#![allow(clippy::disallowed_types)]

use axum::Router;
use axum::body::Body;
use axum::extract::Path;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, ETAG, IF_NONE_MATCH};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::get;
use workbarn_common::ApiError;

use crate::catalog::{self, Logo};
use crate::logo_path;

/// Logos only change with a new build, so clients may keep them for a year.
const CACHE_POLICY: &str = "public, max-age=31536000, immutable";

/// Router state for the asset routes. The routes need no shared data; the
/// type exists so callers can construct and pass a state value.
#[derive(Clone, Default)]
pub struct AssetRouterState {}

/// Builds the router that serves `GET /api/assets/logos/{path}`.
pub fn asset_routes(state: AssetRouterState) -> Router {
    Router::new()
        .route("/api/assets/logos/{*asset_path}", get(serve_logo))
        .with_state(state)
}

async fn serve_logo(Path(asset_path): Path<String>, headers: HeaderMap) -> Result<Response, ApiError> {
    // Unsafe paths are refused before any lookup, so they never turn into 404.
    let key = logo_path::normalize(&asset_path).ok_or_else(|| ApiError::Forbidden("unsafe logo path".to_owned()))?;
    let logo = catalog::find(&key).ok_or_else(|| ApiError::NotFound("Logo asset not found".to_owned()))?;

    let cached = Response::builder()
        .header(CACHE_CONTROL, CACHE_POLICY)
        .header(ETAG, logo.etag.as_str());

    let response = if client_has_current_copy(&headers, logo) {
        cached.status(StatusCode::NOT_MODIFIED).body(Body::empty())
    } else {
        cached
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, logo.content_type)
            .body(Body::from(logo.bytes))
    };

    response.map_err(|error| ApiError::Internal(format!("failed to build logo response: {error}")))
}

/// Header values that are not plain ASCII are treated as if they were absent.
fn client_has_current_copy(headers: &HeaderMap, logo: &Logo) -> bool {
    headers
        .get_all(IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .any(|value| logo.satisfies_if_none_match(value))
}
