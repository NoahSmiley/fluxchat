//! A stand-in for Apple's push service: it records each push it is sent and answers as Apple does
//! for the device tokens below. It speaks HTTP/2 without TLS (as `APNS_ORIGIN`), and records the
//! version each push came over.

use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode, Version};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A device Apple takes pushes for.
pub fn ok_device() -> String {
    "aa".repeat(32)
}
/// Apple answers 410: uninstalled.
pub fn gone_device() -> String {
    "dd".repeat(32)
}
/// Apple answers 400 BadDeviceToken.
pub fn bad_device() -> String {
    "bb".repeat(32)
}
/// Apple answers 400 DeviceTokenNotForTopic.
pub fn other_app_device() -> String {
    "cc".repeat(32)
}
/// Apple answers 500: a failure that says nothing about the device.
pub fn failing_device() -> String {
    "ee".repeat(32)
}

#[derive(Debug, Clone)]
pub struct Pushed {
    pub version: Version,
    pub device: String,
    pub headers: HeaderMap,
    pub body: Value,
    pub raw: String,
}

#[derive(Clone)]
pub struct MockApns {
    pub origin: String,
    pushes: Arc<Mutex<Vec<Pushed>>>,
}

impl MockApns {
    pub async fn start() -> Self {
        let pushes = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/3/device/{token}", post(push))
            .with_state(pushes.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { origin, pushes }
    }

    pub fn pushes(&self) -> Vec<Pushed> {
        self.pushes.lock().unwrap().clone()
    }

    /// The pushes once there are at least `count` (within 3 seconds).
    pub async fn wait_for(&self, count: usize) -> Vec<Pushed> {
        for _ in 0..60 {
            let pushes = self.pushes();
            if pushes.len() >= count {
                return pushes;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("only {} of {count} pushes came", self.pushes().len());
    }

    /// Asserts no more than `count` pushes come in the next moment.
    pub async fn settled_at(&self, count: usize) -> Vec<Pushed> {
        tokio::time::sleep(Duration::from_millis(400)).await;
        let pushes = self.pushes();
        assert_eq!(pushes.len(), count, "{pushes:#?}");
        pushes
    }
}

async fn push(
    State(pushes): State<Arc<Mutex<Vec<Pushed>>>>,
    Path(device): Path<String>,
    request: Request,
) -> (StatusCode, Json<Value>) {
    let version = request.version();
    let headers = request.headers().clone();
    let bytes = axum::body::to_bytes(request.into_body(), 1 << 20)
        .await
        .unwrap();
    let raw = String::from_utf8(bytes.to_vec()).unwrap();
    pushes.lock().unwrap().push(Pushed {
        version,
        device: device.clone(),
        headers,
        body: serde_json::from_str(&raw).unwrap_or(Value::Null),
        raw,
    });
    let refused = |status: StatusCode, reason: &str| (status, Json(json!({ "reason": reason })));
    match &device[..2] {
        "dd" => refused(StatusCode::GONE, "Unregistered"),
        "bb" => refused(StatusCode::BAD_REQUEST, "BadDeviceToken"),
        "cc" => refused(StatusCode::BAD_REQUEST, "DeviceTokenNotForTopic"),
        "ee" => refused(StatusCode::INTERNAL_SERVER_ERROR, "InternalServerError"),
        _ => (StatusCode::OK, Json(json!({}))),
    }
}

/// The test team's APNs key, as Apple issues one (a PKCS#8 PEM), written to a file of its own;
/// and its public half, to check provider tokens with.
pub fn key_file() -> (String, p256::ecdsa::VerifyingKey) {
    use p256::pkcs8::{EncodePrivateKey, LineEnding};
    let secret = p256::SecretKey::from_slice(&[0x42; 32]).unwrap();
    let pem = secret.to_pkcs8_pem(LineEnding::LF).unwrap();
    let path = std::env::temp_dir().join(format!("flux-apns-{}.p8", uuid::Uuid::new_v4()));
    std::fs::write(&path, pem.as_bytes()).unwrap();
    let verifying = *p256::ecdsa::SigningKey::from(&secret).verifying_key();
    (path.to_string_lossy().into_owned(), verifying)
}

pub const KEY_ID: &str = "KEY1234567";
pub const TEAM_ID: &str = "TEAM123456";

/// The test config with push on, sent to `mock`.
pub fn config(mock: &MockApns, key_path: &str) -> flux_server::config::Config {
    flux_server::config::Config {
        apns: Some(flux_server::config::ApnsConfig {
            key_path: key_path.to_string(),
            key_id: KEY_ID.into(),
            team_id: TEAM_ID.into(),
            topic: flux_server::config::DEFAULT_APNS_TOPIC.into(),
            origin: Some(mock.origin.clone()),
        }),
        ..super::test_config()
    }
}

/// Checks a provider token as Apple does: an ES256 JWT from the team's key; returns its claims.
pub fn verify_provider_token(token: &str, key: &p256::ecdsa::VerifyingKey) -> Value {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use p256::ecdsa::signature::Verifier;
    let parts: Vec<&str> = token.split('.').collect();
    assert_eq!(parts.len(), 3, "{token}");
    let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
    assert_eq!(header, json!({"alg": "ES256", "kid": KEY_ID}));
    let signature =
        p256::ecdsa::Signature::from_slice(&URL_SAFE_NO_PAD.decode(parts[2]).unwrap()).unwrap();
    key.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature)
        .expect("signed with the team's key");
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap()
}
