//! The group through joins, leaves, concurrent commits, resets and hostile input, the way the
//! server relay drives it (docs/E2EE.md, "How a change happens").

use std::collections::{BTreeMap, HashSet};

use flux_e2ee::{
    fingerprint_of, Applied, CallMember, DeviceIdentity, Error, MemberInfo, Purpose,
};
use sha2::{Digest, Sha256};

fn member(user: &str) -> CallMember {
    CallMember::new(DeviceIdentity::generate().unwrap(), user)
}

fn founder(user: &str) -> CallMember {
    let mut m = member(user);
    m.create_group().unwrap();
    m
}

/// A call: the members in it, by user id.
#[derive(Default)]
struct Call {
    members: BTreeMap<String, CallMember>,
}

impl Call {
    fn start(user: &str) -> Self {
        let mut call = Call::default();
        call.members.insert(user.into(), founder(user));
        call
    }

    fn get(&mut self, user: &str) -> &mut CallMember {
        self.members.get_mut(user).unwrap()
    }

    /// One change: `committer` commits the adds and removes, every staying member applies
    /// it, the removed apply it too (and find themselves out), joiners take the welcome.
    fn change(&mut self, committer: &str, joiners: Vec<CallMember>, leavers: &[&str]) {
        let mut joiners: BTreeMap<String, CallMember> = joiners
            .into_iter()
            .map(|m| (m.user_id().to_owned(), m))
            .collect();
        let adds: Vec<(String, Vec<u8>)> = joiners
            .iter_mut()
            .map(|(u, m)| (u.clone(), m.key_package().unwrap()))
            .collect();
        let before = self.get(committer).epoch().unwrap();
        let out = self.get(committer).commit(&adds, leavers).unwrap();
        assert!(out.rejected.is_empty(), "{:?}", out.rejected);
        assert_eq!(out.welcome.is_some(), !adds.is_empty());

        for (user, m) in self.members.iter_mut() {
            let applied = m.apply_commit(&out.commit).unwrap();
            if leavers.contains(&user.as_str()) {
                assert_eq!(applied, Applied::Removed, "{user}");
                assert!(!m.in_group());
            } else {
                assert_eq!(applied, Applied::Advanced { epoch: before + 1 }, "{user}");
            }
        }
        for leaver in leavers {
            self.members.remove(*leaver);
        }
        for (user, mut m) in joiners {
            assert_eq!(m.join(out.welcome.as_ref().unwrap()).unwrap(), before + 1);
            self.members.insert(user, m);
        }
        self.assert_agree();
    }

    /// Everyone in the call is at the same epoch, sees the same roster and call code, and
    /// derives the same frame secret for every member and purpose; the secrets are distinct.
    fn assert_agree(&self) {
        let users: Vec<&String> = self.members.keys().collect();
        let first = self.members.values().next().unwrap();
        let epoch = first.epoch().unwrap();
        let code = first.call_code().unwrap();
        let mut roster = first.members();
        roster.sort_by(|a, b| a.user_id.cmp(&b.user_id));
        let roster_users: Vec<&String> = roster.iter().map(|m| &m.user_id).collect();
        assert_eq!(roster_users, users);

        let mut distinct = HashSet::new();
        for (user, m) in &self.members {
            assert_eq!(m.epoch(), Some(epoch), "{user}");
            assert_eq!(m.call_code().unwrap(), code, "{user}");
            let mut theirs = m.members();
            theirs.sort_by(|a, b| a.user_id.cmp(&b.user_id));
            assert_eq!(theirs, roster, "{user}");
            assert!(roster.contains(&MemberInfo {
                user_id: user.clone(),
                fingerprint: m.identity().fingerprint(),
            }));
        }
        for target in &users {
            for purpose in Purpose::ALL {
                let secret = first.frame_secret(target, purpose).unwrap();
                for m in self.members.values() {
                    assert_eq!(m.frame_secret(target, purpose).unwrap(), secret);
                }
                assert!(distinct.insert(secret));
            }
        }
    }

    fn code(&self) -> String {
        self.members.values().next().unwrap().call_code().unwrap()
    }
}

#[test]
fn two_to_six_members_through_joins_and_leaves() {
    let mut call = Call::start("alice");
    let mut codes = HashSet::new();
    assert_eq!(call.get("alice").epoch(), Some(0));
    call.assert_agree();
    codes.insert(call.code());

    call.change("alice", vec![member("bob")], &[]);
    codes.insert(call.code());
    call.change("bob", vec![member("carol"), member("dave")], &[]);
    codes.insert(call.code());
    call.change("dave", vec![member("erin"), member("frank")], &[]);
    assert_eq!(call.members.len(), 6);
    codes.insert(call.code());

    call.change("erin", vec![], &["carol"]);
    codes.insert(call.code());
    // A leave and a join in one change, the committer staying.
    call.change("frank", vec![member("grace")], &["alice", "erin"]);
    codes.insert(call.code());
    call.change("grace", vec![], &["bob", "dave", "frank"]);
    assert_eq!(call.members.len(), 1);
    codes.insert(call.code());
    call.change("grace", vec![member("heidi")], &[]);
    codes.insert(call.code());

    assert_eq!(call.get("grace").epoch(), Some(7));
    assert_eq!(codes.len(), 8, "the call code changes every epoch");
}

#[test]
fn frame_secrets_follow_the_exporter_and_change_every_epoch() {
    let mut call = Call::start("alice");
    let at0 = call.get("alice").frame_secret("alice", Purpose::Voice).unwrap();
    call.change("alice", vec![member("bob")], &[]);
    let at1 = call.get("bob").frame_secret("alice", Purpose::Voice).unwrap();
    assert_ne!(at0, at1);
    assert_ne!(
        call.get("bob").frame_secret("alice", Purpose::Voice).unwrap(),
        call.get("bob").frame_secret("alice", Purpose::Screen).unwrap()
    );
    assert_eq!("voice".parse::<Purpose>().unwrap(), Purpose::Voice);
    assert_eq!("screen".parse::<Purpose>().unwrap(), Purpose::Screen);
    assert!(matches!("video".parse::<Purpose>(), Err(Error::UnknownPurpose(_))));
}

#[test]
fn concurrent_commits_the_loser_applies_the_winner() {
    let mut call = Call::start("alice");
    call.change("alice", vec![member("bob")], &[]);
    call.change("alice", vec![member("carol")], &[]);

    // The server proposes "add dave" to alice, bob and carol; bob and carol both commit.
    let mut dave = member("dave");
    let adds = vec![("dave".to_string(), dave.key_package().unwrap())];
    let none: &[&str] = &[];
    let from_bob = call.get("bob").commit(&adds, none).unwrap();
    let from_carol = call.get("carol").commit(&adds, none).unwrap();
    assert_ne!(from_bob.commit, from_carol.commit);

    // Carol's arrived first. Carol merges her own; bob drops his and processes hers.
    for user in ["alice", "bob", "carol"] {
        assert_eq!(
            call.get(user).apply_commit(&from_carol.commit).unwrap(),
            Applied::Advanced { epoch: 3 }
        );
    }
    dave.join(from_carol.welcome.as_ref().unwrap()).unwrap();
    call.members.insert("dave".into(), dave);
    call.assert_agree();

    // The losing commit, delivered late anyway, is an error for everyone, not a fork.
    for user in ["alice", "bob", "carol", "dave"] {
        assert!(call.get(user).apply_commit(&from_bob.commit).is_err(), "{user}");
    }
    call.assert_agree();
    call.change("bob", vec![member("erin")], &["alice"]);
}

#[test]
fn the_same_proposals_get_the_same_commit() {
    let mut call = Call::start("alice");
    let mut bob = member("bob");
    let adds = vec![("bob".to_string(), bob.key_package().unwrap())];
    let none: &[&str] = &[];
    let first = call.get("alice").commit(&adds, none).unwrap();
    let again = call.get("alice").commit(&adds, none).unwrap();
    assert_eq!(first, again);

    // Different proposals replace the pending commit.
    let mut carol = member("carol");
    let more = vec![adds[0].clone(), ("carol".to_string(), carol.key_package().unwrap())];
    let replaced = call.get("alice").commit(&more, none).unwrap();
    assert_ne!(replaced.commit, first.commit);
    assert_eq!(
        call.get("alice").apply_commit(&replaced.commit).unwrap(),
        Applied::Advanced { epoch: 1 }
    );
    bob.join(replaced.welcome.as_ref().unwrap()).unwrap();
    carol.join(replaced.welcome.as_ref().unwrap()).unwrap();
    call.members.insert("bob".into(), bob);
    call.members.insert("carol".into(), carol);
    call.assert_agree();
}

#[test]
fn a_broken_member_resets_and_is_added_back() {
    let mut call = Call::start("alice");
    call.change("alice", vec![member("bob"), member("carol")], &[]);

    // Carol misses a commit, so she can't process the next one.
    let mut dave = member("dave");
    let none: &[&str] = &[];
    let missed = call
        .get("alice")
        .commit(&[("dave", dave.key_package().unwrap())], none)
        .unwrap();
    for user in ["alice", "bob"] {
        call.get(user).apply_commit(&missed.commit).unwrap();
    }
    dave.join(missed.welcome.as_ref().unwrap()).unwrap();
    let mut carol = call.members.remove("carol").unwrap();
    call.members.insert("dave".into(), dave);
    let next = call.get("bob").commit(&[] as &[(&str, &[u8])], none).unwrap();
    for user in ["alice", "bob", "dave"] {
        call.get(user).apply_commit(&next.commit).unwrap();
    }
    assert!(matches!(carol.apply_commit(&next.commit), Err(Error::Process(_))));

    // e2ee_reset: carol drops her state and sends a fresh key package. The server queues
    // "remove carol, add carol" as one change; her device key is the same in both.
    carol.leave_group();
    let fingerprint = carol.identity().fingerprint();
    let fresh = carol.key_package().unwrap();
    let out = call
        .get("dave")
        .commit(&[("carol", fresh)], &["carol"])
        .unwrap();
    assert!(out.rejected.is_empty(), "{:?}", out.rejected);
    for user in ["alice", "bob", "dave"] {
        call.get(user).apply_commit(&out.commit).unwrap();
    }
    assert_eq!(carol.join(out.welcome.as_ref().unwrap()).unwrap(), 4);
    call.members.insert("carol".into(), carol);
    call.assert_agree();
    assert_eq!(
        call.get("alice")
            .members()
            .iter()
            .filter(|m| m.user_id == "carol")
            .map(|m| m.fingerprint)
            .collect::<Vec<_>>(),
        vec![fingerprint]
    );
}

#[test]
fn a_removed_member_is_locked_out() {
    let mut call = Call::start("alice");
    call.change("alice", vec![member("bob"), member("carol"), member("dave")], &[]);
    let old_secret = call.get("dave").frame_secret("alice", Purpose::Voice).unwrap();

    // Carol applies her removal; dave never sees his (he kept his old state).
    let none: &[&str] = &[];
    let removal = call.get("alice").commit(&[] as &[(&str, &[u8])], &["carol", "dave"]).unwrap();
    let mut carol = call.members.remove("carol").unwrap();
    let mut dave = call.members.remove("dave").unwrap();
    assert_eq!(carol.apply_commit(&removal.commit).unwrap(), Applied::Removed);
    for user in ["alice", "bob"] {
        call.get(user).apply_commit(&removal.commit).unwrap();
    }
    call.assert_agree();

    assert_eq!(carol.frame_secret("alice", Purpose::Voice), Err(Error::NoGroup));
    assert_eq!(carol.call_code(), Err(Error::NoGroup));
    assert!(carol.members().is_empty());

    let next = call
        .get("bob")
        .commit(&[("erin", member("erin").key_package().unwrap())], none)
        .unwrap();
    for user in ["alice", "bob"] {
        call.get(user).apply_commit(&next.commit).unwrap();
    }
    assert_eq!(carol.apply_commit(&next.commit), Err(Error::NoGroup));
    assert!(dave.apply_commit(&next.commit).is_err());
    assert!(carol.join(next.welcome.as_ref().unwrap()).is_err());
    assert!(dave.join(next.welcome.as_ref().unwrap()).is_err());

    // Dave's stale state still derives only the old epoch's secrets.
    let current = call.get("alice").frame_secret("alice", Purpose::Voice).unwrap();
    let stale = dave.frame_secret("alice", Purpose::Voice).unwrap();
    assert_eq!(stale, old_secret);
    assert_ne!(stale, current);
    assert_ne!(dave.call_code().unwrap(), call.code());
}

#[test]
fn proposed_adds_are_checked() {
    let mut call = Call::start("alice");
    call.change("alice", vec![member("bob")], &[]);

    let mut eve = member("eve");
    let eve_kp = eve.key_package().unwrap();
    let mut bob_again = member("bob");
    let bob_kp = bob_again.key_package().unwrap();
    // Same device key as alice, under another user id.
    let mut alice_device_as_mallory =
        CallMember::new(call.get("alice").identity().clone(), "mallory");
    let mallory_kp = alice_device_as_mallory.key_package().unwrap();
    let mut carol = member("carol");
    let carol_kp = carol.key_package().unwrap();
    let commit_bytes = {
        let mut other = member("x");
        other.create_group().unwrap();
        other.commit(&[] as &[(&str, &[u8])], &[] as &[&str]).unwrap().commit
    };

    let adds: Vec<(&str, Vec<u8>)> = vec![
        ("zoe", eve_kp.clone()),
        ("bob", bob_kp),
        ("mallory", mallory_kp),
        ("junk", vec![1, 2, 3]),
        ("empty", vec![]),
        ("commit", commit_bytes),
        ("carol", carol_kp.clone()),
        ("carol", carol_kp),
    ];
    let none: &[&str] = &[];
    let out = call.get("bob").commit(&adds, none).unwrap();
    let reasons: Vec<(&str, &Error)> = out
        .rejected
        .iter()
        .map(|r| (r.user_id.as_str(), &r.reason))
        .collect();
    assert_eq!(reasons.len(), 7, "{reasons:?}");
    assert!(matches!(reasons[0], ("zoe", Error::IdentityMismatch { found, .. }) if found == "eve"));
    assert!(matches!(reasons[1], ("bob", Error::DuplicateMember(_))));
    assert!(matches!(reasons[2], ("mallory", Error::DuplicateKey)));
    assert!(matches!(reasons[3], ("junk", Error::Malformed(_))));
    assert!(matches!(reasons[4], ("empty", Error::Malformed(_))));
    assert!(matches!(reasons[5], ("commit", Error::UnexpectedMessage(_))));
    assert!(matches!(reasons[6], ("carol", Error::DuplicateMember(_))));

    for user in ["alice", "bob"] {
        call.get(user).apply_commit(&out.commit).unwrap();
    }
    carol.join(out.welcome.as_ref().unwrap()).unwrap();
    assert!(eve.join(out.welcome.as_ref().unwrap()).is_err());
    call.members.insert("carol".into(), carol);
    call.assert_agree();

    // Removing someone who isn't there is skipped; removing yourself is refused.
    let skip = call.get("alice").commit(&[] as &[(&str, &[u8])], &["nobody"]).unwrap();
    assert!(skip.welcome.is_none());
    for user in ["alice", "bob", "carol"] {
        call.get(user).apply_commit(&skip.commit).unwrap();
    }
    call.assert_agree();
    assert_eq!(
        call.get("alice").commit(&[] as &[(&str, &[u8])], &["alice"]),
        Err(Error::SelfRemoval)
    );
}

#[test]
fn bad_bytes_are_errors_not_panics() {
    let mut call = Call::start("alice");
    call.change("alice", vec![member("bob")], &[]);
    let mut carol = member("carol");
    let carol_kp = carol.key_package().unwrap();
    let none: &[&str] = &[];
    let out = call.get("alice").commit(&[("carol", carol_kp.clone())], none).unwrap();
    let welcome = out.welcome.clone().unwrap();

    let mut garbage: Vec<Vec<u8>> = vec![vec![], vec![0], vec![0xff; 7], vec![0; 4096]];
    let mut seed = Sha256::digest(b"flux");
    for len in [1usize, 2, 3, 16, 64, 300, 2000] {
        let mut v = Vec::new();
        while v.len() < len {
            seed = Sha256::digest(seed);
            v.extend_from_slice(&seed);
        }
        v.truncate(len);
        garbage.push(v);
    }
    // Truncations and single-byte corruptions of real messages.
    for real in [&out.commit, &welcome, &carol_kp] {
        for cut in [1, 2, 5, real.len() / 2, real.len() - 1] {
            garbage.push(real[..cut].to_vec());
        }
        for pos in (0..real.len()).step_by(7) {
            let mut v = real.clone();
            v[pos] ^= 0x41;
            garbage.push(v);
        }
        let mut longer = real.clone();
        longer.push(0);
        garbage.push(longer);
    }

    // Bob (no pending commit) gets every bad commit, then the real one, which still works.
    for g in &garbage {
        assert!(call.get("bob").apply_commit(g).is_err());
    }
    // Wrong kinds of valid message.
    assert!(matches!(call.get("bob").apply_commit(&welcome), Err(Error::NotACommit)));
    assert!(matches!(call.get("bob").apply_commit(&carol_kp), Err(Error::NotACommit)));
    assert_eq!(
        call.get("bob").apply_commit(&out.commit).unwrap(),
        Applied::Advanced { epoch: 2 }
    );

    let mut stranger = member("stranger");
    for g in &garbage {
        assert!(stranger.join(g).is_err());
        assert!(stranger.apply_commit(g).is_err());
        assert!(DeviceIdentity::from_bytes(g).is_err() || g.len() == 32);
    }
    assert!(matches!(stranger.join(&out.commit), Err(Error::UnexpectedMessage(_))));
    assert!(matches!(stranger.join(&carol_kp), Err(Error::UnexpectedMessage(_))));
    assert_eq!(stranger.commit(&[] as &[(&str, &[u8])], none), Err(Error::NoGroup));
    assert_eq!(stranger.call_code(), Err(Error::NoGroup));
    assert_eq!(stranger.epoch(), None);

    // Every corrupted welcome fails without using up carol's key package.
    for g in &garbage {
        assert!(carol.join(g).is_err());
    }
    carol.join(&welcome).unwrap();
    assert_eq!(carol.join(&welcome), Err(Error::AlreadyInGroup));
    assert_eq!(carol.create_group(), Err(Error::AlreadyInGroup));
    call.get("alice").apply_commit(&out.commit).unwrap();
    call.members.insert("carol".into(), carol);
    call.assert_agree();

    // Garbage key packages in proposals are rejected, not fatal.
    let adds: Vec<(&str, &Vec<u8>)> = garbage.iter().map(|g| ("someone", g)).collect();
    let out = call.get("carol").commit(&adds, none).unwrap();
    assert_eq!(out.rejected.len(), garbage.len());
    for user in ["alice", "bob", "carol"] {
        call.get(user).apply_commit(&out.commit).unwrap();
    }
    call.assert_agree();
}

#[test]
fn identity_round_trip_and_fingerprint() {
    let id = DeviceIdentity::generate().unwrap();
    let bytes = id.to_bytes();
    assert_eq!(bytes.len(), 32);
    let back = DeviceIdentity::from_bytes(&bytes).unwrap();
    assert_eq!(back.public_key(), id.public_key());
    let digest = Sha256::digest(id.public_key());
    assert_eq!(id.fingerprint()[..], digest[..16]);
    assert_eq!(fingerprint_of(&id.public_key()), id.fingerprint());
    assert_ne!(DeviceIdentity::generate().unwrap().public_key(), id.public_key());
    assert_eq!(DeviceIdentity::from_bytes(&bytes[..31]).unwrap_err(), Error::InvalidIdentity);
    assert!(!format!("{id:?}").contains(&flux_e2ee::hex(&bytes)));
}
