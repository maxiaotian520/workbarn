//! Logo images compiled into the backend and served over one public route.
//!
//! `GET /api/assets/logos/{path}` returns the image stored under
//! `assets/logos/{path}` with a long-lived cache policy and a strong `ETag`.
//! The crate holds no mutable state and never reads the disk at run time.

mod catalog;
mod logo_path;
mod routes;

pub use routes::{AssetRouterState, asset_routes};
