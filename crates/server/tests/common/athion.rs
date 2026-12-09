//! A stand-in for Athion's `/api/auth/flux/*`, what the Flux server relays the Athion password's
//! routes to (crates/server/src/routes/auth/password.rs): accounts with an authKey, a salt, a DM
//! vault and its epoch, and members who joined with a setup code and have no password yet. It
//! answers only Flux's app secret, as Athion does.
//!
//! The Flux server must never send Athion a password: the fake records any request with a field
//! named `password` (or `...Password`) anywhere in it, or with PASSWORD in its text, and the test
//! that drives it fails when its `Athion` goes away (or at `assert_no_password`).

use axum::{
    body::Bytes,
    extract::Path,
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};

/// The password the tests' apps would derive from. It never travels: tests put it in requests to
/// the Flux server as a careless app might, and the fake fails if it arrives.
pub const PASSWORD: &str = "correct horse battery staple";

/// The Argon2id parameters Athion issues for new passwords.
pub fn issued_kdf() -> Value {
    json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1 })
}

/// An authKey as apps derive them: 32 bytes, base64url (here from `seed`).
pub fn auth_key(seed: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(seed.as_bytes()))
}

/// A salt: 16 bytes, base64url.
pub fn salt(n: u8) -> String {
    URL_SAFE_NO_PAD.encode([n; 16])
}

/// A DM vault as apps seal them: `v1.`, a 12-byte IV and the 48 bytes of a sealed 32-byte key.
pub fn dm_vault(n: u8) -> String {
    format!("v1.{}.{}", URL_SAFE_NO_PAD.encode([n; 12]), URL_SAFE_NO_PAD.encode([n; 48]))
}

/// The SHA-256 (hex) of a password token, as apps send it and Athion keeps it.
pub fn token_hash(token: &str) -> String {
    Sha256::digest(token.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Clone, Debug)]
pub struct Account {
    pub id: String,
    pub email: String,
    pub username: String,
    pub display_name: String,
    /// None for an account not upgraded yet (signs in with its old password on athion.me only).
    pub auth_key: Option<String>,
    pub salt: String,
    pub kdf: Value,
    pub dm_vault: Option<String>,
    pub epoch: u64,
    /// The hash of the password token a setup code's redemption registered (no password yet).
    pub password_token: Option<String>,
}

impl Account {
    /// An upgraded account `username@test.com` whose authKey is `auth_key(username)`, no vault.
    pub fn new(username: &str) -> Self {
        Self {
            id: format!("athion-{username}"),
            email: format!("{username}@test.com"),
            username: username.to_string(),
            display_name: format!("{username}-display"),
            auth_key: Some(auth_key(username)),
            salt: salt(username.len() as u8),
            kdf: issued_kdf(),
            dm_vault: None,
            epoch: 0,
            password_token: None,
        }
    }
}

#[derive(Default)]
struct Shared {
    accounts: Vec<Account>,
    /// Every request that carried the app secret, by route, as it came.
    requests: Vec<(String, Value)>,
    /// What every route answers instead, while set: Athion's limits, an outage, a bad answer.
    answer_with: Option<(StatusCode, Value)>,
    /// What gave a password away.
    leaks: Vec<String>,
}

/// The fake, as the test holds it. Not Clone: when the test's one is dropped, it checks no
/// password ever arrived.
pub struct Athion {
    shared: Arc<Mutex<Shared>>,
    pub url: String,
}

impl Drop for Athion {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            self.assert_no_password();
        }
    }
}

/// Field names that are (or hold) a password: `password`, `oldPassword`, `newPassword`... but not
/// `passwordToken`.
fn password_fields(value: &Value, at: &str, found: &mut Vec<String>) {
    match value {
        Value::Object(fields) => {
            for (name, inner) in fields {
                if name.to_lowercase().ends_with("password") {
                    found.push(format!("{at}.{name}"));
                }
                password_fields(inner, &format!("{at}.{name}"), found);
            }
        }
        Value::Array(items) => items.iter().for_each(|item| password_fields(item, at, found)),
        _ => {}
    }
}

fn from_flux(headers: &HeaderMap) -> bool {
    headers.get("authorization").and_then(|v| v.to_str().ok())
        == Some(&format!("Bearer {}", super::ATHION_APP_SECRET))
}

fn refuse(status: StatusCode, reason: &str) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": "refused", "reason": reason })))
}

fn vault_of(account: &Account) -> Value {
    json!({ "dmVault": account.dm_vault, "epoch": account.epoch })
}

impl Shared {
    fn by_login(&mut self, login: &str) -> Option<&mut Account> {
        let login = login.trim().to_lowercase();
        self.accounts.iter_mut().find(|a| a.email == login || a.username.to_lowercase() == login)
    }

    fn by_email(&mut self, email: &Value) -> Option<&mut Account> {
        let email = email.as_str().unwrap_or_default().trim().to_lowercase();
        self.accounts.iter_mut().find(|a| a.email == email)
    }

    /// Athion's answer to `route`.
    fn answer(&mut self, route: &str, body: &Value) -> (StatusCode, Json<Value>) {
        let ok = |answer: Value| (StatusCode::OK, Json(answer));
        let invalid = || refuse(StatusCode::UNAUTHORIZED, "invalid");
        let key = |name: &str| body[name].as_str().map(str::to_string);
        match route {
            "prelogin" => match self.by_login(body["login"].as_str().unwrap_or_default()) {
                Some(account) => ok(json!({ "salt": account.salt, "kdf": account.kdf })),
                // Unknown: a salt made from the login, so the answer doesn't say there is none.
                None => ok(json!({ "salt": salt(body["login"].as_str().unwrap_or_default().len() as u8 + 100), "kdf": issued_kdf() })),
            },
            "login" => match self.by_login(body["login"].as_str().unwrap_or_default()) {
                Some(account) if account.auth_key.is_some() => {
                    if account.auth_key != key("authKey") {
                        return invalid();
                    }
                    ok(json!({
                        "member": {
                            "id": account.id, "email": account.email,
                            "displayName": account.display_name, "username": account.username,
                        },
                        "vault": vault_of(account),
                    }))
                }
                // Not upgraded, or unknown: they look the same.
                _ => refuse(StatusCode::CONFLICT, "upgrade"),
            },
            "confirm" => match self.by_email(&body["email"]) {
                Some(account) if account.auth_key.is_some() && account.auth_key == key("authKey") => {
                    ok(json!({ "vault": vault_of(account) }))
                }
                _ => invalid(),
            },
            "vault" => match self.by_email(&body["email"]) {
                Some(account) if account.auth_key.is_some() && account.auth_key == key("authKey") => {
                    if body["epoch"].as_u64() != Some(account.epoch) {
                        return refuse(StatusCode::CONFLICT, "epoch");
                    }
                    if account.dm_vault.is_some() {
                        return refuse(StatusCode::CONFLICT, "exists");
                    }
                    account.dm_vault = key("dmVault");
                    ok(json!({ "epoch": account.epoch }))
                }
                _ => invalid(),
            },
            "password" => match self.by_email(&body["email"]) {
                Some(account) if account.auth_key.is_some() && account.auth_key == key("oldAuthKey") => {
                    if account.dm_vault.is_some() && body["dmVault"].is_null() {
                        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "The vault is required" })));
                    }
                    account.auth_key = key("authKey");
                    account.salt = key("salt").unwrap_or_default();
                    account.kdf = body["kdf"].clone();
                    if let Some(sealed) = key("dmVault") {
                        account.dm_vault = Some(sealed);
                    }
                    ok(json!({}))
                }
                _ => invalid(),
            },
            "first-password" => {
                let token = key("passwordToken");
                let email = key("email");
                let Some(account) = self.accounts.iter_mut().find(|a| a.password_token.is_some() && a.password_token == token && Some(&a.email) == email.as_ref()) else {
                    return refuse(StatusCode::GONE, "invalid");
                };
                if account.auth_key.is_some() {
                    return refuse(StatusCode::CONFLICT, "has_password");
                }
                account.auth_key = key("authKey");
                account.salt = key("salt").unwrap_or_default();
                account.kdf = body["kdf"].clone();
                ok(json!({ "member": { "id": account.id, "email": account.email, "displayName": account.display_name, "username": account.username } }))
            }
            "vault-status" => match self.by_email(&body["email"]) {
                Some(account) => ok(json!({ "epoch": account.epoch, "vault": account.dm_vault.is_some() })),
                None => refuse(StatusCode::NOT_FOUND, "unknown"),
            },
            _ => (StatusCode::NOT_FOUND, Json(json!({ "error": "not found" }))),
        }
    }
}

impl Athion {
    /// The fake, listening on an ephemeral port, with `accounts`.
    pub async fn serve(accounts: Vec<Account>) -> Self {
        Self::serve_with(accounts, Router::new()).await
    }

    /// The fake with `extra` routes besides (Athion's other APIs, as a test fakes them).
    pub async fn serve_with(accounts: Vec<Account>, extra: Router) -> Self {
        let shared = Arc::new(Mutex::new(Shared { accounts, ..Shared::default() }));
        let handler = shared.clone();
        let app = Router::new()
            .route(
                "/api/auth/flux/{route}",
                post(move |Path(route): Path<String>, headers: HeaderMap, raw: Bytes| {
                    let answer = {
                        let mut shared = handler.lock().unwrap();
                        let text = String::from_utf8_lossy(&raw).to_string();
                        let body: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
                        let mut found = Vec::new();
                        password_fields(&body, &route, &mut found);
                        if text.contains(PASSWORD) {
                            found.push(format!("{route}: the password's text"));
                        }
                        shared.leaks.extend(found);
                        if !from_flux(&headers) {
                            (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Only the app's own server can ask." })))
                        } else {
                            shared.requests.push((route.clone(), body.clone()));
                            match shared.answer_with.clone() {
                                Some((status, answer)) => (status, Json(answer)),
                                None => shared.answer(&route, &body),
                            }
                        }
                    };
                    async move { answer }
                }),
            )
            .merge(extra);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { shared, url }
    }

    /// The account with `email`, as Athion has it now.
    pub fn account(&self, email: &str) -> Account {
        self.shared.lock().unwrap().accounts.iter().find(|a| a.email == email).cloned().expect("an account")
    }

    /// Changes the account with `email`.
    pub fn update(&self, email: &str, change: impl FnOnce(&mut Account)) {
        let mut shared = self.shared.lock().unwrap();
        change(shared.accounts.iter_mut().find(|a| a.email == email).expect("an account"));
    }

    /// A reset by email of the account with `email`, as Athion does one: a new password (its
    /// authKey from `new_password`), the vault cleared and the epoch bumped.
    pub fn reset_by_email(&self, email: &str, new_password: &str) {
        self.update(email, |account| {
            account.auth_key = Some(auth_key(new_password));
            account.dm_vault = None;
            account.epoch += 1;
        });
    }

    /// Every route answers `status` with `body` from now on (None: as Athion would again).
    pub fn answer_with(&self, answer: Option<(StatusCode, Value)>) {
        self.shared.lock().unwrap().answer_with = answer;
    }

    /// The requests that came with the app secret, by route, in order.
    pub fn requests(&self) -> Vec<(String, Value)> {
        self.shared.lock().unwrap().requests.clone()
    }

    /// How many requests came to `route`.
    pub fn asked(&self, route: &str) -> usize {
        self.requests().iter().filter(|(r, _)| r == route).count()
    }

    /// What gave a password away so far, forgotten from here on.
    pub fn take_leaks(&self) -> Vec<String> {
        std::mem::take(&mut self.shared.lock().unwrap().leaks)
    }

    pub fn assert_no_password(&self) {
        let leaks = self.shared.lock().unwrap().leaks.clone();
        assert!(leaks.is_empty(), "the Flux server sent Athion a password: {leaks:?}");
    }
}
