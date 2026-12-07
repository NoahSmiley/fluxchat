//! The relay for end-to-end encrypted calls (docs/E2EE.md).
//!
//! The server is not in a call's MLS group and never parses MLS: key
//! packages, commits and welcomes are opaque strings here. It orders the
//! group's changes, one at a time, and hands each message to the voice
//! connections that need it.
//!
//! Per voice channel it keeps the members as of the last accepted commit, the
//! epoch, the adds and removes waiting, and the change in flight:
//!
//! 1. The first key package makes its sender the only member (`e2ee_create`).
//!    Later ones wait as adds; a leave waits as a remove.
//! 2. With nothing in flight, everything waiting goes to the members as
//!    `e2ee_proposals`, and again every `repropose_after` until a commit comes.
//! 3. The first commit for the epoch wins: the staying members get it, the
//!    added ones the welcome.
//! 4. Once every member is ready, or `ready_deadline` after the commit, they
//!    all get `e2ee_execute`. Then the next change goes out.
//!
//! A key package from someone already in the group (or `e2ee_reset`) takes
//! them out and adds them back in one change. When no member able to commit
//! is left, the group ends and the first joiner waiting creates the next one.
//!
//! Only a user's voice connection counts: it alone may send these events and
//! it alone receives them. The gateway reports every voice join and leave
//! here, so the relay's view of who is in each call is the gateway's.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use crate::ws::events::{E2eeAdd, ServerEvent};
use crate::ws::gateway::{ClientId, Outbox, OutboxReceiver, DEFAULT_OUTBOX_LIMIT};

/// The call protocol a voice join must declare (`e2ee` on `voice_state_update`).
pub const PROTOCOL: u32 = 1;

/// The longest MLS message relayed. Far above a real one (a welcome into a
/// call of a hundred is tens of KB); it stops a participant from parking
/// megabytes in the server's memory or everyone else's.
const MAX_MESSAGE_LEN: usize = 1 << 20;

fn relayable(message: &str) -> bool {
    !message.is_empty() && message.len() <= MAX_MESSAGE_LEN
}

/// How long the relay waits. The defaults are the ones in docs/E2EE.md.
#[derive(Debug, Clone, Copy)]
pub struct E2eeTiming {
    /// From the winning commit to `e2ee_execute` when someone never says ready.
    pub ready_deadline: Duration,
    /// From proposals to sending them again when no commit has come.
    pub repropose_after: Duration,
}

impl Default for E2eeTiming {
    fn default() -> Self {
        Self {
            ready_deadline: Duration::from_millis(1500),
            repropose_after: Duration::from_millis(3000),
        }
    }
}

/// Orders the group changes of every call. Its lock is only ever held alone:
/// every method takes it, finishes without awaiting, and releases it.
#[derive(Clone, Default)]
pub struct E2eeRelay {
    shared: Arc<Shared>,
}

#[derive(Default)]
struct Shared {
    calls: Mutex<HashMap<String, Call>>,
    timing: E2eeTiming,
}

/// Each change in flight gets a fresh step, so a timer set for an earlier one
/// does nothing. Process-wide, so a call that ends and starts again can't
/// match an old timer.
static NEXT_STEP: AtomicU64 = AtomicU64::new(1);

impl E2eeRelay {
    pub fn new(timing: E2eeTiming) -> Self {
        Self {
            shared: Arc::new(Shared {
                calls: Mutex::default(),
                timing,
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Call>> {
        // A panic mid-change leaves a call in some state, never a broken one
        // (every field stays valid on its own), so carry on.
        self.shared
            .calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Runs `change` on the call in `channel_id`, if there is one (or a new
    /// one when `create`), then forgets the call once nobody is left in it and
    /// starts the timers the change set.
    fn with_call(&self, channel_id: &str, create: bool, change: impl FnOnce(&mut Call)) {
        let timers = {
            let mut calls = self.lock();
            let call = if create {
                calls.entry(channel_id.to_string()).or_default()
            } else {
                match calls.get_mut(channel_id) {
                    Some(call) => call,
                    None => return,
                }
            };
            change(call);
            let timers = std::mem::take(&mut call.timers);
            if call.present.is_empty() && !call.has_group() {
                calls.remove(channel_id);
            }
            timers
        };
        for (timer, step) in timers {
            self.start_timer(channel_id, timer, step);
        }
    }

    fn start_timer(&self, channel_id: &str, timer: Timer, step: u64) {
        let timing = self.shared.timing;
        let delay = match timer {
            Timer::Repropose => timing.repropose_after,
            Timer::ReadyDeadline => timing.ready_deadline,
        };
        let relay = self.clone();
        let channel_id = channel_id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            relay.with_call(&channel_id, false, |call| {
                call.fire(&channel_id, timer, step)
            });
        });
    }

    /// The gateway put `client_id` in the call. Another connection of the same
    /// user that was in it is out.
    pub fn voice_joined(
        &self,
        channel_id: &str,
        user_id: &str,
        client_id: ClientId,
        outbox: Outbox,
    ) {
        self.with_call(channel_id, true, |call| {
            let conn = Conn {
                client_id,
                outbox,
                held: None,
            };
            call.joined(channel_id, user_id, conn)
        });
    }

    /// The gateway took `client_id` out of the call: a leave, a disconnect (once its
    /// grace is over), a move to another channel or an admin's move.
    pub fn voice_left(&self, channel_id: &str, user_id: &str, client_id: ClientId) {
        self.with_call(channel_id, false, |call| {
            call.left(channel_id, user_id, client_id)
        });
    }

    /// The voice connection `client_id` dropped and the gateway holds its seat for
    /// the grace period: it stays in the group, and what is sent to it meanwhile is
    /// kept for the connection that resumes the seat.
    pub fn voice_held(&self, channel_id: &str, user_id: &str, client_id: ClientId) {
        self.with_call(channel_id, false, |call| call.hold(user_id, client_id));
    }

    /// A new connection of the user resumed the seat `from` had (`resume: true` on
    /// the join): it takes over their leaf, the relay's messages go to it from now
    /// on, after what `from` was sent while held. Nothing re-keys. False when `from`
    /// isn't the user's voice connection in the call.
    pub fn voice_resumed(
        &self,
        channel_id: &str,
        user_id: &str,
        from: ClientId,
        to: ClientId,
        outbox: Outbox,
    ) -> bool {
        let mut resumed = false;
        self.with_call(channel_id, false, |call| {
            resumed = call.resume(user_id, from, to, outbox);
        });
        resumed
    }

    /// The channel is gone (a deleted room): so is its call.
    pub fn channel_cleared(&self, channel_id: &str) {
        self.lock().remove(channel_id);
    }

    /// The connection closed: it leaves any call the gateway hadn't already
    /// taken it out of, unless the gateway holds its seat.
    pub fn connection_closed(&self, client_id: ClientId) {
        let in_calls: Vec<(String, String)> = self
            .lock()
            .iter()
            .flat_map(|(channel_id, call)| {
                call.present
                    .iter()
                    .filter(|(_, conn)| conn.client_id == client_id && conn.held.is_none())
                    .map(|(user_id, _)| (channel_id.clone(), user_id.clone()))
            })
            .collect();
        for (channel_id, user_id) in in_calls {
            self.voice_left(&channel_id, &user_id, client_id);
        }
    }

    /// `e2ee_key_package` and `e2ee_reset`: the first in creates the group,
    /// anyone else waits to be added (taken out first if already a member).
    pub fn key_package(
        &self,
        channel_id: &str,
        user_id: &str,
        client_id: ClientId,
        key_package: String,
    ) {
        if !relayable(&key_package) {
            return;
        }
        self.with_call(channel_id, false, |call| {
            if call.is_voice_connection(user_id, client_id) {
                call.key_package(channel_id, user_id, client_id, key_package);
            }
        });
    }

    /// `e2ee_commit`: the first for the current epoch wins.
    pub fn commit(
        &self,
        channel_id: &str,
        user_id: &str,
        client_id: ClientId,
        epoch: u64,
        commit: String,
        welcome: Option<String>,
    ) {
        if !relayable(&commit) || !welcome.as_deref().is_none_or(relayable) {
            return;
        }
        self.with_call(channel_id, false, |call| {
            if call.is_voice_connection(user_id, client_id) {
                call.commit(channel_id, user_id, epoch, commit, welcome);
            }
        });
    }

    /// `e2ee_ready`: the member has the keys for `epoch` in place.
    pub fn ready(&self, channel_id: &str, user_id: &str, client_id: ClientId, epoch: u64) {
        self.with_call(channel_id, false, |call| {
            if call.is_voice_connection(user_id, client_id) {
                call.ready(channel_id, user_id, epoch);
            }
        });
    }

    /// The members as of the last accepted commit, and the epoch (for tests
    /// and diagnostics).
    pub fn group(&self, channel_id: &str) -> Option<(Vec<String>, u64)> {
        let calls = self.lock();
        let call = calls.get(channel_id).filter(|call| call.has_group())?;
        Some((call.members.keys().cloned().collect(), call.epoch))
    }
}

/// A voice connection: where its user's e2ee events go.
struct Conn {
    client_id: ClientId,
    /// The connection's outgoing queue, so the relay sends without taking
    /// the gateway's locks.
    outbox: Outbox,
    /// While the connection is gone and the gateway holds its seat: what was sent
    /// to it since, for the connection that resumes the seat.
    held: Option<OutboxReceiver>,
}

/// A key package waiting to be added, with the connection it came from: only
/// that connection can use the welcome.
#[derive(Clone)]
struct Add {
    user_id: String,
    client_id: ClientId,
    key_package: String,
}

enum InFlight {
    /// The proposals are out. Their content never changes once sent, because
    /// a commit made from them may already be on its way.
    Proposed {
        adds: Vec<Add>,
        removes: BTreeSet<String>,
    },
    /// The commit is out; waiting for the members to be ready.
    Committed { ready: HashSet<String> },
}

#[derive(Clone, Copy)]
enum Timer {
    Repropose,
    ReadyDeadline,
}

#[derive(Default)]
struct Call {
    /// Who is in the voice channel, by user id, with their voice connection.
    present: HashMap<String, Conn>,
    /// The group's members as of the last accepted commit, with the
    /// connection holding their group state. Empty while there is no group.
    members: BTreeMap<String, ClientId>,
    epoch: u64,
    /// In arrival order: the first of them creates the next group.
    waiting_adds: Vec<Add>,
    waiting_removes: BTreeSet<String>,
    in_flight: Option<InFlight>,
    step: u64,
    /// Timers to start once the lock is released.
    timers: Vec<(Timer, u64)>,
}

impl Call {
    fn has_group(&self) -> bool {
        !self.members.is_empty()
    }

    fn is_voice_connection(&self, user_id: &str, client_id: ClientId) -> bool {
        self.present
            .get(user_id)
            .is_some_and(|conn| conn.client_id == client_id)
    }

    fn is_waiting_add(&self, user_id: &str) -> bool {
        self.waiting_adds.iter().any(|a| a.user_id == user_id)
    }

    /// A member whose voice connection holds the group and who isn't on the
    /// way out or being added back: it gets the group's messages, may commit,
    /// and its readiness counts.
    fn is_active(&self, user_id: &str) -> bool {
        let removing = match &self.in_flight {
            Some(InFlight::Proposed { removes, .. }) => removes.contains(user_id),
            _ => false,
        };
        self.members
            .get(user_id)
            .is_some_and(|&client_id| self.is_voice_connection(user_id, client_id))
            && !self.waiting_removes.contains(user_id)
            && !self.is_waiting_add(user_id)
            && !removing
    }

    fn active_members(&self) -> Vec<String> {
        self.members
            .keys()
            .filter(|user_id| self.is_active(user_id))
            .cloned()
            .collect()
    }

    /// Sends to `user_id` if `client_id` is their voice connection.
    fn send(&self, user_id: &str, client_id: ClientId, event: &ServerEvent) {
        let Some(conn) = self
            .present
            .get(user_id)
            .filter(|conn| conn.client_id == client_id)
        else {
            return;
        };
        match serde_json::to_string(event) {
            // Dropped only for a connection that is closing, or too far behind (and closed).
            Ok(text) => conn.outbox.send(text.into()),
            Err(e) => tracing::error!("Serializing {event:?}: {e}"),
        }
    }

    fn send_to_active(&self, event: &ServerEvent) {
        for user_id in self.active_members() {
            self.send(&user_id, self.members[&user_id], event);
        }
    }

    /// Moves to the next change in flight (or none), with its timer.
    fn enter(&mut self, in_flight: Option<InFlight>, timer: Option<Timer>) {
        self.in_flight = in_flight;
        self.step = NEXT_STEP.fetch_add(1, Ordering::Relaxed);
        if let Some(timer) = timer {
            self.timers.push((timer, self.step));
        }
    }

    fn joined(&mut self, channel_id: &str, user_id: &str, conn: Conn) {
        if let Some(previous) = self.present.get(user_id).map(|c| c.client_id) {
            if previous == conn.client_id {
                return;
            }
            self.left(channel_id, user_id, previous);
        }
        self.present.insert(user_id.to_string(), conn);
    }

    /// The user's voice connection `client_id` is gone but its seat held: what is
    /// sent to it is kept from now on.
    fn hold(&mut self, user_id: &str, client_id: ClientId) {
        if let Some(conn) = self.present.get_mut(user_id) {
            if conn.client_id == client_id {
                let (outbox, kept) = Outbox::new(DEFAULT_OUTBOX_LIMIT);
                conn.outbox = outbox;
                conn.held = Some(kept);
            }
        }
    }

    /// Moves the user's place in the call from `from` to `to`: their voice
    /// connection, their leaf, an add of theirs waiting or in flight. Then what was
    /// kept while `from` was held goes to `to`, in order, before anything newer.
    fn resume(&mut self, user_id: &str, from: ClientId, to: ClientId, outbox: Outbox) -> bool {
        let kept = match self.present.get_mut(user_id) {
            Some(conn) if conn.client_id == from => {
                conn.client_id = to;
                conn.outbox = outbox;
                conn.held.take()
            }
            _ => return false,
        };
        if let Some(member) = self.members.get_mut(user_id) {
            if *member == from {
                *member = to;
            }
        }
        let in_flight = match &mut self.in_flight {
            Some(InFlight::Proposed { adds, .. }) => Some(adds),
            _ => None,
        };
        for add in self.waiting_adds.iter_mut().chain(in_flight.into_iter().flatten()) {
            if add.user_id == user_id && add.client_id == from {
                add.client_id = to;
            }
        }
        if let (Some(mut kept), Some(conn)) = (kept, self.present.get(user_id)) {
            while let Ok(text) = kept.try_recv() {
                conn.outbox.send(text);
            }
        }
        true
    }

    fn left(&mut self, channel_id: &str, user_id: &str, client_id: ClientId) {
        if !self.is_voice_connection(user_id, client_id) {
            return;
        }
        self.present.remove(user_id);
        self.waiting_adds.retain(|a| a.user_id != user_id);
        let being_added = match &self.in_flight {
            Some(InFlight::Proposed { adds, .. }) => adds.iter().any(|a| a.user_id == user_id),
            _ => false,
        };
        if self.members.contains_key(user_id) || being_added {
            self.waiting_removes.insert(user_id.to_string());
        }
        self.settle(channel_id);
    }

    fn key_package(
        &mut self,
        channel_id: &str,
        user_id: &str,
        client_id: ClientId,
        key_package: String,
    ) {
        if !self.has_group() {
            self.create(channel_id, user_id, client_id);
            self.propose(channel_id);
            return;
        }
        // From a member this is a reset: `propose` takes them out as it adds
        // them back. A newer key package replaces one still waiting.
        self.waiting_adds.retain(|a| a.user_id != user_id);
        self.waiting_adds.push(Add {
            user_id: user_id.to_string(),
            client_id,
            key_package,
        });
        self.settle(channel_id);
    }

    /// After someone left or broke: ends a group nobody can commit in, lets
    /// a change go that waited only for them, and starts the next change.
    fn settle(&mut self, channel_id: &str) {
        if self.has_group() && self.active_members().is_empty() {
            self.restart(channel_id);
            return;
        }
        self.execute_if_ready(channel_id);
        self.propose(channel_id);
    }

    fn create(&mut self, channel_id: &str, user_id: &str, client_id: ClientId) {
        self.members.insert(user_id.to_string(), client_id);
        self.epoch = 0;
        let event = ServerEvent::E2eeCreate {
            channel_id: channel_id.to_string(),
        };
        self.send(user_id, client_id, &event);
    }

    /// The group ends. The first joiner still waiting creates the next one;
    /// the others wait to be added to it.
    fn restart(&mut self, channel_id: &str) {
        let mut joiners = Vec::new();
        if let Some(InFlight::Proposed { adds, .. }) = self.in_flight.take() {
            joiners.extend(adds.into_iter().filter(|a| {
                self.is_voice_connection(&a.user_id, a.client_id)
                    && !self.is_waiting_add(&a.user_id)
            }));
        }
        joiners.append(&mut self.waiting_adds);
        self.members.clear();
        self.waiting_removes.clear();
        self.epoch = 0;
        self.enter(None, None);

        let mut joiners = joiners.into_iter();
        if let Some(first) = joiners.next() {
            self.create(channel_id, &first.user_id, first.client_id);
        }
        self.waiting_adds = joiners.collect();
        self.propose(channel_id);
    }

    /// With nothing in flight, sends everything waiting to the members.
    fn propose(&mut self, channel_id: &str) {
        if self.in_flight.is_some() || !self.has_group() {
            return;
        }
        if self.active_members().is_empty() {
            self.restart(channel_id);
            return;
        }
        // Leaves of people who never made it into the group need nothing.
        let removes: BTreeSet<String> = self
            .waiting_removes
            .iter()
            .chain(self.waiting_adds.iter().map(|a| &a.user_id))
            .filter(|user_id| self.members.contains_key(*user_id))
            .cloned()
            .collect();
        self.waiting_removes.clear();
        if removes.is_empty() && self.waiting_adds.is_empty() {
            return;
        }
        let adds = std::mem::take(&mut self.waiting_adds);
        self.enter(
            Some(InFlight::Proposed { adds, removes }),
            Some(Timer::Repropose),
        );
        self.send_proposals(channel_id);
    }

    fn send_proposals(&self, channel_id: &str) {
        let Some(InFlight::Proposed { adds, removes }) = &self.in_flight else {
            return;
        };
        let event = ServerEvent::E2eeProposals {
            channel_id: channel_id.to_string(),
            epoch: self.epoch,
            add: adds
                .iter()
                .map(|a| E2eeAdd {
                    user_id: a.user_id.clone(),
                    key_package: a.key_package.clone(),
                })
                .collect(),
            remove: removes.iter().cloned().collect(),
        };
        self.send_to_active(&event);
    }

    fn commit(
        &mut self,
        channel_id: &str,
        user_id: &str,
        epoch: u64,
        commit: String,
        welcome: Option<String>,
    ) {
        if epoch != self.epoch || !self.is_active(user_id) {
            return;
        }
        let Some(InFlight::Proposed { adds, .. }) = &self.in_flight else {
            return;
        };
        // Without its welcome a commit that adds anyone would leave them out.
        if !adds.is_empty() && welcome.is_none() {
            return;
        }
        let staying = self.active_members();
        let Some(InFlight::Proposed { adds, removes }) = self.in_flight.take() else {
            return;
        };
        for user_id in &removes {
            self.members.remove(user_id);
        }
        for add in &adds {
            self.members.insert(add.user_id.clone(), add.client_id);
        }
        self.epoch += 1;
        self.enter(
            Some(InFlight::Committed {
                ready: HashSet::new(),
            }),
            Some(Timer::ReadyDeadline),
        );

        let committed = ServerEvent::E2eeCommit {
            channel_id: channel_id.to_string(),
            epoch: self.epoch,
            commit,
        };
        for user_id in &staying {
            self.send(user_id, self.members[user_id], &committed);
        }
        if let Some(welcome) = welcome.filter(|_| !adds.is_empty()) {
            let welcomed = ServerEvent::E2eeWelcome {
                channel_id: channel_id.to_string(),
                epoch: self.epoch,
                welcome,
            };
            // Someone who has sent a newer key package since can't use it.
            for add in adds.iter().filter(|a| !self.is_waiting_add(&a.user_id)) {
                self.send(&add.user_id, add.client_id, &welcomed);
            }
        }
    }

    fn ready(&mut self, channel_id: &str, user_id: &str, epoch: u64) {
        if epoch != self.epoch || !self.is_active(user_id) {
            return;
        }
        let Some(InFlight::Committed { ready }) = &mut self.in_flight else {
            return;
        };
        ready.insert(user_id.to_string());
        self.execute_if_ready(channel_id);
    }

    fn execute_if_ready(&mut self, channel_id: &str) {
        let Some(InFlight::Committed { ready }) = &self.in_flight else {
            return;
        };
        if self.active_members().iter().all(|u| ready.contains(u)) {
            self.execute(channel_id);
        }
    }

    fn execute(&mut self, channel_id: &str) {
        self.enter(None, None);
        self.send_to_active(&ServerEvent::E2eeExecute {
            channel_id: channel_id.to_string(),
            epoch: self.epoch,
        });
        self.propose(channel_id);
    }

    fn fire(&mut self, channel_id: &str, timer: Timer, step: u64) {
        if step != self.step {
            return;
        }
        match (timer, &self.in_flight) {
            (Timer::Repropose, Some(InFlight::Proposed { .. })) => {
                self.send_proposals(channel_id);
                self.timers.push((Timer::Repropose, step));
            }
            (Timer::ReadyDeadline, Some(InFlight::Committed { .. })) => self.execute(channel_id),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    struct Client {
        id: ClientId,
        rx: OutboxReceiver,
    }

    impl Client {
        fn events(&mut self) -> Vec<Value> {
            let mut events = Vec::new();
            while let Ok(text) = self.rx.try_recv() {
                events.push(serde_json::from_str(&text).unwrap());
            }
            events
        }

        fn types(&mut self) -> Vec<String> {
            self.events()
                .iter()
                .map(|e| e["type"].as_str().unwrap().to_string())
                .collect()
        }
    }

    const CH: &str = "vc";

    fn join(call: &mut Call, user_id: &str, id: ClientId) -> Client {
        let (outbox, rx) = Outbox::new(DEFAULT_OUTBOX_LIMIT);
        call.joined(
            CH,
            user_id,
            Conn {
                client_id: id,
                outbox,
                held: None,
            },
        );
        Client { id, rx }
    }

    fn kp(call: &mut Call, user_id: &str, client: &Client, key_package: &str) {
        call.key_package(CH, user_id, client.id, key_package.to_string());
    }

    /// Alice and bob in a group at epoch 1 with nothing in flight.
    fn pair() -> (Call, Client, Client) {
        let mut call = Call::default();
        let mut alice = join(&mut call, "alice", 1);
        let mut bob = join(&mut call, "bob", 2);
        kp(&mut call, "alice", &alice, "kp-a");
        kp(&mut call, "bob", &bob, "kp-b");
        call.commit(CH, "alice", 0, "c1".into(), Some("w1".into()));
        call.ready(CH, "alice", 1);
        call.ready(CH, "bob", 1);
        assert!(call.in_flight.is_none());
        alice.events();
        bob.events();
        (call, alice, bob)
    }

    #[test]
    fn a_reset_by_the_only_member_creates_the_group_again() {
        let mut call = Call::default();
        let mut alice = join(&mut call, "alice", 1);
        kp(&mut call, "alice", &alice, "kp-a");
        kp(&mut call, "alice", &alice, "kp-a2");
        assert_eq!(alice.types(), ["e2ee_create", "e2ee_create"]);
        assert_eq!(call.members.len(), 1);
        assert!(call.in_flight.is_none() && call.waiting_adds.is_empty());
    }

    #[test]
    fn a_joiner_who_left_and_came_back_is_not_welcomed_on_the_old_key_package() {
        let mut call = Call::default();
        let mut alice = join(&mut call, "alice", 1);
        kp(&mut call, "alice", &alice, "kp-a");
        let bob = join(&mut call, "bob", 2);
        kp(&mut call, "bob", &bob, "kp-b");
        // Bob's add is in flight; he drops and comes back on a new connection.
        call.left(CH, "bob", 2);
        let mut bob = join(&mut call, "bob", 3);
        kp(&mut call, "bob", &bob, "kp-b2");
        alice.events();

        call.commit(CH, "alice", 0, "c1".into(), Some("w1".into()));
        assert_eq!(alice.types(), ["e2ee_commit"]);
        assert!(bob.events().is_empty(), "the welcome is for kp-b");
        // Alice alone counts for ready; then bob goes out and back in.
        call.ready(CH, "alice", 1);
        let events = alice.events();
        assert_eq!(events[0]["type"], "e2ee_execute");
        assert_eq!(events[1]["type"], "e2ee_proposals");
        assert_eq!(events[1]["remove"], serde_json::json!(["bob"]));
        assert_eq!(events[1]["add"][0]["keyPackage"], "kp-b2");
    }

    #[test]
    fn a_joiner_who_reset_meanwhile_is_not_welcomed_on_the_old_key_package() {
        let mut call = Call::default();
        let mut alice = join(&mut call, "alice", 1);
        kp(&mut call, "alice", &alice, "kp-a");
        let mut bob = join(&mut call, "bob", 2);
        kp(&mut call, "bob", &bob, "kp-b");
        // His add is in flight when his state breaks.
        kp(&mut call, "bob", &bob, "kp-b2");
        alice.events();

        call.commit(CH, "alice", 0, "c1".into(), Some("w1".into()));
        assert_eq!(alice.types(), ["e2ee_commit"]);
        assert!(bob.events().is_empty(), "the welcome is for kp-b");
    }

    #[test]
    fn a_takeover_by_another_connection_leaves_the_group() {
        let (mut call, mut alice, mut bob) = pair();
        let mut bob2 = join(&mut call, "bob", 9);
        let events = alice.events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["remove"], serde_json::json!(["bob"]));
        assert!(bob.events().is_empty() && bob2.events().is_empty());
        // The old connection can no longer act for bob.
        call.commit(CH, "bob", 1, "c".into(), None);
        assert!(matches!(call.in_flight, Some(InFlight::Proposed { .. })));
    }

    #[test]
    fn the_group_ends_when_only_broken_members_are_left() {
        let (mut call, mut alice, mut bob) = pair();
        call.left(CH, "alice", alice.id);
        // Alice's removal goes to bob, the one member left.
        assert_eq!(bob.types(), ["e2ee_proposals"]);
        // His state breaks before committing: nobody is left to commit.
        kp(&mut call, "bob", &bob, "kp-b2");
        assert_eq!(bob.types(), ["e2ee_create"]);
        assert_eq!(call.members.keys().collect::<Vec<_>>(), ["bob"]);
        assert_eq!(call.epoch, 0);
        assert!(alice.events().is_empty());
    }

    #[test]
    fn a_resumed_connection_takes_the_leaf_and_what_it_missed() {
        let (mut call, mut alice, mut bob) = pair();
        call.hold("bob", bob.id);
        // Cara joins while bob's connection is gone: he is still a member, and what he is sent
        // is kept.
        let mut cara = join(&mut call, "cara", 3);
        kp(&mut call, "cara", &cara, "kp-c");
        assert_eq!(alice.types(), ["e2ee_proposals"]);
        assert!(bob.events().is_empty());

        let (outbox, rx) = Outbox::new(DEFAULT_OUTBOX_LIMIT);
        let mut phone = Client { id: 9, rx };
        assert!(call.resume("bob", bob.id, phone.id, outbox));
        assert_eq!(phone.types(), ["e2ee_proposals"]);
        assert_eq!(call.members["bob"], 9);
        // Nothing was removed or re-added, and the new connection speaks for bob.
        call.commit(CH, "bob", 1, "c2".into(), Some("w2".into()));
        assert_eq!(phone.types(), ["e2ee_commit"]);
        assert_eq!(alice.types(), ["e2ee_commit"]);
        assert_eq!(cara.types(), ["e2ee_welcome"]);
        assert_eq!(call.members.len(), 3);
        // Only from the seat's connection.
        assert!(!call.resume("bob", bob.id, 10, Outbox::new(DEFAULT_OUTBOX_LIMIT).0));
    }

    #[test]
    fn a_resumed_joiner_is_welcomed_on_the_new_connection() {
        let mut call = Call::default();
        let mut alice = join(&mut call, "alice", 1);
        kp(&mut call, "alice", &alice, "kp-a");
        let bob = join(&mut call, "bob", 2);
        kp(&mut call, "bob", &bob, "kp-b");
        alice.events();
        // His add is in flight when his connection drops; he resumes on another.
        call.hold("bob", bob.id);
        let (outbox, rx) = Outbox::new(DEFAULT_OUTBOX_LIMIT);
        let mut phone = Client { id: 9, rx };
        assert!(call.resume("bob", bob.id, phone.id, outbox));
        call.commit(CH, "alice", 0, "c1".into(), Some("w1".into()));
        assert_eq!(phone.types(), ["e2ee_welcome"]);
        assert_eq!(call.members["bob"], 9);
    }

    #[test]
    fn a_stale_timer_does_nothing() {
        let (mut call, mut alice, _bob) = pair();
        let old_step = call.step;
        call.left(CH, "bob", 2);
        alice.events();
        call.fire(CH, Timer::ReadyDeadline, old_step);
        call.fire(CH, Timer::Repropose, old_step);
        assert!(alice.events().is_empty());
        call.fire(CH, Timer::Repropose, call.step);
        assert_eq!(alice.types(), ["e2ee_proposals"]);
    }
}
