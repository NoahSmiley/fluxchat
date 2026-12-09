import Foundation

/// What the call's group says that the people in the call need to know (the desktop's
/// src/components/voice/CallSecurity.tsx, with two checks of the phone's own).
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

/// When a remote microphone may be heard: LiveKit marks it encrypted, a frame of it has decrypted
/// with the call's keys, and its sender holds those keys now. Anything else plays at volume 0,
/// which is where every remote track starts (third_party/client-sdk-swift, patch 1).
public enum PlaybackPolicy {
    public static func mayPlay(identity: String, markedEncrypted: Bool, decrypted: Bool, group: Set<String>, deafened: Bool) -> Bool {
        markedEncrypted && decrypted && group.contains(identity) && !deafened
    }
}

/// When the microphone may reach the encoder: the current publication of it is one LiveKit
/// marks encrypted and whose encryptor has reported in (so it exists), and the call's encryption
/// says this device sends with a key of its group. Anything else, and the source is silent:
/// before the first publish, between a full reconnect's unpublish and the republish being checked,
/// after the group failed or reset.
public enum MicSourceGate {
    public struct Publication: Sendable, Equatable {
        public let sid: String
        public let markedEncrypted: Bool

        public init(sid: String, markedEncrypted: Bool) {
            self.sid = sid
            self.markedEncrypted = markedEncrypted
        }
    }

    public static func isOpen(current: Publication?, encryptorReported: Set<String>, canSend: Bool) -> Bool {
        guard let current, current.markedEncrypted, encryptorReported.contains(current.sid) else { return false }
        return canSend
    }
}
