import FluxProtocol
import Foundation

/// LiveKit's key ring: a frame key's index is its epoch mod 16 (docs/E2EE.md, "Frame keys").
public let frameKeyRingSize: UInt64 = 16

public func frameKeyIndex(_ epoch: UInt64) -> Int32 {
    Int32(epoch % frameKeyRingSize)
}

/// Where frame keys go: LiveKit's key provider for the voice room.
///
/// The sink owns the bytes it is given from then on: CallE2EE keeps no copy of a key it handed
/// over. A sink can't make LiveKit or libwebrtc forget a key, only overwrite it, so a key nobody
/// may use any more is replaced with random bytes (`retain`, `stopSending`).
public protocol FrameKeySink: AnyObject, Sendable {
    /// The key for frames from participant `identity` (their user id) in `purpose`'s room. Returns
    /// once the key is in place, so `e2ee_ready` means the keys are installed.
    func setRemoteKey(_ purpose: FramePurpose, identity: String, index: Int32, key: Data) async
    /// The key this device sends with. Sending switches to it as soon as it is set.
    func setOwnKey(_ purpose: FramePurpose, index: Int32, key: Data)
    /// Keeps only the keys frames of the group may still use: for each of `members` (user ids),
    /// its keys at `indices`; for anyone else, none. Every other key the sink installed is
    /// replaced with random bytes, so nothing sent under it decrypts here. Keys set before the call
    /// count, ones set after it don't (the calls take effect in order).
    func retain(indices: Set<Int32>, members: Set<String>)
    /// This device's sending key no longer belongs to a group it is in (a reset, the group
    /// failed, the call ended): the key it sends with is replaced with random bytes, so whatever
    /// still goes out can't be decrypted by anyone, former members included, until `setOwnKey`
    /// gives it a key of the current group.
    func stopSending()
}

/// One call's end-to-end encryption on the phone: the desktop's src/lib/e2ee/call.ts, rule for
/// rule, over the same protocol core (crates/flux-e2ee through CallMember). The rules (docs/E2EE.md,
/// "Sending keys" and "Which keys a client keeps"), with X the last epoch this device executed (the
/// own key it sends with) and R_X who held keys at X:
///
/// - Events are processed strictly in order, one at a time.
/// - After every epoch change the other members' keys go in at once, then `e2ee_ready` is sent.
///   This device's own new key waits for `e2ee_execute`, because LiveKit starts sending with an
///   own key the moment it is set and the others may not have it yet. Creating the group (epoch
///   0, alone) sets the own key straight away.
/// - **The execute deadline.** It is armed when the first epoch after X is entered and never moves
///   later: further epochs (a server churning self-updates) don't restart it. If an entered
///   epoch's roster lacks an entry of R_X other than this device's own leaf, compared as (user id,
///   device fingerprint), someone holding X's key is out, and the deadline becomes at most 1.5 s
///   after that epoch was entered. At the deadline this device sends with the newest held
///   epoch's key, as if it had been executed: everyone who stayed has it, and nobody who left
///   does. An `e2ee_execute` for an older epoch than the one held is ignored (the deadline keeps
///   running); one for an epoch this device never entered means it missed a commit: it resets.
/// - **Which keys stay.** On entering epoch E, every other member keeps only its keys at X and
///   E (an X before that one, still retiring, goes at once); every key of anyone not in E is
///   overwritten. After executing E, X's keys go too: 2 s later (frames in flight), or, if a shrink
///   happened since X, no later than 1.5 s after the epoch that showed it was entered, so a
///   departed member can neither listen nor forge frames for longer. Two keys per member are live
///   during a change, one at rest.
/// - A commit or welcome this device can't process sends `e2ee_reset` with a fresh KeyPackage;
///   the server takes it out and adds it back. Three in a row without reaching a working epoch
///   and the call is "failed": it can neither hear nor be heard.
/// - The key it sends with must belong to the group it is in (`Status.canSend`): on a reset, a
///   failure or the end, sending stops (`FrameKeySink.stopSending`) and every key it holds goes,
///   until it is back in a group.
@MainActor
public final class CallE2EE {
    public enum State: String, Sendable {
        /// Until this device can hear and be heard.
        case securing
        case encrypted
        /// The group can't be joined: nothing is heard either way.
        case failed
    }

    public struct Status: Sendable, Equatable {
        public var state: State
        public var epoch: UInt64?
        /// 30 digits in six groups of five; the same for everyone in the same group and epoch.
        public var callCode: String?
        /// Who holds the keys (the MLS group), this device included.
        public var roster: [CallRosterEntry]
        /// This device sends with a key of the group it is in. False before the first key, and
        /// whenever sending was stopped (see the type's rules).
        public var canSend: Bool

        public init(state: State, epoch: UInt64? = nil, callCode: String? = nil, roster: [CallRosterEntry] = [], canSend: Bool = false) {
            self.state = state
            self.epoch = epoch
            self.callCode = callCode
            self.roster = roster
            self.canSend = canSend
        }

        public static let securing = Status(state: .securing)
    }

    /// The rules' times (the desktop's), shorter in tests.
    public struct Timing: Sendable {
        /// How long after entering the first epoch after X this device waits for its execute.
        public var executeDeadline: Duration
        /// How long after entering an epoch without someone of R_X it waits at most.
        public var shrinkDeadline: Duration
        /// How long X's keys stay after the next epoch's execute, for frames in flight.
        public var oldKeyGrace: Duration

        public init(executeDeadline: Duration = .seconds(5), shrinkDeadline: Duration = .milliseconds(1500),
                    oldKeyGrace: Duration = .seconds(2)) {
            self.executeDeadline = executeDeadline
            self.shrinkDeadline = shrinkDeadline
            self.oldKeyGrace = oldKeyGrace
        }
    }

    public let channelId: String
    public let selfUserId: String
    public private(set) var status = Status.securing {
        didSet { if status != oldValue { onStatus?(status) } }
    }
    public var onStatus: ((Status) -> Void)?
    /// What went wrong and when, for the debug log.
    public var log: (String) -> Void = { _ in }

    private let send: (ClientEvent) -> Void
    private let keys: any FrameKeySink
    private let timing: Timing
    private let clock = ContinuousClock()
    private let ownFingerprint: String
    private var member: CallMember?
    private var disposed = false
    private var tail: Task<Void, Never>?
    /// The newest epoch entered whose `e2ee_execute` hasn't come: its own keys and its roster.
    private var held: (epoch: UInt64, keys: [(FramePurpose, Data)], roster: Set<CallRosterEntry>)?
    /// X and R_X.
    private var executed: (epoch: UInt64, roster: Set<CallRosterEntry>)?
    /// When the held epoch is executed anyway, and its timer.
    private var deadline: ContinuousClock.Instant?
    private var deadlineTimer: Task<Void, Never>?
    /// When the first epoch since X that lacks someone of R_X was entered.
    private var shrankAt: ContinuousClock.Instant?
    /// Epochs executed before X whose keys stay until `due`, and the timer for the next.
    private var outgoing: [(epoch: UInt64, due: ContinuousClock.Instant)] = []
    private var outgoingTimer: Task<Void, Never>?
    /// The other members as of the latest epoch entered.
    private var holders: Set<String> = []
    private var resetsInARow = 0
    private static let maxResetsInARow = 3

    /// Starts right away with `member` (made from this device's identity, CallIdentity): sends
    /// `e2ee_key_package`. Create it once the gateway has the voice join, pass it every voice
    /// event, and `dispose()` it on leaving.
    public init(channelId: String, member: CallMember, keys: any FrameKeySink, timing: Timing = Timing(),
                send: @escaping (ClientEvent) -> Void) {
        self.channelId = channelId
        selfUserId = member.userId
        ownFingerprint = member.fingerprint
        self.keys = keys
        self.send = send
        self.timing = timing
        self.member = member
        enqueue { [weak self] in
            guard let self, !self.disposed, let member = self.member else { return }
            do {
                self.emit(.e2eeKeyPackage(channelId: channelId, keyPackage: try member.keyPackage().base64EncodedString()))
            } catch {
                self.log("could not start: \(error)")
                self.fail()
            }
        }
    }

    /// For tests: a member made here from the identity's seed.
    public convenience init(channelId: String, selfUserId: String, identity: Data, keys: any FrameKeySink,
                            timing: Timing = Timing(), send: @escaping (ClientEvent) -> Void) throws {
        try self.init(channelId: channelId, member: CallMember(identity: identity, userId: selfUserId), keys: keys,
                      timing: timing, send: send)
    }

    /// Queues a gateway event; events for other channels, and ones that aren't the relay's, are
    /// ignored.
    public func handle(_ event: VoiceEvent) {
        guard event.isEncryption, event.channelId == channelId else { return }
        enqueue { [weak self] in await self?.process(event) }
    }

    /// Returns once every event handed in so far has been processed.
    public func settled() async {
        await tail?.value
    }

    /// The call is over for this device: it stops sending, every key goes, and the member and
    /// its group go.
    public func dispose() {
        guard !disposed else { return }
        clearSchedule()
        keys.stopSending()
        keys.retain(indices: [], members: [])
        disposed = true
        onStatus = nil
        member = nil
    }

    private func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let previous = tail
        tail = Task { @MainActor in
            await previous?.value
            await work()
        }
    }

    private func process(_ event: VoiceEvent) async {
        guard !disposed, let member else { return }
        switch event {
        case .e2eeCreate:
            await onCreate(member)
        case let .e2eeProposals(_, epoch, add, remove):
            onProposals(member, epoch: epoch, add: add, remove: remove)
        case let .e2eeCommit(_, epoch, commit):
            await onCommit(member, epoch: epoch, commit: commit)
        case let .e2eeWelcome(_, epoch, welcome):
            await onWelcome(member, epoch: epoch, welcome: welcome)
        case let .e2eeExecute(_, epoch):
            onExecute(member, epoch)
        default:
            break
        }
    }

    private func onCreate(_ member: CallMember) async {
        // A new group replaces any old one (the old group ended).
        if member.inGroup { member.leaveGroup() }
        do {
            try member.createGroup()
        } catch {
            return reset(member, "could not create the group", error)
        }
        await enterEpoch(member, 0, holdOwn: false)
    }

    private func onProposals(_ member: CallMember, epoch proposed: UInt64, add: [E2EEAdd], remove: [String]) {
        // Not in a group (joining or resetting), or proposals for an epoch already gone.
        guard let epoch = member.epoch, proposed >= epoch else { return }
        if proposed > epoch { return reset(member, "proposals for epoch \(proposed) at \(epoch)") }
        // Anything undecodable becomes no bytes, which the core rejects as malformed.
        let adds = add.map { (userId: $0.userId, keyPackage: Data(base64Encoded: $0.keyPackage) ?? Data()) }
        let out: CallMember.Commit
        do {
            out = try member.commit(adds: adds, removes: remove)
        } catch {
            // Another member can commit; this device's own state is fine.
            return log("could not commit at epoch \(epoch): \(error)")
        }
        for rejected in out.rejected { log("left \(rejected.userId) out of the commit: \(rejected.reason)") }
        emit(.e2eeCommit(channelId: channelId, epoch: epoch, commit: out.commit.base64EncodedString(),
                         welcome: out.welcome?.base64EncodedString()))
    }

    private func onCommit(_ member: CallMember, epoch committed: UInt64, commit: String) async {
        // Waiting for a welcome: commits to the old group are not ours. Or already applied.
        guard let epoch = member.epoch, committed > epoch else { return }
        if committed > epoch + 1 { return reset(member, "commit for epoch \(committed) at \(epoch)") }
        let applied: CallMember.Applied
        do {
            guard let bytes = Data(base64Encoded: commit) else { throw CallCoreError(code: 1, message: "not base64") }
            applied = try member.applyCommit(bytes)
        } catch {
            return reset(member, "could not process the commit for epoch \(committed)", error)
        }
        switch applied {
        case .removed:
            // Commits go to the members who stay, so this one was not meant for us; ask back in.
            reset(member, "a commit removed this device")
        case .advanced(let epoch):
            await enterEpoch(member, epoch, holdOwn: true)
        }
    }

    private func onWelcome(_ member: CallMember, epoch: UInt64, welcome: String) async {
        if member.inGroup { return log("ignored a welcome for epoch \(epoch): already in the group") }
        let joined: UInt64
        do {
            guard let bytes = Data(base64Encoded: welcome) else { throw CallCoreError(code: 1, message: "not base64") }
            joined = try member.join(welcome: bytes)
        } catch {
            return reset(member, "could not join from the welcome for epoch \(epoch)", error)
        }
        await enterEpoch(member, joined, holdOwn: true)
    }

    private func onExecute(_ member: CallMember, _ epoch: UInt64) {
        // The group executed an epoch this device never entered: it missed a commit, and its own
        // key is one the group has moved on from.
        if let at = member.epoch, epoch > at { return reset(member, "e2ee_execute for epoch \(epoch) at \(at)") }
        // One for an older epoch than the held one changes nothing: the deadline keeps running.
        execute(epoch)
    }

    /// Starts sending with the held keys of `epoch` (its `e2ee_execute`, or the deadline).
    private func execute(_ epoch: UInt64) {
        guard let current = held, current.epoch == epoch else { return }
        held = nil
        deadline = nil
        deadlineTimer?.cancel()
        deadlineTimer = nil
        for (purpose, key) in current.keys {
            keys.setOwnKey(purpose, index: frameKeyIndex(epoch), key: key)
        }
        let now = clock.now
        if let previous = executed {
            var due = now + timing.oldKeyGrace
            if let shrankAt { due = min(due, shrankAt + timing.shrinkDeadline) }
            outgoing.append((previous.epoch, due))
        }
        executed = (epoch, current.roster)
        shrankAt = nil
        status.state = .encrypted
        status.canSend = true
        retireOutgoing()
    }

    /// Installs the keys for a new epoch. `holdOwn`: keep the own key until `e2ee_execute`.
    private func enterEpoch(_ member: CallMember, _ epoch: UInt64, holdOwn: Bool) async {
        let entered = clock.now
        let index = frameKeyIndex(epoch)
        let roster = member.members()
        var remote: [(FramePurpose, String, Data)] = []
        var own: [(FramePurpose, Data)] = []
        do {
            for entry in roster where entry.userId != selfUserId {
                for purpose in FramePurpose.allCases {
                    remote.append((purpose, entry.userId, try member.frameSecret(for: entry.userId, purpose: purpose)))
                }
            }
            for purpose in FramePurpose.allCases {
                own.append((purpose, try member.frameSecret(for: selfUserId, purpose: purpose)))
            }
        } catch {
            return reset(member, "could not derive the keys for epoch \(epoch)", error)
        }
        resetsInARow = 0
        let code = try? member.callCode()
        let entries = Set(roster)
        holders = Set(roster.map(\.userId)).subtracting([selfUserId])
        if holdOwn {
            dropHeldKeys()
            held = (epoch, own, entries)
            // `held` has the only copy, so dropping it can zero it.
            own.removeAll()
        }
        // Who left has no key here any more, and of those who stay only the keys of X and this
        // epoch: an X before it, still retiring, goes now.
        outgoing = []
        outgoingTimer?.cancel()
        outgoingTimer = nil
        retainKeys()
        // A failed install shows up as frames that don't decrypt; it must not hold up the group.
        let sink = keys
        await withTaskGroup(of: Void.self) { group in
            for (purpose, identity, key) in remote {
                group.addTask { await sink.setRemoteKey(purpose, identity: identity, index: index, key: key) }
            }
        }
        guard !disposed else { return dropHeldKeys() }
        if holdOwn {
            // Until the first execute this device can hear but not be heard; after it, it goes on
            // with X's key until this one's execute (or the deadline).
            status = Status(state: status.state == .encrypted ? .encrypted : .securing, epoch: epoch, callCode: code,
                            roster: roster, canSend: status.canSend)
            emit(.e2eeReady(channelId: channelId, epoch: epoch))
            armDeadline(entered: entered, shrank: shrinks(entries))
        } else {
            for (purpose, key) in own {
                keys.setOwnKey(purpose, index: index, key: key)
            }
            clearSchedule()
            executed = (epoch, entries)
            status = Status(state: .encrypted, epoch: epoch, callCode: code, roster: roster, canSend: true)
        }
    }

    /// Someone in R_X, other than this device's own leaf, isn't in `roster` as the same (user id,
    /// fingerprint): a device that holds the key this device sends with is out of the group.
    private func shrinks(_ roster: Set<CallRosterEntry>) -> Bool {
        guard let executed else { return false }
        let own = CallRosterEntry(userId: selfUserId, fingerprint: ownFingerprint)
        return executed.roster.contains { $0 != own && !roster.contains($0) }
    }

    /// The deadline for the held epoch: 5 s after the first epoch since X was entered, and at most
    /// 1.5 s after one that lacks someone of R_X. It never moves later.
    private func armDeadline(entered: ContinuousClock.Instant, shrank: Bool) {
        var due = deadline ?? entered + timing.executeDeadline
        if shrank {
            if shrankAt == nil { shrankAt = entered }
            due = min(due, entered + timing.shrinkDeadline)
        }
        guard due != deadline else { return }
        deadline = due
        deadlineTimer?.cancel()
        deadlineTimer = Task { @MainActor [weak self] in
            guard (try? await Task.sleep(until: due, clock: .continuous)) != nil, let self else { return }
            self.enqueue { [weak self] in
                guard let self, !self.disposed, self.deadline == due, let held = self.held else { return }
                self.log("no e2ee_execute for epoch \(held.epoch) in time: sending with its key")
                self.execute(held.epoch)
            }
        }
    }

    /// Drops the keys of epochs whose time is up, and looks again when the next one's is.
    private func retireOutgoing() {
        let now = clock.now
        let before = outgoing.count
        outgoing.removeAll { $0.due <= now }
        if outgoing.count != before { retainKeys() }
        outgoingTimer?.cancel()
        outgoingTimer = nil
        guard let next = outgoing.map(\.due).min() else { return }
        outgoingTimer = Task { @MainActor [weak self] in
            guard (try? await Task.sleep(until: next, clock: .continuous)) != nil, let self else { return }
            self.enqueue { [weak self] in
                guard let self, !self.disposed else { return }
                self.retireOutgoing()
            }
        }
    }

    /// The keys frames of the group may still use: X's, the held epoch's, and the X before X while
    /// it retires, for the members as of the latest epoch.
    private func retainKeys() {
        var keep = Set(outgoing.map { frameKeyIndex($0.epoch) })
        if let executed { keep.insert(frameKeyIndex(executed.epoch)) }
        if let held { keep.insert(frameKeyIndex(held.epoch)) }
        keys.retain(indices: keep, members: holders)
    }

    /// Drops the group and asks the server to take this device out and add it back.
    private func reset(_ member: CallMember, _ reason: String, _ error: Error? = nil) {
        log("reset: \(reason)\(error.map { ": \($0)" } ?? "")")
        clearSchedule()
        stopSending()
        member.leaveGroup()
        if resetsInARow >= Self.maxResetsInARow {
            return fail()
        }
        resetsInARow += 1
        let keyPackage: Data
        do {
            keyPackage = try member.keyPackage()
        } catch {
            log("could not make a key package: \(error)")
            return fail()
        }
        status = .securing
        emit(.e2eeReset(channelId: channelId, keyPackage: keyPackage.base64EncodedString()))
    }

    private func fail() {
        clearSchedule()
        stopSending()
        status = Status(state: .failed)
    }

    /// Out of the group: nothing goes out under its keys, and none of them is kept.
    private func stopSending() {
        keys.stopSending()
        holders = []
        keys.retain(indices: [], members: [])
        status.canSend = false
    }

    private func clearSchedule() {
        dropHeldKeys()
        executed = nil
        deadline = nil
        deadlineTimer?.cancel()
        deadlineTimer = nil
        shrankAt = nil
        outgoing = []
        outgoingTimer?.cancel()
        outgoingTimer = nil
    }

    /// The held own keys were never handed over: this is their only copy, zeroed in place.
    private func dropHeldKeys() {
        guard var current = held else { return }
        held = nil
        for i in current.keys.indices { current.keys[i].1.wipe() }
    }

    private func emit(_ event: ClientEvent) {
        if !disposed { send(event) }
    }
}

extension Data {
    /// Overwrites the bytes with zeros, in place when this is the only reference to them. A copy
    /// that is shared (handed to someone else, captured) keeps its bytes: Swift makes a copy here
    /// first and zeroes that, so this is only worth calling on bytes nobody else has.
    public mutating func wipe() {
        withUnsafeMutableBytes { buffer in
            guard let base = buffer.baseAddress, buffer.count > 0 else { return }
            _ = memset_s(base, buffer.count, 0, buffer.count)
        }
    }
}
