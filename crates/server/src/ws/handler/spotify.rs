use super::Connection;
use crate::membership::{can_access_channel, channel_server_members};
use crate::ws::events::{PlaybackControl, ServerEvent};
use crate::AppState;

/// Applies a playback change to the session's stored state and relays it to
/// the other members of the channel's server. Unknown actions, and changes
/// from people outside that server, are ignored.
pub(super) async fn playback_control(
    state: &AppState,
    conn: &Connection,
    playback: PlaybackControl,
) -> sqlx::Result<()> {
    if !matches!(playback.action.as_str(), "play" | "pause" | "seek" | "skip") {
        return Ok(());
    }
    let voice_channel_id: Option<String> =
        sqlx::query_scalar(r#"SELECT voice_channel_id FROM "listening_sessions" WHERE id = ?"#)
            .bind(&playback.session_id)
            .fetch_optional(&state.db)
            .await?;
    let Some(voice_channel_id) = voice_channel_id else {
        return Ok(());
    };
    if can_access_channel(&state.db, &conn.user.id, &voice_channel_id).await? != Some(true) {
        return Ok(());
    }

    // Listeners stay in sync through the relay below; the stored state only
    // serves clients that load the session later. So a failed update is
    // logged, not fatal.
    if let Err(e) = record(&state.db, &playback).await {
        tracing::error!("Updating listening session {}: {e}", playback.session_id);
    }

    let members = channel_server_members(&state.db, &voice_channel_id).await?;
    let event = ServerEvent::SpotifyPlaybackSync {
        voice_channel_id,
        playback,
    };
    state
        .gateway
        .send_to_users(&members, &event, Some(conn.id))
        .await;
    Ok(())
}

/// Stores a playback change for clients that load the session later. Play and skip start
/// playing (a skip from the top, its track out of the queue), pause stops, and a seek without a
/// position changes nothing.
async fn record(db: &sqlx::SqlitePool, playback: &PlaybackControl) -> sqlx::Result<()> {
    sqlx::query(
        r#"UPDATE "listening_sessions" SET
             is_playing = CASE ?1 WHEN 'pause' THEN 0 WHEN 'seek' THEN is_playing ELSE 1 END,
             current_track_uri = CASE ?1 WHEN 'skip' THEN ?2
                 WHEN 'play' THEN COALESCE(?2, current_track_uri) ELSE current_track_uri END,
             current_track_position_ms = CASE ?1 WHEN 'skip' THEN 0
                 ELSE COALESCE(?3, current_track_position_ms) END,
             updated_at = ?4
           WHERE id = ?5 AND (?1 != 'seek' OR ?3 IS NOT NULL)"#,
    )
    .bind(&playback.action)
    .bind(&playback.track_uri)
    .bind(playback.position_ms)
    .bind(chrono::Utc::now().to_rfc3339())
    .bind(&playback.session_id)
    .execute(db)
    .await?;
    if let ("skip", Some(track_uri)) = (playback.action.as_str(), &playback.track_uri) {
        sqlx::query(r#"DELETE FROM "session_queue" WHERE session_id = ? AND track_uri = ?"#)
            .bind(&playback.session_id)
            .bind(track_uri)
            .execute(db)
            .await?;
    }
    Ok(())
}
