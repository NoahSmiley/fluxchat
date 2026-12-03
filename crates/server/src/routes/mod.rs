pub mod auth;
pub mod dms;
pub mod emojis;
pub mod files;
pub mod keys;
pub mod messages;
pub mod servers;
pub mod soundboard;
pub mod spotify;
pub mod users;
pub mod voice;
pub mod youtube;

use axum::{
    extract::DefaultBodyLimit,
    routing::{delete, get, patch, post, put},
    Router,
};
use std::sync::Arc;

use crate::ws;
use crate::AppState;

/// Limit for request bodies other than uploads. Avatars and banners are sent as
/// data URLs inside JSON, so it is well above what plain JSON needs.
const BODY_LIMIT: usize = 10 * 1024 * 1024;

pub fn build_router(state: Arc<AppState>) -> Router {
    let upload_limit = files::upload_body_limit(state.config.max_upload_bytes);

    let auth_routes = Router::new()
        .route("/sso/initiate", post(auth::sso_initiate))
        .route("/sso/poll", post(auth::sso_poll))
        .route("/test-signup", post(auth::test_signup))
        .route("/sign-out", post(auth::sign_out))
        .route("/get-session", get(auth::get_session));

    let api_routes = Router::new()
        .route("/servers", get(servers::list_servers))
        .route(
            "/servers/{serverId}",
            get(servers::get_server).patch(servers::update_server),
        )
        .route("/servers/{serverId}/members", get(servers::list_members))
        .route(
            "/servers/{serverId}/members/me",
            delete(servers::leave_server),
        )
        .route("/members/{userId}/role", patch(servers::update_member_role))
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
            get(messages::list_messages),
        )
        .route(
            "/channels/{channelId}/messages/search",
            get(messages::search_messages),
        )
        .route(
            "/servers/{serverId}/messages/search",
            get(messages::search_server_messages),
        )
        .route("/messages/reactions", get(messages::get_reactions))
        .route("/dms", get(dms::list_dms).post(dms::create_dm))
        .route("/dms/{dmChannelId}/messages", get(dms::list_dm_messages))
        .route(
            "/dms/{dmChannelId}/messages/search",
            get(dms::search_dm_messages),
        )
        .route("/users/me", get(users::get_me).patch(users::update_me))
        .route("/users/me/public-key", put(keys::set_public_key))
        .route("/users/{userId}/public-key", get(keys::get_public_key))
        .route("/servers/{serverId}/keys", post(keys::store_server_key))
        .route("/servers/{serverId}/keys/me", get(keys::get_my_server_key))
        .route(
            "/servers/{serverId}/keys/{userId}",
            post(keys::share_server_key),
        )
        .route("/voice/token", post(voice::get_token))
        .route(
            "/upload",
            post(files::upload).layer(DefaultBodyLimit::max(upload_limit)),
        )
        .route("/files/{id}/{filename}", get(files::serve_file))
        .route("/link-preview", get(files::link_preview))
        .route("/embed-media/{id}", get(files::embed_media))
        .route("/spotify/auth-info", get(spotify::get_auth_info))
        .route("/spotify/init-auth", post(spotify::init_auth))
        .route("/spotify/callback", get(spotify::spotify_callback_get))
        .route("/spotify/unlink", post(spotify::unlink_spotify))
        .route("/spotify/token", get(spotify::get_token))
        .route("/spotify/search", get(spotify::search_tracks))
        .route("/spotify/sessions", post(spotify::create_session))
        .route(
            "/spotify/sessions/channel/{voiceChannelId}",
            get(spotify::get_session),
        )
        .route(
            "/spotify/sessions/{sessionId}/queue",
            post(spotify::add_to_queue),
        )
        .route(
            "/spotify/sessions/{sessionId}/queue/{itemId}",
            delete(spotify::remove_from_queue),
        )
        .route(
            "/spotify/sessions/{sessionId}/end",
            delete(spotify::delete_session),
        )
        .route("/youtube/search", get(youtube::search))
        .route("/youtube/audio/{videoId}", get(youtube::stream_audio))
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
        );

    Router::new()
        .nest("/api/auth", auth_routes)
        .nest("/api", api_routes)
        .route("/gateway", get(ws::handler::ws_handler))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .with_state(state)
}
