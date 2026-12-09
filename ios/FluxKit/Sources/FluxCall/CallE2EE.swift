import FluxProtocol
import Foundation

/// LiveKit's key ring: a frame key's index is its epoch mod 16 (docs/E2EE.md, "Frame keys").
public let frameKeyRingSize: UInt64 = 16

public func frameKeyIndex(_ epoch: UInt64) -> Int32 {
    Int32(epoch % frameKeyRingSize)
}

/// Where frame keys go: LiveKit's key provider for the voice room.
public protocol FrameKeySink: AnyObject, Sendable {
    /// The key for frames from participant `identity` (their user id) in `purpose`'s room. Returns
    /// once the key is in place, so `e2ee_ready` means the keys are installed.
    func setRemoteKey(_ purpose: FramePurpose, identity: String, index: Int32, key: Data) async
    /// The key this device sends with. Sending switches to it as soon as it is set.
    func setOwnKey(_ purpose: FramePurpose, index: Int32, key: Data)
}

/// One call's end-to-end encryption on the phone: the desktop's src/lib/e2ee/call.ts, rule for
/// rule, over the same protocol core (crates/flux-e2ee through CallMember).
///
/// - Events are processed strictly in order, one at a time.
/// - After every epoch change the other members' keys go in at once, then `e2ee_ready` is sent.
///   This device's own new key waits for `e2ee_execute`, because LiveKit starts sending with an
///   own key the moment it is set and the others may not have it yet. Creating the group (epoch
///   0, alone) sets the own key straight away.
/// - A commit or welcome this device can't process sends `e2ee_reset` with a fresh KeyPackage;
///   the server takes it out and adds it back. Three in a row without reaching a working epoch
///   and the call is "failed": it can neither hear nor be heard.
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

        public init(state: State, epoch: UInt64? = nil, callCode: String? = nil, roster: [CallRosterEntry] = []) {
            self.state = state
            self.epoch = epoch
            self.callCode = callCode
            self.roster = roster
        }

        public static let securing = Status(state: .securing)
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
    private var member: CallMember?
    private var disposed = false
    private var tail: Task<Void, Never>?
    /// This device's keys for an epoch whose `e2ee_execute` hasn't come yet.
    private var heldOwnKeys: (epoch: UInt64, keys: [(FramePurpose, Data)])?
    private var resetsInARow = 0
    private static let maxResetsInARow = 3

    /// Starts right away: makes the member and sends `e2ee_key_package`. Create it once the
    /// gateway has the voice join, pass it every voice event, and `dispose()` it on leaving.
    public init(channelId: String, selfUserId: String, identity: Data, keys: any FrameKeySink, send: @escaping (ClientEvent) -> Void) {
        self.channelId = channelId
        self.selfUserId = selfUserId
        self.keys = keys
        self.send = send
        enqueue { [weak self] in
            guard let self, !self.disposed else { return }
            do {
                let member = try CallMember(identity: identity, userId: selfUserId)
                self.member = member
                self.emit(.e2eeKeyPackage(channelId: channelId, keyPackage: try member.keyPackage().base64EncodedString()))
            } catch {
                self.log("could not start: \(error)")
                self.status = Status(state: .failed, epoch: nil, callCode: nil, roster: [])
            }
        }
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

    public func dispose() {
        guard !disposed else { return }
        disposed = true
        onStatus = nil
        heldOwnKeys = nil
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
            onExecute(epoch)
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

    private func onExecute(_ epoch: UInt64) {
        guard let held = heldOwnKeys, held.epoch == epoch else { return }
        heldOwnKeys = nil
        for (purpose, key) in held.keys { keys.setOwnKey(purpose, index: frameKeyIndex(epoch), key: key) }
        status.state = .encrypted
    }

    /// Installs the keys for a new epoch. `holdOwn`: keep the own key until `e2ee_execute`.
    private func enterEpoch(_ member: CallMember, _ epoch: UInt64, holdOwn: Bool) async {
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
        // A failed install shows up as frames that don't decrypt; it must not hold up the group.
        let sink = keys
        await withTaskGroup(of: Void.self) { group in
            for (purpose, identity, key) in remote {
                group.addTask { await sink.setRemoteKey(purpose, identity: identity, index: index, key: key) }
            }
        }
        guard !disposed else { return }
        if holdOwn {
            heldOwnKeys = (epoch, own)
            // Until the first execute this device can hear but not be heard.
            status = Status(state: status.state == .encrypted ? .encrypted : .securing, epoch: epoch, callCode: code, roster: roster)
            emit(.e2eeReady(channelId: channelId, epoch: epoch))
        } else {
            heldOwnKeys = nil
            for (purpose, key) in own { keys.setOwnKey(purpose, index: index, key: key) }
            status = Status(state: .encrypted, epoch: epoch, callCode: code, roster: roster)
        }
    }

    /// Drops the group and asks the server to take this device out and add it back.
    private func reset(_ member: CallMember, _ reason: String, _ error: Error? = nil) {
        log("reset: \(reason)\(error.map { ": \($0)" } ?? "")")
        heldOwnKeys = nil
        member.leaveGroup()
        if resetsInARow >= Self.maxResetsInARow {
            status = Status(state: .failed, epoch: nil, callCode: nil, roster: [])
            return
        }
        resetsInARow += 1
        let keyPackage: Data
        do {
            keyPackage = try member.keyPackage()
        } catch {
            log("could not make a key package: \(error)")
            status = Status(state: .failed, epoch: nil, callCode: nil, roster: [])
            return
        }
        status = .securing
        emit(.e2eeReset(channelId: channelId, keyPackage: keyPackage.base64EncodedString()))
    }

    private func emit(_ event: ClientEvent) {
        if !disposed { send(event) }
    }
}
