//! Fresh Athion approvals for changing an account's DM key (docs/E2EE.md, "A fresh sign-in"):
//! starting over and removing a computer. The person approves Flux again in their browser's
//! Athion session (the same code flow as signing in); the server checks the approving Athion
//! account is this user's and answers with a grant. A grant is good for one key change, by the
//! session that ran the approval, for a few minutes. Grants live in memory: a restart drops them.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The header a key-changing request carries its grant in.
pub const HEADER: &str = "x-flux-reauth";

struct Grant {
    user_id: String,
    session_token: String,
    expires: Instant,
}

#[derive(Default)]
pub struct Grants {
    grants: Mutex<HashMap<String, Grant>>,
}

impl Grants {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Grant>> {
        self.grants
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// A new grant for `user_id`'s session `session_token`, good for `window`.
    pub fn issue(&self, user_id: &str, session_token: &str, window: Duration) -> String {
        let grant = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let now = Instant::now();
        let mut grants = self.lock();
        grants.retain(|_, g| g.expires > now);
        grants.insert(
            grant.clone(),
            Grant {
                user_id: user_id.to_string(),
                session_token: session_token.to_string(),
                expires: now + window,
            },
        );
        grant
    }

    /// Uses `grant` up if it is unused, unexpired, and was issued to this user's session; whether
    /// it was. Checked and removed under one lock, so two requests can't both use it.
    pub fn take(&self, grant: &str, user_id: &str, session_token: &str) -> bool {
        let mut grants = self.lock();
        let valid = grants.get(grant).is_some_and(|g| {
            g.user_id == user_id && g.session_token == session_token && g.expires > Instant::now()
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

    #[test]
    fn a_grant_is_used_once_by_its_own_session() {
        let grants = Grants::default();
        let minute = Duration::from_secs(60);
        let grant = grants.issue("alice", "session-a", minute);
        assert!(!grants.take(&grant, "alice", "session-b"));
        assert!(!grants.take(&grant, "bob", "session-a"));
        assert!(grants.take(&grant, "alice", "session-a"));
        assert!(!grants.take(&grant, "alice", "session-a"));
        let expired = grants.issue("alice", "session-a", Duration::ZERO);
        assert!(!grants.take(&expired, "alice", "session-a"));
    }

    #[test]
    fn of_many_requests_at_once_one_uses_a_grant() {
        let grants = std::sync::Arc::new(Grants::default());
        let grant = grants.issue("alice", "session-a", Duration::from_secs(60));
        let taken: usize = (0..16)
            .map(|_| {
                let (grants, grant) = (grants.clone(), grant.clone());
                std::thread::spawn(move || grants.take(&grant, "alice", "session-a"))
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| usize::from(t.join().unwrap()))
            .sum();
        assert_eq!(taken, 1);
    }
}
