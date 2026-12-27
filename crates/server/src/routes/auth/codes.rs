//! Using a one-use code (crate::account_codes): making an account with an invite, or choosing a
//! new password with a reset. The person types the code on the sign-in page; the app asks what it
//! is for (`check`), asks them for a username and password (or just the password), and sends the
//! code again with the key and salt it derived (`join`, `reset`). The code is used up only then, so
//! someone who closes the app halfway can start over. No password comes here, as when signing in
//! (super::password).

use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use super::{password, provision};
use crate::account_codes::{self, Code, Purpose, Refusal};
use crate::accounts;
use crate::error::{AppError, AppResult};
use crate::ws::events::ServerEvent;
use crate::AppState;

/// Codes one address may try a minute, and an hour: an account made takes two (`check`, `join`),
/// and one more for each username that was taken.
pub const TRIES_PER_MINUTE: usize = 10;
pub const TRIES_PER_HOUR: usize = 40;
/// Wrong codes in an hour from everywhere together, after which none is taken until some are an hour
/// old. It bounds guessing however many addresses try: ten thousand an hour against a million million
/// codes finds one of fifty open ones in some two hundred years. It is that high so nobody can shut
/// everyone's codes off from a few addresses: that takes 250, each at its TRIES_PER_HOUR.
pub const WRONG_PER_HOUR: usize = 10_000;

const MINUTE: Duration = Duration::from_secs(60);
const HOUR: Duration = Duration::from_secs(3600);
const WRONG: &str = "account-code:wrong";

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Fields {
    code: Value,
    username: Value,
    salt: Value,
    kdf: Value,
    auth_key: Value,
}

fn refused(refusal: &Refusal) -> AppError {
    match refusal {
        Refusal::Used => AppError::refused(StatusCode::GONE, "used", "That code was already used. If you used it, sign in with the password you chose. Otherwise ask for a new one."),
        Refusal::Expired => AppError::refused(StatusCode::GONE, "expired", "That code has expired. Ask for a new one."),
        Refusal::Unknown => {
            AppError::refused(StatusCode::NOT_FOUND, "invalid", "That code isn't right. Check it, or ask for a new one.")
        }
    }
}

/// Counts a try from the address against TRIES_PER_MINUTE and TRIES_PER_HOUR; 429 past them, or
/// while there are WRONG_PER_HOUR.
fn count_try(state: &AppState, headers: &HeaderMap, peer: Option<Extension<ConnectInfo<SocketAddr>>>) -> AppResult<()> {
    let bucket = crate::limits::address_bucket(&password::address_of(state, headers, peer));
    let (minute, hour) = (format!("account-code:minute:{bucket}"), format!("account-code:hour:{bucket}"));
    let limits = &state.limits;
    if limits.reached(&minute, TRIES_PER_MINUTE, MINUTE)
        || limits.reached(&hour, TRIES_PER_HOUR, HOUR)
        || limits.reached(WRONG, WRONG_PER_HOUR, HOUR)
    {
        return Err(password::busy());
    }
    limits.count(&minute, MINUTE);
    limits.count(&hour, HOUR);
    Ok(())
}

/// The code typed, if it works now; else what to tell the person, a wrong one counted.
async fn found(state: &AppState, conn: &mut SqliteConnection, typed: &Value) -> AppResult<Code> {
    let code = match typed.as_str().and_then(account_codes::read) {
        Some(digits) => account_codes::find(conn, &digits).await?,
        // Not twelve digits: no guess at one.
        None => return Err(refused(&Refusal::Unknown)),
    };
    code.map_err(|refusal| {
        if refusal == Refusal::Unknown {
            state.limits.count(WRONG, HOUR);
        }
        refused(&refusal)
    })
}

/// POST /api/auth/code/check {code}
///
/// What a code is for: `{kind: "invite"}`, or `{kind: "reset", username}`, whose password it sets.
/// Uses nothing up. 404 `invalid`, 410 `used` or `expired`, 429 `busy` past the limits.
pub async fn check(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Json<Value>> {
    count_try(&state, &headers, peer)?;
    let mut conn = state.db.acquire().await?;
    let code = found(&state, &mut conn, &body.code).await?;
    Ok(Json(match code.purpose {
        Purpose::Invite { .. } => json!({ "kind": "invite" }),
        Purpose::Reset { user_id } => {
            let username: String = sqlx::query_scalar(r#"SELECT username FROM "user" WHERE id = ?"#)
                .bind(user_id)
                .fetch_one(&mut *conn)
                .await?;
            json!({ "kind": "reset", "username": username })
        }
    }))
}

/// POST /api/auth/code/join {code, username, salt, kdf, authKey}
///
/// Makes an account with an invite, and signs it in as `password/login` does: `{user, token,
/// vault}` with the session cookie. It joins the server the invite is for; the server's own first
/// code founds one instead, which it owns. 400 for a username that isn't one, 409 `username_taken`
/// for one someone has (however its letters are cased), and the code still works then; otherwise as
/// `check`. A reset code is no invite: 404.
pub async fn join(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Response> {
    count_try(&state, &headers, peer)?;
    let new = password::new_password(&body.salt, &body.kdf, &body.auth_key)?;
    let username = body.username.as_str().unwrap_or_default().trim();
    crate::validation::validate_username(username).map_err(AppError::bad_request)?;

    // One writer at a time: of two using one code, or taking one name, at once, one is told no.
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let code = found(&state, &mut tx, &body.code).await?;
    let Purpose::Invite { server_id } = code.purpose else {
        return Err(refused(&Refusal::Unknown));
    };
    if provision::username_owner(&mut tx, username).await?.is_some() {
        return Err(AppError::refused(StatusCode::CONFLICT, "username_taken", "Someone has that username. Choose another."));
    }
    let user_id = provision::create_account(&mut tx, username).await?;
    accounts::first_password(&mut tx, &user_id, &new).await?;
    let (server_id, role) = provision::join_server(&mut tx, &user_id, server_id).await?;
    if role == "owner" {
        provision::create_lobby(&mut tx, &server_id).await?;
    }
    if !account_codes::spend(&mut tx, &code.id, &user_id).await? {
        return Err(refused(&Refusal::Used));
    }
    let vault = accounts::vault(&mut tx, &user_id).await?;
    let session = password::open_session(&state, &mut tx, &user_id).await?;
    tx.commit().await?;

    tracing::info!("{username} ({user_id}) joined as {role}");
    state
        .gateway
        .broadcast_all(&ServerEvent::MemberJoined {
            server_id,
            user_id: user_id.clone(),
            username: username.to_string(),
            image: None,
            role: role.to_string(),
        })
        .await;
    password::signed_in(&session, &vault)
}

/// POST /api/auth/code/reset {code, salt, kdf, authKey}
///
/// Sets the password of the account a reset code is for, and signs it in as `password/login` does.
/// The old password's vault is dropped, its epoch goes up, and every session of the account ends
/// (accounts::replace_password): the account's computers keep the message keys they hold, and move
/// them to the new password as it is entered on them. As `check` otherwise; an invite is no reset
/// code: 404.
pub async fn reset(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<Fields>,
) -> AppResult<Response> {
    count_try(&state, &headers, peer)?;
    let new = password::new_password(&body.salt, &body.kdf, &body.auth_key)?;
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let code = found(&state, &mut tx, &body.code).await?;
    let Purpose::Reset { user_id } = code.purpose else {
        return Err(refused(&Refusal::Unknown));
    };
    let (_, ended) = accounts::replace_password(&mut tx, &user_id, &new, "").await?;
    if !account_codes::spend(&mut tx, &code.id, &user_id).await? {
        return Err(refused(&Refusal::Used));
    }
    let vault = accounts::vault(&mut tx, &user_id).await?;
    let session = password::open_session(&state, &mut tx, &user_id).await?;
    tx.commit().await?;
    state.gateway.close_sessions(&ended).await;
    tracing::info!("{user_id}'s password was set with a code: {} session(s) ended", ended.len());
    password::signed_in(&session, &vault)
}
