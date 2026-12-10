import CryptoKit
import Foundation

// An account's key ring and its backup (src/lib/dm-keys/ring.ts; docs/E2EE.md, "Keys"). The ring
// holds every DM key the account has had, its computers, the keys it has seen for the people it
// talks to, and conversation keys others re-shared. The server keeps it sealed with a random
// backup key, which the vault key and each computer's device key seal.

public struct StoredKey: Codable, Equatable, Sendable {
    public var publicKey: JWK
    public var privateKey: JWK
    /// Not checked by the desktop: kept as it came (absent in what never had one).
    public var addedAt: String?

    public init(publicKey: JWK, privateKey: JWK, addedAt: String?) {
        self.publicKey = publicKey
        self.privateKey = privateKey
        self.addedAt = addedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        publicKey = try c.decode(JWK.self, forKey: .publicKey)
        privateKey = try c.decode(JWK.self, forKey: .privateKey)
        addedAt = try? c.decodeIfPresent(String.self, forKey: .addedAt)
        // ring.ts wellFormed: both halves with coordinates, the private one with `d`.
        guard publicKey.x != nil, publicKey.y != nil, privateKey.x != nil, privateKey.y != nil, privateKey.d != nil else {
            throw DecodingError.dataCorrupted(.init(codingPath: c.codingPath, debugDescription: "not a stored key"))
        }
    }

    var pair: KeyPairJWK { KeyPairJWK(publicKey: publicKey, privateKey: privateKey) }
}

/// One of the account's computers. Its device key receives the backup key when that changes.
public struct RingDevice: Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var platform: String
    /// The computer's call identity fingerprint, when known.
    public var fingerprint: String?
    public var publicKey: JWK
    /// Checks the backup versions it writes. Computers from before have none yet.
    public var signingKey: JWK?
    public var addedAt: String?
    /// This entry's keys, signed by its own signing key (deviceStatement).
    public var proof: String?

    public init(id: String, name: String, platform: String, fingerprint: String?, publicKey: JWK, signingKey: JWK?,
                addedAt: String?, proof: String?) {
        self.id = id
        self.name = name
        self.platform = platform
        self.fingerprint = fingerprint
        self.publicKey = publicKey
        self.signingKey = signingKey
        self.addedAt = addedAt
        self.proof = proof
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        platform = try c.decode(String.self, forKey: .platform)
        fingerprint = try? c.decodeIfPresent(String.self, forKey: .fingerprint)
        publicKey = try c.decode(JWK.self, forKey: .publicKey)
        signingKey = try c.decodeIfPresent(JWK.self, forKey: .signingKey)
        addedAt = try? c.decodeIfPresent(String.self, forKey: .addedAt)
        proof = try c.decodeIfPresent(String.self, forKey: .proof)
        // ring.ts wellFormed: present means a key, a string; null is neither.
        let nulled = try [CodingKeys.signingKey, .proof].contains { try c.contains($0) && c.decodeNil(forKey: $0) }
        guard !nulled, publicKey.x != nil, publicKey.y != nil, signingKey.map({ $0.x != nil && $0.y != nil }) ?? true else {
            throw DecodingError.dataCorrupted(.init(codingPath: c.codingPath, debugDescription: "not a computer"))
        }
    }

    enum CodingKeys: String, CodingKey {
        case id, name, platform, fingerprint, publicKey, signingKey, addedAt, proof
    }

    /// As the desktop writes an entry: the fingerprint always there (null without one), the
    /// optional parts only when present.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(platform, forKey: .platform)
        try c.encode(fingerprint, forKey: .fingerprint)
        try c.encode(publicKey, forKey: .publicKey)
        try c.encodeIfPresent(signingKey, forKey: .signingKey)
        try c.encodeIfPresent(addedAt, forKey: .addedAt)
        try c.encodeIfPresent(proof, forKey: .proof)
    }
}

/// The key last accepted for someone (ring.ts ContactKey).
extension ContactKey {
    /// The entry names its own key (account.ts namesItsKey): its `keyId` is the id of its
    /// `publicKey`. Every entry an app makes does. One that doesn't was tampered with (a stolen
    /// computer writing a key of its own under the id of the key accepted for someone): it is never
    /// taken, kept, signed, written or used, and the backup is said to be tampered with.
    var wellKeyed: Bool { same(Keys.wireKeyId(publicKey), keyId) }
}

extension Rings {
    /// `contacts` without the entries that don't name their own key, and whether there were any
    /// (account.ts withoutPlanted).
    static func withoutPlanted(_ contacts: [String: ContactKey]) -> (contacts: [String: ContactKey], planted: Bool) {
        let kept = contacts.filter { $0.value.wellKeyed }
        return (kept, kept.count != contacts.count)
    }
}

public struct ContactKey: Codable, Equatable, Sendable {
    public var keyId: String
    /// As the server hands it out (base64 JWK).
    public var publicKey: String
    /// It came from a key backup: it changes only when they start over, remove a computer or rotate.
    public var setUp: Bool
    public var seenAt: String
    /// Ids of every key seen for them.
    public var seen: [String]?
    /// The person here compared safety codes for this key, and they matched.
    public var verified: Bool?
    /// Their keys (wire form) that opened a message here or that this account sealed to, newest last.
    public var opened: [String]?
    /// The computer of the account whose view of them this is, and its signature over the entry.
    public var by: String?
    public var sig: String?

    public init(keyId: String, publicKey: String, setUp: Bool, seenAt: String, seen: [String]? = nil, verified: Bool? = nil,
                opened: [String]? = nil, by: String? = nil, sig: String? = nil) {
        self.keyId = keyId
        self.publicKey = publicKey
        self.setUp = setUp
        self.seenAt = seenAt
        self.seen = seen
        self.verified = verified
        self.opened = opened
        self.by = by
        self.sig = sig
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        keyId = try c.decode(String.self, forKey: .keyId)
        publicKey = try c.decode(String.self, forKey: .publicKey)
        setUp = try c.decode(Bool.self, forKey: .setUp)
        seenAt = try c.decode(String.self, forKey: .seenAt)
        seen = try c.decodeIfPresent([String].self, forKey: .seen)
        verified = try? c.decodeIfPresent(Bool.self, forKey: .verified)
        opened = try c.decodeIfPresent([String].self, forKey: .opened)
        by = try? c.decodeIfPresent(String.self, forKey: .by)
        sig = try? c.decodeIfPresent(String.self, forKey: .sig)
        let nulled = try [CodingKeys.seen, .opened].contains { try c.contains($0) && c.decodeNil(forKey: $0) }
        if nulled || (opened?.count ?? 0) > Ring.maxOpened {
            throw DecodingError.dataCorrupted(.init(codingPath: c.codingPath, debugDescription: "not someone's keys"))
        }
    }

    /// Code unit for code unit, as JavaScript compares the entries' strings.
    public static func == (a: ContactKey, b: ContactKey) -> Bool {
        same(a.keyId, b.keyId) && same(a.publicKey, b.publicKey) && a.setUp == b.setUp && same(a.seenAt, b.seenAt)
            && a.verified == b.verified && same(a.by, b.by) && same(a.sig, b.sig)
            && sameList(a.seen, b.seen) && sameList(a.opened, b.opened)
    }
}

func sameList(_ a: [String]?, _ b: [String]?) -> Bool {
    switch (a, b) {
    case (nil, nil): true
    case let (a?, b?): a.count == b.count && zip(a, b).allSatisfy { same($0, $1) }
    default: false
    }
}

public struct Ring: Codable, Equatable, Sendable {
    /// Keys kept in a contact's `opened`.
    public static let maxOpened = 16
    /// Conversation keys kept per DM.
    public static let maxConversationKeys = 512

    public var v: Int
    public var userId: String
    /// The id of the key this account sends with.
    public var current: String
    public var keys: [StoredKey]
    public var devices: [RingDevice]
    /// Removed computers: a merge never brings them back.
    public var removedDevices: [String]
    public var contacts: [String: ContactKey]
    /// Raw conversation keys (base64) the other person re-shared, by DM channel id.
    public var conversationKeys: [String: [String]]

    public init(v: Int = 1, userId: String, current: String, keys: [StoredKey], devices: [RingDevice], removedDevices: [String],
                contacts: [String: ContactKey], conversationKeys: [String: [String]]) {
        self.v = v
        self.userId = userId
        self.current = current
        self.keys = keys
        self.devices = devices
        self.removedDevices = removedDevices
        self.contacts = contacts
        self.conversationKeys = conversationKeys
    }

    /// The ring's JSON, as it is sealed and compared (sameRing): the same ring, the same text.
    var json: Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(self)) ?? Data()
    }
}

/// The ring helpers of ring.ts.
enum Rings {
    /// What a computer signs about itself: its id and keys, for this account.
    static func deviceStatement(_ userId: String, id: String, publicKey: JWK, signingKey: JWK?) -> Data {
        func point(_ k: JWK?) -> String {
            guard let k else { return "" }
            return "\(k.crv ?? "undefined"):\(k.x ?? "undefined"):\(k.y ?? "undefined")"
        }
        return JSText.array([.string("flux-dm-device-entry-v1"), .string(userId), .string(id), .string(point(publicKey)), .string(point(signingKey))]).utf8
    }

    static func deviceStatement(_ userId: String, _ d: RingDevice) -> Data {
        deviceStatement(userId, id: d.id, publicKey: d.publicKey, signingKey: d.signingKey)
    }

    /// Whether two public keys are the same point (compared by code unit, as the desktop compares).
    static func samePoint(_ a: JWK?, _ b: JWK?) -> Bool {
        guard let a, let b else { return false }
        return same(a.crv, b.crv) && same(a.x, b.x) && same(a.y, b.y)
    }

    /// How far in the future a sighting may be dated (clocks differ); one later than that is ignored.
    static let maxAheadMs: Double = 5 * 60 * 1000

    static func fromTheFuture(_ c: ContactKey) -> Bool {
        guard let at = JS.parseDate(c.seenAt) else { return true }
        return !(at <= JS.now() + maxAheadMs)
    }

    /// What a computer signs for its entry for someone.
    static func contactStatement(_ accountId: String, _ contactId: String, _ c: ContactKey) -> Data {
        JSText.array([.string("flux-dm-contact-v1"), .string(accountId), .string(contactId), .string(c.keyId), .string(c.publicKey),
                      .bool(c.setUp), .string(c.seenAt), c.by.map(JSText.string) ?? .null]).utf8
    }

    static func nowIso() -> String { JS.isoString() }

    static func newStoredKey() -> StoredKey {
        let pair = Keys.newPair()
        return StoredKey(publicKey: pair.publicKey, privateKey: pair.privateKey, addedAt: nowIso())
    }

    static func storedKeyId(_ key: StoredKey) throws -> String {
        try Keys.keyId(key.publicKey)
    }

    static func emptyRing(_ userId: String, _ current: StoredKey, _ currentId: String) -> Ring {
        Ring(userId: userId, current: currentId, keys: [current], devices: [], removedDevices: [], contacts: [:], conversationKeys: [:])
    }

    private static let checked = Locked<[String: Bool]>([:])

    /// Whether a key's private half belongs to its public half (remembered: it takes two agreements).
    static func soundKey(_ key: StoredKey) -> Bool {
        let id = [key.publicKey.x, key.publicKey.y, key.privateKey.d, key.privateKey.x, key.privateKey.y].map { $0 ?? "undefined" }.joined(separator: ".")
        if let known = checked.read({ $0[id] }) { return known }
        let result = Keys.pairMatches(key.pair)
        checked.write { cache in
            if cache.count > 4096 { cache.removeAll() }
            cache[id] = result
        }
        return result
    }

    /// Adds keys the ring doesn't have yet (by id), and puts a sound copy in place of one whose
    /// private half isn't its public half's. Keys that aren't sound are never added. Keeps the
    /// ring's order and current key.
    static func addKeys(_ ring: Ring, _ keys: [StoredKey]) -> Ring {
        var out = ring.keys
        var at: [String: Int] = [:]
        for (i, key) in out.enumerated() {
            // A key whose id can't be worked out (keyId throws) breaks addKeys in the desktop too.
            if let id = try? storedKeyId(key) { at[id] = i }
        }
        var changed = false
        for key in keys {
            guard soundKey(key), let id = try? storedKeyId(key) else { continue }
            if let i = at[id] {
                if !soundKey(out[i]) {
                    out[i] = key
                    changed = true
                }
            } else {
                at[id] = out.count
                out.append(key)
                changed = true
            }
        }
        guard changed else { return ring }
        var next = ring
        next.keys = out
        return next
    }

    /// The ring with only its sound keys; nil if its current key isn't one of them.
    static func soundRing(_ ring: Ring) -> Ring? {
        var keys: [StoredKey] = []
        var current = false
        for key in ring.keys where soundKey(key) {
            keys.append(key)
            if (try? storedKeyId(key)) == ring.current { current = true }
        }
        guard current else { return nil }
        var next = ring
        next.keys = keys
        return next
    }

    /// The later sighting of each contact wins; of two at the same moment, a set-up one. The keys
    /// of theirs that opened messages are kept from both.
    static func mergeContacts(_ a: [String: ContactKey], _ b: [String: ContactKey]) -> [String: ContactKey] {
        var out = a.filter { !fromTheFuture($0.value) }
        for (userId, contact) in b.sorted(by: { JS.less($0.key, $1.key) }) where !fromTheFuture(contact) {
            let kept = out[userId]
            let newer = kept.map { JS.less($0.seenAt, contact.seenAt) || ($0.seenAt == contact.seenAt && !$0.setUp && contact.setUp) } ?? true
            let winner = newer ? contact : kept!
            let other = newer ? kept : contact
            let opened = Array(unique((other?.opened ?? []) + (winner.opened ?? [])).suffix(Ring.maxOpened))
            var merged = winner
            if !opened.isEmpty { merged.opened = opened }
            out[userId] = merged
        }
        return out
    }

    /// A time for a new sighting of someone: now, or just after `known`'s, so it always replaces it.
    static func after(_ known: ContactKey?) throws -> String {
        let now = nowIso()
        guard let known, !JS.less(known.seenAt, now) else { return now }
        // Date.parse of a time that isn't one is NaN, and toISOString of NaN throws.
        guard let at = JS.parseDate(known.seenAt) else { throw DMKeyError.message("Invalid time value") }
        return JS.isoString(ms: at + 1)
    }

    private static let conversationKeyPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=\\z")

    /// base64 of exactly 32 bytes: an AES-256 key.
    static func isConversationKey(_ key: String) -> Bool {
        DMMessageCrypto.matches(conversationKeyPattern, key)
    }

    static func mergeConversationKeys(_ a: [String: [String]], _ b: [String: [String]]) -> [String: [String]] {
        var out = a
        for (dm, keys) in b {
            out[dm] = Array(unique((out[dm] ?? []) + keys).filter(isConversationKey).prefix(Ring.maxConversationKeys))
        }
        return out
    }

    /// `extra` merged into `base`: every key, contact and re-shared key of both. `base` keeps its
    /// current key and its computers, minus any either side removed.
    static func mergeRings(_ base: Ring, keys: [StoredKey], contacts: [String: ContactKey], conversationKeys: [String: [String]],
                           removedDevices: [String] = []) -> Ring {
        let removed = unique(base.removedDevices + removedDevices)
        var out = addKeys(base, keys)
        out.devices = base.devices.filter { d in !removed.contains { same($0, d.id) } }
        out.removedDevices = removed
        out.contacts = mergeContacts(base.contacts, contacts)
        out.conversationKeys = mergeConversationKeys(base.conversationKeys, conversationKeys)
        return out
    }

    static let backupLabel = "flux-dm-backup-v1"
    static let deviceLabel = "flux-dm-device-v1"

    /// The ring sealed with the backup key, bound to its account, version and current key.
    static func sealRing(_ ring: Ring, _ backupKey: Data, _ version: Int) throws -> String {
        try Seal.seal(SymmetricKey(data: backupKey), ring.json, Bytes.aad(backupLabel, ring.userId, String(version), ring.current))
    }

    /// Opens a backup's ring; throws if the backup key, account, version or current key differ,
    /// or it isn't a ring.
    static func openRing(_ data: String, _ backupKey: Data, _ userId: String, _ version: Int, _ currentKeyId: String) throws -> Ring {
        let plain = try Seal.open(SymmetricKey(data: backupKey), data, Bytes.aad(backupLabel, userId, String(version), currentKeyId))
        // Read as JSON.parse reads it, so a ring holds the same on the phone as on the desktop.
        guard let json = try? JSJSON.data(Bytes.text(plain)), let ring = try? JSONDecoder().decode(Ring.self, from: json),
              ring.v == 1, same(ring.userId, userId), same(ring.current, currentKeyId) else { throw DMCryptoError.notOpened }
        return ring
    }

    static func deviceCipher(_ shared: Data, _ userId: String, _ deviceId: String) -> SymmetricKey {
        Seal.hkdfKey(shared, salt: deviceLabel, info: Data(userId.utf8) + Data([0]) + Data(deviceId.utf8))
    }

    /// The backup key sealed for one computer's device key, with a fresh temporary key:
    /// base64(temporary public point (65 bytes) || IV || AES-GCM(HKDF(ECDH), backup key)).
    static func sealForDevice(_ backupKey: Data, deviceId: String, publicKey: JWK, _ userId: String, _ version: Int) throws -> String {
        let temporary = P256.KeyAgreement.PrivateKey()
        let shared = try Keys.ecdh(temporary, try Keys.importPublic(publicKey))
        let sealed = try Base64.decode(try Seal.seal(deviceCipher(shared, userId, deviceId), backupKey,
                                                     Bytes.aad(deviceLabel, userId, deviceId, String(version))))
        return Base64.encode(temporary.publicKey.x963Representation + sealed)
    }

    static func openForDevice(_ sealed: String, _ devicePrivate: P256.KeyAgreement.PrivateKey, _ userId: String, _ deviceId: String,
                              _ version: Int) throws -> Data {
        let bytes = try Base64.decode(sealed)
        guard bytes.count >= 65 else { throw DMCryptoError.notOpened }
        let temporary = try Keys.importRawPublic(bytes.prefix(65))
        let shared = try Keys.ecdh(devicePrivate, temporary)
        return try Seal.open(deviceCipher(shared, userId, deviceId), bytes: Data(bytes.dropFirst(65)),
                             Bytes.aad(deviceLabel, userId, deviceId, String(version)))
    }
}

/// `[...new Set(items)]`: each once, in the order first seen.
func unique<T: Hashable>(_ items: [T]) -> [T] {
    var seen = Set<T>()
    return items.filter { seen.insert($0).inserted }
}

/// Strings as a JavaScript Set keeps them: by code unit, not by Swift's canonical equivalence.
func unique(_ items: [String]) -> [String] {
    var seen = Set<[UInt8]>()
    return items.filter { seen.insert(Array($0.utf8)).inserted }
}

/// A value shared across tasks behind a lock.
final class Locked<Value>: @unchecked Sendable {
    private var value: Value
    private let lock = NSLock()

    init(_ value: Value) { self.value = value }

    func read<T>(_ body: (Value) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body(value)
    }

    func write(_ body: (inout Value) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        body(&value)
    }
}
