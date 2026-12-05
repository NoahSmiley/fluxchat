//! The room rules (docs/ROOMS.md). The client applies the same opening rule
//! (src/lib/rooms.ts) to show or hide "Create room"; the server is where the
//! rules hold.
//!
//! - Nobody opens a room while someone sits alone in one: you, or anyone in
//!   an unlocked room (join them instead). Someone alone in a locked room
//!   asked to be left alone, so they don't count.
//! - Whoever opened a room runs it. When they leave and others stay, it passes
//!   to whoever has been there longest.
//! - A locked room lets in its runner, admins, people already inside, and
//!   people holding a pass: let in after knocking, invited by someone inside,
//!   or moved there by an admin.

use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::Channel;
use crate::ws::events::ServerEvent;
use crate::AppState;

/// A voice room as the rules see it.
pub struct Occupancy {
    pub name: String,
    pub is_locked: bool,
    pub user_ids: Vec<String>,
}

/// Why `self_id` can't open a new room among `rooms` right now, if they can't.
pub fn open_room_block(rooms: &[Occupancy], self_id: &str) -> Option<String> {
    let mut solo = rooms.iter().filter(|r| r.user_ids.len() == 1);
    // A new room would only move you.
    if let Some(mine) = solo.clone().find(|r| r.user_ids[0] == self_id) {
        let name = &mine.name;
        return Some(format!(
            "You're already alone in {name}. Invite someone in, or leave it first."
        ));
    }
    solo.find(|r| !r.is_locked).map(|r| {
        let name = &r.name;
        format!("Someone is alone in {name}. Join them instead of opening a new room.")
    })
}

/// The server's voice channels with who is in each.
async fn occupancy(state: &AppState, server_id: &str) -> sqlx::Result<Vec<Occupancy>> {
    let channels: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT id, name, is_locked FROM channels WHERE server_id = ? AND type = 'voice'",
    )
    .bind(server_id)
    .fetch_all(&state.db)
    .await?;
    let mut rooms = Vec::with_capacity(channels.len());
    for (id, name, is_locked) in channels {
        let user_ids = state
            .gateway
            .voice_channel_participants(&id)
            .await
            .into_iter()
            .map(|p| p.user_id)
            .collect();
        rooms.push(Occupancy {
            name,
            is_locked: is_locked == 1,
            user_ids,
        });
    }
    Ok(rooms)
}

/// Refuses (409) a new room the opening rule doesn't allow.
pub async fn check_can_open(state: &AppState, server_id: &str, user_id: &str) -> AppResult<()> {
    match open_room_block(&occupancy(state, server_id).await?, user_id) {
        Some(block) => Err(AppError::new(axum::http::StatusCode::CONFLICT, block)),
        None => Ok(()),
    }
}

/// Whether `user_id` may enter `channel` now. Only locked channels turn anyone away.
pub async fn may_enter(state: &AppState, channel: &Channel, user_id: &str) -> sqlx::Result<bool> {
    if channel.is_locked == 0 || channel.creator_id.as_deref() == Some(user_id) {
        return Ok(true);
    }
    if membership::role(&state.db, user_id, &channel.server_id)
        .await?
        .as_deref()
        .is_some_and(membership::is_admin)
    {
        return Ok(true);
    }
    if state.gateway.has_room_pass(&channel.id, user_id).await {
        return Ok(true);
    }
    Ok(state
        .gateway
        .voice_channel_participants(&channel.id)
        .await
        .iter()
        .any(|p| p.user_id == user_id))
}

/// Gives everyone in `channel_id` a pass, so a room locked around them keeps
/// letting them back in (a reconnect, a quick leave and return).
pub async fn pass_everyone_inside(state: &AppState, channel_id: &str) {
    for p in state.gateway.voice_channel_participants(channel_id).await {
        state.gateway.grant_room_pass(channel_id, &p.user_id).await;
    }
}

/// After `leaver_id` leaves a room they were running, hands it to whoever has
/// been in it longest. An empty room keeps its runner, in case they come back.
pub async fn hand_over(state: &AppState, channel_id: &str, leaver_id: &str) -> sqlx::Result<()> {
    let room: Option<(i64, Option<String>, String)> =
        sqlx::query_as("SELECT is_room, creator_id, server_id FROM channels WHERE id = ?")
            .bind(channel_id)
            .fetch_optional(&state.db)
            .await?;
    let Some((1, Some(creator_id), server_id)) = room else {
        return Ok(());
    };
    if creator_id != leaver_id {
        return Ok(());
    }
    // Participants come back in join order.
    let Some(next) = state
        .gateway
        .voice_channel_participants(channel_id)
        .await
        .into_iter()
        .next()
    else {
        return Ok(());
    };
    sqlx::query("UPDATE channels SET creator_id = ? WHERE id = ?")
        .bind(&next.user_id)
        .bind(channel_id)
        .execute(&state.db)
        .await?;
    state
        .gateway
        .broadcast_all(&ServerEvent::RoomCreatorChanged {
            channel_id: channel_id.to_string(),
            server_id,
            creator_id: next.user_id,
            creator_username: next.username,
        })
        .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn room(id: &str, users: &[&str], is_locked: bool) -> Occupancy {
        Occupancy {
            name: format!("Room {id}"),
            is_locked,
            user_ids: users.iter().map(|u| u.to_string()).collect(),
        }
    }

    #[test]
    fn allows_a_room_when_nobody_is_in_one() {
        assert_eq!(open_room_block(&[], "me"), None);
        assert_eq!(open_room_block(&[room("1", &[], false)], "me"), None);
    }

    #[test]
    fn blocks_you_while_you_are_alone_even_locked() {
        assert_eq!(
            open_room_block(&[room("1", &["me"], true)], "me").as_deref(),
            Some("You're already alone in Room 1. Invite someone in, or leave it first.")
        );
    }

    #[test]
    fn sends_you_to_someone_alone_unless_they_locked_it() {
        assert_eq!(
            open_room_block(
                &[
                    room("1", &["tim", "ana"], false),
                    room("2", &["kai"], false)
                ],
                "me"
            ),
            Some("Someone is alone in Room 2. Join them instead of opening a new room.".into())
        );
        assert_eq!(open_room_block(&[room("2", &["kai"], true)], "me"), None);
    }

    #[test]
    fn allows_splitting_off_a_room_with_company() {
        assert_eq!(
            open_room_block(&[room("1", &["me", "tim"], false)], "me"),
            None
        );
    }
}
