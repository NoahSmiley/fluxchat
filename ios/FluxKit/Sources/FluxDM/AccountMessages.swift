import CryptoKit
import FluxProtocol
import Foundation

// account.ts: keys in use, other people's keys, reading and sending, notes to yourself.

/// A DM as the account reads it: what the server delivers about it.
public struct SealedMessage: Sendable, Equatable {
    public var id: String
    public var senderId: String
    public var ciphertext: String
    public var createdAt: String
    public var fromOldApp: Bool

    public init(id: String, senderId: String, ciphertext: String, createdAt: String, fromOldApp: Bool = false) {
        self.id = id
        self.senderId = senderId
        self.ciphertext = ciphertext
        self.createdAt = createdAt
        self.fromOldApp = fromOldApp
    }
}

/// What a set-up sender puts before a v1 message's text, under the encryption: v2's set-up flag,
/// in invisible characters (INVISIBLE SEPARATOR, WORD JOINER), then the sender's own tag.
public enum SetUpMark {
    public static let prefix = "\u{2063}\u{2060}\u{2063}\u{2060}"
    static let symbols: [Character] = ["\u{2060}", "\u{2061}", "\u{2062}", "\u{2063}"]
    static let tagLength = 12

    /// SET_UP_MARK, then 24 bits of a hash of who sends.
    public static func mark(_ senderId: String) -> String {
        let digest = Array(Bytes.sha256(JSText.array([.string("flux-dm-setup-mark-v1"), .string(senderId)]).utf8))
        var tag = ""
        for i in 0..<tagLength { tag.append(symbols[Int((digest[i >> 2] >> UInt8((i & 3) * 2)) & 3)]) }
        return prefix + tag
    }

    /// A v1 message's text without a set-up mark at its start (whoever's it is), and whether it is
    /// its sender's own. JavaScript slices by UTF-16 unit; every character here is one unit.
    static func read(_ text: String, senderId: String) -> (text: String, marked: Bool) {
        let units = Array(text.utf16)
        let prefixUnits = Array(prefix.utf16)
        guard units.starts(with: prefixUnits) else { return (text, false) }
        let tagUnits = units.dropFirst(prefixUnits.count).prefix(tagLength)
        let symbolUnits = Set(symbols.map { $0.utf16.first! })
        func string(_ slice: ArraySlice<UInt16>) -> String { String(decoding: slice, as: UTF16.self) }
        if tagUnits.count != tagLength || tagUnits.contains(where: { !symbolUnits.contains($0) }) {
            return (string(units.dropFirst(prefixUnits.count)), false)
        }
        let theirs = mark(senderId)
        return (string(units.dropFirst(prefixUnits.count + tagLength)), units.starts(with: Array(theirs.utf16)))
    }
}

extension DMKeyAccount {
    // MARK: Keys in use

    func useKeys(_ keys: [StoredKey], send: StoredKey?, _ mode: DMKeyMode) throws {
        var seen = Set<[UInt8]>()
        var made: [Mine] = []
        let legacy = local?.legacyKey
        for stored in (send.map { [$0] } ?? []) + keys + (legacy.map { [$0] } ?? []) {
            // A key that can't be imported fails the whole, as on the desktop: the send key is never
            // another than the one asked for.
            let id = try Rings.storedKeyId(stored)
            if !seen.insert(Array(id.utf8)).inserted { continue }
            made.append(Mine(id: id, stored: stored, privateKey: try Keys.importPrivate(stored.privateKey), publicKey: try Keys.importPublic(stored.publicKey)))
        }
        mine = made
        sendKey = send != nil ? made.first : nil
        self.mode = mode
        conversations.removeAll()
        changed()
    }

    func useRing(_ ringIn: Ring, _ mode: DMKeyMode) async throws {
        let checked = try await checkRing(ringIn)
        ring = checked
        if let exposed = exposure(checked.current), alert != .untrustedBackup {
            lostRemoval = exposed
            alert = .removalLost
        }
        let install = local?.installKey
        try useKeys(checked.keys + (install.map { [$0] } ?? []), send: try findKey(checked, checked.current), mode)
    }

    /// `ring` with what this phone knows that no version holds yet.
    func withPending(_ ring: Ring) -> Ring {
        guard let local else { return ring }
        var out = ring
        out.contacts = Rings.mergeContacts(ring.contacts, local.contacts)
        out.conversationKeys = Rings.mergeConversationKeys(ring.conversationKeys, local.conversationKeys)
        return out
    }

    func findKey(_ ring: Ring, _ id: String) throws -> StoredKey {
        for key in ring.keys where same(try Rings.storedKeyId(key), id) { return key }
        throw DMKeyError.message("the ring has no current key")
    }

    /// Forgets fetched keys and conversation keys (Retry).
    public func clearCaches() {
        theirsCache.removeAll()
        conversations.removeAll()
    }

    // MARK: Other people's keys

    /// Their keys, fetched once; `fresh` fetches them again.
    func their(_ userId: String, fresh: Bool = false) async throws -> Theirs {
        if let cached = theirsCache[userId], !fresh { return try await cached.value }
        let task = Task { try await self.fetchTheirs(userId) }
        theirsCache[userId] = task
        for (dm, entry) in conversations where entry.userId == userId { conversations[dm] = nil }
        do {
            return try await task.value
        } catch {
            theirsCache[userId] = nil
            throw error
        }
    }

    /// Fetches their keys again for messages none opened, once for all of them.
    func refetch(_ userId: String) async throws -> Theirs {
        if let pending = refetching[userId] { return try await pending.value }
        let task = Task { try await self.their(userId, fresh: true) }
        refetching[userId] = task
        defer { refetching[userId] = nil }
        return try await task.value
    }

    func fetchTheirs(_ userId: String) async throws -> Theirs {
        let history: PublicKeyHistory
        if mode == .legacy {
            let current = try await api.getPublicKey(userId)
            history = PublicKeyHistory(current: current, setUp: false, keys: current.map { [.init(publicKey: $0)] } ?? [])
        } else {
            history = try await api.getPublicKeys(userId)
        }
        var keys: [TheirCurrent] = []
        for wire in [history.current] + history.keys.prefix(Self.maxTheirKeys).map({ Optional($0.publicKey) }) {
            guard let wire, let jwk = Keys.parseWire(wire), let id = try? Keys.keyId(jwk) else { continue }
            // Not a point on P-256: one bad key doesn't cost the rest.
            guard !keys.contains(where: { $0.id == id }), let publicKey = try? Keys.importPublic(jwk) else { continue }
            keys.append(TheirCurrent(id: id, wire: wire, publicKey: publicKey))
        }
        let current = history.current.flatMap { wire in keys.first { $0.wire == wire } }
        let info = Theirs(current: current, setUp: history.setUp, keys: keys, fetchedAt: JS.now())
        try await observe(userId, info)
        return info
    }

    /// Their account key changed (dm_key_changed): fetch their keys again.
    public func theirKeyChanged(_ userId: String) async {
        // The account's own keys come from its ring, never the server's list (notes to yourself).
        if userId == self.userId { return }
        _ = try? await their(userId, fresh: true)
        changed()
    }

    func conversation(_ dmChannelId: String, _ otherUserId: String) async throws -> Conversation {
        if let entry = conversations[dmChannelId] { return try await entry.task.value }
        let task = Task { try await self.buildConversation(dmChannelId, otherUserId) }
        conversations[dmChannelId] = (otherUserId, task)
        do {
            return try await task.value
        } catch {
            conversations[dmChannelId] = nil
            throw error
        }
    }

    func buildConversation(_ dmChannelId: String, _ otherUserId: String) async throws -> Conversation {
        let info = try await their(otherUserId)
        var direct: [SymmetricKey] = []
        for raw in conversationKeys()[dmChannelId] ?? [] where Rings.isConversationKey(raw) {
            if let bytes = try? Base64.decode(raw) { direct.append(SymmetricKey(data: bytes)) }
        }
        // Only keys counted for them here; keys that opened their messages before come too.
        let known = contacts()[otherUserId]
        let trusted = counted(otherUserId, known)
        var theirs = trusted.map { set in info.keys.filter { set.contains($0.id) } } ?? info.keys
        for wire in known?.opened ?? [] {
            guard let jwk = Keys.parseWire(wire), let id = try? Keys.keyId(jwk) else { continue }
            if let trusted, !trusted.contains(id) { continue }
            if theirs.contains(where: { $0.id == id }) { continue }
            if let publicKey = try? Keys.importPublic(jwk) { theirs.append(TheirCurrent(id: id, wire: wire, publicKey: publicKey)) }
        }
        let theirIds = Set(theirs.map(\.id))
        let untrusted = trusted != nil ? info.keys.filter { !theirIds.contains($0.id) } : []
        return Conversation(dmChannelId, mine: mine.map(\.myKey), theirs: theirs.map(\.key), direct: direct, untrusted: untrusted.map(\.key))
    }

    func conversationKeys() -> [String: [String]] {
        Rings.mergeConversationKeys(Rings.mergeConversationKeys(local?.ring?.conversationKeys ?? [:], ring?.conversationKeys ?? [:]),
                                    local?.conversationKeys ?? [:])
    }

    // MARK: Reading and sending

    /// A message's text, or a placeholder when no key it may be read with opens it.
    public func decrypt(_ dmChannelId: String, _ otherUserId: String, _ message: SealedMessage) async -> String {
        let header = DMMessageCrypto.header(message.ciphertext)
        if let header, header.id != message.id { return DMText.copied }
        if mine.isEmpty { return DMText.keyUnavailable }
        if otherUserId == userId { return await readNote(dmChannelId, message) }
        let reading = Reading(messageId: message.id, senderId: message.senderId, me: userId)
        var mineUsed: String?
        let read = { [self] () async throws -> String? in
            let conv = try await conversation(dmChannelId, otherUserId)
            if let found = conv.openWith(message.ciphertext, reading) {
                mineUsed = found.mine
                return found.text
            }
            if let forged = conv.openUntrusted(message.ciphertext, reading) { await flagUnknownKey(otherUserId, forged.keyId) }
            return nil
        }
        var opened: String?
        do {
            opened = try await read()
        } catch {
            return DMText.keyUnavailable
        }
        if opened == nil {
            // Perhaps sent with a key of theirs this phone hasn't fetched.
            if let info = try? await their(otherUserId), JS.now() - info.fetchedAt > Self.refetchAfterMs {
                _ = try? await refetch(otherUserId)
                opened = (try? await read()) ?? nil
            }
        }
        guard let text = opened else { return message.fromOldApp ? DMText.fromOldApp : DMText.decryptionFailed }
        if message.fromOldApp { return DMText.fromOldApp }
        // Sealed with a key of this account's after another replaced it.
        let replaced = mineUsed.flatMap { local?.replacedKeys?[$0] }
        let vouched = header != nil || same(message.senderId, userId) || (contacts()[otherUserId]?.setUp ?? false)
        if let replaced, !replaced.isEmpty, JS.less(replaced, message.createdAt), vouched { return DMText.afterReplaced }
        try? await keepOpened(dmChannelId, otherUserId)
        let mark = header != nil ? (text: text, marked: false) : SetUpMark.read(text, senderId: message.senderId)
        if same(message.senderId, otherUserId), header?.setUp == true || mark.marked {
            var sealedWith = header?.from
            if header == nil {
                // Failing here, the desktop's decrypt fails as a whole: nothing is shown.
                guard let conv = try? await conversation(dmChannelId, otherUserId) else { return DMText.keyUnavailable }
                sealedWith = conv.openedWith()
            }
            if let sealedWith { try? await setUpSeen(otherUserId, sealedWith) }
        }
        return mark.text
    }

    /// Encrypts with this account's current key and the other person's current key (account.ts encrypt).
    public func encrypt(_ dmChannelId: String, _ otherUserId: String, _ text: String) async throws -> String {
        if mode == .locked { throw DMKeyError.locked }
        if otherUserId == userId { return try await writeNote(dmChannelId, text) }
        guard let mineKey = sendKey else { throw DMKeyError.message("No DM key yet") }
        if exposure(mineKey.id) != nil { throw DMKeyError.removalLost }
        if !sealedHere { throw DMKeyError.notSealed(serverBehind: serverBehind) }
        let info = try await their(otherUserId, fresh: stale.remove(otherUserId) != nil)
        if changeWaits(otherUserId, info) { throw DMKeyError.sendHeld }
        if let serverCurrent, mineKey.id != serverCurrent, !serverBehind { throw DMKeyError.keyOutOfDate }
        guard let target = sendTarget(otherUserId, info) else { throw DMKeyError.message("The other person has no DM key yet") }
        let conv = try await conversation(dmChannelId, otherUserId)
        let key = try conv.pairKey(mineKey.myKey, target.key)
        let setUp = info.setUp || (contacts()[otherUserId]?.setUp ?? false)
        if mode == .legacy, setUp, state.ring != nil { throw DMKeyError.serverTooOld }
        let v2 = mode != .legacy && setUp
        let header = MessageHeader(id: DMMessageCrypto.newMessageId(), from: mineKey.id, to: target.id, setUp: mode == .ready)
        let sealed = v2
            ? try DMMessageCrypto.encryptV2(text, key, MessageContext(dmChannelId: dmChannelId, senderId: userId), header)
            : try DMMessageCrypto.encrypt(mode == .ready ? SetUpMark.mark(userId) + text : text, key)
        try await keep(otherUserId, target.wire)
        return sealed
    }

    // MARK: Notes to yourself

    func noteConversation(_ dmChannelId: String) async throws -> Conversation {
        if let entry = conversations[dmChannelId], entry.userId == userId { return try await entry.task.value }
        let task = Task<Conversation, Error> { self.buildNotes(dmChannelId) }
        conversations[dmChannelId] = (userId, task)
        return try await task.value
    }

    func buildNotes(_ dmChannelId: String) -> Conversation {
        let keys = (ring?.keys ?? []) + (local?.ring?.keys ?? []) + (local?.installKey.map { [$0] } ?? [])
        let own = Set(keys.compactMap { try? Rings.storedKeyId($0) })
        let notes = mine.filter { own.contains($0.id) }
        return Conversation(dmChannelId, mine: notes.map(\.myKey), theirs: notes.map(\.asTheirs))
    }

    /// A note to yourself, as only this account writes one: v2, from this account, sealed with one
    /// of its keys to that same key.
    func readNote(_ dmChannelId: String, _ message: SealedMessage) async -> String {
        guard let header = DMMessageCrypto.header(message.ciphertext), same(message.senderId, userId), same(header.from, header.to) else {
            return message.fromOldApp ? DMText.fromOldApp : DMText.decryptionFailed
        }
        guard let conv = try? await noteConversation(dmChannelId), conv.holds(header.from) else { return DMText.keyUnavailable }
        let text = conv.open(message.ciphertext, Reading(messageId: message.id, senderId: userId, me: userId))
        guard let text, !message.fromOldApp else { return message.fromOldApp ? DMText.fromOldApp : DMText.decryptionFailed }
        if let replaced = local?.replacedKeys?[header.from], !replaced.isEmpty, JS.less(replaced, message.createdAt) { return DMText.afterReplaced }
        return text
    }

    /// Seals a note to yourself with the account's current key to itself.
    func writeNote(_ dmChannelId: String, _ text: String) async throws -> String {
        if mode == .legacy { throw DMKeyError.serverTooOld }
        if mode != .ready { throw DMKeyError.notesNeedKeys }
        guard let mineKey = sendKey else { throw DMKeyError.notesNeedKeys }
        if exposure(mineKey.id) != nil { throw DMKeyError.removalLost }
        if !sealedHere { throw DMKeyError.notSealed(serverBehind: serverBehind) }
        if let serverCurrent, mineKey.id != serverCurrent { throw serverBehind ? DMKeyError.serverBehind : DMKeyError.keyOutOfDate }
        let conv = try await noteConversation(dmChannelId)
        let key = try conv.pairKey(mineKey.myKey, mineKey.asTheirs)
        let header = MessageHeader(id: DMMessageCrypto.newMessageId(), from: mineKey.id, to: mineKey.id, setUp: true)
        return try DMMessageCrypto.encryptV2(text, key, MessageContext(dmChannelId: dmChannelId, senderId: userId), header)
    }

    /// The key of theirs to seal to: their current one, unless the server names an older key of a
    /// set-up person's than the one accepted here.
    func sendTarget(_ userId: String, _ info: Theirs) -> TheirCurrent? {
        guard let current = info.current else { return nil }
        if !wentBack(userId, info) { return current }
        // The key kept for them is sealed to only if its text is the key its id names. (The desktop
        // takes the two as they are kept; a server can't make them differ here, as both apps read a
        // key's text alike, but a phone never seals to a key other than the one it names.)
        guard let known = contacts()[userId], let jwk = Keys.parseWire(known.publicKey), same(try? Keys.keyId(jwk), known.keyId),
              let publicKey = try? Keys.importPublic(jwk) else { return nil }
        return TheirCurrent(id: known.keyId, wire: known.publicKey, publicKey: publicKey)
    }

    func wentBack(_ userId: String, _ info: Theirs?) -> Bool {
        guard let known = contacts()[userId], known.setUp, let current = info?.current, !same(current.id, known.keyId) else { return false }
        return (counted(userId, known)?.contains(current.id) ?? false) || (local?.movedOn?[userId]?.contains { same($0, current.id) } ?? false)
    }

    /// The keys kept for someone, as candidates: accepted, opened, and (set up) seen in their history.
    func keptKeys(_ userId: String) async -> [TheirKey] {
        guard let known = contacts()[userId] else { return [] }
        let info = try? await their(userId)
        let countedIds = counted(userId, known) ?? []
        let ids = known.setUp ? countedIds : Set([known.keyId].filter(\.isASCII))
        var out = (info?.keys ?? []).filter { ids.contains($0.id) }.map(\.key)
        for wire in [known.publicKey] + (known.opened ?? []) {
            guard let jwk = Keys.parseWire(wire), let id = try? Keys.keyId(jwk), countedIds.contains(id), !out.contains(where: { $0.id == id }),
                  let publicKey = try? Keys.importPublic(jwk) else { continue }
            out.append(TheirKey(id: id, publicKey: publicKey))
        }
        return out
    }

    /// A message of theirs that a key kept for them opened says they set up.
    func setUpSeen(_ userId: String, _ keyId: String) async throws {
        guard let known = contacts()[userId], !known.setUp else { return }
        let info = try? await their(userId)
        guard let wire = info?.keys.first(where: { same($0.id, keyId) })?.wire ?? keptWire(known, keyId) else { return }
        let seen = unique((known.seen ?? []) + [known.keyId, keyId])
        var pinned = known
        pinned.keyId = keyId
        pinned.publicKey = wire
        pinned.setUp = true
        pinned.seenAt = try Rings.after(known)
        pinned.seen = seen
        try await remember(userId, pinned)
        if let current = info?.current, !same(current.id, keyId) {
            notices[userId] = KeyNotice(userId: userId, kind: .changed,
                                        contact: ContactKey(keyId: current.id, publicKey: current.wire, setUp: true, seenAt: try Rings.after(pinned),
                                                            seen: seen, opened: known.opened))
        }
        changed()
    }

    func keptWire(_ known: ContactKey, _ keyId: String) -> String? {
        if same(known.keyId, keyId) {
            guard known.wellKeyed else {
                raise(.tampered)
                return nil
            }
            return known.publicKey
        }
        return (known.opened ?? []).first { same(Keys.wireKeyId($0), keyId) }
    }

    /// Keeps the key of theirs that opened the conversation's last message with them.
    func keepOpened(_ dmChannelId: String, _ otherUserId: String) async throws {
        guard let id = try await conversation(dmChannelId, otherUserId).openedWith() else { return }
        let known = contacts()[otherUserId]
        let info: Theirs? = if let cached = theirsCache[otherUserId] { try? await cached.value } else { nil }
        let fetched = info?.keys.first(where: { same($0.id, id) })?.wire
        let wire = fetched ?? known.flatMap { keptWire($0, id) }
        if let wire { try await keep(otherUserId, wire) }
    }

    /// Adds one of their keys to the ones kept for them (`opened`), if it isn't there yet.
    func keep(_ userId: String, _ wire: String) async throws {
        guard let known = contacts()[userId], !(known.opened ?? []).contains(where: { same($0, wire) }) else { return }
        var next = known
        next.opened = Array(((known.opened ?? []) + [wire]).suffix(Ring.maxOpened))
        next.seenAt = try Rings.after(known)
        try await remember(userId, next, sync: false)
    }

    /// A set-up person's current key isn't the one accepted here: their change waits for the person.
    func changeWaits(_ userId: String, _ info: Theirs?) -> Bool {
        let known = contacts()[userId]
        if notices[userId]?.kind == .changed { return true }
        guard let known, known.setUp, let current = info?.current else { return false }
        return !same(current.id, known.keyId) && !wentBack(userId, info)
    }
}
