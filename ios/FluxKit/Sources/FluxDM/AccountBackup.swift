import CryptoKit
import FluxProtocol
import Foundation

// account.ts: writing the backup, the ring this phone goes on with (checkRing), setting up,
// unlocking, rotating, starting over, putting a server back, removing a computer.

/// A new V, base64url (src/lib/password/vault.ts newVaultKey).
func newVaultKey() -> String {
    Base64.url(Bytes.random(32))
}

/// The server's keys for someone, fetched once per use (account.ts serverListing).
final class ServerListing: @unchecked Sendable {
    private let api: any DMKeysAPI
    private let fetched = Locked<[String: Task<(current: String?, ids: Set<String>)?, Never>]>([:])

    init(api: any DMKeysAPI) { self.api = api }

    func callAsFunction(_ userId: String) async -> (current: String?, ids: Set<String>)? {
        let task = fetched.read { $0[userId] } ?? {
            let api = self.api
            let made = Task { () -> (current: String?, ids: Set<String>)? in
                guard let history = try? await api.getPublicKeys(userId) else { return nil }
                var ids = Set(history.keys.compactMap { Keys.wireKeyId($0.publicKey) })
                let current = history.current.flatMap(Keys.wireKeyId)
                if let current { ids.insert(current) }
                return (current, ids)
            }
            fetched.write { $0[userId] = made }
            return made
        }()
        return await task.value
    }
}

extension DMKeyAccount {
    // MARK: The ring this phone goes on with

    /// `base` with what this phone knows: keys, people's keys, re-shared keys, removals.
    func mergeLocal(_ base: Ring, _ ringsIn: [Ring?]? = nil) -> Ring {
        let rings = (ringsIn ?? [ring, local?.ring]).compactMap { $0 }
        return Rings.mergeRings(
            base,
            keys: rings.flatMap(\.keys) + (state.installKey.map { [$0] } ?? []),
            contacts: rings.reduce(state.contacts) { Rings.mergeContacts($0, $1.contacts) },
            conversationKeys: rings.reduce(state.conversationKeys) { Rings.mergeConversationKeys($0, $1.conversationKeys) },
            removedDevices: rings.flatMap(\.removedDevices)
        )
    }

    /// The ring with this phone in it as it really is: its own keys, signed by itself.
    func withThisDevice(_ ring: Ring) async throws -> Ring {
        let deviceId = state.deviceId
        let publicKey = state.deviceKey.publicKey
        let signingKey = state.signingKey.publicKey
        let listed = ring.devices.first { same($0.id, deviceId) }
        if let listed, Rings.samePoint(listed.publicKey, publicKey), Rings.samePoint(listed.signingKey, signingKey), listed.proof != nil, listed.proof != "" {
            return ring
        }
        let proof = try Signing.sign(try state.signingKey.signing, Rings.deviceStatement(userId, id: deviceId, publicKey: publicKey, signingKey: signingKey))
        var out = ring
        if listed != nil {
            out.devices = ring.devices.map { d in
                guard same(d.id, deviceId) else { return d }
                var mine = d
                mine.publicKey = publicKey
                mine.signingKey = signingKey
                mine.proof = proof
                return mine
            }
            return out
        }
        let info = await device()
        out.devices.append(RingDevice(id: deviceId, name: info.name, platform: info.platform, fingerprint: info.fingerprint,
                                      publicKey: publicKey, signingKey: signingKey, addedAt: Rings.nowIso(), proof: proof))
        return out
    }

    /// A ring this phone goes on with, as it knows the account (account.ts checkRing).
    func checkRing(_ ring: Ring) async throws -> Ring {
        let first = (state.knownDevices ?? [:]).isEmpty
        var known = knownHere()
        let removed = unique(removedHere() + ring.removedDevices)
        state.removedDevices = removed
        var devices: [RingDevice] = []
        var tampered = false
        for d in ring.devices {
            if removed.contains(where: { same($0, d.id) }) { continue }
            if let k = known[d.id] {
                let sameKeys = Rings.samePoint(k.publicKey, d.publicKey) && (k.signingKey == nil || d.signingKey == nil || Rings.samePoint(k.signingKey, d.signingKey))
                if !sameKeys { tampered = true }
                if sameKeys {
                    devices.append(d)
                } else {
                    var kept = d
                    kept.publicKey = k.publicKey
                    kept.signingKey = k.signingKey
                    kept.proof = k.proof
                    devices.append(kept)
                }
                continue
            }
            if !first { continue }
            if d.proof != nil, !selfSigned(d) {
                tampered = true
                continue
            }
            known[d.id] = KnownDevice(publicKey: d.publicKey, signingKey: d.signingKey, proof: d.proof, takenAt: Rings.nowIso())
            devices.append(d)
        }
        if first { state.knownDevices = known }
        // What this computer keeps for someone that doesn't name its own key (kept before it checked) goes first.
        dropPlanted()
        let had = contacts()
        var contacts: [String: ContactKey] = [:]
        let listed = ServerListing(api: api)
        var refresh: [String] = []
        let before = state.ring?.contacts ?? [:]
        for id in unique(ring.contacts.keys.sorted(by: JS.less) + before.keys.sorted(by: JS.less)) {
            var mine = had[id]
            if let m = mine, let by = m.by, !by.isEmpty, !same(by, state.deviceId), removed.contains(where: { same($0, by) }) { mine = try signedContact(id, m) }
            // An entry that doesn't name its own key is never taken: what this computer keeps stays.
            let entry = ring.contacts[id]
            let planted = entry.map { !$0.wellKeyed } ?? false
            if planted { tampered = true }
            guard let offered = (planted ? nil : entry) ?? mine else { continue }
            let differs = mine == nil || !same(offered.keyId, mine!.keyId) || offered.setUp != mine!.setUp
            // The desktop tells an entry it already keeps by its object; here by its value, which takes
            // nothing a different one would (taking an equal entry changes nothing).
            let takeable: Bool
            if offered == mine {
                takeable = true
            } else if differs {
                takeable = await self.takeable(id, offered, removed, listed)
            } else {
                takeable = vouched(id, offered, removed)
            }
            var taken: ContactKey? = takeable ? offered : mine
            if firstLook, takeable, entry != nil, !planted {
                state.contacts[id] = nil
                state.contactKeys?[id] = nil
                notices[id] = nil
                let opened = Array(unique((offered.opened ?? []) + (mine?.opened ?? [])).suffix(Ring.maxOpened))
                var next = offered
                if !opened.isEmpty { next.opened = opened }
                taken = next
                mine = nil
            } else if takeable, Rings.fromTheFuture(offered) {
                taken = mine
            } else if takeable, let m = mine, !same(offered.keyId, m.keyId), m.setUp || offered.setUp {
                taken = mine
                if JS.less(m.seenAt, offered.seenAt) { refresh.append(id) }
            }
            if let t = taken, mine?.setUp == true, !t.setUp { taken = mine }
            guard var chosen = taken else { continue }
            if state.contactKeys?[id] == nil { countHere(id, idsOf(mine ?? chosen)) }
            let opened = Array(unique((mine?.opened ?? []) + (chosen.opened ?? [])).suffix(Ring.maxOpened))
            if !opened.isEmpty { chosen.opened = opened }
            contacts[id] = countedOnly(id, chosen)
        }
        for id in refresh { _ = try? await their(id, fresh: true) }
        if tampered { raise(.tampered) }
        var out = ring
        out.devices = devices
        out.removedDevices = removed
        out.contacts = contacts
        return out
    }

    /// Whether `c`, an entry for `contactId`, is signed by a computer of the account this one knows
    /// and that wasn't removed.
    func vouched(_ contactId: String, _ c: ContactKey, _ removed: [String]) -> Bool {
        guard c.wellKeyed, let by = c.by, !by.isEmpty, let sig = c.sig, !sig.isEmpty, !removed.contains(where: { same($0, by) }),
              let key = knownHere()[by]?.signingKey else { return false }
        return Signing.verify(key, sig, Rings.contactStatement(userId, contactId, c))
    }

    /// Whether another computer's entry may be taken here: vouched for, and naming a key the server lists.
    func takeable(_ contactId: String, _ c: ContactKey, _ removed: [String], _ listed: ServerListing) async -> Bool {
        guard vouched(contactId, c, removed), c.keyId.isASCII else { return false }
        return await listed(contactId)?.ids.contains(c.keyId) ?? false
    }

    func ownIfCurrent(_ contactId: String, _ c: ContactKey, _ listed: ServerListing) async -> ContactKey? {
        guard c.wellKeyed, same(await listed(contactId)?.current, c.keyId) else { return nil }
        return try? signedContact(contactId, c)
    }

    /// `ring` without what computer `deviceId` kept for people, as it is removed.
    func takeOverEntries(_ ring: Ring, _ deviceId: String) async -> Ring {
        let listed = ServerListing(api: api)
        let held = contacts()
        var out = ring
        var kept: [String: ContactKey] = [:]
        var tampered = false
        for (id, c) in ring.contacts {
            let entry: ContactKey?
            if !c.wellKeyed {
                // Nobody's view of them: it goes, and the person is told.
                tampered = true
                entry = nil
            } else if !same(c.by, deviceId) {
                entry = c
            } else if same(held[id]?.keyId, c.keyId) {
                entry = try? signedContact(id, c)
            } else {
                entry = await ownIfCurrent(id, c, listed)
            }
            if let entry { kept[id] = entry }
        }
        if tampered { raise(.tampered) }
        out.contacts = kept
        return out
    }

    /// `c` as this phone's view of `contactId`, signed by it.
    func signedContact(_ contactId: String, _ c: ContactKey) throws -> ContactKey {
        var entry = c
        entry.by = state.deviceId
        entry.sig = nil
        entry.sig = try Signing.sign(try state.signingKey.signing, Rings.contactStatement(userId, contactId, entry))
        return entry
    }

    /// Ids of a contact's keys: the accepted one, the ones seen, and the ones that opened messages.
    /// None for an entry whose key isn't the one its id names.
    func idsOf(_ contact: ContactKey) -> [String] {
        guard contact.wellKeyed else { return [] }
        return unique([contact.keyId] + (contact.seen ?? []) + (contact.opened ?? []).compactMap(Keys.wireKeyId))
    }

    /// From now on, these keys of theirs count here.
    func countHere(_ userId: String, _ ids: [String]) {
        var counted = state.contactKeys ?? [:]
        counted[userId] = Array(unique((counted[userId] ?? []) + ids).suffix(Self.maxCounted))
        state.contactKeys = counted
    }

    /// The ids of their keys that count here: the ones this phone took for them, and the one accepted.
    func counted(_ userId: String, _ contact: ContactKey?) -> Set<String>? {
        guard let contact else { return nil }
        // Only ASCII ids, as Contacts.trustedIds: none other is any key's.
        if let counted = local?.contactKeys?[userId] { return Set((counted + [contact.keyId]).filter(\.isASCII)) }
        return Contacts.trustedIds(contact)
    }

    /// `contact` with only the keys that count here in its lists.
    func countedOnly(_ userId: String, _ contact: ContactKey) -> ContactKey {
        let countedIds = counted(userId, contact)!
        var out = contact
        if let seen = contact.seen { out.seen = seen.filter { countedIds.contains($0) } }
        if let opened = contact.opened { out.opened = opened.filter { Keys.wireKeyId($0).map(countedIds.contains) ?? false } }
        return out
    }

    /// The person saw which computers joined.
    public func dismissJoined() {
        joined = []
        if local != nil {
            state.announced = []
            try? save()
        }
        changed()
    }

    /// The person saw which computers joined while the one they removed was in.
    public func dismissJoinedWhile() {
        joinedWhile = nil
        if local != nil {
            state.joinedWhile = nil
            try? save()
        }
        changed()
    }

    // MARK: Writing the backup

    struct WriteOptions {
        var grant: String?
        var removeDevices: [String]?
        var skipIfSame = false
        var signOutOthers = false
        var replacing: Data?
        var sealFor: ((RingDevice) -> Bool)?
    }

    /// Writes the next backup version on the newest one this phone trusts (account.ts write).
    func write(_ build: (Trusted, KeyBackup) async throws -> Written, grant: String? = nil, removeDevices: [String]? = nil,
               skipIfSame: Bool = false) async throws {
        if readOnly { throw DMKeyError.message("This reader writes nothing") }
        for _ in 0..<Self.writeAttempts {
            let latest = try await api.getKeyBackup(version: nil)
            let from = try await trustedVersion()
            if latest == nil, from != nil { throw DMKeyError.serverBehind }
            guard let latest, let from else { throw DMKeyError.locked }
            sealedHere = present(latest.deviceKeys[state.deviceId])
            if try await diverged(latest, from) {
                throw goneBack(from.ring, Keys.wireKeyId(latest.publicKey)) ? DMKeyError.serverBehind : DMKeyError.backupUntrusted
            }
            let start = walkFrom(latest, from)
            let caught = try await catchUp(latest, start, member: true)
            if caught.state == .excluded {
                keysReplaced(caught.walk.replaced)
                throw DMKeyError.locked
            }
            noteWalk(caught.walk)
            if caught.state == .gap { throw DMKeyError.backupUntrusted }
            if caught.state == .untrusted { raise(.untrustedBackup) }
            let adopted = caught.trusted.version > start.version ? try await adoptVersion(caught.trusted) : caught.trusted
            if (removeDevices ?? []).isEmpty, !lostRemovals(latest, adopted.ring).isEmpty {
                await noteLostRemoval(latest, adopted, checked: caught.state == .current)
                throw DMKeyError.removalLost
            }
            let base = try await checkRing(adopted.ring)
            var buildFrom = caught.trusted
            buildFrom.ring = base
            let next = try await build(buildFrom, latest)
            var quiet = base.contacts
            for id in state.contacts.keys {
                if let theirs = caught.trusted.ring.contacts[id] { quiet[id] = theirs } else { quiet[id] = nil }
            }
            let served = caught.state == .current ? openWith(latest, caught.trusted.backupKey) : nil
            let stale = served.map { served in
                base.contacts.contains { id, kept in
                    if let theirs = served.contacts[id] { return theirs.keyId != kept.keyId && JS.less(theirs.seenAt, kept.seenAt) }
                    return state.contacts[id] == nil
                }
            } ?? false
            let servedKeys = served.map { Set($0.keys.compactMap { try? Rings.storedKeyId($0) }) }
            let dropped = servedKeys.map { keys in
                next.ring.keys.contains { key in (try? Rings.storedKeyId(key)).map { !keys.contains($0) } ?? true }
            } ?? false
            // And so is one with an entry for someone that doesn't name its own key.
            let planted = served.map { Rings.withoutPlanted($0.contacts).planted } ?? false
            let sealedNow = present(latest.deviceKeys[state.deviceId])
            var compared = caught.trusted.ring
            compared.contacts = quiet
            if skipIfSame, caught.state == .current, !caught.walk.tampered, !stale, !dropped, !planted, sealedNow, next.ring.json == compared.json {
                try await useRing(withPending(base), .ready)
                return
            }
            let latestSeals = latest.deviceKeys
            var options = WriteOptions(grant: grant, removeDevices: removeDevices, replacing: caught.trusted.backupKey)
            options.sealFor = { present(latestSeals[$0.id]) }
            if try await put(latest.version, next, options) { return }
        }
        throw DMKeyError.message("Your key backup kept changing. Try again.")
    }

    /// Like write(), for a ring that replaces whatever the latest version holds (setting up, starting over).
    func writeOver(_ build: (KeyBackup?) async throws -> Written, grant: String?, signOutOthers: Bool = false) async throws {
        if readOnly { throw DMKeyError.message("This reader writes nothing") }
        for _ in 0..<Self.writeAttempts {
            let latest = try await api.getKeyBackup(version: nil)
            var options = WriteOptions(grant: grant)
            options.signOutOthers = signOutOthers
            if try await put(latest?.version ?? 0, try await build(latest), options) { return }
        }
        throw DMKeyError.message("Your key backup kept changing. Try again.")
    }

    /// Signs and sends one version; false when another was written first (409).
    func put(_ expected: Int, _ nextIn: Written, _ options: WriteOptions) async throws -> Bool {
        try await claimedNow()
        // No entry that doesn't name its own key is written, whatever built the ring (one merged in
        // from a version it opened, say): a computer joining from the version would find it there.
        var next = nextIn
        let (sound, planted) = Rings.withoutPlanted(next.ring.contacts)
        if planted {
            next.ring.contacts = sound
            raise(.tampered)
        }
        let deviceId = state.deviceId
        let version = expected + 1
        let current = try findKey(next.ring, next.ring.current)
        let currentIndex = next.ring.keys.firstIndex { (try? Rings.storedKeyId($0)) == next.ring.current }
        var deviceKeys: [String: String] = [:]
        for device in next.ring.devices {
            if let sealFor = options.sealFor, device.id != deviceId, !sealFor(device) { continue }
            deviceKeys[device.id] = try Rings.sealForDevice(next.backupKey, deviceId: device.id, publicKey: device.publicKey, userId, version)
        }
        let publicKey = Keys.toWire(current.publicKey)
        let data = try Rings.sealRing(next.ring, next.backupKey, version)
        let signature = try Versions.sign(VersionContent(userId: userId, version: version, writer: deviceId, publicKey: publicKey,
                                                         sealedKey: next.sealedKey, deviceKeys: deviceKeys, data: data),
                                          try state.signingKey.signing)
        let fields = Versions.writeFields(next.backupKey, replacing: options.replacing, userId)
        let past = next.ring.keys.enumerated().filter { $0.offset != currentIndex }.map { Keys.toWire($0.element.publicKey) }
        let write = KeyBackupWrite(
            expectedVersion: expected, publicKey: publicKey, sealedKey: next.sealedKey, deviceKeys: deviceKeys, data: data,
            pastPublicKeys: past, writer: deviceId, signature: signature,
            removeDevices: (options.removeDevices ?? []).isEmpty ? nil : options.removeDevices,
            signOutOthers: options.signOutOthers ? true : nil,
            writeVerifier: fields.writeVerifier, writeProof: fields.writeProof
        )
        var createdAt: String?
        do {
            createdAt = try await api.putKeyBackup(write, grant: options.grant).createdAt
        } catch {
            if statusOf(error) == 409 { return false }
            if wantsApproval(error) { throw DMKeyError.approvalNeeded }
            // The answer may be what got lost: the version may be there all the same.
            let landed = (try? await api.getKeyBackup(version: nil)).flatMap { $0 }.flatMap { $0.version == version && $0.data == data ? $0 : nil }
            guard let landed else { throw error }
            createdAt = landed.createdAt
        }
        writtenAt = createdAt
        if let before = state.ring?.current, before != next.ring.current { keysReplaced([before: createdAt ?? Rings.nowIso()]) }
        let adopted = try await adoptVersion(Trusted(ring: next.ring, backupKey: next.backupKey, sealedKey: next.sealedKey, version: version,
                                                     data: data, createdAt: createdAt))
        serverCurrent = next.ring.current
        sealedHere = present(deviceKeys[state.deviceId])
        try await useRing(withPending(adopted.ring), .ready)
        return true
    }

    /// Writes what this phone has that the ring lacks.
    func sync() async throws {
        guard !readOnly else { return }
        try await serial {
            guard await self.mode == .ready, await self.local?.backupKey != nil else { return }
            try await self.write({ base, _ in
                var next = base.written
                next.ring = try await self.withThisDevice(self.mergeLocal(base.ring))
                return next
            }, skipIfSame: true)
        }
    }

    // MARK: Setting up, unlocking, starting over

    /// The account key setting up will use, chosen now: the key this phone already uses if the
    /// account has used it, else a new one. Its id, for the approval.
    public func prepareSetup() async throws -> String {
        if pendingKey == nil {
            try requireStarted()
            guard mode == .unset, let install = state.installKey else { throw DMKeyError.message("This account is already set up") }
            let installId = try Rings.storedKeyId(install)
            let history = try await api.getPublicKeys(userId)
            let used = history.keys.compactMap { Keys.wireKeyId($0.publicKey) }
            pendingKey = used.contains(installId) ? install : Rings.newStoredKey()
        }
        return try Rings.storedKeyId(pendingKey!)
    }

    public func setUp(vaultKey: String, grant: String?) async throws {
        try await serial {
            try await self.setUpNow(vaultKey, grant)
        }
    }

    private func setUpNow(_ vaultKey: String, _ grant: String?) async throws {
        try requireStarted()
        guard mode == .unset, state.installKey != nil else { throw DMKeyError.message("This account is already set up") }
        _ = try await prepareSetup()
        let account = pendingKey!
        let backupKey = Bytes.random(32)
        let sealedKey = try VaultSeal.seal(backupKey, vaultKey, userId)
        do {
            try await writeOver({ latest in
                if latest != nil { throw DMKeyError.alreadySetUp }
                let ring = self.mergeLocal(Rings.emptyRing(self.userId, account, try Rings.storedKeyId(account)), [])
                return Written(ring: try await self.withThisDevice(ring), backupKey: backupKey, sealedKey: sealedKey)
            }, grant: grant)
            pendingKey = nil
        } catch {
            if error as? DMKeyError == .alreadySetUp { try await startNow() }
            throw error
        }
        touch()
    }

    /// Unlocks this phone with the account's vault key (opened with the password) and adds it to the account.
    public func unlock(vaultKey: String) async throws -> UnlockResult {
        try await serial { try await self.unlockWith(vaultKey, rotating: nil) }
    }

    /// Unlocks as unlock() does where that answers `stale`: joins the line by a rotation, approved
    /// by `grant`. The vault key the new backup key is sealed with; nil where it joined without it.
    public func rejoin(vaultKey: String, grant: String) async throws -> String? {
        try await serial {
            var result: UnlockResult?
            for attempt in 0..<Self.writeAttempts where result == nil {
                do {
                    result = try await self.unlockWith(vaultKey, rotating: grant)
                } catch DMKeyError.rejoinRaced where attempt < Self.writeAttempts - 1 {
                    result = nil
                }
            }
            guard let result, result.ok else {
                throw DMKeyError.message("This phone couldn't bring its keys into your account's backup. Try again.")
            }
            guard result == .rotated else { return nil }
            guard let vault = await self.pendingVault else { throw DMKeyError.message("Something went wrong. Try again.") }
            await self.clearPending()
            return vault
        }
    }

    func clearPending() {
        pendingKey = nil
        pendingVault = nil
    }

    /// Whether joining `latest` with `vaultKey` would seal this phone's keys on a line it can't vouch for.
    func offOwnLine(_ latest: KeyBackup, _ vaultKey: String) async throws -> Bool {
        for seal in state.retiredSeals ?? [] where VaultSeal.isVaultSeal(seal) && VaultSeal.opens(seal, vaultKey, userId) { return true }
        if state.ring == nil || state.backupKey == nil || state.version == 0 { return false }
        guard let mine = try await trustedVersion() else { return false }
        return try await diverged(latest, mine)
    }

    func unlockWith(_ vaultKey: String, rotating: String?) async throws -> UnlockResult {
        guard DMMessageCrypto.matches(try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{43}\\z"), vaultKey) else { return .failed(.format, replacedAt: nil) }
        try requireStarted()
        guard let latest = try await api.getKeyBackup(version: nil) else { return .failed(.mismatch, replacedAt: nil) }
        let versions = try await api.listKeyBackups()
        for v in versions {
            guard let backupKey = try? VaultSeal.open(v.sealedKey, vaultKey, userId) else { continue }
            let backup = v.version == latest.version ? latest : try await fetchVersion(v.version)
            guard let backup, let ring = openWith(backup, backupKey), listsItsSeals(ring, backup) else { continue }
            let caught = try await catchUp(latest, Trusted(ring: ring, backupKey: backupKey, sealedKey: backup.sealedKey, version: v.version,
                                                           data: backup.data, createdAt: backup.createdAt), member: false, opened: backup)
            let current = try findKey(caught.trusted.ring, caught.trusted.ring.current)
            let replacedAt = local?.replacedKeys?[caught.trusted.ring.current]
            if caught.state == .excluded || caught.state == .gap || Keys.toWire(current.publicKey) != latest.publicKey || replacedAt != nil {
                return .failed(.older, replacedAt: caught.replacedAt ?? replacedAt)
            }
            if try await offOwnLine(latest, vaultKey), lostRemovals(latest, caught.trusted.ring).isEmpty {
                guard let rotating else { return .failed(.stale, replacedAt: nil) }
                try await joinRotating(caught, rotating)
                return .rotated
            }
            try await joinFrom(caught)
            return .ok
        }
        return .failed(.mismatch, replacedAt: nil)
    }

    /// Joins `caught`'s line in one approved rotation (account.ts joinRotating).
    func joinRotating(_ caught: CaughtUp, _ grant: String) async throws {
        let trusted = caught.trusted
        if !lostRemovals(caught.latest, trusted.ring).isEmpty { throw DMKeyError.removalLost }
        if trusted.ring.removedDevices.contains(where: { same($0, state.deviceId) }) { comeBackAsNew() }
        noteWalk(caught.walk)
        var emptied = trusted.ring
        emptied.keys = []
        let held = heldKeyIds(emptied)
        let entering = trusted.ring.keys.compactMap { try? Rings.storedKeyId($0) }.filter { !held.contains($0) }
        let account = pendingKey ?? Rings.newStoredKey()
        pendingKey = account
        if pendingVault == nil { pendingVault = newVaultKey() }
        let vaultKey = pendingVault!
        let backupKey = Bytes.random(32)
        let sealedKey = try VaultSeal.seal(backupKey, vaultKey, userId)
        firstLook = caught.walk.firstLook
        let base: Ring
        do {
            base = try await checkRing(trusted.ring)
            firstLook = false
        } catch {
            firstLook = false
            throw error
        }
        var merged = Rings.addKeys(mergeLocal(base, [ring, local?.ring, trusted.ring]), [account])
        merged.current = try Rings.storedKeyId(account)
        let next = try await withThisDevice(merged)
        let latestSeals = caught.latest.deviceKeys
        var options = WriteOptions(grant: grant, replacing: trusted.backupKey)
        options.sealFor = { present(latestSeals[$0.id]) }
        guard try await put(caught.latest.version, Written(ring: next, backupKey: backupKey, sealedKey: sealedKey), options) else {
            throw DMKeyError.rejoinRaced
        }
        let at = writtenAt ?? Rings.nowIso()
        keysReplaced(Dictionary(entering.map { ($0, at) }, uniquingKeysWith: { first, _ in first }))
        try save()
        touch()
    }

    /// Joins the account from a version it trusts: it writes itself in.
    func joinFrom(_ caught: CaughtUp) async throws {
        let trusted = caught.trusted
        if trusted.ring.removedDevices.contains(where: { same($0, state.deviceId) }) { comeBackAsNew() }
        let deviceId = state.deviceId
        let inAccount = trusted.ring.devices.contains { same($0.id, deviceId) }
        noteWalk(caught.walk)
        firstLook = caught.walk.firstLook
        let adopted: Trusted
        do {
            adopted = try await adoptVersion(trusted)
            firstLook = false
        } catch {
            firstLook = false
            throw error
        }
        do {
            try await write({ base, _ in
                var next = base.written
                next.ring = try await self.withThisDevice(self.mergeLocal(base.ring))
                return next
            })
        } catch {
            if !inAccount { throw error }
            try await useRing(withPending(adopted.ring), .ready)
        }
        touch()
    }

    /// Makes the new account key and vault key the next key change will use, and gives the key's id.
    public func prepareKeyChange() -> String {
        if pendingKey == nil { pendingKey = Rings.newStoredKey() }
        if pendingVault == nil { pendingVault = newVaultKey() }
        return (try? Rings.storedKeyId(pendingKey!)) ?? ""
    }

    /// The new vault key the prepared key change seals with, or nil.
    public var preparedVaultKey: String? { pendingVault }

    /// Whether the server's latest version is sealed with `vaultKey` (and isn't older than the one trusted here).
    public func sealedWith(_ vaultKey: String) async throws -> Bool {
        guard let latest = try await api.getKeyBackup(version: nil), latest.version >= (local?.version ?? 0) else { return false }
        return VaultSeal.opens(latest.sealedKey, vaultKey, userId)
    }

    /// Whether `vaultKey` opens a seal this phone had or moved on from, or a version the server still lists.
    func oldVault(_ vaultKey: String) async -> Bool {
        let opens = { (seal: String?) in seal.map { VaultSeal.isVaultSeal($0) && VaultSeal.opens($0, vaultKey, self.userId) } ?? false }
        for seal in [local?.sealedKey] + (local?.retiredSeals ?? []).map(Optional.some) where opens(seal) { return true }
        let versions = (try? await api.listKeyBackups()) ?? []
        return versions.contains { opens($0.sealedKey) }
    }

    /// A new account key, backup key and vault key, every computer kept (after a password changed or reset).
    public func rotateKey(grant: String?) async throws -> String {
        try await serial { try await self.rotateNow(grant) }
    }

    private func rotateNow(_ grant: String?) async throws -> String {
        try requireStarted()
        let account = pendingKey ?? Rings.newStoredKey()
        if pendingVault == nil { pendingVault = newVaultKey() }
        let vaultKey = pendingVault!
        let backupKey = Bytes.random(32)
        let sealedKey = try VaultSeal.seal(backupKey, vaultKey, userId)
        try await write({ base, _ in
            var ring = Rings.addKeys(self.mergeLocal(base.ring), [account])
            ring.current = try Rings.storedKeyId(account)
            return Written(ring: ring, backupKey: backupKey, sealedKey: sealedKey)
        }, grant: grant)
        clearPending()
        return vaultKey
    }

    /// Starts over, for a phone that can't open the account's keys. The vault key the new backup key is sealed with.
    public func startOver(grant: String?) async throws -> String {
        try await serial { try await self.startOverNow(grant) }
    }

    private func startOverNow(_ grant: String?) async throws -> String {
        try requireStarted()
        try await claimedNow()
        if mode != .locked, !(try await cantOpenServer()) { throw DMKeyError.message("Only a phone that can't open the backup starts over") }
        let account = pendingKey ?? Rings.newStoredKey()
        if pendingVault == nil { pendingVault = newVaultKey() }
        let vaultKey = pendingVault!
        let backupKey = Bytes.random(32)
        let sealedKey = try VaultSeal.seal(backupKey, vaultKey, userId)
        var replaced: String?
        try await writeOver({ latest in
            replaced = latest.flatMap { Keys.wireKeyId($0.publicKey) }
            var ring = self.mergeLocal(Rings.emptyRing(self.userId, account, try Rings.storedKeyId(account)), [self.state.ring])
            ring.removedDevices = self.removedHere() + ring.removedDevices
            ring.devices = []
            return Written(ring: try await self.withThisDevice(ring), backupKey: backupKey, sealedKey: sealedKey)
        }, grant: grant, signOutOthers: true)
        if let replaced, replaced != (try Rings.storedKeyId(account)) { keysReplaced([replaced: writtenAt ?? Rings.nowIso()]) }
        clearPending()
        try save()
        touch()
        return vaultKey
    }

    /// Whether none of the backup keys this phone holds opens the server's latest version.
    func cantOpenServer() async throws -> Bool {
        guard let latest = try await api.getKeyBackup(version: nil) else { return false }
        for key in [state.backupKey] + (state.previousBackupKeys ?? []).map(Optional.some) {
            if let key, openWith(latest, try Base64.decode(key)) != nil { return false }
        }
        return true
    }

    /// What putting this phone's version back on a server gone behind needs approved: nil when none.
    public func restoreChange() async throws -> KeyChange? {
        try requireStarted()
        let latest = try await api.getKeyBackup(version: nil)
        let from = try await trustedVersion()
        if let from, exposure(from.ring.current) != nil { return nil }
        if latest == nil, let from { return KeyChange(action: .setup, keyId: from.ring.current) }
        guard let latest, let from, try await diverged(latest, from) else { return nil }
        let serverKey = Keys.wireKeyId(latest.publicKey)
        if serverKey == from.ring.current || !goneBack(from.ring, serverKey) { return nil }
        if let removing = lostRemovals(latest, from.ring).first { return KeyChange(action: .remove, deviceId: removing, keyId: from.ring.current) }
        return KeyChange(action: .startOver, keyId: from.ring.current)
    }

    /// Takes in a computer outside a walk (Put mine back), and announces it.
    func takeIn(_ d: RingDevice) {
        if state.knownDevices?[d.id] != nil { return }
        var known = state.knownDevices ?? [:]
        known[d.id] = KnownDevice(publicKey: d.publicKey, signingKey: d.signingKey, proof: d.proof, takenAt: Rings.nowIso())
        state.knownDevices = known
        if same(d.id, state.deviceId) { return }
        joined.append(JoinedDevice(id: d.id, name: d.name, platform: d.platform))
        state.announced = joined
        changed()
    }

    /// Computers `ring` removed that the server's `latest` version still seals for.
    func lostRemovals(_ latest: KeyBackup, _ ring: Ring) -> [String] {
        unique(ring.removedDevices + removedHere()).filter { present(latest.deviceKeys[$0]) }
    }

    /// Puts the version this phone trusts back on a server that has gone behind.
    public func restoreServer(grant: String?) async throws {
        try await serial { _ = try await self.putBack(grant, nil) }
    }

    /// restoreServer's work; with `removal`, the version goes back without that computer.
    func putBack(_ grant: String?, _ removal: Removal?) async throws -> RingDevice? {
        try requireStarted()
        let latest = try await api.getKeyBackup(version: nil)
        guard let from = try await trustedVersion() else { throw DMKeyError.locked }
        if removal == nil, let exposed = exposure(from.ring.current) {
            lostRemoval = exposed
            alert = .removalLost
            changed()
            throw DMKeyError.removalLost
        }
        guard let latest else {
            if removal != nil { throw DMKeyError.serverBehind }
            let ring = try await withThisDevice(mergeLocal(try await checkRing(from.ring)))
            guard try await put(0, Written(ring: ring, backupKey: from.backupKey, sealedKey: from.sealedKey), WriteOptions(grant: grant)) else {
                throw DMKeyError.message("Your key backup changed meanwhile. Try again.")
            }
            serverBehind = false
            if alert == .serverBehind { alert = nil }
            changed()
            return nil
        }
        if !(try await diverged(latest, from)) {
            if removal != nil { throw DMKeyError.message("Your key backup changed meanwhile. Try again.") }
            serverBehind = false
            if alert == .serverBehind { alert = nil }
            changed()
            return nil
        }
        let serverKey = Keys.wireKeyId(latest.publicKey)
        if !goneBack(from.ring, serverKey) { throw DMKeyError.cantPutBack }
        let sameKey = serverKey == from.ring.current
        let removing = removal.map { [$0.deviceId] } ?? (sameKey ? [] : Array(lostRemovals(latest, from.ring).prefix(1)))
        let base = try await checkRing(from.ring)
        var listed = base.devices
        let latestSeals = latest.deviceKeys
        let deviceId = state.deviceId
        var handed: Data?
        if let sealed = latest.deviceKeys[deviceId], !sealed.isEmpty, let devicePrivate = try? state.deviceKey.agreement {
            handed = try? Rings.openForDevice(sealed, devicePrivate, userId, deviceId, latest.version)
        }
        var held: Data?
        var theirs: Ring?
        let candidates = [from.backupKey] + (try (state.previousBackupKeys ?? []).reversed().map { try Base64.decode($0) }) + (handed.map { [$0] } ?? [])
        for key in candidates {
            theirs = openWith(latest, key)
            if theirs != nil {
                held = key
                break
            }
        }
        if held == nil, sameKey, removal == nil { throw DMKeyError.cantPutBack }
        if let theirs, sameKey {
            let wroteItselfIn = ownVersionFinder()
            let removed = removedHere()
            for d in theirs.devices {
                if !present(latest.deviceKeys[d.id]) || listed.contains(where: { same($0.id, d.id) }) || removed.contains(where: { same($0, d.id) }) || same(d.id, removal?.deviceId) { continue }
                if !(await wroteItselfIn(d)) { continue }
                listed.append(d)
                takeIn(d)
            }
        }
        if let theirs {
            let heldIds = heldKeyIds(from.ring)
            let sending = try removal.map { try Rings.storedKeyId($0.account) } ?? from.ring.current
            var entered: [String: String] = [:]
            for key in theirs.keys {
                if let id = try? Rings.storedKeyId(key), !heldIds.contains(id), id != sending { entered[id] = latest.createdAt }
            }
            keysReplaced(entered)
        }
        var listedBase = base
        listedBase.devices = listed
        var theirsNoRemovals = theirs
        theirsNoRemovals?.removedDevices = []
        let ring = try await withThisDevice(mergeLocal(listedBase, [self.ring, local?.ring, theirsNoRemovals]))
        let entry = removal.flatMap { r in ((theirs?.devices ?? []) + from.ring.devices + (local?.ring?.devices ?? [])).first { same($0.id, r.deviceId) } }
        let next: Written
        if let removal {
            next = Written(ring: try withoutDevice(await takeOverEntries(ring, removal.deviceId), removal.account, removal.deviceId),
                           backupKey: removal.backupKey, sealedKey: removal.sealedKey)
        } else {
            next = Written(ring: ring, backupKey: from.backupKey, sealedKey: from.sealedKey)
        }
        var options = WriteOptions(grant: grant, removeDevices: removing, replacing: held ?? from.backupKey)
        options.signOutOthers = !sameKey && removing.isEmpty
        options.sealFor = { present(latestSeals[$0.id]) }
        guard try await put(latest.version, next, options) else { throw DMKeyError.message("Your key backup changed meanwhile. Try again.") }
        serverBehind = false
        if alert == .serverBehind || (removal != nil && alert == .removalLost) { alert = nil }
        if removal != nil { lostRemoval = nil }
        changed()
        return entry
    }

    /// `ring` under `account` as its current key, without computer `deviceId`, which stays removed.
    func withoutDevice(_ ring: Ring, _ account: StoredKey, _ deviceId: String) throws -> Ring {
        var keyed = Rings.addKeys(ring, [account])
        keyed.current = try Rings.storedKeyId(account)
        keyed.devices = keyed.devices.filter { $0.id != deviceId }
        keyed.removedDevices = unique(keyed.removedDevices + [deviceId])
        return keyed
    }

    /// Whether the version this phone trusts is sealed with a 0.7 recovery key rather than the vault.
    public var onRecoveryKey: Bool {
        guard mode == .ready, let sealed = local?.sealedKey else { return false }
        return !VaultSeal.isVaultSeal(sealed)
    }

    /// Brings this phone's keys under the vault key `vaultKey`, on a phone that holds them (account.ts anchor).
    public func anchor(vaultKey: String) async throws -> Bool {
        try await serial { try await self.anchorNow(vaultKey) }
    }

    private func anchorNow(_ vaultKey: String) async throws -> Bool {
        guard mode == .ready, local?.backupKey != nil else { return false }
        let latest = try await api.getKeyBackup(version: nil)
        if let latest, VaultSeal.opens(latest.sealedKey, vaultKey, userId) {
            if latest.version <= state.version { return false }
            let joined = try await unlockWith(vaultKey, rotating: nil)
            if case .failed(.stale, _) = joined { throw DMKeyError.rejoinNeeded }
            if !joined.ok { throw DMKeyError.message("This phone couldn't bring its keys into your account's newest backup.") }
            return true
        }
        guard onRecoveryKey, let latest, !VaultSeal.isVaultSeal(latest.sealedKey) else { return false }
        if await oldVault(vaultKey) { return false }
        let backupKey = Bytes.random(32)
        let sealedKey = try VaultSeal.seal(backupKey, vaultKey, userId)
        do {
            try await write({ base, served in
                if VaultSeal.isVaultSeal(served.sealedKey) { throw DMKeyError.notMoving }
                return Written(ring: self.mergeLocal(base.ring), backupKey: backupKey, sealedKey: sealedKey)
            })
        } catch DMKeyError.notMoving {
            return false
        }
        return true
    }

    /// Removes a computer: a new account key, backup key and vault key. The vault key the new backup key is sealed with.
    public func removeDevice(_ deviceId: String, grant: String?) async throws -> String {
        try await serial { try await self.removeNow(deviceId, grant) }
    }

    private func removeNow(_ deviceId: String, _ grant: String?) async throws -> String {
        try requireStarted()
        if deviceId == state.deviceId { throw DMKeyError.message("A phone can't remove itself") }
        let account = pendingKey ?? Rings.newStoredKey()
        if pendingVault == nil { pendingVault = newVaultKey() }
        let vaultKey = pendingVault!
        let backupKey = Bytes.random(32)
        let sealedKey = try VaultSeal.seal(backupKey, vaultKey, userId)
        var removed: RingDevice?
        do {
            try await write({ base, _ in
                removed = base.ring.devices.first { same($0.id, deviceId) }
                let ring = await self.takeOverEntries(self.mergeLocal(base.ring), deviceId)
                return Written(ring: try self.withoutDevice(ring, account, deviceId), backupKey: backupKey, sealedKey: sealedKey)
            }, grant: grant, removeDevices: [deviceId])
        } catch DMKeyError.serverBehind {
            removed = try await putBack(grant, Removal(deviceId: deviceId, account: account, backupKey: backupKey, sealedKey: sealedKey))
        }
        clearPending()
        if let removed { noteJoinedWhile(removed) }
        return vaultKey
    }

    /// After `removed` is removed: the computers still in the account that joined while it was in.
    func noteJoinedWhile(_ removed: RingDevice) {
        let known = state.knownDevices ?? [:]
        let at = { (d: RingDevice) in known[d.id]?.takenAt ?? "" }
        let after = { (d: RingDevice) -> Bool in
            if JS.less(at(removed), at(d)) { return true }
            guard at(d) == at(removed), let mine = d.addedAt, let theirs = removed.addedAt else { return false }
            return JS.less(theirs, mine)
        }
        let deviceId = state.deviceId
        let devices = (ring?.devices ?? []).filter { $0.id != deviceId && after($0) }.map { JoinedDevice(id: $0.id, name: $0.name, platform: $0.platform) }
        joinedWhile = devices.isEmpty ? nil : JoinedWhile(removed: removed.name, devices: devices)
        state.joinedWhile = joinedWhile
        try? save()
        changed()
    }

    /// A new backup version was written (dm_key_backup_changed).
    public func backupChanged(_ version: Int) async throws {
        if let local, mode == .ready, version <= local.version, !serverBehind, alert != .untrustedBackup { return }
        try await start()
    }

    /// The person saw the alert.
    public func dismissAlert() {
        alert = nil
        if local != nil {
            state.alert = nil
            try? save()
        }
        changed()
    }
}
