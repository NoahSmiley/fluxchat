//! A stand-in for Athion's `/api/auth/flux/*`, what the Flux server relays the Athion password's
//! routes to (crates/server/src/routes/auth/password.rs), with the bodies of the round 8 contract:
//! accounts with a fluxKey (`authKey`), athion.me's verifier, a salt, a DM vault and its epoch (the
//! times the vault was dropped), and members who joined with a setup code and have no password yet.
//! It answers only Flux's app secret, as Athion does, and refuses (400) a key check that doesn't
//! name the Flux session (`session`), and a password set through Flux that sends a vault or
//! athion.me's key hash (`webKeyHash`): such a password sets only Flux's verifier and clears
//! athion.me's.
//!
//! The Flux server must never send Athion a password, but for the one `password` an account from
//! before sends to `upgrade`: the fake records any other request with a field named `password` (or
//! `...Password`) anywhere in it, or with PASSWORD in its text, and anything besides that one field
//! on `upgrade`; the test that drives it fails when its `Athion` goes away (or at
//! `assert_no_password`).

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

/// The SHA-256 of `value`, hex.
pub fn token_hash(value: &str) -> String {
    Sha256::digest(value.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// What an app sends to choose its first password with the setup code's token `token`: hex
/// SHA-256 of it.
pub fn credential(token: &str) -> String {
    token_hash(token)
}

/// What an app sends at a code's redemption, and Athion keeps: hex SHA-256 of the credential.
pub fn commitment(token: &str) -> String {
    token_hash(&credential(token))
}

/// What Athion knows a Flux session by: base64url of the SHA-256 of its token.
pub fn session_id(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

/// A webKeyHash as athion.me's pages make them (43 characters of base64url), here from `seed`.
pub fn web_key_hash(seed: &str) -> String {
    auth_key(&format!("web:{seed}"))
}

#[derive(Clone, Debug)]
pub struct Account {
    pub id: String,
    pub email: String,
    pub username: String,
    pub display_name: String,
    /// None for an account not upgraded yet (from before: its `old_password` moves it over).
    pub auth_key: Option<String>,
    /// The password an account from before has (Athion's bcrypt hash of it), until it moves over.
    pub old_password: Option<String>,
    pub salt: String,
    pub kdf: Value,
    pub dm_vault: Option<String>,
    pub epoch: u64,
    /// The commitment a setup code's redemption registered (no password yet; commitment()).
    pub password_token: Option<String>,
    /// athion.me's verifier (here the key hash it was set from): None once a password was set
    /// through Flux, until an emailed link sets it again.
    pub web_key_hash: Option<String>,
    /// No password of any kind (Athion's "none": added by the owner, joined with a setup code);
    /// false for one from before (auth_key None, a bcrypt hash at Athion). Choosing one ends it.
    pub no_password: bool,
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
            old_password: None,
            salt: salt(username.len() as u8),
            kdf: issued_kdf(),
            dm_vault: None,
            epoch: 0,
            password_token: None,
            web_key_hash: Some(web_key_hash(username)),
            no_password: false,
        }
    }

    /// An account from before `username@test.com`: a bcrypt hash of `old_password` at Athion, no
    /// keys, no vault.
    pub fn from_before(username: &str, old_password: &str) -> Self {
        Self { auth_key: None, web_key_hash: None, old_password: Some(old_password.to_string()), ..Self::new(username) }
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

/// A refusal that names the vault's epoch.
fn refuse_at(reason: &str, epoch: u64) -> (StatusCode, Json<Value>) {
    (StatusCode::CONFLICT, Json(json!({ "error": "refused", "reason": reason, "epoch": epoch })))
}

/// Whether `value` is 43 characters of base64url: a session id, a key hash.
fn is_43(value: &Value) -> bool {
    value.as_str().is_some_and(|s| s.len() == 43 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
}

impl Shared {
    fn by_login(&mut self, login: &str) -> Option<&mut Account> {
        let login = login.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}').to_lowercase();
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
        let signed_in_upgrade = route == "upgrade" && body.get("email").is_some();
        if (matches!(route, "confirm" | "vault" | "vault-replace" | "password") || signed_in_upgrade) && !is_43(&body["session"]) {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "A key check names its Flux session" })));
        }
        // A sealed computer is named by its device (round 9), and only a sealed one; `proven` and
        // `sealed` are only ever true.
        let device_ok = match body.get("device") {
            None => body["sealed"] != json!(true),
            Some(device) => is_43(device) && body["sealed"] == json!(true),
        };
        let flags_ok = ["proven", "sealed"].iter().all(|flag| body.get(*flag).is_none_or(|v| *v == json!(true)));
        if !device_ok || !flags_ok {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Not a session as Flux names one" })));
        }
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
            // An account from before moves over with the password it has: both verifiers from
            // the keys sent, the vault dropped, the epoch up by one. Anything else is a wrong
            // password (an account that moved over already too).
            "upgrade" => {
                if !is_43(&body["webKeyHash"]) || !is_43(&body["authKey"]) {
                    return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Not an upgrade" })));
                }
                let password = key("password");
                let account = if signed_in_upgrade {
                    self.by_email(&body["email"])
                } else {
                    self.by_login(body["login"].as_str().unwrap_or_default())
                };
                match account {
                    Some(account) if account.auth_key.is_none() && account.old_password.is_some() && account.old_password == password => {
                        account.old_password = None;
                        account.auth_key = key("authKey");
                        account.web_key_hash = key("webKeyHash");
                        account.salt = key("salt").unwrap_or_default();
                        account.kdf = body["kdf"].clone();
                        account.dm_vault = None;
                        account.epoch += 1;
                        ok(json!({
                            "member": {
                                "id": account.id, "email": account.email,
                                "displayName": account.display_name, "username": account.username,
                            },
                            "vault": vault_of(account),
                        }))
                    }
                    _ => invalid(),
                }
            }
            "confirm" => match self.by_email(&body["email"]) {
                Some(account) if account.auth_key.is_some() && account.auth_key == key("authKey") => {
                    ok(json!({ "vault": vault_of(account) }))
                }
                // From before, as Athion answers it: no key checks out until it moves over.
                Some(account) if account.old_password.is_some() => refuse(StatusCode::CONFLICT, "upgrade"),
                _ => invalid(),
            },
            "vault" => match self.by_email(&body["email"]) {
                Some(account) if account.auth_key.is_some() && account.auth_key == key("authKey") => {
                    if body["epoch"].as_u64() != Some(account.epoch) {
                        return refuse_at("epoch", account.epoch);
                    }
                    if account.dm_vault.is_some() {
                        return refuse_at("exists", account.epoch);
                    }
                    account.dm_vault = key("dmVault");
                    ok(json!({ "epoch": account.epoch }))
                }
                _ => invalid(),
            },
            // A compare-and-swap on the vault: the epoch stays.
            "vault-replace" => match self.by_email(&body["email"]) {
                Some(account) if account.auth_key.is_some() && account.auth_key == key("authKey") => {
                    if account.dm_vault.is_none() || account.dm_vault != key("current") {
                        return refuse_at("changed", account.epoch);
                    }
                    account.dm_vault = key("dmVault");
                    ok(json!({ "epoch": account.epoch }))
                }
                _ => invalid(),
            },
            // Flux's verifier from the new key, athion.me's cleared; the vault dropped, the epoch
            // up by one.
            "password" => match self.by_email(&body["email"]) {
                Some(account) if account.auth_key.is_some() && account.auth_key == key("oldAuthKey") => {
                    if body.get("dmVault").is_some() || body.get("webKeyHash").is_some() {
                        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Not a password change" })));
                    }
                    account.auth_key = key("authKey");
                    account.web_key_hash = None;
                    account.salt = key("salt").unwrap_or_default();
                    account.kdf = body["kdf"].clone();
                    account.dm_vault = None;
                    account.epoch += 1;
                    ok(json!({ "epoch": account.epoch }))
                }
                _ => invalid(),
            },
            // The credential, whose SHA-256 is the commitment kept; once.
            "first-password" => {
                let commitment = key("passwordToken").map(|credential| token_hash(&credential));
                let email = key("email");
                let Some(account) = self.accounts.iter_mut().find(|a| a.password_token.is_some() && a.password_token == commitment && Some(&a.email) == email.as_ref()) else {
                    return refuse(StatusCode::GONE, "invalid");
                };
                if account.auth_key.is_some() {
                    return refuse(StatusCode::CONFLICT, "has_password");
                }
                if body.get("webKeyHash").is_some() {
                    return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Not from Flux" })));
                }
                account.password_token = None;
                account.no_password = false;
                account.auth_key = key("authKey");
                account.web_key_hash = None;
                account.salt = key("salt").unwrap_or_default();
                account.kdf = body["kdf"].clone();
                ok(json!({ "member": { "id": account.id, "email": account.email, "displayName": account.display_name, "username": account.username } }))
            }
            // An email it doesn't know looks like an account with a password and no vault yet.
            "vault-status" => match self.by_email(&body["email"]) {
                Some(account) => ok(json!({ "epoch": account.epoch, "vault": account.dm_vault.is_some(), "noPassword": account.no_password })),
                None => ok(json!({ "epoch": 0, "vault": false, "noPassword": false })),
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
                        let body: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
                        // The one password allowed: an account from before's, to `upgrade`. The
                        // rest of that request is checked as any other is.
                        let mut rest = body.clone();
                        if route == "upgrade" {
                            if let Some(fields) = rest.as_object_mut() {
                                fields.remove("password");
                            }
                        }
                        let text = if route == "upgrade" { rest.to_string() } else { String::from_utf8_lossy(&raw).to_string() };
                        let mut found = Vec::new();
                        password_fields(&rest, &route, &mut found);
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
