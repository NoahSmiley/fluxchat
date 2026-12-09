import Foundation

/// The device fingerprints this phone has seen for each person in calls, so it can say when someone
/// turns up with a key it hasn't seen for them before (a new device, a reinstall, or someone else):
/// the desktop's src/lib/e2ee/known-keys.ts. The first sighting of a person is just remembered.
///
/// Like the desktop's, the record is the device's, kept across sign-outs, so a server that ends a
/// session can't wipe it. A notice stays (`pending`) until the person acknowledges it, across calls
/// and launches.
@MainActor
public final class KnownKeys {
    /// Fingerprints kept per person; the oldest are forgotten past this.
    public static let maxPerUser = 32

    public struct NewKey: Codable, Sendable, Equatable, Hashable {
        public let userId: String
        public let fingerprint: String

        public init(userId: String, fingerprint: String) {
            self.userId = userId
            self.fingerprint = fingerprint
        }
    }

    /// What is kept: the fingerprints by user id, and the notices not yet acknowledged.
    public struct Record: Codable, Sendable, Equatable {
        public var known: [String: [String]] = [:]
        public var pending: [NewKey] = []

        public init(known: [String: [String]] = [:], pending: [NewKey] = []) {
            self.known = known
            self.pending = pending
        }
    }

    public private(set) var record: Record
    private let save: (Record) -> Void

    /// New keys nobody has acknowledged yet, oldest first.
    public var pending: [NewKey] { record.pending }

    public init(record: Record, save: @escaping (Record) -> Void) {
        self.record = record
        self.save = save
    }

    /// Kept as JSON in `file` (not secret: fingerprints are public keys' hashes). Reads what the
    /// first version wrote (the fingerprints alone) too.
    public convenience init(file: URL) {
        let data = try? Data(contentsOf: file)
        let record = data.flatMap { try? JSONDecoder().decode(Record.self, from: $0) }
            ?? data.flatMap { try? JSONDecoder().decode([String: [String]].self, from: $0) }.map { Record(known: $0) }
            ?? Record()
        self.init(record: record) { record in
            guard let data = try? JSONEncoder().encode(record) else { return }
            try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }

    /// Remembers every (person, fingerprint) in the roster and returns the ones that are new for
    /// someone already known with other fingerprints; those are pending until acknowledged.
    public func observe(_ roster: [CallRosterEntry]) -> [NewKey] {
        var notices: [NewKey] = []
        var changed = false
        for entry in roster {
            let seen = record.known[entry.userId] ?? []
            if seen.contains(entry.fingerprint) { continue }
            if !seen.isEmpty { notices.append(NewKey(userId: entry.userId, fingerprint: entry.fingerprint)) }
            record.known[entry.userId] = Array((seen + [entry.fingerprint]).suffix(Self.maxPerUser))
            changed = true
        }
        for notice in notices where !record.pending.contains(notice) { record.pending.append(notice) }
        if changed { save(record) }
        return notices
    }

    /// The person has seen the notices.
    public func acknowledge() {
        guard !record.pending.isEmpty else { return }
        record.pending = []
        save(record)
    }
}
