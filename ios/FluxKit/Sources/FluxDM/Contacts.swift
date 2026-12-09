import CryptoKit
import Foundation

// The keys kept for the people one talks to (src/lib/dm-keys/contacts.ts; docs/E2EE.md, "Key
// changes and the safety code"), and reading a conversation with every key that might open it
// (candidates.ts; "Reading").

struct Sighting {
    var currentId: String
    /// The current key as the server hands it out (base64 JWK).
    var currentWire: String
    var setUp: Bool
    /// Every key in their history, as fetched.
    var historyIds: [String]
    var at: String
}

enum ContactObservation: Equatable {
    /// Keep this for them: a first sighting, or a 0.6 contact's key moving.
    case pin(ContactKey)
    /// A set-up contact's key isn't the one accepted here: `contact` waits for the person.
    case changed(ContactKey)
    case same
}

enum Contacts {
    /// Keys remembered per person.
    static let maxSeen = 256

    static func uniqueSeen(_ ids: [String]) -> [String] {
        Array(unique(ids).suffix(maxSeen))
    }

    /// What a sighting of someone's keys means, given what is kept for them (`known`), the ids of
    /// their keys that count on this computer (`trusted`; the ones kept for them when not given),
    /// and the keys of theirs this computer saw them move on from (`movedOn`).
    static func observe(_ known: ContactKey?, _ s: Sighting, trusted: [String]? = nil, movedOn: [String]? = nil) -> ContactObservation {
        guard let known else {
            return .pin(ContactKey(keyId: s.currentId, publicKey: s.currentWire, setUp: s.setUp, seenAt: s.at,
                                   seen: uniqueSeen(s.historyIds + [s.currentId])))
        }
        let seen = trusted ?? known.seen ?? [known.keyId]
        let isSeen = { (id: String) in seen.contains { same($0, id) } }
        if known.setUp {
            if same(s.currentId, known.keyId) { return .same }
            // An older key of theirs named again, or one this computer saw them move on from: not a change.
            if isSeen(s.currentId) || movedOn?.contains(where: { same($0, s.currentId) }) == true { return .same }
            return .changed(ContactKey(keyId: s.currentId, publicKey: s.currentWire, setUp: true, seenAt: s.at,
                                       seen: uniqueSeen(seen + [known.keyId]), opened: known.opened))
        }
        // Setting up under a key never seen for them: worth a warning like any change of a set-up key.
        if s.setUp, !isSeen(s.currentId), !same(s.currentId, known.keyId) {
            return .changed(ContactKey(keyId: s.currentId, publicKey: s.currentWire, setUp: true, seenAt: s.at,
                                       seen: uniqueSeen(seen + [known.keyId]), opened: known.opened))
        }
        let merged = uniqueSeen(seen + s.historyIds + [s.currentId])
        if same(known.keyId, s.currentId), known.setUp == s.setUp, merged.count == seen.count { return .same }
        return .pin(ContactKey(keyId: s.currentId, publicKey: s.currentWire, setUp: s.setUp, seenAt: s.at, seen: merged, opened: known.opened))
    }

    /// Ids of the keys of theirs that may open messages here. Only ASCII ones: every key id is
    /// base64url, so one that isn't matches no key on the desktop either, and a Swift set would
    /// take it for an ASCII one canonically equal to it.
    static func trustedIds(_ contact: ContactKey?) -> Set<String>? {
        guard let contact else { return nil }
        return Set(((contact.seen ?? []) + [contact.keyId]).filter(\.isASCII))
    }
}

/// One of my keys, by id.
struct MyKey: Sendable {
    var id: String
    var privateKey: P256.KeyAgreement.PrivateKey
}

/// One of theirs, by id.
struct TheirKey: Sendable {
    var id: String
    var publicKey: P256.KeyAgreement.PublicKey
}

/// The message being read, as the server delivers it: its id and sender, and who is reading.
struct Reading: Sendable {
    var messageId: String
    var senderId: String
    var me: String
}

/// A conversation's candidate keys (candidates.ts Conversation). Used from the account's actor only.
final class Conversation: @unchecked Sendable {
    let dmChannelId: String
    private let mine: [MyKey]
    private let theirs: [TheirKey]
    private let direct: [SymmetricKey]
    private let untrusted: [TheirKey]
    private var derived: [String: SymmetricKey] = [:]
    private var lastWorking: String?
    private let lock = NSLock()

    /// `mine` and `theirs` in order of likelihood: current keys first. `untrusted` are keys in their
    /// history never seen for them here: a message only they open isn't shown as theirs.
    init(_ dmChannelId: String, mine: [MyKey], theirs: [TheirKey], direct: [SymmetricKey] = [], untrusted: [TheirKey] = []) {
        self.dmChannelId = dmChannelId
        self.mine = mine
        self.theirs = theirs
        self.direct = direct
        self.untrusted = untrusted
    }

    /// The conversation key for one of my keys and one of theirs.
    func pairKey(_ mine: MyKey, _ theirs: TheirKey) throws -> SymmetricKey {
        let id = "\(mine.id)|\(theirs.id)"
        if let key = lock.withLock({ derived[id] }) { return key }
        let key = try DMMessageCrypto.deriveKey(mine.privateKey, theirs.publicKey, dmChannelId: dmChannelId)
        lock.withLock { derived[id] = key }
        return key
    }

    private struct Candidate {
        var id: String
        var key: () throws -> SymmetricKey
    }

    private func candidates() -> [Candidate] {
        var all: [Candidate] = []
        for m in mine {
            for t in theirs { all.append(Candidate(id: "\(m.id)|\(t.id)", key: { try self.pairKey(m, t) })) }
        }
        for (i, key) in direct.enumerated() { all.append(Candidate(id: "direct|\(i)", key: { key })) }
        let last = lock.withLock { lastWorking }
        if let index = all.firstIndex(where: { $0.id == last }), index > 0 {
            all.insert(all.remove(at: index), at: 0)
        }
        return all
    }

    /// Whether `id` is one of my keys here.
    func holds(_ id: String) -> Bool {
        mine.contains { $0.id == id }
    }

    /// The id of their key that opened the last message, if a key of theirs did.
    func openedWith() -> String? {
        guard let last = lock.withLock({ lastWorking }) else { return nil }
        let parts = last.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        guard let mineId = parts.first, !mineId.isEmpty, mineId != "direct" else { return nil }
        return parts.count > 1 ? parts[1] : nil
    }

    func open(_ sealed: String, _ reading: Reading?) -> String? {
        openWith(sealed, reading)?.text
    }

    /// The text, with the id of my key that opened it (nil for a re-shared conversation key).
    func openWith(_ sealed: String, _ reading: Reading?) -> (text: String, mine: String?)? {
        if let header = DMMessageCrypto.header(sealed) {
            guard let reading, header.id == reading.messageId, let text = openV2(sealed, header, reading) else { return nil }
            let last = lock.withLock { lastWorking }
            let mineId = (last?.hasPrefix("direct|") ?? false) ? nil : last.flatMap { $0.split(separator: "|", omittingEmptySubsequences: false).first.map(String.init) }
            return (text, mineId)
        }
        for candidate in candidates() {
            guard let key = try? candidate.key(), let text = try? DMMessageCrypto.decrypt(sealed, key) else { continue }
            lock.withLock { lastWorking = candidate.id }
            return (text, candidate.id.hasPrefix("direct|") ? nil : String(candidate.id.split(separator: "|", omittingEmptySubsequences: false)[0]))
        }
        return nil
    }

    /// The pair of keys a v2 message names, as mine and theirs for this reader.
    private func named(_ header: MessageHeader, _ reading: Reading, _ theirs: [TheirKey]) -> (mine: MyKey, theirs: TheirKey)? {
        let (mineId, theirsId) = reading.senderId == reading.me ? (header.from, header.to) : (header.to, header.from)
        guard let mine = mine.first(where: { $0.id == mineId }), let their = theirs.first(where: { $0.id == theirsId }) else { return nil }
        return (mine, their)
    }

    private func openV2(_ sealed: String, _ header: MessageHeader, _ reading: Reading) -> String? {
        let context = MessageContext(dmChannelId: dmChannelId, senderId: reading.senderId)
        if let pair = named(header, reading, theirs), let key = try? pairKey(pair.mine, pair.theirs),
           let text = try? DMMessageCrypto.decryptV2(sealed, key, context) {
            lock.withLock { lastWorking = "\(pair.mine.id)|\(pair.theirs.id)" }
            return text
        }
        for (i, key) in direct.enumerated() {
            if let text = try? DMMessageCrypto.decryptV2(sealed, key, context) {
                lock.withLock { lastWorking = "direct|\(i)" }
                return text
            }
        }
        return nil
    }

    /// A message that only one of the untrusted keys opens: its text, and which key it was.
    func openUntrusted(_ sealed: String, _ reading: Reading?) -> (text: String, keyId: String)? {
        if let header = DMMessageCrypto.header(sealed) {
            guard let reading, header.id == reading.messageId, let pair = named(header, reading, untrusted),
                  let key = try? pairKey(pair.mine, pair.theirs) else { return nil }
            let context = MessageContext(dmChannelId: dmChannelId, senderId: reading.senderId)
            return (try? DMMessageCrypto.decryptV2(sealed, key, context)).map { ($0, pair.theirs.id) }
        }
        for m in mine {
            for t in untrusted {
                if let key = try? pairKey(m, t), let text = try? DMMessageCrypto.decrypt(sealed, key) { return (text, t.id) }
            }
        }
        return nil
    }

    /// Every conversation key that doesn't involve `exceptTheirs`, as raw bytes: what a re-share hands over.
    func earlierKeys(_ exceptTheirs: String) throws -> [Data] {
        var out: [Data] = []
        for m in mine {
            for t in theirs where t.id != exceptTheirs { out.append(try pairKey(m, t).bytes) }
        }
        for key in direct { out.append(key.bytes) }
        return out
    }
}
