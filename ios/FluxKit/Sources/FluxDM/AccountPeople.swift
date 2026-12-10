import CryptoKit
import FluxProtocol
import Foundation

// account.ts: people's keys, safety codes, re-sharing, and the account's computers.

extension DMKeyAccount {
    /// The keys kept for people: the trusted ring's, this ring's, and what no version holds yet.
    func contacts() -> [String: ContactKey] {
        Rings.mergeContacts(Rings.mergeContacts(local?.ring?.contacts ?? [:], ring?.contacts ?? [:]), local?.contacts ?? [:])
    }

    /// The key kept for `userId`, where it names its own key (account.ts keptContact). One that
    /// doesn't, kept before this computer checked, is dropped (dropPlanted): nil.
    func keptContact(_ userId: String) -> ContactKey? {
        guard let known = contacts()[userId] else { return nil }
        if known.wellKeyed { return known }
        dropPlanted(only: userId)
        raise(.tampered)
        return nil
    }

    /// Drops every entry this computer keeps for someone (`only`, or anyone) that doesn't name its
    /// own key, in its own record, the ring it trusts and the ring in use, and raises the tamper
    /// alert if there was one (account.ts dropPlanted). Whether there was.
    @discardableResult
    func dropPlanted(only: String? = nil) -> Bool {
        guard let local else { return false }
        func isPlanted(_ id: String, _ c: ContactKey) -> Bool { (only == nil || same(id, only)) && !c.wellKeyed }
        let any = [local.contacts, local.ring?.contacts ?? [:], ring?.contacts ?? [:]].contains { $0.contains { isPlanted($0.key, $0.value) } }
        guard any else { return false }
        let sound = { (contacts: [String: ContactKey]) in contacts.filter { !isPlanted($0.key, $0.value) } }
        state.contacts = sound(local.contacts)
        if state.ring != nil { state.ring!.contacts = sound(state.ring!.contacts) }
        if ring != nil { ring!.contacts = sound(ring!.contacts) }
        conversations.removeAll()
        raise(.tampered)
        try? save()
        return true
    }

    /// Checks a fetch of someone's keys against what is kept for them, in every mode.
    func observe(_ userId: String, _ info: Theirs) async throws {
        guard let local, let current = info.current, !same(userId, self.userId) else { return }
        let known = contacts()[userId]
        let counted = local.contactKeys?[userId]
        let trusted = counted != nil && known != nil ? unique(counted! + [known!.keyId]) : nil
        let result = Contacts.observe(known, Sighting(currentId: current.id, currentWire: current.wire, setUp: info.setUp,
                                                      historyIds: info.keys.map(\.id), at: try Rings.after(known)),
                                      trusted: trusted, movedOn: local.movedOn?[userId])
        let waiting = notices[userId]
        if case .changed(let contact) = result {
            if waiting?.kind != .changed || waiting!.back || !same(waiting!.contact.keyId, contact.keyId) {
                let shown = waiting?.kind == .changed ? [waiting!.contact.keyId] + (waiting!.before ?? []) : []
                let before = Array(unique(shown + info.keys.map(\.id)).filter { !same($0, contact.keyId) }.suffix(Self.maxMovedOn))
                notices[userId] = KeyNotice(userId: userId, kind: .changed, contact: contact, before: before)
                changed()
            }
            return
        }
        // Back to the key accepted here: the warning stays, for that key, until the person looks.
        if let known, waiting?.kind == .changed, waiting?.back == false {
            notices[userId] = KeyNotice(userId: userId, kind: .changed, contact: known, back: true)
            changed()
        }
        if case .pin(let contact) = result { try await remember(userId, contact) }
    }

    /// Keeps a key for someone: on this phone until a version holds it, then synced.
    func remember(_ userId: String, _ contactIn: ContactKey, sync: Bool = true) async throws {
        guard local != nil else { return }
        // An entry that doesn't name its own key is never kept, nor signed: what this computer
        // keeps for them that doesn't goes too, and the person is told.
        guard contactIn.wellKeyed else {
            dropPlanted(only: userId)
            raise(.tampered)
            return
        }
        var contact = contactIn
        let opened = Array(unique((contacts()[userId]?.opened ?? []) + (contact.opened ?? [])).suffix(Ring.maxOpened))
        if !opened.isEmpty { contact.opened = opened }
        // A reader (the notification extension's copy) has no signing key and saves nothing: what it
        // learns is kept for this run only, unsigned.
        let signed = readOnly ? contact : try signedContact(userId, contact)
        let ids = idsOf(signed)
        guard local != nil else { return }
        countHere(userId, ids)
        state.contacts[userId] = signed
        if ring != nil { ring!.contacts[userId] = signed }
        try save()
        if sync, mode == .ready { Task { try? await self.sync() } }
    }

    /// Keeps `ids` as keys of theirs this phone saw them move on from, and `current` as not one of them.
    func noteMovedOn(_ userId: String, _ ids: [String], _ current: String) throws {
        guard local != nil else { return }
        let kept = state.movedOn?[userId] ?? []
        let next = Array(unique(kept + ids).filter { !same($0, current) }.suffix(Self.maxMovedOn))
        if sameList(next, kept) { return }
        var movedOn = state.movedOn ?? [:]
        movedOn[userId] = next
        state.movedOn = movedOn
        try save()
    }

    /// A message from them opened only with a key never seen for them.
    func flagUnknownKey(_ userId: String, _ keyIdUsed: String) async {
        if notices[userId] != nil { return }
        let info = try? await their(userId)
        guard let key = info?.keys.first(where: { same($0.id, keyIdUsed) }) else { return }
        notices[userId] = KeyNotice(userId: userId, kind: .unknownKey,
                                    contact: ContactKey(keyId: key.id, publicKey: key.wire, setUp: true, seenAt: Rings.nowIso()))
        changed()
    }

    /// The person here accepted a contact's key: `keyId`, the one they were shown (account.ts acknowledge).
    public func acknowledge(_ userId: String, keyId: String? = nil, verified: Bool = false) async throws -> Bool {
        if same(userId, self.userId) { return false }
        let notice = notices[userId]
        if notice?.kind == .unknownKey {
            notices[userId] = nil
            changed()
            return true
        }
        let id = keyId ?? shown[userId] ?? notice?.contact.keyId
        if let notice {
            if !same(notice.contact.keyId, id) { return false }
            notices[userId] = nil
            let before = contacts()[userId]
            var accepted = notice.contact
            accepted.verified = verified
            accepted.seenAt = try Rings.after(before)
            try await remember(userId, accepted)
            try noteMovedOn(userId, (before.map { [$0.keyId] } ?? []) + (notice.before ?? []), notice.contact.keyId)
            changed()
            return true
        }
        let known = contacts()[userId]
        if verified, let known, let id, !same(id, known.keyId), same(id, shown[userId]) {
            let info = try? await their(userId)
            guard let info, let current = info.current, same(current.id, id) else { return false }
            var accepted = known
            accepted.keyId = id
            accepted.publicKey = current.wire
            accepted.setUp = known.setUp || info.setUp
            accepted.seenAt = try Rings.after(known)
            accepted.seen = unique((known.seen ?? []) + [id])
            accepted.verified = true
            try await remember(userId, accepted)
            try noteMovedOn(userId, [], id)
            changed()
            return true
        }
        guard let known, same(known.keyId, id) else { return false }
        if verified, known.verified != true {
            var accepted = known
            accepted.verified = true
            accepted.seenAt = try Rings.after(known)
            try await remember(userId, accepted)
        }
        return true
    }

    /// The conversation's safety code from both people's current keys, with the key it is for.
    public func safetyCodeFor(_ otherUserId: String) async throws -> (code: String, keyId: String, verified: Bool)? {
        if otherUserId == userId { return nil }
        let info = try await their(otherUserId)
        guard let sendKey, let current = info.current else { return nil }
        let code = SafetyCodes.code((userId, sendKey.publicKey.x963Representation), (otherUserId, current.publicKey.x963Representation))
        shown[otherUserId] = current.id
        let known = contacts()[otherUserId]
        return (code, current.id, known?.verified == true && same(known?.keyId, current.id))
    }

    public func safetyCode(_ otherUserId: String) async throws -> String? {
        try await safetyCodeFor(otherUserId)?.code
    }

    /// Shares with the other person, after their key changed, every conversation key this phone can
    /// derive for their earlier keys, sealed to their key accepted here. The number shared.
    public func reshare(_ dmChannelId: String, _ otherUserId: String, keyId: String? = nil) async throws -> Int {
        if otherUserId == userId { throw DMKeyError.message("There are no keys to share with yourself") }
        // The accepted entry, if it names its own key: one that doesn't is dropped, and nothing is shared.
        let known = keptContact(otherUserId)
        if changeWaits(otherUserId, nil) { throw DMKeyError.sendHeld }
        if exposure(sendKey?.id) != nil { throw DMKeyError.removalLost }
        if !sealedHere { throw DMKeyError.notSealed(serverBehind: serverBehind) }
        if let serverCurrent, let sendKey, sendKey.id != serverCurrent, !serverBehind { throw DMKeyError.keyOutOfDate }
        guard sendKey != nil, let known, keyId == nil || same(known.keyId, keyId) else { throw DMKeyError.message("Accept their new key first") }
        // Shared only to the key the kept text is (as sendTarget).
        guard let jwk = Keys.parseWire(known.publicKey), same(try? Keys.keyId(jwk), known.keyId) else { throw DMKeyError.message("No key to share with") }
        let accepted = TheirKey(id: known.keyId, publicKey: try Keys.importPublic(jwk))
        let conv = try await conversation(dmChannelId, otherUserId)
        let keys = try conv.earlierKeys(accepted.id)
        // The send key as it is now, after the awaits (the desktop reads it again here too).
        guard let sendKey else { throw DMKeyError.message("Accept their new key first") }
        let cipher = try conv.pairKey(sendKey.myKey, accepted)
        let body = JSText.object([("keys", .array(keys.prefix(Ring.maxConversationKeys / 2).map { .string(Base64.encode($0)) }))]).utf8
        try await api.shareKeys(dmChannelId, data: try Seal.seal(cipher, body, Bytes.aad(Shares.label, dmChannelId, userId, accepted.id)))
        return keys.count
    }

    /// Takes in conversation keys the other person re-shared. True when any were new. One pass per
    /// conversation at a time; calls meanwhile share the one pass that follows it.
    public func receiveShares(_ dmChannelId: String, _ otherUserId: String) async throws -> Bool {
        if otherUserId == userId { return false }
        if let next = sharesNext[dmChannelId] { return try await next.value }
        let running = sharesRunning[dmChannelId]
        let ticket = UUID()
        let run = Task<Bool, Error> {
            _ = try? await running?.value
            await self.startedShares(dmChannelId, ticket)
            do {
                let result = try await self.receiveSharesNow(dmChannelId, otherUserId)
                await self.finishedShares(dmChannelId, ticket)
                return result
            } catch {
                await self.finishedShares(dmChannelId, ticket)
                throw error
            }
        }
        sharesNext[dmChannelId] = run
        sharesTickets[ticket] = run
        return try await run.value
    }

    private func startedShares(_ dmChannelId: String, _ ticket: UUID) {
        guard let run = sharesTickets[ticket] else { return }
        if sharesNext[dmChannelId] == run { sharesNext[dmChannelId] = nil }
        sharesRunning[dmChannelId] = run
    }

    private func finishedShares(_ dmChannelId: String, _ ticket: UUID) {
        guard let run = sharesTickets.removeValue(forKey: ticket) else { return }
        if sharesRunning[dmChannelId] == run { sharesRunning[dmChannelId] = nil }
    }

    /// Opens the shares not yet tried, with the keys kept for the sender only.
    func receiveSharesNow(_ dmChannelId: String, _ otherUserId: String) async throws -> Bool {
        let items = try await api.getKeyShares(dmChannelId)
        var done = sharesDone[dmChannelId] ?? []
        let fresh = Array(items.filter { $0.senderId == otherUserId && !done.contains($0.id) }.suffix(Shares.maxShares))
        for item in fresh where item.data.utf16.count > Shares.maxShareLength { done.insert(item.id) }
        sharesDone[dmChannelId] = done
        if fresh.allSatisfy({ done.contains($0.id) }) { return false }
        _ = try await their(otherUserId, fresh: true)
        let conv = try await conversation(dmChannelId, otherUserId)
        let theirs = await keptKeys(otherUserId)
        var have = Set(conversationKeys()[dmChannelId] ?? [])
        var added: [String] = []
        for item in fresh where !(sharesDone[dmChannelId] ?? []).contains(item.id) {
            sharesDone[dmChannelId, default: []].insert(item.id)
            for mineKey in mine {
                for their in theirs {
                    guard let key = try? conv.pairKey(mineKey.myKey, their),
                          let plain = try? Seal.open(key, item.data, Bytes.aad(Shares.label, dmChannelId, otherUserId, mineKey.id)) else { continue }
                    for shared in Shares.sharedKeys(plain) ?? [] where !have.contains(shared) && have.count < Ring.maxConversationKeys {
                        have.insert(shared)
                        added.append(shared)
                    }
                }
            }
        }
        if added.isEmpty { return false }
        state.conversationKeys = Rings.mergeConversationKeys(state.conversationKeys, [dmChannelId: added])
        if ring != nil { ring!.conversationKeys = Rings.mergeConversationKeys(ring!.conversationKeys, [dmChannelId: added]) }
        try save()
        if mode == .ready { Task { try? await self.sync() } }
        conversations[dmChannelId] = nil
        changed()
        return true
    }

    /// The account's computers, from the ring, with when each last started.
    public func devices() async -> [AccountDevice] {
        guard let ring, mode == .ready else { return [] }
        let seen = (try? await api.listDevices()) ?? []
        return ring.devices.map { d in
            AccountDevice(device: d, lastSeen: seen.first { $0.id == d.id }?.lastSeen, current: d.id == local?.deviceId)
        }
    }
}
