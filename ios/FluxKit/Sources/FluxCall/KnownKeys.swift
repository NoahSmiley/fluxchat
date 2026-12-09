import Foundation

/// The device fingerprints this phone has seen for each person in calls, so it can say when someone
/// turns up with a key it hasn't seen for them before (a new device, a reinstall, or someone else):
/// the desktop's src/lib/e2ee/known-keys.ts. The first sighting of a person is just remembered.
@MainActor
public final class KnownKeys {
    /// Fingerprints kept per person; the oldest are forgotten past this.
    public static let maxPerUser = 32

    public struct NewKey: Sendable, Equatable {
        public let userId: String
        public let fingerprint: String
    }

    private var known: [String: [String]]
    private let save: ([String: [String]]) -> Void

    /// `stored` is what `save` was last given.
    public init(stored: [String: [String]], save: @escaping ([String: [String]]) -> Void) {
        known = stored
        self.save = save
    }

    /// Kept as JSON in `file` (not secret: fingerprints are public keys' hashes).
    public convenience init(file: URL) {
        let stored = (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode([String: [String]].self, from: $0) } ?? [:]
        self.init(stored: stored) { known in
            guard let data = try? JSONEncoder().encode(known) else { return }
            try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }

    /// Remembers every (person, fingerprint) in the roster and returns the ones that are new for
    /// someone already known with other fingerprints.
    public func observe(_ roster: [CallRosterEntry]) -> [NewKey] {
        var notices: [NewKey] = []
        var changed = false
        for entry in roster {
            let seen = known[entry.userId] ?? []
            if seen.contains(entry.fingerprint) { continue }
            if !seen.isEmpty { notices.append(NewKey(userId: entry.userId, fingerprint: entry.fingerprint)) }
            known[entry.userId] = Array((seen + [entry.fingerprint]).suffix(Self.maxPerUser))
            changed = true
        }
        if changed { save(known) }
        return notices
    }
}
