import Foundation
import Testing
@testable import FluxCall
@testable import FluxProtocol

/// The rules the desktop and the phone share for a malicious server (docs/E2EE.md, "Sending keys",
/// "Which keys a client keeps", "Who holds the keys"): the execute deadline, the keys that stay,
/// and the warnings that stay.
extension CallE2EETests {
    // MARK: The execute deadline

    /// A server that withholds e2ee_execute and keeps the epoch moving (empty proposals, which a
    /// member answers with a self-update) can't keep this device on X's key: the deadline runs
    /// from the first epoch after X and is never restarted.
    @Test func theDeadlineRunsFromTheFirstUnexecutedEpochThroughChurn() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let alice = try Client(relay, "alice")
        let bob = try Client(relay, "bob", timing: CallE2EE.Timing(executeDeadline: .milliseconds(400)))
        try await settle(relay, [alice, bob])
        let x = try #require(bob.e2ee.status.epoch)
        relay.tamper = { to, event in
            if to == "bob", case .e2eeExecute = event { return nil }
            return event
        }
        let start = ContinuousClock.now
        // A new epoch every 100 ms for 1.2 s: a deadline that restarted at each would never fire.
        for _ in 0..<12 {
            relay.churn()
            try await Task.sleep(for: .milliseconds(100))
        }
        await bob.idle()
        #expect(bob.e2ee.status.epoch! > x + 3, "the epoch kept moving")
        let first = try #require(bob.entered[x + 1])
        let sent = bob.sink.ownSets.filter { $0.at > start && $0.purpose == .voice }
        let firstSent = try #require(sent.first, "bob never moved off X's key")
        #expect(firstSent.at - first < .milliseconds(400 + 200), "bob stayed on X's key \(firstSent.at - first) past the first epoch after it")
        #expect(bob.e2ee.status.canSend)
    }

    /// D1: R_X is compared as (user id, fingerprint). One commit that takes alice's device out and
    /// puts another of hers in is a shrink: the old device holds X's key, so the deadline is the
    /// short one.
    @Test func aDeviceSwapUnderOneUserIdCountsAsAShrink() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let alice = try Client(relay, "alice")
        let bob = try Client(relay, "bob", timing: CallE2EE.Timing(executeDeadline: .seconds(3), shrinkDeadline: .milliseconds(150)))
        try await settle(relay, [alice, bob])
        let x = try #require(bob.e2ee.status.epoch)
        relay.tamper = { to, event in
            if to == "bob", case .e2eeExecute = event { return nil }
            return event
        }
        let aliceElsewhere = try Client(relay, "alice")
        try await settle(relay, [aliceElsewhere, bob])
        let e = try #require(bob.e2ee.status.epoch)
        #expect(e == x + 1)
        #expect(bob.e2ee.status.roster.contains(CallRosterEntry(userId: "alice", fingerprint: aliceElsewhere.fingerprint)))
        #expect(!bob.e2ee.status.roster.contains(CallRosterEntry(userId: "alice", fingerprint: alice.fingerprint)))
        try await Task.sleep(for: .milliseconds(450))
        await bob.idle()
        let entered = try #require(bob.entered[e])
        let sent = try #require(bob.sink.ownSets.last { $0.index == frameKeyIndex(e) && $0.purpose == .voice }, "bob is still on X's key")
        #expect(sent.at - entered < .milliseconds(150 + 150), "the 1.5 s rule, not the 5 s one: \(sent.at - entered)")
        // The old device's key of X is gone with it.
        #expect(bob.sink.remote["voice|alice|\(frameKeyIndex(x))"] == nil)
    }

    // MARK: Which keys stay

    /// D2: after a departure, X's keys (which the one who left holds, and can forge any member's
    /// frames under) go by 1.5 s after the shrinking epoch was entered, not 2 s after the execute.
    /// Who left has no key at once.
    @Test func afterADepartureXsKeysGoByTheShrinkDeadline() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let timing = CallE2EE.Timing(executeDeadline: .seconds(3), shrinkDeadline: .milliseconds(300), oldKeyGrace: .seconds(2))
        let alice = try Client(relay, "alice")
        let bob = try Client(relay, "bob", timing: timing)
        let carol = try Client(relay, "carol")
        try await settle(relay, [alice, bob, carol])
        let x = try #require(bob.e2ee.status.epoch)
        #expect(bob.sink.remote["voice|alice|\(frameKeyIndex(x))"] != nil)
        relay.leave("carol")
        carol.e2ee.dispose()
        try await settle(relay, [alice, bob])
        let e = try #require(bob.e2ee.status.epoch)
        #expect(e == x + 1)
        let entered = try #require(bob.entered[e])
        #expect(!bob.sink.remote.keys.contains { $0.contains("|carol|") }, "who left has no key here")
        try await Task.sleep(until: entered + .milliseconds(300 + 150), clock: .continuous)
        await bob.idle()
        #expect(bob.sink.remote["voice|alice|\(frameKeyIndex(x))"] == nil, "X's key of alice is gone by the shrink deadline")
        let gone = try #require(bob.sink.retiredAt["alice|\(frameKeyIndex(x))"])
        #expect(gone - entered < .milliseconds(300 + 100), "not the 2 s grace: \(gone - entered)")
        #expect(bob.sink.remote["voice|alice|\(frameKeyIndex(e))"] != nil)
    }

    /// Without a departure, X's keys stay for the grace after the execute (frames in flight), then
    /// go: one key per member at rest.
    @Test func withoutADepartureXsKeysStayForTheGrace() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let alice = try Client(relay, "alice")
        let bob = try Client(relay, "bob", timing: CallE2EE.Timing(oldKeyGrace: .milliseconds(600)))
        try await settle(relay, [alice, bob])
        let x = try #require(bob.e2ee.status.epoch)
        let carol = try Client(relay, "carol")
        try await settle(relay, [alice, bob, carol])
        let e = try #require(bob.e2ee.status.epoch)
        let executed = try #require(bob.sink.ownSets.last { $0.index == frameKeyIndex(e) && $0.purpose == .voice }).at
        #expect(bob.sink.remote["voice|alice|\(frameKeyIndex(x))"] != nil, "frames in flight under X still decrypt")
        try await Task.sleep(until: executed + .milliseconds(600 + 200), clock: .continuous)
        await bob.idle()
        #expect(bob.sink.remote["voice|alice|\(frameKeyIndex(x))"] == nil)
        let gone = try #require(bob.sink.retiredAt["alice|\(frameKeyIndex(x))"])
        #expect(gone - executed >= .milliseconds(550) && gone - executed < .milliseconds(800), "\(gone - executed)")
        #expect(Set(bob.sink.remote.keys.filter { $0.hasPrefix("voice|") }) == ["voice|alice|\(frameKeyIndex(e))", "voice|carol|\(frameKeyIndex(e))"])
    }

    /// An X still retiring goes at once when the next epoch is entered: only X and the new one
    /// stay live.
    @Test func enteringAnEpochEndsTheRetiringOnesGrace() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let alice = try Client(relay, "alice")
        let bob = try Client(relay, "bob", timing: CallE2EE.Timing(oldKeyGrace: .seconds(3)))
        try await settle(relay, [alice, bob])
        let first = try #require(bob.e2ee.status.epoch)
        let carol = try Client(relay, "carol")
        try await settle(relay, [alice, bob, carol])
        #expect(bob.sink.remote["voice|alice|\(frameKeyIndex(first))"] != nil, "retiring, for 3 s")
        relay.churn()
        try await settle(relay, [alice, bob, carol])
        let now = try #require(bob.e2ee.status.epoch)
        #expect(now == first + 2)
        #expect(bob.sink.remote["voice|alice|\(frameKeyIndex(first))"] == nil, "the X before X goes when an epoch is entered")
        let live = Set(bob.sink.remote.keys.filter { $0.hasPrefix("voice|alice|") })
        #expect(live == ["voice|alice|\(frameKeyIndex(first + 1))", "voice|alice|\(frameKeyIndex(now))"])
    }

    // MARK: The warnings

    static let me = CallRosterEntry(userId: "me", fingerprint: "m1")
    static let ana = CallRosterEntry(userId: "ana", fingerprint: "a1")

    /// H2: a holder the call never showed is flagged at once, and stays flagged after the server
    /// takes it away, until it is acknowledged; added back, it is flagged at once again.
    @Test func aHolderTheCallNeverShowedIsFlaggedAtOnceAndStays() {
        var watch = CallSecurityWatch()
        let ghost = CallRosterEntry(userId: "ghost", fingerprint: "g1")
        let t0 = Date()
        func check(_ roster: [CallRosterEntry], at: TimeInterval) -> CallSecurityAssessment {
            watch.update(roster: roster, shown: ["me", "ana"], selfId: "me", ownFingerprint: "m1", now: t0 + at).findings
        }
        #expect(!check([Self.me, Self.ana], at: 0).hasProblem)
        #expect(check([Self.me, Self.ana, ghost], at: 0.1).hidden == ["ghost"], "at once, no grace")
        #expect(check([Self.me, Self.ana], at: 0.5).hidden == ["ghost"], "still there once the server took it away")
        #expect(watch.formerlyHidden == ["ghost"])
        watch.acknowledge()
        #expect(!check([Self.me, Self.ana], at: 1).hasProblem, "seen, and gone")
        #expect(check([Self.me, Self.ana, ghost], at: 1.1).hidden == ["ghost"], "back: flagged again at once")
        watch.acknowledge()
        #expect(check([Self.me, Self.ana, ghost], at: 1.2).hidden == ["ghost"], "acknowledging leaves one still hidden")
    }

    /// The 4 s grace is only for someone shown and holding keys at the last check who still holds
    /// them: leaving. A former occupant added back while not shown is flagged at once.
    @Test func onlyALeaverGetsTheGrace() {
        let t0 = Date()
        var watch = CallSecurityWatch()
        _ = watch.update(roster: [Self.me, Self.ana], shown: ["me", "ana"], selfId: "me", ownFingerprint: "m1", now: t0)
        var out = watch.update(roster: [Self.me, Self.ana], shown: ["me"], selfId: "me", ownFingerprint: "m1", now: t0 + 0.2)
        #expect(out.findings.hidden.isEmpty, "ana is leaving: the group drops her a moment after the call")
        #expect(out.recheck != nil)
        out = watch.update(roster: [Self.me, Self.ana], shown: ["me"], selfId: "me", ownFingerprint: "m1", now: t0 + 4.3)
        #expect(out.findings.hidden == ["ana"], "still holding keys 4 s after leaving")

        var other = CallSecurityWatch()
        _ = other.update(roster: [Self.me, Self.ana], shown: ["me", "ana"], selfId: "me", ownFingerprint: "m1", now: t0)
        _ = other.update(roster: [Self.me], shown: ["me"], selfId: "me", ownFingerprint: "m1", now: t0 + 1)
        out = other.update(roster: [Self.me, Self.ana], shown: ["me"], selfId: "me", ownFingerprint: "m1", now: t0 + 2)
        #expect(out.findings.hidden == ["ana"], "back in the group unshown: no grace")
    }

    /// Two leaves under one user id, ours included, are flagged at once and stay until seen.
    @Test func twoLeavesForOnePersonAreFlaggedAtOnceAndStay() {
        let t0 = Date()
        var watch = CallSecurityWatch()
        let roster = [Self.me, Self.ana, CallRosterEntry(userId: "ana", fingerprint: "a2"), CallRosterEntry(userId: "me", fingerprint: "m2")]
        var out = watch.update(roster: roster, shown: ["me", "ana"], selfId: "me", ownFingerprint: "m1", now: t0)
        #expect(out.findings.duplicated == ["ana"] && out.findings.otherOwnDevices == ["m2"])
        out = watch.update(roster: [Self.me, Self.ana], shown: ["me", "ana"], selfId: "me", ownFingerprint: "m1", now: t0 + 0.5)
        #expect(out.findings.duplicated == ["ana"] && out.findings.otherOwnDevices == ["m2"], "kept after they went")
        watch.acknowledge()
        out = watch.update(roster: [Self.me, Self.ana], shown: ["me", "ana"], selfId: "me", ownFingerprint: "m1", now: t0 + 1)
        #expect(!out.findings.hasProblem)
    }

    /// D3: a roster entry is remembered as a known key only while it is an occupant and not
    /// flagged. A ghost device under dana's id is never recorded, so once it is all that is left
    /// of her, it shows as a device of hers this phone hasn't seen.
    @Test func aFlaggedHoldersKeyIsNeverRecordedAsKnown() {
        let t0 = Date()
        var watch = CallSecurityWatch()
        let known = KnownKeys(record: KnownKeys.Record()) { _ in }
        let dana = CallRosterEntry(userId: "dana", fingerprint: "d1")
        let ghostDana = CallRosterEntry(userId: "dana", fingerprint: "g1")
        let ghost = CallRosterEntry(userId: "ghost", fingerprint: "x1")
        func check(_ roster: [CallRosterEntry], at: TimeInterval) -> [KnownKeys.NewKey] {
            let shown: Set = ["me", "dana"]
            _ = watch.update(roster: roster, shown: shown, selfId: "me", ownFingerprint: "m1", now: t0 + at)
            return known.observe(watch.recordable(roster: roster, shown: shown, selfId: "me"))
        }
        #expect(check([Self.me, dana], at: 0).isEmpty, "a first sighting is remembered silently")
        #expect(known.record.known["dana"] == ["d1"])
        #expect(check([Self.me, dana, ghostDana, ghost], at: 1).isEmpty)
        #expect(known.record.known["dana"] == ["d1"], "the duplicate's device isn't remembered")
        #expect(known.record.known["ghost"] == nil, "the hidden holder isn't remembered")
        #expect(check([Self.me, ghostDana], at: 2).isEmpty, "still flagged: nothing remembered")
        watch.acknowledge()
        #expect(check([Self.me, ghostDana], at: 3) == [KnownKeys.NewKey(userId: "dana", fingerprint: "g1")],
                "the ghost's device is new for dana, not a trusted one")
    }
}
