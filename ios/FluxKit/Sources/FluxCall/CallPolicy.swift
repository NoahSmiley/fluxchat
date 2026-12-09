import Foundation

/// What the call's group says that the people in the call need to know at one moment (the
/// desktop's src/components/voice/CallSecurity.tsx, with two checks of the phone's own).
/// `CallSecurityWatch` holds the findings through the call.
public struct CallSecurityAssessment: Sendable, Equatable {
    /// Hold the call's keys but aren't among the people the call shows: someone may be listening.
    public var hidden: [String] = []
    /// Shown in the call but not holding keys yet.
    public var securing: [String] = []
    /// Hold the keys with more than one device at once (two leaves for one user id).
    public var duplicated: [String] = []
    /// Devices of this account, other than this one, that hold the keys (their fingerprints).
    public var otherOwnDevices: [String] = []

    public init() {}

    /// Anything here the people in the call should be warned of.
    public var hasProblem: Bool { !hidden.isEmpty || !duplicated.isEmpty || !otherOwnDevices.isEmpty }
}

public enum CallSecurity {
    /// `shown`: who the call shows (its occupants). Until this device has the roster (`roster`
    /// empty), nothing is flagged: it is the one securing.
    public static func assess(roster: [CallRosterEntry], shown: Set<String>, selfId: String, ownFingerprint: String) -> CallSecurityAssessment {
        var out = CallSecurityAssessment()
        guard !roster.isEmpty else { return out }
        var counts: [String: Int] = [:]
        for entry in roster { counts[entry.userId, default: 0] += 1 }
        let holders = Set(roster.map(\.userId))
        out.hidden = holders.filter { $0 != selfId && !shown.contains($0) }.sorted()
        out.securing = shown.filter { !holders.contains($0) }.sorted()
        out.duplicated = counts.filter { $0.key != selfId && $0.value > 1 }.map(\.key).sorted()
        out.otherOwnDevices = roster.filter { $0.userId == selfId && $0.fingerprint != ownFingerprint }.map(\.fingerprint).sorted()
        return out
    }
}

/// The security check through a call (docs/E2EE.md, "Who holds the keys"; the desktop's
/// CallSecurity.tsx rules): what `CallSecurity.assess` finds, held until the person acknowledges
/// it, so a holder the server adds and takes away again within moments is still shown.
///
/// - A key holder the call doesn't show is flagged at once, unless at the last check they were
///   shown and held keys and have held them since: they are leaving (the group drops a leaver a
///   moment after the call does), and get `leavingGrace`. Anyone added back while not shown, a
///   former occupant included, is flagged at once.
/// - Two leaves under one user id, ours included (another device of this account), are flagged at
///   once: the server keeps one leaf per user, a takeover removes the old one first.
/// - A flag stays until `acknowledge()`, which clears only those no longer found.
/// - Only an occupant who isn't flagged is remembered as a known device key (`recordable`): a
///   hidden or duplicate holder's fingerprint must never become a trusted one.
public struct CallSecurityWatch: Sendable {
    public static let leavingGrace: TimeInterval = 4

    private var flagged = CallSecurityAssessment()
    /// What was found at the last check, flagged now (graces over).
    private var current = CallSecurityAssessment()
    private var lastShown: Set<String> = []
    private var lastHolders: Set<String> = []
    private var leavingSince: [String: Date] = [:]

    public init() {}

    /// The findings to show after a check at `now`, and when to check again (a leaver's grace
    /// ends). `roster` is empty until this device is in the group.
    public mutating func update(roster: [CallRosterEntry], shown: Set<String>, selfId: String, ownFingerprint: String,
                                now: Date) -> (findings: CallSecurityAssessment, recheck: Date?) {
        let found = CallSecurity.assess(roster: roster, shown: shown, selfId: selfId, ownFingerprint: ownFingerprint)
        let holders = Set(roster.map(\.userId))
        var hidden: [String] = []
        var recheck: Date?
        for id in found.hidden {
            if let since = leavingSince[id] {
                let ends = since.addingTimeInterval(Self.leavingGrace)
                if now >= ends { hidden.append(id) } else { recheck = min(recheck ?? ends, ends) }
            } else if lastShown.contains(id), lastHolders.contains(id) {
                leavingSince[id] = now
                let ends = now.addingTimeInterval(Self.leavingGrace)
                recheck = min(recheck ?? ends, ends)
            } else {
                hidden.append(id)
            }
        }
        // A leaver's grace lasts while they hold keys unshown; back in the call, or out of the
        // group, it ends.
        leavingSince = leavingSince.filter { holders.contains($0.key) && !shown.contains($0.key) }
        lastShown = shown
        lastHolders = holders
        current = found
        current.hidden = hidden
        flagged.hidden = Array(Set(flagged.hidden).union(hidden)).sorted()
        flagged.duplicated = Array(Set(flagged.duplicated).union(found.duplicated)).sorted()
        flagged.otherOwnDevices = Array(Set(flagged.otherOwnDevices).union(found.otherOwnDevices)).sorted()
        var out = found
        out.hidden = flagged.hidden
        out.duplicated = flagged.duplicated
        out.otherOwnDevices = flagged.otherOwnDevices
        return (out, recheck)
    }

    /// Flags shown earlier whose cause is gone (no longer hidden, duplicated, or another device of
    /// ours): those found at the last check stay.
    public mutating func acknowledge() {
        flagged.hidden = flagged.hidden.filter(current.hidden.contains)
        flagged.duplicated = flagged.duplicated.filter(current.duplicated.contains)
        flagged.otherOwnDevices = flagged.otherOwnDevices.filter(current.otherOwnDevices.contains)
    }

    /// Flagged holders who no longer hold keys or are shown again: the warning says they did.
    public var formerlyHidden: [String] {
        flagged.hidden.filter { !current.hidden.contains($0) && !leavingSince.keys.contains($0) }
    }

    /// The roster entries to remember as known device keys (KnownKeys.observe): other people's,
    /// shown in the call, not flagged now or before the last acknowledgement.
    public func recordable(roster: [CallRosterEntry], shown: Set<String>, selfId: String) -> [CallRosterEntry] {
        let out = Set(flagged.hidden).union(flagged.duplicated).union(current.hidden).union(current.duplicated)
        return roster.filter { $0.userId != selfId && shown.contains($0.userId) && !out.contains($0.userId) }
    }
}

/// When a remote microphone may be heard: LiveKit marks it encrypted, a frame of it has decrypted
/// with the call's keys, and its sender holds those keys now. Anything else plays at volume 0,
/// which is where every remote track starts (third_party/client-sdk-swift, patch 1).
public enum PlaybackPolicy {
    public static func mayPlay(identity: String, markedEncrypted: Bool, decrypted: Bool, group: Set<String>, deafened: Bool) -> Bool {
        markedEncrypted && decrypted && group.contains(identity) && !deafened
    }
}

/// When the microphone may reach the encoder: the current publication of it is one LiveKit
/// marks encrypted, whose encryptor has reported in (so it exists), published under this
/// device's own user id (under anyone else's it would encrypt with their key), and the call's
/// encryption says this device sends with a key of its group. Anything else, and the source is
/// silent: before the first publish, between a full reconnect's unpublish and the republish being
/// checked, after the group failed or reset.
public enum MicSourceGate {
    public struct Publication: Sendable, Equatable {
        public let sid: String
        public let markedEncrypted: Bool
        /// The local participant's LiveKit identity.
        public let identity: String?

        public init(sid: String, markedEncrypted: Bool, identity: String?) {
            self.sid = sid
            self.markedEncrypted = markedEncrypted
            self.identity = identity
        }
    }

    public static func isOpen(current: Publication?, selfId: String, encryptorReported: Set<String>, canSend: Bool) -> Bool {
        guard let current, current.markedEncrypted, current.identity == selfId, encryptorReported.contains(current.sid) else { return false }
        return canSend
    }
}
