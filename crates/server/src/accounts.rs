//! Accounts' passwords, kept by this server (docs/ARCHITECTURE.md, "Authentication"). The app
//! derives everything from the password itself (Argon2id, then HKDF: src/lib/password/derive.ts),
//! so a password never comes here. What does, per account (the `credentials` table):
//!
//! - the salt and the Argon2id cost it is derived with, which prelogin hands to whoever asks;
//! - a verifier of its `authKey`, the SHA-256 of it. A fast hash is enough: the key is 32 bytes
//!   out of Argon2id, so guessing a password from a stolen verifier costs a whole Argon2id run
//!   (64 MiB and three passes at the least) for each guess, whatever hashes the result;
//! - the DM vault: the key that opens the account's DM key backup, sealed by the app with the
//!   password's other key, which never comes here. This server can't open it.
//!
//! The vault's epoch (`user.vault_epoch`) counts the times the vault was dropped, which a new
//! password does (changed by its owner, or set with a reset code: crate::account_codes).

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;

/// The Argon2id parameters (m in KiB, t, p) every client keeps to, lowest and highest: lower ones
/// would make the authKey cheap to guess from, higher ones are a denial of service.
const KDF_FLOOR: Kdf = Kdf { m: 65_536, t: 3, p: 1 };
const KDF_CEILING: Kdf = Kdf { m: 1_048_576, t: 10, p: 4 };
/// What the apps derive a new password with (src/lib/password/derive.ts, ISSUED_KDF), and so what
/// a login nobody has is answered with.
const KDF_ISSUED: Kdf = Kdf { m: 131_072, t: 3, p: 1 };

/// Argon2id's cost: memory in KiB, passes, lanes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::FromRow)]
pub struct Kdf {
    #[sqlx(rename = "kdf_m")]
    pub m: u32,
    #[sqlx(rename = "kdf_t")]
    pub t: u32,
    #[sqlx(rename = "kdf_p")]
    pub p: u32,
}

impl Kdf {
    /// The parameters in `value`, if they are exactly `{alg: "argon2id", m, t, p}` with whole
    /// numbers within the floor and ceiling.
    pub fn read(value: &Value) -> Option<Self> {
        let fields = value.as_object().filter(|o| o.len() == 4 && o.get("alg") == Some(&json!("argon2id")))?;
        let number = |name: &str, low: u32, high: u32| {
            let n = u32::try_from(fields.get(name)?.as_u64()?).ok()?;
            (low..=high).contains(&n).then_some(n)
        };
        Some(Self {
            m: number("m", KDF_FLOOR.m, KDF_CEILING.m)?,
            t: number("t", KDF_FLOOR.t, KDF_CEILING.t)?,
            p: number("p", KDF_FLOOR.p, KDF_CEILING.p)?,
        })
    }

    pub fn json(&self) -> Value {
        json!({ "alg": "argon2id", "m": self.m, "t": self.t, "p": self.p })
    }
}

/// What an app sends to set a password: the key it derived, and the salt and cost it derived it with.
pub struct NewPassword {
    pub auth_key: String,
    pub salt: String,
    pub kdf: Kdf,
}

/// An account's DM vault: as the app sealed it, if it has one, and its epoch.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct Vault {
    pub dm_vault: Option<String>,
    pub epoch: i64,
}

impl Vault {
    pub fn json(&self) -> Value {
        json!({ "dmVault": self.dm_vault, "epoch": self.epoch })
    }
}

/// What came of writing a vault; each with the epoch it is at.
#[derive(Debug, PartialEq, Eq)]
pub enum VaultWrite {
    Kept(i64),
    /// There is one already.
    Exists(i64),
    /// The vault was dropped since the epoch the app named.
    Epoch(i64),
    /// The vault isn't the one the app read any more.
    Changed(i64),
}

fn verifier(auth_key: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(format!("flux-auth-verifier-v1:{auth_key}").as_bytes()))
}

/// Whether `a` is `b`, taking as long wherever they differ.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |differs, (x, y)| differs | (x ^ y)) == 0
}

/// 32 random bytes in base64url, from the system's generator (as crate::auth's session tokens).
fn random_secret() -> String {
    let mut hash = Sha256::new();
    for _ in 0..4 {
        hash.update(uuid::Uuid::new_v4().as_bytes());
    }
    URL_SAFE_NO_PAD.encode(hash.finalize())
}

/// This community's own secret, made the first time it is asked for. It is kept in the database
/// (so every copy of it answers alike) and never leaves the server.
pub(crate) async fn server_secret(conn: &mut SqliteConnection) -> sqlx::Result<String> {
    let kept: Option<String> = sqlx::query_scalar("SELECT value FROM server_secrets WHERE name = 'accounts'")
        .fetch_optional(&mut *conn)
        .await?;
    if let Some(secret) = kept {
        return Ok(secret);
    }
    sqlx::query("INSERT OR IGNORE INTO server_secrets (name, value) VALUES ('accounts', ?)")
        .bind(random_secret())
        .execute(&mut *conn)
        .await?;
    sqlx::query_scalar("SELECT value FROM server_secrets WHERE name = 'accounts'").fetch_one(conn).await
}

/// The account a login names: a username, however its letters are cased, or the account's address
/// (`user.email`), which its own computers use since it stays when the username changes. `login`
/// is lowercase already.
pub async fn find_login(conn: &mut SqliteConnection, login: &str) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar(
        r#"SELECT id FROM "user" WHERE LOWER(username) = ?1 OR LOWER(email) = ?1
           ORDER BY LOWER(username) = ?1 DESC, createdAt LIMIT 1"#,
    )
    .bind(login)
    .fetch_optional(conn)
    .await
}

/// The salt and cost to derive with for `login`. One nobody has (or that has no password) is
/// answered as well, always with the same salt for the same login, so this says nothing of who has
/// an account.
pub async fn prelogin(conn: &mut SqliteConnection, login: &str) -> sqlx::Result<(String, Kdf)> {
    let secret = server_secret(conn).await?;
    let made_up = Sha256::digest(format!("{secret}:salt:{login}").as_bytes());
    let known: Option<(String, u32, u32, u32)> = match find_login(conn, login).await? {
        Some(user_id) => {
            sqlx::query_as("SELECT salt, kdf_m, kdf_t, kdf_p FROM credentials WHERE user_id = ?")
                .bind(user_id)
                .fetch_optional(conn)
                .await?
        }
        None => None,
    };
    Ok(match known {
        Some((salt, m, t, p)) => (salt, Kdf { m, t, p }),
        None => (URL_SAFE_NO_PAD.encode(&made_up[..16]), KDF_ISSUED),
    })
}

/// The account's vault if `auth_key` is its password's; None if it isn't, or it has no password.
pub async fn check(conn: &mut SqliteConnection, user_id: &str, auth_key: &str) -> sqlx::Result<Option<Vault>> {
    let sent = verifier(auth_key);
    let kept: Option<String> = sqlx::query_scalar("SELECT verifier FROM credentials WHERE user_id = ?")
        .bind(user_id)
        .fetch_optional(&mut *conn)
        .await?;
    match kept {
        Some(kept) if same(&kept, &sent) => vault(conn, user_id).await.map(Some),
        _ => Ok(None),
    }
}

/// The account's vault, whoever asks.
pub async fn vault(conn: &mut SqliteConnection, user_id: &str) -> sqlx::Result<Vault> {
    sqlx::query_as(
        r#"SELECT c.dm_vault, u.vault_epoch AS epoch FROM "user" u
           LEFT JOIN credentials c ON c.user_id = u.id WHERE u.id = ?"#,
    )
    .bind(user_id)
    .fetch_one(conn)
    .await
}

/// Whether anyone here has a password yet.
pub async fn any_password(conn: &mut SqliteConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM credentials)").fetch_one(conn).await
}

/// The first password of an account just made.
pub async fn first_password(conn: &mut SqliteConnection, user_id: &str, new: &NewPassword) -> sqlx::Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO credentials (user_id, verifier, salt, kdf_m, kdf_t, kdf_p, dm_vault, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
    )
    .bind(user_id)
    .bind(verifier(&new.auth_key))
    .bind(&new.salt)
    .bind(new.kdf.m)
    .bind(new.kdf.t)
    .bind(new.kdf.p)
    .bind(&now)
    .bind(&now)
    .execute(conn)
    .await?;
    Ok(())
}

/// A new password in place of the account's: the vault, which only the old one opens, is dropped,
/// its epoch goes up, and every session of the account ends but `keep` ("" for none). The new
/// epoch, and the ended sessions' tokens, whose connections are to be closed once this is committed.
pub async fn replace_password(
    conn: &mut SqliteConnection,
    user_id: &str,
    new: &NewPassword,
    keep: &str,
) -> sqlx::Result<(i64, Vec<String>)> {
    sqlx::query("DELETE FROM credentials WHERE user_id = ?").bind(user_id).execute(&mut *conn).await?;
    first_password(&mut *conn, user_id, new).await?;
    let epoch = sqlx::query_scalar(r#"UPDATE "user" SET vault_epoch = vault_epoch + 1 WHERE id = ? RETURNING vault_epoch"#)
        .bind(user_id)
        .fetch_one(&mut *conn)
        .await?;
    let ended = crate::routes::keys::sign_out_others(conn, user_id, keep).await?;
    Ok((epoch, ended))
}

/// Keeps the account's first vault, made at `epoch`; only where there is none. Within a
/// transaction, as the rest of what changes a vault.
pub async fn keep_vault(conn: &mut SqliteConnection, user_id: &str, sealed: &str, epoch: i64) -> sqlx::Result<VaultWrite> {
    let now = vault(conn, user_id).await?;
    if now.epoch != epoch {
        return Ok(VaultWrite::Epoch(now.epoch));
    }
    if now.dm_vault.is_some() {
        return Ok(VaultWrite::Exists(now.epoch));
    }
    write_vault(conn, user_id, sealed).await?;
    Ok(VaultWrite::Kept(now.epoch))
}

/// Puts `sealed` in place of the account's vault, if that is still `current`. The epoch stays.
pub async fn replace_vault(conn: &mut SqliteConnection, user_id: &str, sealed: &str, current: &str) -> sqlx::Result<VaultWrite> {
    let now = vault(conn, user_id).await?;
    if now.dm_vault.as_deref() != Some(current) {
        return Ok(VaultWrite::Changed(now.epoch));
    }
    write_vault(conn, user_id, sealed).await?;
    Ok(VaultWrite::Kept(now.epoch))
}

async fn write_vault(conn: &mut SqliteConnection, user_id: &str, sealed: &str) -> sqlx::Result<()> {
    sqlx::query("UPDATE credentials SET dm_vault = ?, updated_at = ? WHERE user_id = ?")
        .bind(sealed)
        .bind(chrono::Utc::now().to_rfc3339())
        .bind(user_id)
        .execute(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argon2_parameters_are_kept_within_the_floor_and_ceiling() {
        let issued = json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1 });
        assert_eq!(Kdf::read(&issued), Some(KDF_ISSUED));
        assert_eq!(KDF_ISSUED.json(), issued);
        assert!(Kdf::read(&json!({ "alg": "argon2id", "m": 65_536, "t": 3, "p": 1 })).is_some());
        assert!(Kdf::read(&json!({ "alg": "argon2id", "m": 1_048_576, "t": 10, "p": 4 })).is_some());
        for weak_or_huge in [
            json!({ "alg": "argon2id", "m": 65_535, "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 2, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 0 }),
            json!({ "alg": "argon2id", "m": 1_048_577, "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 11, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 5 }),
            // Past a u32: not cut down to one that would pass.
            json!({ "alg": "argon2id", "m": 4_295_098_368u64, "t": 3, "p": 1 }),
            json!({ "alg": "argon2i", "m": 131_072, "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072.5, "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": "131072", "t": 3, "p": 1 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 3 }),
            json!({ "alg": "argon2id", "m": 131_072, "t": 3, "p": 1, "v": 19 }),
            json!(null),
        ] {
            assert_eq!(Kdf::read(&weak_or_huge), None, "{weak_or_huge}");
        }
    }

    #[test]
    fn a_verifier_is_its_keys_alone_and_doesnt_show_it() {
        let key = "A".repeat(43);
        assert_eq!(verifier(&key), verifier(&key));
        assert_ne!(verifier(&key), verifier(&"B".repeat(43)));
        assert!(!verifier(&key).contains("AAAA"));
        assert!(same("abc", "abc") && !same("abc", "abd") && !same("abc", "ab") && !same("", "a"));
    }

    #[test]
    fn secrets_are_32_bytes_and_differ() {
        let (a, b) = (random_secret(), random_secret());
        assert_eq!(a.len(), 43);
        assert_ne!(a, b);
    }
}
