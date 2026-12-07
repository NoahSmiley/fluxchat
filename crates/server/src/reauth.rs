//! Fresh Athion approvals for changing an account's DM key (docs/E2EE.md, "A fresh sign-in"):
//! removing a computer, starting over. The app first says exactly what it will do (the action,
//! the computer it removes, the id of the new key); the server starts an Athion approval for it,
//! where the person must enter their password; once Athion says so and the approving account is
//! this user's, the server answers with a grant. A grant is good for that one change, by the
//! session that asked, once, for a few minutes. All of it lives in memory: a restart drops it.

use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The header a key-changing request carries its grant in.
pub const HEADER: &str = "x-flux-reauth";

/// A kind of key change an approval can allow.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    Setup,
    StartOver,
    Remove,
}

impl Action {
    /// Its id in Athion's fixed list of what Flux may ask to confirm (Athion's page names it from
    /// that list: "Flux wants to confirm it's you to remove a computer.").
    pub fn id(self) -> &'static str {
        match self {
            Action::Setup => "setup",
            Action::StartOver => "start-over",
            Action::Remove => "remove",
        }
    }
}

/// What one approval allows: one change of that kind (removing that computer), to that key.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub action: Action,
    /// The computer it removes; for removals only.
    #[serde(default)]
    pub device_id: Option<String>,
    /// The new key's id: base64url, no padding, of SHA-256 over its point (routes::keys key_id).
    pub key_id: String,
}

impl Binding {
    pub fn is_valid(&self) -> bool {
        let id = |s: &str, max: usize| {
            !s.is_empty() && s.len() <= max && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        };
        id(&self.key_id, 43)
            && self.key_id.len() == 43
            && match (self.action, self.device_id.as_deref()) {
                (Action::Remove, Some(device)) => id(device, 64),
                (Action::Setup | Action::StartOver, None) => true,
                _ => false,
            }
    }
}

struct Grant {
    user_id: String,
    session_token: String,
    binding: Binding,
    expires: Instant,
}

/// An approval asked for and not yet given: by whom, for what.
struct Pending {
    user_id: String,
    session_token: String,
    binding: Binding,
    expires: Instant,
}

#[derive(Default)]
pub struct Grants {
    grants: Mutex<HashMap<String, Grant>>,
    pending: Mutex<HashMap<String, Pending>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Grants {
    /// Remembers that `code` (an Athion approval code) is this session's approval for `binding`.
    pub fn start(&self, code: &str, user_id: &str, session_token: &str, binding: Binding, window: Duration) {
        let now = Instant::now();
        let mut pending = lock(&self.pending);
        pending.retain(|_, p| p.expires > now);
        pending.insert(
            code.to_string(),
            Pending {
                user_id: user_id.to_string(),
                session_token: session_token.to_string(),
                binding,
                expires: now + window,
            },
        );
    }

    /// What `code` was started for, if this session started it and it hasn't run out.
    pub fn pending(&self, code: &str, user_id: &str, session_token: &str) -> Option<Binding> {
        lock(&self.pending)
            .get(code)
            .filter(|p| p.user_id == user_id && p.session_token == session_token && p.expires > Instant::now())
            .map(|p| p.binding.clone())
    }

    /// Whether `code` is an approval this server started (for anyone) and still waits on.
    pub fn started(&self, code: &str) -> bool {
        lock(&self.pending).get(code).is_some_and(|p| p.expires > Instant::now())
    }

    /// The approval for `code` was given (or refused): it can't give a grant again.
    pub fn finish(&self, code: &str) {
        lock(&self.pending).remove(code);
    }

    /// A new grant for `user_id`'s session `session_token`, for `binding`, good for `window`.
    pub fn issue(&self, user_id: &str, session_token: &str, binding: Binding, window: Duration) -> String {
        let grant = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let now = Instant::now();
        let mut grants = lock(&self.grants);
        grants.retain(|_, g| g.expires > now);
        grants.insert(
            grant.clone(),
            Grant {
                user_id: user_id.to_string(),
                session_token: session_token.to_string(),
                binding,
                expires: now + window,
            },
        );
        grant
    }

    /// Whether `grant` is a live grant of this user's session (for any change). Uses nothing up.
    pub fn holds(&self, grant: &str, user_id: &str, session_token: &str) -> bool {
        lock(&self.grants)
            .get(grant)
            .is_some_and(|g| g.user_id == user_id && g.session_token == session_token && g.expires > Instant::now())
    }

    /// Uses `grant` up if it is unused, unexpired, was issued to this user's session, and allows
    /// exactly `wanted`; whether it was. Checked and removed under one lock, so two requests can't
    /// both use it.
    pub fn take(&self, grant: &str, user_id: &str, session_token: &str, wanted: &Binding) -> bool {
        let mut grants = lock(&self.grants);
        let valid = grants.get(grant).is_some_and(|g| {
            g.user_id == user_id && g.session_token == session_token && g.expires > Instant::now() && &g.binding == wanted
        });
        if valid {
            grants.remove(grant);
        }
        valid
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn binding(action: Action, device: Option<&str>) -> Binding {
        Binding { action, device_id: device.map(str::to_string), key_id: "k".repeat(43) }
    }

    #[test]
    fn a_grant_is_used_once_by_its_own_session() {
        let grants = Grants::default();
        let minute = Duration::from_secs(60);
        let wanted = binding(Action::StartOver, None);
        let grant = grants.issue("alice", "session-a", wanted.clone(), minute);
        assert!(grants.holds(&grant, "alice", "session-a"));
        assert!(!grants.holds(&grant, "alice", "session-b"));
        assert!(!grants.holds("not-a-grant", "alice", "session-a"));
        assert!(!grants.take(&grant, "alice", "session-b", &wanted));
        assert!(!grants.take(&grant, "bob", "session-a", &wanted));
        assert!(grants.take(&grant, "alice", "session-a", &wanted));
        assert!(!grants.take(&grant, "alice", "session-a", &wanted));
        let expired = grants.issue("alice", "session-a", wanted.clone(), Duration::ZERO);
        assert!(!grants.take(&expired, "alice", "session-a", &wanted));
    }

    #[test]
    fn a_grant_allows_only_the_change_it_was_asked_for() {
        let grants = Grants::default();
        let minute = Duration::from_secs(60);
        let remove_laptop = binding(Action::Remove, Some("laptop"));
        let grant = grants.issue("alice", "s", remove_laptop.clone(), minute);
        let mut other_key = remove_laptop.clone();
        other_key.key_id = "j".repeat(43);
        for wrong in [binding(Action::Remove, Some("mac")), binding(Action::StartOver, None), other_key] {
            assert!(!grants.take(&grant, "alice", "s", &wrong));
        }
        assert!(grants.take(&grant, "alice", "s", &remove_laptop));
    }

    #[test]
    fn of_many_requests_at_once_one_uses_a_grant() {
        let grants = std::sync::Arc::new(Grants::default());
        let wanted = binding(Action::StartOver, None);
        let grant = grants.issue("alice", "session-a", wanted.clone(), Duration::from_secs(60));
        let taken: usize = (0..16)
            .map(|_| {
                let (grants, grant, wanted) = (grants.clone(), grant.clone(), wanted.clone());
                std::thread::spawn(move || grants.take(&grant, "alice", "session-a", &wanted))
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| usize::from(t.join().unwrap()))
            .sum();
        assert_eq!(taken, 1);
    }

    #[test]
    fn a_binding_names_a_computer_only_to_remove_it() {
        assert!(binding(Action::Remove, Some("laptop-1")).is_valid());
        assert!(binding(Action::StartOver, None).is_valid());
        assert!(!binding(Action::Remove, None).is_valid());
        assert!(!binding(Action::StartOver, Some("laptop")).is_valid());
        assert!(!binding(Action::Remove, Some("bad id")).is_valid());
        assert!(!Binding { key_id: "short".into(), ..binding(Action::StartOver, None) }.is_valid());
    }
}
