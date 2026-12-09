import Foundation
import Testing
@testable import FluxCall
@testable import FluxProtocol

/// The phone's CallE2EE on the desktop's protocol core (crates/flux-e2ee through its C
/// interface), through an in-test relay that follows the server's rules in docs/E2EE.md, as the
/// desktop's own tests do (src/lib/e2ee/__tests__/call.test.ts and relay.ts).
@MainActor
@Suite(.serialized) struct CallE2EETests {
    static let channel = "voice-1"

    @Test func brings4MembersInAnd1OutWithTheSameEpochCodeAndKeys() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let quick = CallE2EE.Timing(oldKeyGrace: .milliseconds(100))
        let alice = try Client(relay, "alice", timing: quick)
        try await settle(relay, [alice])
        #expect(alice.e2ee.status.state == .encrypted && alice.e2ee.status.epoch == 0)
        #expect(alice.sink.ownSets.map(\.during) == ["e2ee_create", "e2ee_create"])

        let joiners = try ["bob", "carol", "dave"].map { try Client(relay, $0, timing: quick) }
        let all = [alice] + joiners
        try await settle(relay, all)
        try expectAgreement(all)
        for joiner in joiners { #expect(joiner.states.last == .encrypted) }

        relay.leave("dave")
        joiners[2].e2ee.dispose()
        #expect(joiners[2].sink.stops >= 1, "leaving stops dave's sending")
        let stay = [alice, joiners[0], joiners[1]]
        let before = alice.e2ee.status.epoch!
        try await settle(relay, stay)
        #expect(alice.e2ee.status.epoch == before + 1)
        try expectAgreement(stay)
        expectOwnKeysOnlyAtExecute(all)
        #expect(!all.flatMap(\.states).contains(.failed))
        // Everyone who stayed has no key of dave's left, and, once the grace is over, only the
        // current epoch's key of each of the others.
        try await Task.sleep(for: .milliseconds(300))
        for client in stay { await client.idle() }
        let epoch = alice.e2ee.status.epoch!
        for client in stay {
            #expect(client.sink.retired["dave"] != nil, "\(client.userId) retired \(client.sink.retired)")
            #expect(!client.sink.remote.keys.contains { $0.contains("|dave|") })
            let indices = Set(client.sink.remote.keys.map { $0.split(separator: "|")[2] })
            #expect(indices == ["\(frameKeyIndex(epoch))"], "\(client.userId) holds \(client.sink.remote.keys.sorted())")
        }
    }

    /// The desktop's rule: an e2ee_execute that doesn't come within the deadline is taken as
    /// given, and the epoch's own key goes in, rather than go on under the last epoch's key, which
    /// whoever left at the new epoch still holds.
    @Test func sendsWithTheEpochsKeyWhenExecuteDoesNotCome() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let alice = try Client(relay, "alice")
        let bob = try Client(relay, "bob", timing: CallE2EE.Timing(executeDeadline: .milliseconds(150)))
        try await settle(relay, [alice, bob])
        relay.tamper = { to, event in
            if to == "bob", case .e2eeExecute = event { return nil }
            return event
        }
        let carol = try Client(relay, "carol")
        try await settle(relay, [alice, bob, carol])
        try await Task.sleep(for: .milliseconds(300))
        await bob.idle()
        let epoch = bob.e2ee.status.epoch!
        #expect(bob.sink.own["voice|\(frameKeyIndex(epoch))"] != nil, "bob sends with the new epoch's key")
        #expect(bob.e2ee.status.canSend && bob.e2ee.status.state == .encrypted)
        try expectAgreement([alice, bob, carol])
    }

    /// The desktop's rule: an e2ee_execute for an epoch this device never entered means it missed a
    /// commit; it resets and is added back.
    @Test func resetsOnAnExecuteForAnEpochItNeverEntered() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let members = try ["alice", "bob"].map { try Client(relay, $0) }
        try await settle(relay, members)
        let bob = members[1]
        let ahead = bob.e2ee.status.epoch! + 3
        bob.e2ee.handle(.e2eeExecute(channelId: Self.channel, epoch: ahead))
        try await settle(relay, members)
        #expect(relay.received.filter { $0.event.type == "e2ee_reset" }.map(\.from) == ["bob"])
        #expect(bob.sink.stops >= 1)
        try expectAgreement(members)
    }

    @Test func addsBackAMemberThatCouldNotProcessACommit() async throws {
        let relay = TestRelay(channelId: Self.channel)
        let members = try ["alice", "bob", "carol"].map { try Client(relay, $0) }
        try await settle(relay, members)
        try expectAgreement(members)
        let carol = members[2]
        let before = carol.e2ee.status.epoch!

        var breakCarol = true
        relay.tamper = { to, event in
            if breakCarol, to == "carol", case let .e2eeCommit(channel, epoch, commit) = event {
                breakCarol = false
                return .e2eeCommit(channelId: channel, epoch: epoch, commit: corrupt(commit))
            }
            return event
        }
        let dave = try Client(relay, "dave")
        let all = members + [dave]
        try await settle(relay, all)

        #expect(relay.received.filter { $0.event.type == "e2ee_reset" }.map(\.from) == ["carol"])
        #expect(carol.sink.stops >= 1, "a reset stops carol's sending")
        #expect(carol.sending.contains(false) && carol.sending.last == true, "and it starts again once she's back in")
        // carol was encrypted, dropped to securing for the reset, and came back.
        let encrypted = try #require(carol.states.firstIndex(of: .encrypted))
        let fell = try #require(carol.states[encrypted...].firstIndex(of: .securing))
        #expect(carol.states[fell...].contains(.encrypted))
        #expect(carol.states.last == .encrypted)
        // dave's add, then carol's remove-and-add.
        #expect(members[0].e2ee.status.epoch == before + 2)
        try expectAgreement(all)
        expectOwnKeysOnlyAtExecute(all)
    }

    @Test func readdsAJoinerWhoseWelcomeWasBroken() async throws {
        let relay = TestRelay(channelId: Self.channel)
        var breakWelcome = true
        relay.tamper = { to, event in
            if breakWelcome, to == "carol", case let .e2eeWelcome(channel, epoch, welcome) = event {
                breakWelcome = false
                return .e2eeWelcome(channelId: channel, epoch: epoch, welcome: corrupt(welcome))
            }
            return event
        }
        let all = try ["alice", "bob", "carol"].map { try Client(relay, $0) }
        try await settle(relay, all)
        #expect(relay.received.filter { $0.event.type == "e2ee_reset" }.map(\.from) == ["carol"])
        try expectAgreement(all)
        expectOwnKeysOnlyAtExecute(all)
    }

    @Test func answersReSentProposalsWithTheSameCommit() async throws {
        let relay = TestRelay(channelId: Self.channel, loseFirstCommitsAt: [1], reproposeAfter: .milliseconds(60))
        let all = try ["alice", "bob", "carol"].map { try Client(relay, $0) }
        try await settle(relay, all)
        let atOne = relay.received.filter {
            if case let .e2eeCommit(_, epoch, _, _) = $0.event { return epoch == 1 }
            return false
        }
        let senders = Set(atOne.map(\.from))
        #expect(atOne.count > senders.count)
        for sender in senders {
            let sent = atOne.filter { $0.from == sender }.compactMap { entry -> String? in
                if case let .e2eeCommit(_, _, commit, _) = entry.event { return commit }
                return nil
            }
            #expect(Set(sent).count == 1, "\(sender) answered the same proposals with one commit")
        }
        try expectAgreement(all)
    }

    @Test func givesUpAfterThreeResetsInARowAndIgnoresOtherChannels() async throws {
        let relay = TestRelay(channelId: Self.channel)
        relay.tamper = { to, event in
            if to == "bob", case let .e2eeWelcome(channel, epoch, welcome) = event {
                return .e2eeWelcome(channelId: channel, epoch: epoch, welcome: corrupt(welcome))
            }
            return event
        }
        let alice = try Client(relay, "alice")
        try await settle(relay, [alice])
        let code = alice.e2ee.status.callCode
        alice.e2ee.handle(.e2eeCreate(channelId: "another"))
        await alice.idle()
        #expect(alice.e2ee.status.callCode == code, "an event for another channel changes nothing")

        let bob = try Client(relay, "bob")
        try await settle(relay, [alice, bob], allowStuck: true)
        #expect(bob.e2ee.status.state == .failed)
        #expect(!bob.e2ee.status.canSend && bob.sink.stops >= 3, "a failed call sends nothing")
        #expect(relay.received.filter { $0.event.type == "e2ee_reset" && $0.from == "bob" }.count == 3)
    }

    // MARK: The protocol core through its C interface

    @Test func theCallCodeIsTheDocumentedOne() {
        // docs/E2EE.md's example, as crates/flux-e2ee's own known-answer test has it.
        #expect(DeviceKey.callCode(authenticator: Data(0..<32)) == "97037 54593 04436 82166 47746 11492")
    }

    @Test func aDeviceKeyHasAStableFingerprintAndBadBytesAreAnError() throws {
        let seed = try DeviceKey.generate()
        #expect(seed.count == DeviceKey.seedLength)
        let fingerprint = try DeviceKey.fingerprint(of: seed)
        #expect(fingerprint.count == 32 && fingerprint.allSatisfy(\.isHexDigit))
        #expect(try CallMember(identity: seed, userId: "ana").fingerprint == fingerprint)
        #expect(throws: CallCoreError.self) { try CallMember(identity: Data(count: 5), userId: "ana") }
        let member = try CallMember(identity: seed, userId: "ana")
        #expect(throws: CallCoreError.self) { try member.join(welcome: Data("not a welcome".utf8)) }
        #expect(throws: CallCoreError.self) { try member.applyCommit(Data()) }
        #expect(member.members().isEmpty && member.epoch == nil)
    }

    @Test func aCommitLeavesOutAnAddListedUnderSomeoneElse() throws {
        let alice = try CallMember(identity: try DeviceKey.generate(), userId: "alice")
        let mallory = try CallMember(identity: try DeviceKey.generate(), userId: "mallory")
        try alice.createGroup()
        let out = try alice.commit(adds: [(userId: "bob", keyPackage: try mallory.keyPackage())], removes: [])
        #expect(out.rejected.map(\.userId) == ["bob"])
        #expect(out.welcome == nil, "a commit that adds nobody has no welcome")
    }

    // MARK: Known keys

    @Test func knownKeysNoticeOnlyANewKeyForSomeoneKnownAndKeepItUntilSeen() throws {
        var saved = KnownKeys.Record()
        let keys = KnownKeys(record: KnownKeys.Record()) { saved = $0 }
        #expect(keys.observe([CallRosterEntry(userId: "bob", fingerprint: "aa")]).isEmpty, "the first sighting is remembered")
        #expect(keys.observe([CallRosterEntry(userId: "bob", fingerprint: "aa")]).isEmpty)
        let fresh = KnownKeys.NewKey(userId: "bob", fingerprint: "bb")
        #expect(keys.observe([CallRosterEntry(userId: "bob", fingerprint: "bb")]) == [fresh])
        #expect(saved.known["bob"] == ["aa", "bb"])
        // The notice stays, across launches, until it is acknowledged.
        #expect(saved.pending == [fresh])
        let again = KnownKeys(record: saved) { saved = $0 }
        #expect(again.pending == [fresh])
        #expect(again.observe([CallRosterEntry(userId: "bob", fingerprint: "bb")]).isEmpty, "the key is known now")
        again.acknowledge()
        #expect(again.pending.isEmpty && saved.pending.isEmpty)

        // A file the first version wrote (the fingerprints alone) still reads.
        let file = FileManager.default.temporaryDirectory.appending(path: "known-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        try JSONEncoder().encode(["bob": ["aa"]]).write(to: file)
        let legacy = KnownKeys(file: file)
        #expect(legacy.record.known == ["bob": ["aa"]])
        #expect(legacy.observe([CallRosterEntry(userId: "bob", fingerprint: "cc")]).count == 1)
        #expect(KnownKeys(file: file).pending.map(\.fingerprint) == ["cc"], "the notice was saved")
    }

    // MARK: What the call shows and plays

    @Test func theRosterIsCheckedAgainstWhoTheCallShows() {
        let roster = [
            CallRosterEntry(userId: "me", fingerprint: "m1"),
            CallRosterEntry(userId: "me", fingerprint: "m2"),
            CallRosterEntry(userId: "ana", fingerprint: "a1"),
            CallRosterEntry(userId: "ana", fingerprint: "a2"),
            CallRosterEntry(userId: "eve", fingerprint: "e1"),
        ]
        let found = CallSecurity.assess(roster: roster, shown: ["me", "ana", "bo"], selfId: "me", ownFingerprint: "m1")
        #expect(found.hidden == ["eve"], "a key holder the call doesn't show")
        #expect(found.securing == ["bo"], "shown, no keys yet")
        #expect(found.duplicated == ["ana"], "two devices of one person")
        #expect(found.otherOwnDevices == ["m2"], "another device of this account")
        #expect(found.hasProblem)
        let fine = CallSecurity.assess(roster: [roster[0], roster[2]], shown: ["me", "ana"], selfId: "me", ownFingerprint: "m1")
        #expect(fine == CallSecurityAssessment() && !fine.hasProblem)
        #expect(CallSecurity.assess(roster: [], shown: ["ana"], selfId: "me", ownFingerprint: "m1") == CallSecurityAssessment(),
                "nothing is flagged before this device has the roster")
    }

    @Test func aRemoteMicrophonePlaysOnlyDecryptedAndFromTheGroup() {
        let group: Set = ["ana"]
        #expect(PlaybackPolicy.mayPlay(identity: "ana", markedEncrypted: true, decrypted: true, group: group, deafened: false))
        #expect(!PlaybackPolicy.mayPlay(identity: "ana", markedEncrypted: false, decrypted: true, group: group, deafened: false),
                "marked unencrypted")
        #expect(!PlaybackPolicy.mayPlay(identity: "ana", markedEncrypted: true, decrypted: false, group: group, deafened: false),
                "nothing has decrypted yet")
        #expect(!PlaybackPolicy.mayPlay(identity: "finn", markedEncrypted: true, decrypted: true, group: group, deafened: false),
                "not in the group (any more)")
        #expect(!PlaybackPolicy.mayPlay(identity: "ana", markedEncrypted: true, decrypted: true, group: group, deafened: true))
    }

    @Test func theMicrophoneSourceOpensOnlyForTheCurrentEncryptedPublication() {
        let current = MicSourceGate.Publication(sid: "TR_2", markedEncrypted: true, identity: "me")
        #expect(MicSourceGate.isOpen(current: current, selfId: "me", encryptorReported: ["TR_2"], canSend: true))
        #expect(!MicSourceGate.isOpen(current: nil, selfId: "me", encryptorReported: ["TR_2"], canSend: true), "nothing published")
        #expect(!MicSourceGate.isOpen(current: current, selfId: "me", encryptorReported: ["TR_1"], canSend: true),
                "a republish whose encryptor hasn't reported (the old one had)")
        #expect(!MicSourceGate.isOpen(current: MicSourceGate.Publication(sid: "TR_2", markedEncrypted: false, identity: "me"),
                                      selfId: "me", encryptorReported: ["TR_2"], canSend: true), "the server answered unencrypted")
        #expect(!MicSourceGate.isOpen(current: current, selfId: "me", encryptorReported: ["TR_2"], canSend: false), "no key of the group")
        #expect(!MicSourceGate.isOpen(current: MicSourceGate.Publication(sid: "TR_2", markedEncrypted: true, identity: "dana"),
                                      selfId: "me", encryptorReported: ["TR_2"], canSend: true),
                "LiveKit knows this device as someone else, whose key it would encrypt with")
    }

    // MARK: Helpers

    /// Waits until the relay and every client have nothing left to do.
    func settle(_ relay: TestRelay, _ clients: [Client], allowStuck: Bool = false) async throws {
        let deadline = Date().addingTimeInterval(8)
        var quiet = 0
        while quiet < 3 {
            guard Date() < deadline else {
                if allowStuck { return }
                Issue.record("the call never settled")
                throw Stuck()
            }
            for client in clients { await client.idle() }
            try await Task.sleep(for: .milliseconds(10))
            quiet = relay.idle ? quiet + 1 : 0
        }
    }

    struct Stuck: Error {}

    /// Same epoch, call code and roster everywhere; everyone holds everyone else's current key.
    func expectAgreement(_ clients: [Client]) throws {
        let reference = clients[0].e2ee.status
        let epoch = try #require(reference.epoch)
        let index = frameKeyIndex(epoch)
        let roster = clients.map { CallRosterEntry(userId: $0.userId, fingerprint: $0.fingerprint) }.sorted { $0.userId < $1.userId }
        for client in clients {
            let status = client.e2ee.status
            #expect(status.state == .encrypted, "\(client.userId)")
            #expect(status.epoch == epoch, "\(client.userId)")
            #expect(status.callCode == reference.callCode, "\(client.userId)")
            #expect(status.callCode?.wholeMatch(of: /\d{5}( \d{5}){5}/) != nil)
            #expect(status.roster.sorted { $0.userId < $1.userId } == roster, "\(client.userId)")
        }
        var ownKeys = Set<Data>()
        for sender in clients {
            for purpose in FramePurpose.allCases {
                let key = try #require(sender.sink.own["\(purpose)|\(index)"], "\(sender.userId) \(purpose)")
                ownKeys.insert(key)
                for receiver in clients where receiver !== sender {
                    #expect(receiver.sink.remote["\(purpose)|\(sender.userId)|\(index)"] == key, "\(receiver.userId) <- \(sender.userId)")
                }
            }
        }
        #expect(ownKeys.count == clients.count * FramePurpose.allCases.count)
    }

    /// Own keys are set only on `e2ee_execute` for their epoch, or on creating the group.
    func expectOwnKeysOnlyAtExecute(_ clients: [Client]) {
        for client in clients {
            #expect(!client.sink.ownSets.isEmpty)
            for set in client.sink.ownSets {
                let ok = (set.during == "e2ee_execute" && set.duringEpoch.map(frameKeyIndex) == set.index)
                    || (set.during == "e2ee_create" && set.index == 0)
                #expect(ok, "\(client.userId) set its \(set.purpose) key \(set.index) during \(set.during ?? "nothing")")
            }
        }
    }
}

/// Flips a byte near the end, as the desktop's tests corrupt a commit or welcome.
private func corrupt(_ b64: String) -> String {
    var bytes = [UInt8](Data(base64Encoded: b64)!)
    bytes[bytes.count - 20] ^= 0x5a
    return Data(bytes).base64EncodedString()
}

/// What a client's KeySink was given.
final class RecordingSink: FrameKeySink, @unchecked Sendable {
    struct OwnSet {
        let purpose: FramePurpose
        let index: Int32
        let during: String?
        let duringEpoch: UInt64?
        let at: ContinuousClock.Instant
    }

    private let lock = NSLock()
    private var _remote: [String: Data] = [:]
    private var _own: [String: Data] = [:]
    private var _ownSets: [OwnSet] = []
    /// The event being processed, set by the client around each one.
    var processing: (String, UInt64?)? {
        get { lock.withLock { _processing } }
        set { lock.withLock { _processing = newValue } }
    }
    private var _processing: (String, UInt64?)?

    private var _retired: [String: Set<Int32>] = [:]
    private var _retiredAt: [String: ContinuousClock.Instant] = [:]
    private var _stops = 0

    var remote: [String: Data] { lock.withLock { _remote } }
    var own: [String: Data] { lock.withLock { _own } }
    var ownSets: [OwnSet] { lock.withLock { _ownSets } }
    /// Who had keys retired, at which indices.
    var retired: [String: Set<Int32>] { lock.withLock { _retired } }
    /// When `identity|index` was last retired.
    var retiredAt: [String: ContinuousClock.Instant] { lock.withLock { _retiredAt } }
    var stops: Int { lock.withLock { _stops } }

    /// As VoiceRoomKeys: of the keys installed, each one not kept goes.
    func retain(indices: Set<Int32>, members: Set<String>) {
        let now = ContinuousClock.now
        lock.withLock {
            for slot in Array(_remote.keys) {
                let parts = slot.split(separator: "|").map(String.init)
                let (identity, index) = (parts[1], Int32(parts[2])!)
                guard !members.contains(identity) || !indices.contains(index) else { continue }
                _remote[slot] = nil
                _retired[identity, default: []].insert(index)
                _retiredAt["\(identity)|\(index)"] = now
            }
        }
    }

    func stopSending() {
        lock.withLock { _stops += 1 }
    }

    func setRemoteKey(_ purpose: FramePurpose, identity: String, index: Int32, key: Data) async {
        lock.withLock { _remote["\(purpose)|\(identity)|\(index)"] = key }
    }

    func setOwnKey(_ purpose: FramePurpose, index: Int32, key: Data) {
        lock.withLock {
            _own["\(purpose)|\(index)"] = key
            _ownSets.append(OwnSet(purpose: purpose, index: index, during: _processing?.0, duringEpoch: _processing?.1,
                                   at: ContinuousClock.now))
        }
    }
}

/// One phone in the call: its CallE2EE and everything it handed its KeySink.
@MainActor
final class Client {
    let userId: String
    let identity: Data
    let fingerprint: String
    let sink = RecordingSink()
    private(set) var e2ee: CallE2EE!
    private(set) var states: [CallE2EE.State] = []
    /// `canSend` at every status change.
    private(set) var sending: [Bool] = []
    /// When each epoch first showed in the status (its keys in, `e2ee_ready` sent).
    private(set) var entered: [UInt64: ContinuousClock.Instant] = [:]
    private var chain: Task<Void, Never>?

    init(_ relay: TestRelay, _ userId: String, timing: CallE2EE.Timing = CallE2EE.Timing()) throws {
        self.userId = userId
        identity = try DeviceKey.generate()
        fingerprint = try DeviceKey.fingerprint(of: identity)
        let send = relay.connect(userId) { [weak self] event in self?.deliver(event) }
        e2ee = try CallE2EE(channelId: relay.channelId, selfUserId: userId, identity: identity, keys: sink,
                            timing: timing, send: send)
        e2ee.onStatus = { [weak self] status in
            guard let self else { return }
            self.states.append(status.state)
            self.sending.append(status.canSend)
            if let epoch = status.epoch, self.entered[epoch] == nil { self.entered[epoch] = ContinuousClock.now }
        }
    }

    private func deliver(_ event: VoiceEvent) {
        let previous = chain
        chain = Task { @MainActor in
            await previous?.value
            sink.processing = (event.type, event.epoch)
            e2ee.handle(event)
            await e2ee.settled()
            sink.processing = nil
        }
    }

    func idle() async {
        await chain?.value
        await e2ee.settled()
    }
}

/// An in-test stand-in for the server relay (docs/E2EE.md, "How a change happens"), as
/// src/lib/e2ee/__tests__/relay.ts: members as of the last accepted commit, the epoch, waiting
/// adds and removes, one change in flight, first commit wins, a ready barrier with a timeout,
/// proposals again when no commit comes. Every hop is a task of its own, and each connection
/// keeps its order, as a WebSocket does.
@MainActor
final class TestRelay {
    let channelId: String
    var tamper: ((String, VoiceEvent) -> VoiceEvent?)?
    private(set) var members: [String] = []
    private(set) var epoch: UInt64 = 0
    private(set) var received: [(from: String, event: ClientEvent)] = []

    private struct Change {
        var epoch: UInt64
        var add: [E2EEAdd]
        var remove: [String]
        var committed = false
        var ready: Set<String> = []
        var timer: Task<Void, Never>?
    }

    private var change: Change?
    private var waitingAdds: [(String, String)] = []
    private var waitingRemoves: Set<String> = []
    private var clients: [String: (VoiceEvent) -> Void] = [:]
    private var lossesLeft: Set<UInt64>
    private var inTransit = 0
    private let executeAfter: Duration
    private let reproposeAfter: Duration
    private var inbox: Task<Void, Never>?
    private var outboxes: [String: Task<Void, Never>] = [:]

    init(channelId: String, loseFirstCommitsAt: [UInt64] = [], executeAfter: Duration = .milliseconds(150),
         reproposeAfter: Duration = .milliseconds(400)) {
        self.channelId = channelId
        lossesLeft = Set(loseFirstCommitsAt)
        self.executeAfter = executeAfter
        self.reproposeAfter = reproposeAfter
    }

    var idle: Bool { change == nil && waitingAdds.isEmpty && waitingRemoves.isEmpty && inTransit == 0 }

    /// A change with nothing to add or remove: a member commits a self-update and the epoch moves
    /// on, as a server can make it do at will.
    func churn() {
        guard change == nil, !members.isEmpty else { return }
        change = Change(epoch: epoch, add: [], remove: [])
        propose()
    }

    func connect(_ userId: String, deliver: @escaping (VoiceEvent) -> Void) -> (ClientEvent) -> Void {
        clients[userId] = deliver
        return { [weak self] event in
            guard let self else { return }
            self.inTransit += 1
            let previous = self.inbox
            self.inbox = Task { @MainActor in
                await previous?.value
                await Task.yield()
                self.inTransit -= 1
                if self.clients[userId] != nil { self.receive(userId, event) }
            }
        }
    }

    /// Leave, disconnect or move: the user's remove waits, a waiting add of theirs is dropped.
    func leave(_ userId: String) {
        clients[userId] = nil
        waitingAdds.removeAll { $0.0 == userId }
        let inFlightAdd = change?.add.contains { $0.userId == userId } ?? false
        if members.contains(userId) || inFlightAdd { waitingRemoves.insert(userId) }
        if !members.isEmpty, members.allSatisfy({ clients[$0] == nil || waitingRemoves.contains($0) }) { endGroup() }
        if change?.committed == true { maybeExecute() }
        pump()
    }

    private func receive(_ from: String, _ event: ClientEvent) {
        received.append((from, event))
        switch event {
        case let .e2eeKeyPackage(_, keyPackage):
            if members.isEmpty, change == nil {
                members = [from]
                epoch = 0
                send(from, .e2eeCreate(channelId: channelId))
            } else {
                // A member's new connection takes their place, as the server's takeover: the old
                // leaf goes in the same change that adds the new one.
                if members.contains(from) { waitingRemoves.insert(from) }
                waitingAdds.removeAll { $0.0 == from }
                waitingAdds.append((from, keyPackage))
            }
            pump()
        case let .e2eeReset(_, keyPackage):
            if members.contains(from) { waitingRemoves.insert(from) }
            waitingAdds.removeAll { $0.0 == from }
            waitingAdds.append((from, keyPackage))
            pump()
        case let .e2eeCommit(_, epoch, commit, welcome):
            onCommit(from, epoch: epoch, commit: commit, welcome: welcome)
        case let .e2eeReady(_, epoch):
            if change?.committed == true, epoch == self.epoch, members.contains(from) {
                change?.ready.insert(from)
                maybeExecute()
            }
        default:
            break
        }
    }

    private func pump() {
        guard change == nil, !members.isEmpty, !(waitingAdds.isEmpty && waitingRemoves.isEmpty) else { return }
        let remove = waitingRemoves.filter { members.contains($0) }.sorted()
        let add = waitingAdds.map { E2EEAdd(userId: $0.0, keyPackage: $0.1) }
        waitingRemoves = []
        waitingAdds = []
        if members.allSatisfy({ remove.contains($0) }) {
            // Nobody stays to commit: start over with the first joiner.
            members = []
            waitingAdds = add.map { ($0.userId, $0.keyPackage) }
            return startOver()
        }
        change = Change(epoch: epoch, add: add, remove: remove)
        propose()
    }

    private func propose() {
        guard let change, !change.committed else { return }
        let event = VoiceEvent.e2eeProposals(channelId: channelId, epoch: change.epoch, add: change.add, remove: change.remove)
        for member in members where !change.remove.contains(member) { send(member, event) }
        let wait = reproposeAfter
        self.change?.timer = Task { @MainActor [weak self] in
            guard (try? await Task.sleep(for: wait)) != nil, let self else { return }
            self.lossesLeft.remove(change.epoch)
            self.propose()
        }
    }

    private func onCommit(_ from: String, epoch committed: UInt64, commit: String, welcome: String?) {
        guard var change, !change.committed, committed == epoch else { return }
        guard members.contains(from), !change.remove.contains(from), !lossesLeft.contains(committed) else { return }
        change.timer?.cancel()
        let staying = members.filter { !change.remove.contains($0) }
        epoch += 1
        members = staying + change.add.map(\.userId).filter { !staying.contains($0) }
        change.committed = true
        for member in staying { send(member, .e2eeCommit(channelId: channelId, epoch: epoch, commit: commit)) }
        if let welcome {
            for add in change.add { send(add.userId, .e2eeWelcome(channelId: channelId, epoch: epoch, welcome: welcome)) }
        }
        // Anyone who left while this change was in flight goes out in the next one.
        for member in members where clients[member] == nil { waitingRemoves.insert(member) }
        let wait = executeAfter
        change.timer = Task { @MainActor [weak self] in
            guard (try? await Task.sleep(for: wait)) != nil else { return }
            self?.execute()
        }
        self.change = change
    }

    private func maybeExecute() {
        guard let change, change.committed else { return }
        if members.allSatisfy({ change.ready.contains($0) || clients[$0] == nil }) { execute() }
    }

    private func execute() {
        guard let change else { return }
        change.timer?.cancel()
        self.change = nil
        for member in members { send(member, .e2eeExecute(channelId: channelId, epoch: epoch)) }
        pump()
    }

    private func endGroup() {
        change?.timer?.cancel()
        for add in change?.add ?? [] where clients[add.userId] != nil { waitingAdds.append((add.userId, add.keyPackage)) }
        change = nil
        members = []
        waitingRemoves = []
        startOver()
    }

    private func startOver() {
        epoch = 0
        guard !waitingAdds.isEmpty else { return }
        let first = waitingAdds.removeFirst()
        members = [first.0]
        send(first.0, .e2eeCreate(channelId: channelId))
        pump()
    }

    private func send(_ to: String, _ event: VoiceEvent) {
        guard clients[to] != nil else { return }
        guard let final = tamper.map({ $0(to, event) }) ?? event else { return }
        inTransit += 1
        let previous = outboxes[to]
        outboxes[to] = Task { @MainActor in
            await previous?.value
            await Task.yield()
            self.inTransit -= 1
            self.clients[to]?(final)
        }
    }
}

extension VoiceEvent {
    var type: String {
        switch self {
        case .e2eeCreate: "e2ee_create"
        case .e2eeProposals: "e2ee_proposals"
        case .e2eeCommit: "e2ee_commit"
        case .e2eeWelcome: "e2ee_welcome"
        case .e2eeExecute: "e2ee_execute"
        default: "other"
        }
    }

    var epoch: UInt64? {
        switch self {
        case let .e2eeProposals(_, epoch, _, _), let .e2eeCommit(_, epoch, _), let .e2eeWelcome(_, epoch, _), let .e2eeExecute(_, epoch):
            epoch
        default: nil
        }
    }
}
