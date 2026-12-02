//! Linking a Spotify account with the OAuth authorization-code flow (PKCE).
//!
//! The client registers a PKCE verifier with `init-auth` and gets back the
//! OAuth `state` to use. Spotify redirects the browser to the callback here,
//! or on desktop to a local listener that forwards to it, and the callback
//! exchanges the code for tokens.

use axum::{
    extract::{Query, State},
    response::Html,
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use super::token::{TokenResponse, TOKEN_URL};
use crate::auth::AuthUser;
use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitAuthRequest {
    code_verifier: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitAuthResponse {
    state: String,
    redirect_uri: String,
}

#[derive(Deserialize)]
pub struct OAuthCallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    /// The redirect URI used to start the flow, when it was not the server's own.
    redirect_uri: Option<String>,
}

#[derive(Deserialize)]
struct Profile {
    display_name: Option<String>,
}

/// POST /api/spotify/init-auth
pub async fn init_auth(
    user: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(body): Json<InitAuthRequest>,
) -> Json<InitAuthResponse> {
    let nonce = uuid::Uuid::new_v4().to_string();
    let mut pending = state.spotify_auth_pending.write().await;
    pending.retain(|_, (user_id, _)| *user_id != user.id);
    pending.insert(nonce.clone(), (user.id, body.code_verifier));

    Json(InitAuthResponse {
        state: nonce,
        redirect_uri: state.config.spotify_redirect_uri.clone(),
    })
}

/// GET /api/spotify/callback. Renders a page for the browser tab the user
/// signed in with.
pub async fn spotify_callback_get(
    Query(query): Query<OAuthCallbackQuery>,
    State(state): State<Arc<AppState>>,
) -> Html<String> {
    if let Some(error) = &query.error {
        return page(&format!(
            "<h2>Spotify Authorization Failed</h2><p>{}</p><p>You can close this tab.</p>",
            escape_html(error)
        ));
    }
    let Some(code) = &query.code else {
        return page("<h2>Missing authorization code</h2>");
    };
    let Some(nonce) = &query.state else {
        return page("<h2>Missing state parameter</h2>");
    };
    let Some((user_id, code_verifier)) = state.spotify_auth_pending.write().await.remove(nonce)
    else {
        return page("<h2>Auth session expired</h2><p>Please try linking again from the app.</p>");
    };
    let Some(client_id) = state.config.spotify_client_id.as_deref() else {
        return page("<h2>Server misconfigured</h2><p>SPOTIFY_CLIENT_ID not set.</p>");
    };
    let redirect_uri = query
        .redirect_uri
        .as_deref()
        .unwrap_or(&state.config.spotify_redirect_uri);

    let response = state
        .http
        .post(TOKEN_URL)
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("client_id", client_id),
            ("code_verifier", &code_verifier),
        ])
        .send()
        .await;
    let token: TokenResponse = match response {
        Ok(r) if r.status().is_success() => match r.json().await {
            Ok(token) => token,
            Err(_) => return page("<h2>Failed to parse Spotify response</h2>"),
        },
        Ok(r) => {
            let body = r.text().await.unwrap_or_default();
            return page(&format!(
                r#"<h2>Spotify token exchange failed</h2><p style="color:#888">{}</p>"#,
                escape_html(&body)
            ));
        }
        Err(e) => {
            return page(&format!(
                "<h2>Network error</h2><p>{}</p>",
                escape_html(&e.to_string())
            ));
        }
    };

    let display_name = display_name(&state.http, &token.access_token).await;
    if let Err(e) = save_account(&state.db, &user_id, &display_name, &token).await {
        tracing::error!("Saving Spotify account for {user_id}: {e}");
        return page("<h2>Failed to save Spotify account</h2><p>Please try linking again.</p>");
    }

    let greeting = if display_name.is_empty() {
        "there".to_string()
    } else {
        escape_html(&display_name)
    };
    Html(format!(
        r#"<html>
<head><title>Spotify — Flux</title></head>
<body style="{PAGE_STYLE}">
<div style="text-align:center">
<h2 style="color:#1db954">Spotify Linked Successfully!</h2>
<p>Welcome, {greeting}! You can close this tab and return to Flux.</p>
<script>setTimeout(function(){{ try {{ window.close(); }} catch(e) {{}} }}, 3000);</script>
</div>
</body></html>"#
    ))
}

/// The Spotify display name, or empty if it can't be fetched.
async fn display_name(http: &reqwest::Client, access_token: &str) -> String {
    let profile = match http
        .get("https://api.spotify.com/v1/me")
        .bearer_auth(access_token)
        .send()
        .await
    {
        Ok(response) => response.json::<Profile>().await.ok(),
        Err(_) => None,
    };
    profile.and_then(|p| p.display_name).unwrap_or_default()
}

/// Stores the tokens, keeping the old refresh token if Spotify did not issue a
/// new one. The display name goes in `accountId`.
async fn save_account(
    db: &sqlx::SqlitePool,
    user_id: &str,
    display_name: &str,
    token: &TokenResponse,
) -> sqlx::Result<()> {
    let now = chrono::Utc::now();
    sqlx::query(
        r#"INSERT INTO "account"
             (id, userId, accountId, providerId, accessToken, refreshToken, accessTokenExpiresAt, scope, createdAt, updatedAt)
           VALUES (?, ?, ?, 'spotify', ?, ?, ?, ?, ?, ?)
           ON CONFLICT(userId, providerId) DO UPDATE SET
             accessToken = excluded.accessToken,
             refreshToken = COALESCE(excluded.refreshToken, "account".refreshToken),
             accessTokenExpiresAt = excluded.accessTokenExpiresAt,
             scope = excluded.scope,
             accountId = excluded.accountId,
             updatedAt = excluded.updatedAt"#,
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(display_name)
    .bind(&token.access_token)
    .bind(&token.refresh_token)
    .bind((now + chrono::Duration::seconds(token.expires_in)).to_rfc3339())
    .bind(&token.scope)
    .bind(now.to_rfc3339())
    .bind(now.to_rfc3339())
    .execute(db)
    .await?;
    Ok(())
}

const PAGE_STYLE: &str = "background:#1a1a2e;color:#fff;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0";

/// A centered message page. `body` must already be escaped.
fn page(body: &str) -> Html<String> {
    Html(format!(
        r#"<html><body style="{PAGE_STYLE}"><div style="text-align:center">{body}</div></body></html>"#
    ))
}

/// Escapes text for interpolation into an HTML page.
fn escape_html(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            c => escaped.push(c),
        }
    }
    escaped
}
