//! Polls, in channels only (DMs are end-to-end encrypted): a message whose content is the
//! question, with 2 to 10 answers, single or multiple choice, open for a set time.
//!
//! Who sees what, kept here for everything that hands out a poll: each answer's count and who
//! chose it go only to people who have voted, and to everyone once the poll has ended; how many
//! have voted goes to everyone. History pages and search attach each poll as its reader may see
//! it ([`attach`]), `GET /api/messages/{id}/poll` answers the same ([`get_poll`]), and the
//! gateway's events keep to it ([`vote`], [`end`]). An open poll ends on time by a timer of its
//! own ([`schedule`]), set again at startup for every poll still open ([`resume`]).

use axum::{
    extract::{Path, State},
    Json,
};
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Sqlite, SqlitePool};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::membership;
use crate::models::Message;
use crate::ws::events::ServerEvent;
use crate::AppState;

/// Most characters in a question.
pub const MAX_QUESTION: usize = 300;
/// Most characters in an answer.
pub const MAX_ANSWER: usize = 55;
pub const MIN_ANSWERS: usize = 2;
pub const MAX_ANSWERS: usize = 10;
/// How long a poll may run, in hours: an hour, 4, 8, 24 (what the apps start with), 3 days or a
/// week.
pub const DURATIONS: [i64; 6] = [1, 4, 8, 24, 72, 168];
const DEFAULT_HOURS: i64 = 24;

/// A poll as its author sends it, in `send_message`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewPoll {
    pub question: String,
    pub answers: Vec<String>,
    #[serde(default)]
    pub multi: bool,
    /// One of [`DURATIONS`]; 24 when left out.
    pub duration_hours: Option<i64>,
    /// Test deployments only, as /api/auth/test-signup: seconds in place of hours (up to a
    /// week's), so tests can watch a poll end.
    pub duration_seconds: Option<i64>,
}

/// A poll that may be posted: its question and answers trimmed.
#[derive(Debug, PartialEq)]
pub struct ValidPoll {
    pub question: String,
    pub answers: Vec<String>,
    pub multi: bool,
    /// How long it stays open.
    pub duration: TimeDelta,
}

impl NewPoll {
    /// The poll as it may be posted, or what is wrong with it, in words for its author. The apps
    /// check the same before they send.
    pub fn validate(self, test_deployment: bool) -> Result<ValidPoll, &'static str> {
        let question = self.question.trim().to_string();
        if question.is_empty() {
            return Err("Ask a question");
        }
        if question.chars().count() > MAX_QUESTION {
            return Err("A question can be at most 300 characters");
        }
        if !(MIN_ANSWERS..=MAX_ANSWERS).contains(&self.answers.len()) {
            return Err("A poll has 2 to 10 answers");
        }
        let answers: Vec<String> = self.answers.iter().map(|a| a.trim().to_string()).collect();
        if answers.iter().any(String::is_empty) {
            return Err("An answer can't be empty");
        }
        if answers.iter().any(|a| a.chars().count() > MAX_ANSWER) {
            return Err("An answer can be at most 55 characters");
        }
        let mut seen = HashSet::new();
        if !answers.iter().all(|a| seen.insert(a.to_lowercase())) {
            return Err("Each answer can be given only once");
        }
        let week = TimeDelta::hours(168).num_seconds();
        let duration = match (self.duration_hours, self.duration_seconds) {
            (hours, None) => {
                let hours = hours.unwrap_or(DEFAULT_HOURS);
                if !DURATIONS.contains(&hours) {
                    return Err("Pick one of the durations");
                }
                TimeDelta::hours(hours)
            }
            (None, Some(seconds)) if test_deployment && (1..=week).contains(&seconds) => {
                TimeDelta::seconds(seconds)
            }
            _ => return Err("Pick one of the durations"),
        };
        Ok(ValidPoll {
            question,
            answers,
            multi: self.multi,
            duration,
        })
    }
}

/// One answer's votes.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    pub count: usize,
    /// Who chose it, in the order they voted.
    pub voter_ids: Vec<String>,
}

/// A poll as one person may see it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollView {
    pub question: String,
    pub answers: Vec<String>,
    pub multi: bool,
    pub ends_at: String,
    pub ended: bool,
    /// How many people have voted.
    pub voter_count: usize,
    /// Each answer's votes, in the answers' order: only for someone who has voted, or once the
    /// poll has ended.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub results: Option<Vec<Tally>>,
}

/// A poll with every vote in it, which views are cut from.
struct Poll {
    channel_id: String,
    sender_id: String,
    question: String,
    answers: Vec<String>,
    multi: bool,
    ends_at: String,
    ended_at: Option<String>,
    /// Each vote's voter and answer, in the order they were cast.
    votes: Vec<(String, usize)>,
}

impl Poll {
    /// Ended early or on time: a poll whose time is up counts as ended before its timer has
    /// recorded it.
    fn ended(&self, now: DateTime<Utc>) -> bool {
        self.ended_at.is_some() || closes(&self.ends_at).is_none_or(|at| at <= now)
    }

    fn voters(&self) -> HashSet<&str> {
        self.votes.iter().map(|(user, _)| user.as_str()).collect()
    }

    fn has_voted(&self, user_id: &str) -> bool {
        self.votes.iter().any(|(user, _)| user == user_id)
    }

    fn tallies(&self) -> Vec<Tally> {
        let mut tallies = vec![
            Tally {
                count: 0,
                voter_ids: Vec::new()
            };
            self.answers.len()
        ];
        for (user, answer) in &self.votes {
            if let Some(tally) = tallies.get_mut(*answer) {
                tally.count += 1;
                tally.voter_ids.push(user.clone());
            }
        }
        tallies
    }

    fn view_for(&self, viewer: &str, now: DateTime<Utc>) -> PollView {
        let ended = self.ended(now);
        PollView {
            question: self.question.clone(),
            answers: self.answers.clone(),
            multi: self.multi,
            ends_at: self.ends_at.clone(),
            ended,
            voter_count: self.voters().len(),
            results: (ended || self.has_voted(viewer)).then(|| self.tallies()),
        }
    }

    fn results_event(&self, message_id: &str, ended: bool) -> ServerEvent {
        ServerEvent::PollResults {
            message_id: message_id.to_string(),
            channel_id: self.channel_id.clone(),
            voter_count: self.voters().len(),
            results: self.tallies(),
            ended,
        }
    }
}

/// When a poll closes. `None` for a time that can't be read, which counts as passed.
fn closes(ends_at: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(ends_at)
        .ok()
        .map(|at| at.with_timezone(&Utc))
}

fn timestamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Secs, true)
}

type PollRow = (
    String,
    String,
    String,
    String,
    String,
    bool,
    String,
    Option<String>,
    Option<String>,
    Option<i64>,
);

/// The polls among the messages `ids`, with their votes, from one query.
async fn load<'e, E>(db: E, ids: &[&str]) -> sqlx::Result<HashMap<String, Poll>>
where
    E: sqlx::SqliteExecutor<'e>,
{
    let mut polls = HashMap::new();
    if ids.is_empty() {
        return Ok(polls);
    }
    let mut sql = QueryBuilder::<Sqlite>::new(
        "SELECT p.message_id, m.channel_id, m.sender_id, p.question, p.answers, p.multi, p.ends_at,
                p.ended_at, v.user_id, v.answer
         FROM polls p
         JOIN messages m ON m.id = p.message_id
         LEFT JOIN poll_votes v ON v.message_id = p.message_id
         WHERE p.message_id IN (",
    );
    let mut binds = sql.separated(", ");
    for id in ids {
        binds.push_bind(*id);
    }
    binds.push_unseparated(") ORDER BY v.created_at, v.rowid");
    let rows: Vec<PollRow> = sql.build_query_as().fetch_all(db).await?;
    for (
        message_id,
        channel_id,
        sender_id,
        question,
        answers,
        multi,
        ends_at,
        ended_at,
        user,
        answer,
    ) in rows
    {
        let poll = polls.entry(message_id).or_insert_with(|| Poll {
            channel_id,
            sender_id,
            question,
            answers: serde_json::from_str(&answers).unwrap_or_default(),
            multi,
            ends_at,
            ended_at,
            votes: Vec::new(),
        });
        if let (Some(user), Some(answer)) = (user, answer.and_then(|a| usize::try_from(a).ok())) {
            poll.votes.push((user, answer));
        }
    }
    Ok(polls)
}

/// Gives each message that is a poll its poll, as `viewer` may see it, from one query. Every
/// route that returns channel messages calls this; one that doesn't shows a poll as its question
/// alone, never its results.
pub async fn attach(db: &SqlitePool, viewer: &str, messages: &mut [Message]) -> sqlx::Result<()> {
    let ids: Vec<&str> = messages.iter().map(|m| m.id.as_str()).collect();
    let mut polls = load(db, &ids).await?;
    if polls.is_empty() {
        return Ok(());
    }
    let now = Utc::now();
    for message in messages.iter_mut() {
        if let Some(poll) = polls.remove(&message.id) {
            message.poll = Some(poll.view_for(viewer, now));
        }
    }
    Ok(())
}

/// GET /api/messages/{messageId}/poll: the poll as the caller may see it. The apps ask when a
/// poll's time is up and its results haven't come over the gateway.
pub async fn get_poll(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(message_id): Path<String>,
) -> AppResult<Json<PollView>> {
    let poll = load(&state.db, &[&message_id])
        .await?
        .remove(&message_id)
        .ok_or_else(|| AppError::not_found("Poll not found"))?;
    membership::require_channel_access(&state.db, &user.id, &poll.channel_id).await?;
    Ok(Json(poll.view_for(&user.id, Utc::now())))
}

/// Whether the message is a poll (whose text can't be edited: it is the question).
pub async fn is_poll(db: &SqlitePool, message_id: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM polls WHERE message_id = ?)")
        .bind(message_id)
        .fetch_one(db)
        .await
}

/// Stores a poll message: the message (its content the question), its search entry and its poll,
/// in one transaction. Returns the message with its poll as everyone sees it at first: no votes,
/// no results.
pub async fn create(
    db: &SqlitePool,
    id: String,
    channel_id: String,
    sender_id: String,
    poll: ValidPoll,
) -> sqlx::Result<Message> {
    let now = Utc::now();
    let ends_at = timestamp(now + poll.duration);
    let message = Message {
        id,
        channel_id,
        sender_id,
        content: poll.question.clone(),
        created_at: now.to_rfc3339(),
        edited_at: None,
        embeds: None,
        suppress_embeds: false,
        pinned_at: None,
        pinned_by: None,
        forward: None,
        poll: Some(PollView {
            question: poll.question,
            answers: poll.answers,
            multi: poll.multi,
            ends_at,
            ended: false,
            voter_count: 0,
            results: None,
        }),
    };
    let view = message.poll.as_ref().expect("set above");

    let mut tx = db.begin().await?;
    sqlx::query("INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(&message.id)
        .bind(&message.channel_id)
        .bind(&message.sender_id)
        .bind(&message.content)
        .bind(&message.created_at)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)")
        .bind(&message.id)
        .bind(&message.content)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO polls (message_id, question, answers, multi, ends_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&message.id)
    .bind(&view.question)
    .bind(serde_json::to_string(&view.answers).unwrap_or_default())
    .bind(view.multi)
    .bind(&view.ends_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(message)
}

/// Records `user_id`'s vote (`answers` replace any they had; none takes it back), if they can
/// read the poll's channel and it is open, then tells the channel: everyone how many have voted,
/// the voters each answer's votes, and someone who took their vote back that it's gone. A refusal
/// is in words for the voter.
pub async fn vote(
    state: &AppState,
    user_id: &str,
    message_id: &str,
    answers: Vec<usize>,
) -> sqlx::Result<Result<(), &'static str>> {
    let Some(poll) = load(&state.db, &[message_id]).await?.remove(message_id) else {
        return Ok(Err("That poll was deleted"));
    };
    if membership::can_access_channel(&state.db, user_id, &poll.channel_id).await? != Some(true) {
        return Ok(Err("Not a member of this server"));
    }
    let mut chosen = answers.clone();
    chosen.sort_unstable();
    chosen.dedup();
    if chosen.len() != answers.len() || chosen.iter().any(|&a| a >= poll.answers.len()) {
        return Ok(Err("Pick answers from the poll"));
    }
    if !poll.multi && chosen.len() > 1 {
        return Ok(Err("This poll takes one answer"));
    }

    // Immediate: the check that it is open and the votes are one write, so none lands after the
    // end ([`end`] writes too).
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let open: Option<(String, Option<String>)> =
        sqlx::query_as("SELECT ends_at, ended_at FROM polls WHERE message_id = ?")
            .bind(message_id)
            .fetch_optional(&mut *tx)
            .await?;
    match open {
        None => return Ok(Err("That poll was deleted")),
        Some((ends_at, ended_at)) => {
            if ended_at.is_some() || closes(&ends_at).is_none_or(|at| at <= Utc::now()) {
                return Ok(Err("This poll has ended"));
            }
        }
    }
    sqlx::query("DELETE FROM poll_votes WHERE message_id = ? AND user_id = ?")
        .bind(message_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    let now = Utc::now().to_rfc3339();
    for answer in &chosen {
        sqlx::query(
            "INSERT INTO poll_votes (message_id, user_id, answer, created_at) VALUES (?, ?, ?, ?)",
        )
        .bind(message_id)
        .bind(user_id)
        .bind(i64::try_from(*answer).unwrap_or_default())
        .bind(&now)
        .execute(&mut *tx)
        .await?;
    }
    let Some(poll) = load(&mut *tx, &[message_id]).await?.remove(message_id) else {
        return Ok(Err("That poll was deleted"));
    };
    tx.commit().await?;

    // The voters first, so a voter's counts and the new total arrive together. Only those still
    // in the server: someone who left keeps no view of the channel.
    let members = membership::channel_server_members(&state.db, &poll.channel_id).await?;
    let voters: HashSet<String> = poll
        .voters()
        .into_iter()
        .filter(|voter| members.contains(*voter))
        .map(str::to_string)
        .collect();
    let gateway = &state.gateway;
    gateway
        .send_to_users(&voters, &poll.results_event(message_id, false), None)
        .await;
    let update = |voted| ServerEvent::PollUpdate {
        message_id: message_id.to_string(),
        channel_id: poll.channel_id.clone(),
        voter_count: poll.voters().len(),
        voted,
    };
    gateway
        .broadcast_channel(&poll.channel_id, &update(None), None)
        .await;
    if !poll.has_voted(user_id) {
        gateway.send_to_user(user_id, &update(Some(false))).await;
    }
    Ok(Ok(()))
}

/// The author or an admin ends a poll before its time. A refusal is in words for them.
pub async fn end_early(
    state: &AppState,
    user_id: &str,
    message_id: &str,
) -> sqlx::Result<Result<(), &'static str>> {
    let Some(poll) = load(&state.db, &[message_id]).await?.remove(message_id) else {
        return Ok(Err("That poll was deleted"));
    };
    let role: Option<String> = sqlx::query_scalar(
        "SELECT m.role FROM memberships m JOIN channels c ON c.server_id = m.server_id
         WHERE c.id = ? AND m.user_id = ?",
    )
    .bind(&poll.channel_id)
    .bind(user_id)
    .fetch_optional(&state.db)
    .await?;
    let Some(role) = role else {
        return Ok(Err("Not a member of this server"));
    };
    if poll.sender_id != user_id && !membership::is_admin(&role) {
        return Ok(Err("Only the poll's author or an admin can end it"));
    }
    // Already over, early or on time: its timer tells everyone, if it hasn't.
    if !poll.ended(Utc::now()) {
        let ended = end(state, message_id, &timestamp(Utc::now())).await?;
        // An admin ending someone else's poll is recorded; its author ending it is not.
        if ended && poll.sender_id != user_id {
            let action = crate::audit::Action::PollEnd;
            let (author, channel) = (&poll.sender_id, &poll.channel_id);
            crate::audit::record_message(&state.db, user_id, action, message_id, author, channel)
                .await;
        }
    }
    Ok(Ok(()))
}

/// Ends the poll as of `at`, unless it has ended already, and gives everyone in its channel the
/// results. Whether this ended it.
pub async fn end(state: &AppState, message_id: &str, at: &str) -> sqlx::Result<bool> {
    let mut tx = state.db.begin_with("BEGIN IMMEDIATE").await?;
    let ended =
        sqlx::query("UPDATE polls SET ended_at = ? WHERE message_id = ? AND ended_at IS NULL")
            .bind(at)
            .bind(message_id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            == 1;
    if !ended {
        return Ok(false);
    }
    let poll = load(&mut *tx, &[message_id]).await?.remove(message_id);
    tx.commit().await?;
    if let Some(poll) = poll {
        state
            .gateway
            .broadcast_channel(
                &poll.channel_id,
                &poll.results_event(message_id, true),
                None,
            )
            .await;
    }
    Ok(true)
}

/// Ends the poll when its time is up, by a timer of its own. One that ended before (early, or
/// with its message deleted) is left as it is.
pub fn schedule(state: &Arc<AppState>, message_id: String, ends_at: String) {
    let state = Arc::clone(state);
    tokio::spawn(async move {
        if let Some(at) = closes(&ends_at) {
            // Tokio sleeps on a clock of its own: wake, and sleep the rest if that was early.
            while let Ok(left) = (at - Utc::now()).to_std() {
                if left.is_zero() {
                    break;
                }
                tokio::time::sleep(left).await;
            }
        }
        if let Err(e) = end(&state, &message_id, &ends_at).await {
            tracing::error!("Ending poll {message_id}: {e}");
        }
    });
}

/// Sets the timers of the polls still open, at startup (they live in memory); those whose time
/// passed while the server was down end at once. Returns how many there are.
pub async fn resume(state: &Arc<AppState>) -> sqlx::Result<usize> {
    let open: Vec<(String, String)> =
        sqlx::query_as("SELECT message_id, ends_at FROM polls WHERE ended_at IS NULL")
            .fetch_all(&state.db)
            .await?;
    let count = open.len();
    for (message_id, ends_at) in open {
        schedule(state, message_id, ends_at);
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn poll(answers: &[&str]) -> NewPoll {
        NewPoll {
            question: "  Which night?  ".into(),
            answers: answers.iter().map(|a| a.to_string()).collect(),
            multi: false,
            duration_hours: None,
            duration_seconds: None,
        }
    }

    #[test]
    fn a_poll_is_trimmed_and_runs_a_day_unless_told() {
        let valid = poll(&[" Friday", "Saturday "]).validate(false).unwrap();
        assert_eq!(valid.question, "Which night?");
        assert_eq!(valid.answers, ["Friday", "Saturday"]);
        assert_eq!(valid.duration, TimeDelta::hours(24));
        for hours in DURATIONS {
            let chosen = NewPoll {
                duration_hours: Some(hours),
                ..poll(&["a", "b"])
            };
            assert_eq!(
                chosen.validate(false).unwrap().duration,
                TimeDelta::hours(hours)
            );
        }
    }

    #[test]
    fn what_a_poll_may_not_be() {
        let refused = |p: NewPoll| p.validate(false).unwrap_err();
        assert_eq!(
            refused(NewPoll {
                question: "   ".into(),
                ..poll(&["a", "b"])
            }),
            "Ask a question"
        );
        assert!(NewPoll {
            question: "q".repeat(300),
            ..poll(&["a", "b"])
        }
        .validate(false)
        .is_ok());
        assert_eq!(
            refused(NewPoll {
                question: "q".repeat(301),
                ..poll(&["a", "b"])
            }),
            "A question can be at most 300 characters"
        );
        assert_eq!(refused(poll(&["only one"])), "A poll has 2 to 10 answers");
        assert!(poll(&["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"])
            .validate(false)
            .is_ok());
        assert_eq!(
            refused(poll(&[
                "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"
            ])),
            "A poll has 2 to 10 answers"
        );
        assert_eq!(refused(poll(&["a", "  "])), "An answer can't be empty");
        assert!(poll(&["é".repeat(55).as_str(), "b"])
            .validate(false)
            .is_ok());
        assert_eq!(
            refused(poll(&["a".repeat(56).as_str(), "b"])),
            "An answer can be at most 55 characters"
        );
        assert_eq!(
            refused(poll(&["Yes", " yes"])),
            "Each answer can be given only once"
        );
        assert_eq!(
            refused(NewPoll {
                duration_hours: Some(2),
                ..poll(&["a", "b"])
            }),
            "Pick one of the durations"
        );
    }

    #[test]
    fn seconds_are_for_test_deployments_only() {
        let short = || NewPoll {
            duration_seconds: Some(30),
            ..poll(&["a", "b"])
        };
        assert_eq!(
            short().validate(false).unwrap_err(),
            "Pick one of the durations"
        );
        assert_eq!(
            short().validate(true).unwrap().duration,
            TimeDelta::seconds(30)
        );
        let both = NewPoll {
            duration_hours: Some(1),
            ..short()
        };
        assert!(both.validate(true).is_err());
    }

    #[test]
    fn results_are_for_voters_and_for_everyone_at_the_end() {
        let now = Utc::now();
        let mut poll = Poll {
            channel_id: "c".into(),
            sender_id: "author".into(),
            question: "q".into(),
            answers: vec!["a".into(), "b".into()],
            multi: true,
            ends_at: timestamp(now + TimeDelta::hours(1)),
            ended_at: None,
            votes: vec![("tim".into(), 1), ("maya".into(), 0), ("maya".into(), 1)],
        };
        let tim = poll.view_for("tim", now);
        assert_eq!(tim.voter_count, 2);
        assert_eq!(
            tim.results.unwrap(),
            [
                Tally {
                    count: 1,
                    voter_ids: vec!["maya".into()]
                },
                Tally {
                    count: 2,
                    voter_ids: vec!["tim".into(), "maya".into()]
                },
            ]
        );
        let author = poll.view_for("author", now);
        assert_eq!(
            (author.voter_count, author.results, author.ended),
            (2, None, false)
        );

        // Its time is up: ended for everyone, before the timer records it.
        assert!(poll
            .view_for("author", now + TimeDelta::hours(2))
            .results
            .is_some());
        poll.ended_at = Some(timestamp(now));
        let ended = poll.view_for("author", now);
        assert!(ended.ended && ended.results.is_some());
    }
}
