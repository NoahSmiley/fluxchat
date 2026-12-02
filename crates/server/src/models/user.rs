use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize)]
pub struct SessionResponse {
    pub user: SessionUser,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SessionUser {
    pub id: String,
    pub email: String,
    pub username: String,
    pub image: Option<String>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MemberWithUser {
    pub user_id: String,
    pub server_id: String,
    pub role: String,
    pub joined_at: String,
    pub username: String,
    pub image: Option<String>,
    pub ring_style: String,
    pub ring_spin: bool,
    pub steam_id: Option<String>,
    pub ring_pattern_seed: Option<i64>,
    pub banner_css: Option<String>,
    pub banner_pattern_seed: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceParticipant {
    pub user_id: String,
    pub username: String,
    #[serde(default)]
    pub drink_count: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intro_sound_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_sound_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTokenRequest {
    pub channel_id: String,
    pub viewer: Option<bool>,
}

/// SQL selecting `intro_sound_url` and `exit_sound_url`, the paths clients fetch
/// a user's voice join/leave sounds from, for the user aliased `u`. Needs
/// [`SOUND_URL_JOINS`] in the FROM clause.
pub const SOUND_URL_COLUMNS: &str = "'/files/' || intro_sound.id || '/' || intro_sound.filename AS intro_sound_url, \
     '/files/' || exit_sound.id || '/' || exit_sound.filename AS exit_sound_url";

pub const SOUND_URL_JOINS: &str = "LEFT JOIN attachments intro_sound ON intro_sound.id = u.intro_sound_attachment_id \
     LEFT JOIN attachments exit_sound ON exit_sound.id = u.exit_sound_attachment_id";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPublicKeyRequest {
    pub public_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreServerKeyRequest {
    pub encrypted_key: String,
    pub sender_id: String,
}
