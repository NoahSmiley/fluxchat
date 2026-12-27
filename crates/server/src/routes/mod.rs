pub mod account_codes;
pub mod audit_log;
pub mod auth;
pub mod dms;
pub mod emojis;
pub mod files;
pub mod keys;
pub mod lobby;
pub mod messages;
pub mod music;
pub mod notification_settings;
pub mod peer_copy;
pub mod peer_music;
pub mod push;
pub mod read_states;
pub mod servers;
pub mod soundboard;
pub mod stickers;
pub mod threads;
pub mod users;
pub mod voice;

use axum::{
    extract::DefaultBodyLimit,
    http::{header::CONTENT_TYPE, Extensions, HeaderMap, StatusCode, Version},
    routing::{delete, get, patch, post, put},
    Router,
};
use std::sync::Arc;
use tower_http::compression::predicate::{Predicate, SizeAbove};
use tower_http::compression::{CompressionLayer, CompressionLevel};

use crate::gifs::routes as gifs;
use crate::ws;
use crate::AppState;

/// Limit for request bodies other than uploads. Avatars and banners are sent as
/// data URLs inside JSON, so it is well above what plain JSON needs.
const BODY_LIMIT: usize = 10 * 1024 * 1024;

/// Brotli for JSON answers when the client accepts it, as the desktop webviews and
/// iOS do over TLS: history pages, search results and lists shrink by half to five
/// sixths. Quality 4 is the lowest at which this brotli finds repeats megabytes
/// apart (the emoji list repeats each uploader's avatar: 87.6 MB becomes 6.6, at 3
/// still 32 MB); brotli's default, 11, costs over 100 ms per megabyte. Files, embed
/// media and audio are left as they are (compressed formats, some served by range).
fn json_compression() -> CompressionLayer<impl Predicate> {
    fn is_json(_: StatusCode, _: Version, headers: &HeaderMap, _: &Extensions) -> bool {
        headers
            .get(CONTENT_TYPE)
            .is_some_and(|t| t.as_bytes().starts_with(b"application/json"))
    }
    CompressionLayer::new()
        .quality(CompressionLevel::Precise(4))
        .compress_when(SizeAbove::new(1024).and(is_json))
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let upload_limit = files::upload_body_limit(state.config.max_upload_bytes);

    let auth_routes = Router::new()
        // The password (routes::auth::password): the app derives keys from it and sends only the
        // authKey, never the password.
        .route("/password/prelogin", post(auth::password_prelogin))
        .route("/password/login", post(auth::password_login))
        .route("/password/confirm", post(auth::password_confirm))
        .route("/password/vault", post(auth::password_vault))
        .route("/password/vault-replace", post(auth::password_vault_replace))
        .route("/password/vault-status", get(auth::password_vault_status))
        .route("/password/change", post(auth::password_change))
        // One-use codes: an invite makes an account, a reset sets a password (routes::auth::codes).
        .route("/code/check", post(auth::code_check))
        .route("/code/join", post(auth::code_join))
        .route("/code/reset", post(auth::code_reset))
        .route("/test-signup", post(auth::test_signup))
        .route("/test-reauth", post(auth::test_reauth))
        .route("/sign-out", post(auth::sign_out))
        .route("/get-session", get(auth::get_session));

    let api_routes = Router::new()
        .route("/servers", get(servers::list_servers))
        .route("/servers/{serverId}", patch(servers::update_server))
        .route("/servers/{serverId}/members", get(servers::list_members))
        .route(
            "/servers/{serverId}/members/me",
            delete(servers::leave_server),
        )
        .route("/members/{userId}/role", patch(servers::update_member_role))
        .route(
            "/servers/{serverId}/codes",
            get(account_codes::list).post(account_codes::invite),
        )
        .route("/servers/{serverId}/codes/{codeId}", delete(account_codes::cancel))
        .route(
            "/servers/{serverId}/members/{userId}/password-code",
            post(account_codes::password_code),
        )
        .route(
            "/servers/{serverId}/channels",
            get(servers::list_channels).post(servers::create_channel),
        )
        .route(
            "/servers/{serverId}/channels/{channelId}",
            patch(servers::update_channel).delete(servers::delete_channel),
        )
        .route(
            "/servers/{serverId}/channels/reorder",
            put(servers::reorder_channels),
        )
        .route(
            "/servers/{serverId}/rooms/{channelId}/accept-knock",
            post(servers::accept_knock),
        )
        .route(
            "/servers/{serverId}/rooms/{channelId}/invite",
            post(servers::invite_to_room),
        )
        .route(
            "/servers/{serverId}/rooms/{channelId}/move",
            post(servers::move_user),
        )
        .route(
            "/channels/{channelId}/messages",
            get(messages::list_messages).post(messages::send_message),
        )
        .route("/channels/{channelId}/ack", post(read_states::ack))
        .route("/me/read-states", get(read_states::list))
        .route("/me/badge", get(read_states::badge))
        .route(
            "/me/notification-settings",
            get(notification_settings::get).put(notification_settings::put),
        )
        .route(
            "/push/devices/{token}",
            put(push::put_device).delete(push::delete_device),
        )
        .route(
            "/servers/{serverId}/messages/search",
            get(messages::search_server_messages),
        )
        .route("/messages/reactions", get(messages::get_reactions))
        .route("/messages/{messageId}", get(messages::get_message))
        .route("/dms", get(dms::list_dms).post(dms::create_dm))
        .route("/dms/{dmChannelId}/messages", get(dms::list_dm_messages))
        .route(
            "/dms/{dmChannelId}/messages/search",
            get(dms::search_dm_messages),
        )
        .route("/users/me", patch(users::update_me))
        .route("/users/me/public-key", put(keys::set_public_key))
        .route("/users/{userId}/public-key", get(keys::get_public_key))
        .route("/users/{userId}/public-keys", get(keys::list_public_keys))
        .route(
            "/users/me/dm-key-backup",
            get(keys::get_backup).put(keys::put_backup),
        )
        .route("/users/me/dm-key-backups", get(keys::list_backups))
        .route("/users/me/dm-devices", get(keys::list_devices))
        .route(
            "/users/me/dm-devices/{deviceId}",
            put(keys::touch_device),
        )
        .route(
            "/dms/{dmChannelId}/key-shares",
            get(keys::list_key_shares).post(keys::share_keys),
        )
        .route("/voice/token", post(voice::get_token))
        .route("/voice/servers", get(voice::list_voice_servers))
        .route(
            "/upload",
            post(files::upload).layer(DefaultBodyLimit::max(upload_limit)),
        )
        .route("/files/servers", get(files::servers::list))
        .route("/files/{id}/{filename}", get(files::serve_file))
        .route("/profile-images/{name}", get(files::serve_profile_image))
        .route("/lobby-music.mp3", get(lobby::lobby_music))
        .route("/link-preview", get(files::link_preview))
        .route("/embed-media/{id}", get(files::embed_media))
        .route("/music/clock", get(music::clock))
        .route("/music/servers", get(music::list_music_servers))
        .route("/music/rooms/{channelId}", get(music::room))
        .route("/music/rooms/{channelId}/search", get(music::search_library))
        .route("/music/rooms/{channelId}/youtube", get(music::search_youtube))
        .route("/music/rooms/{channelId}/queue", post(music::add))
        .route(
            "/music/rooms/{channelId}/queue/{entryId}",
            delete(music::remove),
        )
        .route("/music/rooms/{channelId}/control", post(music::control))
        .route("/music/rooms/{channelId}/stream", post(music::stream_url))
        .route("/music/rooms/{channelId}/request", post(music::request_album))
        .route("/music/stream/{token}", get(music::stream_audio))
        .route("/music/art/{imageId}", get(music::art))
        .route(
            "/servers/{serverId}/soundboard",
            get(soundboard::list_sounds).post(soundboard::create_sound),
        )
        .route(
            "/servers/{serverId}/soundboard/{soundId}",
            patch(soundboard::update_sound).delete(soundboard::delete_sound),
        )
        .route(
            "/servers/{serverId}/soundboard/{soundId}/favorite",
            post(soundboard::favorite_sound).delete(soundboard::unfavorite_sound),
        )
        .route(
            "/servers/{serverId}/emojis",
            get(emojis::list_emojis).post(emojis::create_emoji),
        )
        .route(
            "/servers/{serverId}/emojis/{emojiId}",
            delete(emojis::delete_emoji),
        )
        .route("/me/emoji-favorites", get(emojis::list_emoji_favorites))
        .route(
            "/me/emoji-favorites/standard",
            post(emojis::add_standard_favorite).delete(emojis::remove_standard_favorite),
        )
        .route(
            "/me/emoji-favorites/custom/{emojiId}",
            post(emojis::add_custom_favorite).delete(emojis::remove_custom_favorite),
        )
        // Pins
        .route("/channels/{channelId}/pins", get(messages::list_pins))
        // Polls.
        .route("/messages/{messageId}/poll", get(crate::polls::get_poll))
        // Stickers: the server's set.
        .route(
            "/servers/{serverId}/stickers",
            get(stickers::list_stickers).post(stickers::create_sticker),
        )
        .route(
            "/servers/{serverId}/stickers/{stickerId}",
            patch(stickers::rename_sticker).delete(stickers::delete_sticker),
        )
        // GIFs: through the server's provider (crate::gifs).
        .route("/gifs", get(gifs::status))
        .route("/gifs/trending", get(gifs::trending))
        .route("/gifs/search", get(gifs::search))
        .route("/gifs/share", post(gifs::share))
        .route(
            "/me/gif-favorites",
            get(gifs::list_favorites).post(gifs::add_favorite),
        )
        .route("/me/gif-favorites/{id}", delete(gifs::remove_favorite))
        // Threads (crate::threads).
        .route(
            "/channels/{channelId}/threads",
            post(threads::create_thread),
        )
        .route("/servers/{serverId}/threads", get(threads::list_threads))
        .route(
            "/threads/{threadId}",
            get(threads::get_thread)
                .patch(threads::update_thread)
                .delete(threads::delete_thread),
        )
        .route(
            "/threads/{threadId}/follow",
            put(threads::follow_thread).delete(threads::unfollow_thread),
        )
        // Moderation: admins remove members (`members/me`, above, is leaving) and read the audit log.
        .route(
            "/servers/{serverId}/members/{userId}",
            delete(servers::remove_member),
        )
        // Server mute and deafen (crate::voice_moderation).
        .route(
            "/servers/{serverId}/members/{userId}/voice",
            put(servers::set_voice_moderation),
        )
        // Nicknames: everyone's own, and admins' for others.
        .route(
            "/servers/{serverId}/members/{userId}/nickname",
            put(servers::set_nickname),
        )
        .route("/servers/{serverId}/audit-log", get(audit_log::list));

    // What the main server asks of this one, and the copies of main, by their keys (crate::peers).
    let peer_routes = Router::new()
        .route("/copy/changes", post(peer_copy::changes))
        .route("/copy/page", post(peer_copy::page))
        .route("/music/sync", post(peer_music::sync))
        .route("/music/search", post(peer_music::search))
        .route("/music/youtube", post(peer_music::youtube))
        .route("/music/entry", post(peer_music::entry))
        .route("/music/stream", post(peer_music::stream))
        .route("/music/request", post(peer_music::request));

    Router::new()
        .nest("/api/auth", auth_routes)
        .nest("/api/peer", peer_routes)
        .nest("/api", api_routes)
        // Added before /gateway, so the WebSocket upgrade passes untouched.
        .layer(json_compression())
        .route("/gateway", get(ws::handler::ws_handler))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(axum::middleware::from_fn_with_state(state.clone(), crate::peers::only_main))
        .with_state(state)
}
