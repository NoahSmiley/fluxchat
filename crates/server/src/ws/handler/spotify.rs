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

async fn record(db: &sqlx::SqlitePool, playback: &PlaybackControl) -> sqlx::Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    let session_id = &playback.session_id;
    match playback.action.as_str() {
        "play" => {
            sqlx::query(
                r#"UPDATE "listening_sessions" SET is_playing = 1,
                     current_track_uri = COALESCE(?, current_track_uri),
                     current_track_position_ms = COALESCE(?, current_track_position_ms),
                     updated_at = ?
                   WHERE id = ?"#,
            )
            .bind(&playback.track_uri)
            .bind(playback.position_ms)
            .bind(&now)
            .bind(session_id)
            .execute(db)
            .await?;
        }
        "pause" => {
            sqlx::query(
                r#"UPDATE "listening_sessions" SET is_playing = 0,
                     current_track_position_ms = COALESCE(?, current_track_position_ms),
                     updated_at = ?
                   WHERE id = ?"#,
            )
            .bind(playback.position_ms)
            .bind(&now)
            .bind(session_id)
            .execute(db)
            .await?;
        }
        "seek" => {
            if let Some(position) = playback.position_ms {
                sqlx::query(
                    r#"UPDATE "listening_sessions" SET current_track_position_ms = ?, updated_at = ? WHERE id = ?"#,
                )
                .bind(position)
                .bind(&now)
                .bind(session_id)
                .execute(db)
                .await?;
            }
        }
        "skip" => {
            sqlx::query(
                r#"UPDATE "listening_sessions" SET current_track_uri = ?, current_track_position_ms = 0,
                     is_playing = 1, updated_at = ?
                   WHERE id = ?"#,
            )
            .bind(&playback.track_uri)
            .bind(&now)
            .bind(session_id)
            .execute(db)
            .await?;
            // The skipped-to track leaves the queue.
            if let Some(track_uri) = &playback.track_uri {
                sqlx::query(
                    r#"DELETE FROM "session_queue" WHERE session_id = ? AND track_uri = ?"#,
                )
                .bind(session_id)
                .bind(track_uri)
                .execute(db)
                .await?;
            }
        }
        _ => {}
    }
    Ok(())
}
