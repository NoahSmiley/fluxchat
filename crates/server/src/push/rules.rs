//! Who is pushed for a message: someone away (no gateway connection open, or idle), not on Do Not
//! Disturb, whose notification settings call for it, as the desktop decides for its own
//! notifications.

use crate::notification_settings::{Level, NotificationSettings};

/// Someone who might be told of a message, with a push device.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub username: String,
    /// Their stored status (`online`, `idle`, `dnd` or `invisible`).
    pub status: String,
    /// Whether any gateway connection of theirs is open: then they hear it there, unless idle.
    pub connected: bool,
    pub settings: NotificationSettings,
}

/// A channel message as the rules see it.
#[derive(Debug, Clone, Copy)]
pub struct ChannelMessage<'a> {
    pub channel_id: &'a str,
    /// The channel's category (its parent), whose settings it falls back on.
    pub category_id: Option<&'a str>,
    pub content: &'a str,
}

/// Away from every app that would tell them: none connected, or idle (the desktop sets that after
/// ten minutes without input, and a desktop left open shouldn't hold the phone's notifications
/// back); never on Do Not Disturb.
fn away(candidate: &Candidate) -> bool {
    candidate.status != "dnd" && (!candidate.connected || candidate.status == "idle")
}

/// Whether a channel message pushes to the candidate (a member other than its sender) at `now_ms`:
/// away, the channel and its category not muted, and its level `all`, or `only_mentions` with a
/// mention of them (`@name`, `@everyone`, `@here`) that isn't muted there.
pub fn wants_channel_message(
    candidate: &Candidate,
    message: &ChannelMessage<'_>,
    now_ms: i64,
) -> bool {
    let settings = &candidate.settings;
    let (channel, category) = (message.channel_id, message.category_id);
    if !away(candidate) || settings.muted(channel, category, now_ms) {
        return false;
    }
    match settings.level(channel, category) {
        Level::All => true,
        Level::None => false,
        Level::OnlyMentions => {
            !settings.mentions_muted(channel, category)
                && crate::read_states::mentions(message.content, &candidate.username)
        }
    }
}

/// Whether a message in a thread pushes to the candidate, as the desktop decides for a thread
/// (`shouldNotifyThread`): `message` names the thread's channel (whose settings it follows) and
/// that channel's category. Never while away is false or that channel or category is muted, nor
/// at level `none`; then for every message of a thread they follow, else for a mention of them
/// that isn't muted there.
pub fn wants_thread_message(
    candidate: &Candidate,
    following: bool,
    message: &ChannelMessage<'_>,
    now_ms: i64,
) -> bool {
    let settings = &candidate.settings;
    let (channel, category) = (message.channel_id, message.category_id);
    if !away(candidate) || settings.muted(channel, category, now_ms) {
        return false;
    }
    if settings.level(channel, category) == Level::None {
        return false;
    }
    following
        || (!settings.mentions_muted(channel, category)
            && crate::read_states::mentions(message.content, &candidate.username))
}

/// Whether a DM pushes to the other person: whenever they are away and not on Do Not Disturb.
pub fn wants_dm(candidate: &Candidate) -> bool {
    away(candidate)
}
