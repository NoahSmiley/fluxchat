//! APNs provider tokens: an ES256 JWT (header `alg`, `kid`; claims `iss`, `iat`) signed with the
//! .p8 key Apple issues for the team. Apple takes one for an hour and refuses new ones made more
//! often than every 20 minutes, so each is used for 50 minutes.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use p256::pkcs8::DecodePrivateKey;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// How long one token is used before a new one is made.
pub const REUSE_FOR: Duration = Duration::from_secs(50 * 60);

pub struct ProviderToken {
    key: SigningKey,
    key_id: String,
    team_id: String,
    /// The token in use and when it was made.
    current: Mutex<Option<(String, Instant)>>,
}

impl ProviderToken {
    /// From the .p8 file's text (a PKCS#8 PEM private key on P-256).
    pub fn from_pem(pem: &str, key_id: &str, team_id: &str) -> Result<Self, String> {
        let key = SigningKey::from_pkcs8_pem(pem.trim())
            .map_err(|e| format!("not a P-256 private key in PKCS#8 PEM: {e}"))?;
        Ok(Self {
            key,
            key_id: key_id.to_string(),
            team_id: team_id.to_string(),
            current: Mutex::new(None),
        })
    }

    /// The token to send now.
    pub fn get(&self) -> String {
        let unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        self.at(Instant::now(), unix)
    }

    /// The token to send at `now` (`unix`, in seconds): the current one while under 50 minutes
    /// old, else a new one issued at `unix`.
    pub fn at(&self, now: Instant, unix: u64) -> String {
        let mut current = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((token, made)) = current.as_ref() {
            if now.saturating_duration_since(*made) < REUSE_FOR {
                return token.clone();
            }
        }
        let token = self.sign(unix);
        *current = Some((token.clone(), now));
        token
    }

    /// Drops the current token (Apple said it expired), so the next push makes a new one.
    pub fn forget(&self) {
        *self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }

    fn sign(&self, issued_at: u64) -> String {
        let header = serde_json::json!({"alg": "ES256", "kid": self.key_id});
        let claims = serde_json::json!({"iss": self.team_id, "iat": issued_at});
        let signing_input = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        // JWS takes ES256 signatures as r || s, 64 bytes, not DER.
        let signature: Signature = self.key.sign(signing_input.as_bytes());
        format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes())
        )
    }
}
