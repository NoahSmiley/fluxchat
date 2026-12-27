//! Made-up passwords' keys as the apps derive them (src/lib/password/derive.ts), and accounts that
//! have them. No test needs a real derivation: the server never sees what a key came from.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use flux_server::accounts::{self, Kdf, NewPassword};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

/// The Argon2id parameters the apps make a new password with.
pub fn issued_kdf() -> Value {
    json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1 })
}

/// An authKey as apps derive them: 32 bytes, base64url (here from `password`, any text).
pub fn auth_key(password: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(password.as_bytes()))
}

/// A salt: 16 bytes, base64url.
pub fn salt(n: u8) -> String {
    URL_SAFE_NO_PAD.encode([n; 16])
}

/// A DM vault as apps seal them: `v1.`, a 12-byte IV and the 48 bytes of a sealed 32-byte key.
pub fn dm_vault(n: u8) -> String {
    format!("v1.{}.{}", URL_SAFE_NO_PAD.encode([n; 12]), URL_SAFE_NO_PAD.encode([n; 48]))
}

/// What an app sends to set the password `password`: its salt, cost and authKey.
pub fn new_password(password: &str) -> Value {
    json!({ "salt": salt(password.len() as u8), "kdf": issued_kdf(), "authKey": auth_key(password) })
}

/// Gives the user, who has none, the password `password`.
pub async fn give_password(pool: &SqlitePool, user_id: &str, password: &str) {
    let new = NewPassword {
        auth_key: auth_key(password),
        salt: salt(password.len() as u8),
        kdf: Kdf::read(&issued_kdf()).unwrap(),
    };
    accounts::first_password(&mut pool.acquire().await.unwrap(), user_id, &new).await.unwrap();
}

/// A signed-in user whose password is their username: `(user_id, session_token)`.
pub async fn user_with_password(pool: &SqlitePool, username: &str) -> (String, String) {
    let (user_id, token) = super::create_test_user(pool, username).await;
    give_password(pool, &user_id, username).await;
    (user_id, token)
}
