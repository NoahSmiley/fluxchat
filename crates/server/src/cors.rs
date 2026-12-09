//! Cross-origin policy. Only the configured browser origins (the desktop app's
//! webviews by default) may make credentialed requests and read the responses.
//!
//! Every API request of the desktop app is cross-origin and carries its session as an
//! `Authorization` header, so the webview asks first (a preflight, one more round trip)
//! for each address it hasn't asked about lately. Answers say how long a webview may
//! keep that permission: two hours, the most WebView2 (Chromium) keeps it; WebKit keeps
//! it ten minutes at most. Without it they kept it five seconds, so coming back to a
//! channel, or reading one again, asked again every time.

use axum::http::{header, HeaderValue, Method};
use std::time::Duration;
use tower_http::cors::{AllowOrigin, CorsLayer};

/// How long a webview may remember a preflight's answer for one address.
pub const PREFLIGHT_MAX_AGE: Duration = Duration::from_secs(2 * 60 * 60);

pub fn layer(origins: &[String]) -> CorsLayer {
    let allowed: Vec<HeaderValue> = origins
        .iter()
        .filter_map(|origin| {
            HeaderValue::from_str(origin)
                .inspect_err(|_| tracing::warn!("Ignoring invalid CORS origin {origin:?}"))
                .ok()
        })
        .collect();
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(allowed))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::CONTENT_TYPE,
            header::COOKIE,
            header::AUTHORIZATION,
            // The grant for a DM key change from a fresh confirmation (crate::reauth).
            header::HeaderName::from_static(crate::reauth::HEADER),
        ])
        .allow_credentials(true)
        .max_age(PREFLIGHT_MAX_AGE)
}
