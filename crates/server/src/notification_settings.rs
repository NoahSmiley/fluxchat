//! Notification settings kept on the server: the desktop's notification store as it persists
//! (src/stores/notifications.ts), one document per person, so their devices share it and the
//! phone's pushes follow it.

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::BTreeMap;

/// Longest channel or category id a map takes, in characters.
const MAX_KEY_CHARS: usize = 64;
/// Most entries in each map.
const MAX_ENTRIES: usize = 500;

/// How much a channel notifies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    All,
    OnlyMentions,
    None,
}

/// A channel's own setting: a level, or `default` (its category's, else the default).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelLevel {
    All,
    OnlyMentions,
    None,
    Default,
}

/// The document. Mutes are Unix ms until, or -1 for "until I turn it back on"; mention mutes
/// keep a channel's or category's mentions from counting too.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettings {
    pub default_channel_setting: Level,
    pub channel_settings: BTreeMap<String, ChannelLevel>,
    pub category_settings: BTreeMap<String, Level>,
    pub muted_channels: BTreeMap<String, i64>,
    pub muted_categories: BTreeMap<String, i64>,
    pub muted_mention_channels: BTreeMap<String, bool>,
    pub muted_mention_categories: BTreeMap<String, bool>,
}

impl Default for NotificationSettings {
    /// The desktop's defaults: mentions only, nothing set or muted.
    fn default() -> Self {
        Self {
            default_channel_setting: Level::OnlyMentions,
            channel_settings: BTreeMap::new(),
            category_settings: BTreeMap::new(),
            muted_channels: BTreeMap::new(),
            muted_categories: BTreeMap::new(),
            muted_mention_channels: BTreeMap::new(),
            muted_mention_categories: BTreeMap::new(),
        }
    }
}

/// Whether a mute (`until`, if set) holds at `now_ms`, as the desktop's `isMuteActive`.
fn mute_holds(until: Option<&i64>, now_ms: i64) -> bool {
    until.is_some_and(|&until| until == -1 || now_ms < until)
}

impl NotificationSettings {
    /// Refuses ids over 64 characters, maps over 500 entries and mutes that are neither a time
    /// nor -1. Unknown levels never get this far (they don't parse).
    pub fn validate(&self) -> Result<(), String> {
        fn keys<V>(name: &str, map: &BTreeMap<String, V>) -> Result<(), String> {
            if map.len() > MAX_ENTRIES {
                return Err(format!("{name} has over {MAX_ENTRIES} entries"));
            }
            match map.keys().find(|k| k.chars().count() > MAX_KEY_CHARS) {
                Some(_) => Err(format!("{name} has an id over {MAX_KEY_CHARS} characters")),
                None => Ok(()),
            }
        }
        keys("channelSettings", &self.channel_settings)?;
        keys("categorySettings", &self.category_settings)?;
        keys("mutedChannels", &self.muted_channels)?;
        keys("mutedCategories", &self.muted_categories)?;
        keys("mutedMentionChannels", &self.muted_mention_channels)?;
        keys("mutedMentionCategories", &self.muted_mention_categories)?;
        let mut mutes = self
            .muted_channels
            .values()
            .chain(self.muted_categories.values());
        if mutes.any(|&until| until < -1) {
            return Err("A mute lasts until a time, or -1".into());
        }
        Ok(())
    }

    /// The level a channel in `category_id` notifies at: its own setting, else its category's,
    /// else the default (the desktop's `getEffectiveChannelSetting`).
    pub fn level(&self, channel_id: &str, category_id: Option<&str>) -> Level {
        match self.channel_settings.get(channel_id) {
            Some(ChannelLevel::All) => Level::All,
            Some(ChannelLevel::OnlyMentions) => Level::OnlyMentions,
            Some(ChannelLevel::None) => Level::None,
            Some(ChannelLevel::Default) | None => category_id
                .and_then(|category| self.category_settings.get(category))
                .copied()
                .unwrap_or(self.default_channel_setting),
        }
    }

    /// Whether the channel or its category is muted at `now_ms`.
    pub fn muted(&self, channel_id: &str, category_id: Option<&str>, now_ms: i64) -> bool {
        mute_holds(self.muted_channels.get(channel_id), now_ms)
            || category_id
                .is_some_and(|category| mute_holds(self.muted_categories.get(category), now_ms))
    }

    /// Whether the channel's or its category's mentions are muted.
    pub fn mentions_muted(&self, channel_id: &str, category_id: Option<&str>) -> bool {
        self.muted_mention_channels.get(channel_id) == Some(&true)
            || category_id
                .is_some_and(|category| self.muted_mention_categories.get(category) == Some(&true))
    }
}

/// The person's settings, and whether they ever saved any (the defaults otherwise).
pub async fn load(db: &SqlitePool, user_id: &str) -> sqlx::Result<(NotificationSettings, bool)> {
    let stored: Option<String> =
        sqlx::query_scalar("SELECT settings FROM notification_settings WHERE user_id = ?")
            .bind(user_id)
            .fetch_optional(db)
            .await?;
    Ok(
        match stored.and_then(|json| serde_json::from_str(&json).ok()) {
            Some(settings) => (settings, true),
            None => (NotificationSettings::default(), false),
        },
    )
}

/// Saves the person's whole document.
pub async fn save(
    db: &SqlitePool,
    user_id: &str,
    settings: &NotificationSettings,
) -> sqlx::Result<()> {
    let json = serde_json::to_string(settings).map_err(|e| sqlx::Error::Encode(Box::new(e)))?;
    sqlx::query(
        "INSERT INTO notification_settings (user_id, settings, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at",
    )
    .bind(user_id)
    .bind(json)
    .bind(chrono::Utc::now().to_rfc3339())
    .execute(db)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(json: serde_json::Value) -> NotificationSettings {
        let mut document = serde_json::to_value(NotificationSettings::default()).unwrap();
        for (key, value) in json.as_object().unwrap() {
            document[key] = value.clone();
        }
        serde_json::from_value(document).unwrap()
    }

    #[test]
    fn a_channels_level_is_its_own_else_its_categorys_else_the_default() {
        // src/lib/__tests__/notifications.test.ts, "follows channel and category settings".
        let s = settings(serde_json::json!({
            "channelSettings": {"ch1": "all", "ch3": "default", "ch4": "none"},
            "categorySettings": {"cat": "none", "loud": "all"},
        }));
        assert_eq!(s.level("ch1", Some("cat")), Level::All);
        assert_eq!(s.level("ch2", Some("cat")), Level::None);
        assert_eq!(s.level("ch3", Some("loud")), Level::All);
        assert_eq!(s.level("ch3", None), Level::OnlyMentions);
        assert_eq!(s.level("ch4", Some("loud")), Level::None);
        assert_eq!(s.level("ch2", Some("other")), Level::OnlyMentions);
    }

    #[test]
    fn mutes_hold_until_their_time_or_for_good() {
        let s = settings(serde_json::json!({
            "mutedChannels": {"forever": -1, "later": 2_000, "over": 500},
            "mutedCategories": {"cat": 2_000},
            "mutedMentionChannels": {"quiet": true, "loud": false},
            "mutedMentionCategories": {"cat": true},
        }));
        let now = 1_000;
        assert!(s.muted("forever", None, now));
        assert!(s.muted("later", None, now));
        assert!(!s.muted("over", None, now));
        assert!(!s.muted("ch", None, now));
        assert!(s.muted("ch", Some("cat"), now));
        assert!(!s.muted("ch", Some("cat"), 3_000));
        assert!(s.mentions_muted("quiet", None));
        assert!(!s.mentions_muted("loud", None));
        assert!(s.mentions_muted("loud", Some("cat")));
    }

    #[test]
    fn documents_out_of_bounds_are_refused() {
        assert!(NotificationSettings::default().validate().is_ok());
        let long = "x".repeat(65);
        let many: serde_json::Map<String, serde_json::Value> = (0..501)
            .map(|i| (format!("ch{i}"), serde_json::json!(true)))
            .collect();
        for bad in [
            serde_json::json!({"mutedChannels": {"ch": -2}}),
            serde_json::json!({"mutedCategories": {"cat": -5}}),
            serde_json::json!({"channelSettings": {long.clone(): "all"}}),
            serde_json::json!({"mutedMentionCategories": many}),
        ] {
            assert!(settings(bad.clone()).validate().is_err(), "{bad}");
        }
        let edge = settings(serde_json::json!({
            "channelSettings": {"x".repeat(64): "default"},
            "mutedChannels": {"a": 0, "b": -1, "c": 4_102_444_800_000_i64},
        }));
        assert!(edge.validate().is_ok());
    }
}
