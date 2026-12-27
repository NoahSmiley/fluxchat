//! One-use codes for accounts (docs/ARCHITECTURE.md, "Authentication"): 12 digits, good for
//! [`LIFE_DAYS`] days. An invite lets someone new make an account; a reset lets one person choose a
//! new password without the old one. Admins make them (routes::account_codes) and hand them over
//! however they like; the person types the code in Flux (routes::auth::codes).
//!
//! The digits are shown once, to whoever made the code. Kept is a hash of them, keyed with the
//! community's secret (crate::accounts::server_secret), so nobody reads a code off a list or a
//! query. It isn't a defence against a stolen database: a million million codes are quick to try
//! against a hash, and the sessions in the same file are worth more.
//!
//! A code is only as good as whoever made it: it works while they still have the role it took to
//! make it. The server makes codes itself in two cases, with no admin behind them: at start, while
//! nobody has a password yet ([`first`]), and when whoever runs it asks ([`for_username`]), which is
//! how an owner who forgot their password gets back in.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{Duration, Utc};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;

use crate::{accounts, membership};

pub const LIFE_DAYS: i64 = 7;
/// Used and expired codes stay listed this long after they end, and answer that they were used or
/// expired; then they go.
const LISTED_AFTER_DAYS: i64 = 7;

/// What a code is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Purpose {
    /// Someone new joins this server (None: they found the first one, as its owner).
    Invite { server_id: Option<String> },
    /// This account's password is set anew.
    Reset { user_id: String },
}

/// A code that works.
#[derive(Debug)]
pub struct Code {
    pub id: String,
    pub purpose: Purpose,
}

/// A code just made: the only time its digits are known.
#[derive(Debug)]
pub struct Made {
    pub id: String,
    pub digits: String,
    pub expires_at: String,
}

/// Why a code doesn't work.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    Unknown,
    Used,
    Expired,
}

/// Who a code is made by, and for what.
pub struct Order<'a> {
    pub purpose: Purpose,
    /// The server it is listed in.
    pub server_id: Option<&'a str>,
    /// None for the server's own.
    pub created_by: Option<&'a str>,
    /// What its maker wrote to tell it from the others.
    pub note: Option<&'a str>,
}

/// The 12 digits of a code as people type it: spaces and dashes don't count; anything else is no code.
pub fn read(input: &str) -> Option<String> {
    let digits: String = input.chars().filter(|c| !c.is_whitespace() && *c != '-').collect();
    (digits.len() == 12 && digits.bytes().all(|b| b.is_ascii_digit())).then_some(digits)
}

/// The digits as they are read out: "4829 1305 7612".
pub fn grouped(digits: &str) -> String {
    digits.as_bytes().chunks(4).map(String::from_utf8_lossy).collect::<Vec<_>>().join(" ")
}

/// Twelve digits from the system's random generator.
fn new_digits() -> String {
    let mut hash = Sha256::new();
    hash.update(uuid::Uuid::new_v4().as_bytes());
    hash.update(uuid::Uuid::new_v4().as_bytes());
    let bytes: [u8; 8] = hash.finalize()[..8].try_into().expect("eight bytes");
    format!("{:012}", u64::from_be_bytes(bytes) % 1_000_000_000_000)
}

async fn hashed(conn: &mut SqliteConnection, digits: &str) -> sqlx::Result<String> {
    let secret = accounts::server_secret(conn).await?;
    Ok(URL_SAFE_NO_PAD.encode(Sha256::digest(format!("{secret}:code:{digits}").as_bytes())))
}

/// Whether someone with `role` may have `target`'s password set anew: removal's rules (the owner
/// anyone's but their own, admins members'), since whoever holds the code can sign in as them.
pub fn may_reset(role: &str, target: &str) -> bool {
    matches!((role, target), ("owner", "admin" | "member") | ("admin", "member"))
}

/// Whether an admin or the owner (`role`) may cancel a code: any invite, and a reset they could have
/// made themselves (`target` is the role of whose password it sets, None if they left). An admin
/// can't stand in the way of the owner's own, or another admin's. The owner may cancel any.
pub fn may_cancel(role: &str, kind: &str, target: Option<&str>) -> bool {
    role == "owner" || (role == "admin" && (kind == "invite" || target.is_none_or(|target| may_reset(role, target))))
}

/// Takes away the unused codes that would set `user_id`'s password.
pub async fn drop_resets(conn: &mut SqliteConnection, user_id: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM account_codes WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL")
        .bind(user_id)
        .execute(conn)
        .await?;
    Ok(())
}

/// Makes a code. A reset replaces any the account still had open.
pub async fn make(conn: &mut SqliteConnection, order: Order<'_>) -> sqlx::Result<Made> {
    let now = Utc::now();
    sqlx::query("DELETE FROM account_codes WHERE expires_at < ?")
        .bind((now - Duration::days(LISTED_AFTER_DAYS)).to_rfc3339())
        .execute(&mut *conn)
        .await?;
    let (kind, user_id) = match &order.purpose {
        Purpose::Invite { .. } => ("invite", None),
        Purpose::Reset { user_id } => ("reset", Some(user_id.as_str())),
    };
    if let Some(user_id) = user_id {
        drop_resets(conn, user_id).await?;
    }
    let made = Made {
        id: uuid::Uuid::new_v4().to_string(),
        digits: new_digits(),
        expires_at: (now + Duration::days(LIFE_DAYS)).to_rfc3339(),
    };
    sqlx::query(
        "INSERT INTO account_codes (id, hash, kind, server_id, user_id, note, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&made.id)
    .bind(hashed(conn, &made.digits).await?)
    .bind(kind)
    .bind(order.server_id)
    .bind(user_id)
    .bind(order.note)
    .bind(order.created_by)
    .bind(now.to_rfc3339())
    .bind(&made.expires_at)
    .execute(conn)
    .await?;
    Ok(made)
}

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    kind: String,
    server_id: Option<String>,
    user_id: Option<String>,
    created_by: Option<String>,
    expires_at: String,
    used_at: Option<String>,
}

/// The code `digits` is, if it works now.
pub async fn find(conn: &mut SqliteConnection, digits: &str) -> sqlx::Result<Result<Code, Refusal>> {
    let row: Option<Row> = sqlx::query_as(
        "SELECT id, kind, server_id, user_id, created_by, expires_at, used_at FROM account_codes WHERE hash = ?",
    )
    .bind(hashed(conn, digits).await?)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(Err(Refusal::Unknown)) };
    if row.used_at.is_some() {
        return Ok(Err(Refusal::Used));
    }
    if row.expires_at <= Utc::now().to_rfc3339() {
        return Ok(Err(Refusal::Expired));
    }
    if let Some(maker) = &row.created_by {
        // Whoever made it must still be able to: an admin taken off (or gone) takes their codes along.
        let Some(server_id) = &row.server_id else { return Ok(Err(Refusal::Unknown)) };
        let maker = role(conn, maker, server_id).await?.unwrap_or_default();
        let still = match &row.user_id {
            Some(user_id) => may_reset(&maker, &role(conn, user_id, server_id).await?.unwrap_or_default()),
            None => membership::is_admin(&maker),
        };
        if !still {
            return Ok(Err(Refusal::Unknown));
        }
    }
    let purpose = match (row.kind.as_str(), row.user_id) {
        ("invite", None) => Purpose::Invite { server_id: row.server_id },
        ("reset", Some(user_id)) => Purpose::Reset { user_id },
        _ => return Ok(Err(Refusal::Unknown)),
    };
    Ok(Ok(Code { id: row.id, purpose }))
}

async fn role(conn: &mut SqliteConnection, user_id: &str, server_id: &str) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar("SELECT role FROM memberships WHERE user_id = ? AND server_id = ?")
        .bind(user_id)
        .bind(server_id)
        .fetch_optional(conn)
        .await
}

/// Uses the code up, for the account `user_id`. False if someone else just did.
pub async fn spend(conn: &mut SqliteConnection, id: &str, user_id: &str) -> sqlx::Result<bool> {
    let spent = sqlx::query("UPDATE account_codes SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL")
        .bind(Utc::now().to_rfc3339())
        .bind(user_id)
        .bind(id)
        .execute(conn)
        .await?;
    Ok(spent.rows_affected() == 1)
}

/// What the server's own code at start is for.
#[derive(Debug, PartialEq, Eq)]
pub enum First {
    /// Nobody is here: it makes the owner's account, and the server with it.
    Found,
    /// There is an owner, from before accounts had passwords here: it sets theirs.
    Owner(String),
}

/// While nobody has a password, so nobody can sign in to invite anyone: a code for the owner, for
/// the log (the server's own start only). Each start makes a new one, and the last one's stops working.
pub async fn first(conn: &mut SqliteConnection) -> sqlx::Result<Option<(Made, First)>> {
    if accounts::any_password(conn).await? {
        return Ok(None);
    }
    sqlx::query("DELETE FROM account_codes WHERE created_by IS NULL AND used_at IS NULL")
        .execute(&mut *conn)
        .await?;
    let owner: Option<(String, String, String)> = sqlx::query_as(
        r#"SELECT u.id, u.username, s.id FROM servers s JOIN "user" u ON u.id = s.owner_id
           ORDER BY s.created_at LIMIT 1"#,
    )
    .fetch_optional(&mut *conn)
    .await?;
    let (order, first) = match &owner {
        Some((user_id, username, server_id)) => (
            Order {
                purpose: Purpose::Reset { user_id: user_id.clone() },
                server_id: Some(server_id),
                created_by: None,
                note: None,
            },
            First::Owner(username.clone()),
        ),
        None => (
            Order { purpose: Purpose::Invite { server_id: None }, server_id: None, created_by: None, note: None },
            First::Found,
        ),
    };
    Ok(Some((make(conn, order).await?, first)))
}

/// A code that sets `username`'s password, for whoever runs the server (`flux-server password-code
/// <username>`): the way back in for an owner who forgot theirs. With the name as its account has
/// it; None if nobody does.
pub async fn for_username(conn: &mut SqliteConnection, username: &str) -> sqlx::Result<Option<(Made, String)>> {
    let user: Option<(String, String, Option<String>)> = sqlx::query_as(
        r#"SELECT u.id, u.username, (SELECT server_id FROM memberships WHERE user_id = u.id ORDER BY joined_at LIMIT 1)
           FROM "user" u WHERE LOWER(u.username) = LOWER(?1)
           ORDER BY u.username = ?1 DESC LIMIT 1"#,
    )
    .bind(username.trim())
    .fetch_optional(&mut *conn)
    .await?;
    let Some((user_id, name, server_id)) = user else { return Ok(None) };
    let order = Order {
        purpose: Purpose::Reset { user_id },
        server_id: server_id.as_deref(),
        created_by: None,
        note: None,
    };
    Ok(Some((make(conn, order).await?, name)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_twelve_digits_however_it_is_spaced() {
        for typed in ["482913057612", "4829 1305 7612", "4829-1305-7612", " 4829  1305\t7612 "] {
            assert_eq!(read(typed).as_deref(), Some("482913057612"), "{typed:?}");
        }
        for typed in ["48291305761", "4829130576123", "4829 1305 761O", "４８２９１３０５７６１２", "", "4829.1305.7612"] {
            assert_eq!(read(typed), None, "{typed:?}");
        }
        assert_eq!(grouped("482913057612"), "4829 1305 7612");
    }

    #[test]
    fn new_codes_are_twelve_digits_and_differ() {
        let codes: std::collections::HashSet<String> = (0..200).map(|_| new_digits()).collect();
        assert_eq!(codes.len(), 200);
        assert!(codes.iter().all(|c| read(c).as_deref() == Some(c)));
    }

    #[test]
    fn admins_cancel_what_they_could_have_made() {
        assert!(may_cancel("admin", "invite", None) && may_cancel("admin", "reset", Some("member")) && may_cancel("admin", "reset", None));
        assert!(!may_cancel("admin", "reset", Some("admin")) && !may_cancel("admin", "reset", Some("owner")));
        assert!(may_cancel("owner", "reset", Some("owner")) && may_cancel("owner", "reset", Some("admin")));
        assert!(!may_cancel("member", "invite", None) && !may_cancel("", "reset", None));
    }

    #[test]
    fn only_whoever_outranks_someone_resets_them() {
        assert!(may_reset("owner", "admin") && may_reset("owner", "member") && may_reset("admin", "member"));
        for (role, target) in [("owner", "owner"), ("admin", "admin"), ("admin", "owner"), ("member", "member"), ("", "member"), ("owner", "")] {
            assert!(!may_reset(role, target), "{role} {target}");
        }
    }
}
