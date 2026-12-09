import CryptoKit
import FluxProtocol
import Foundation

// One signed-in account's DM keys on this phone: src/lib/dm-keys/account.ts, ported rule for rule
// (docs/E2EE.md, "Direct messages"). The method names are the desktop's, and each keeps the desktop's
// order of steps. An actor: between two awaits nothing else runs, as between two awaits in the
// desktop's single-threaded page; operations the desktop runs one at a time (`serial`) are queued
// here the same way.
//
// Modes:
// - legacy: the server predates key backups (404 on them).
// - unset: the account has no key backup yet.
// - ready: the account has a backup and this phone holds a ring it trusts.
// - locked: the account has a backup this phone can't open (new, cleared, removed). It reads what
//   its own keys open and can't send until the person enters the password here.

public actor DMKeyAccount {
    public nonisolated let userId: String
    let api: any DMKeysAPI
    let store: any DMKeyStore
    let device: @Sendable () async -> DeviceInfo
    /// Something the screens show changed.
    let changed: @Sendable () -> Void
    /// The notification extension's reader: it reads what the app keeps and never writes, saves,
    /// claims a session or syncs.
    public nonisolated let readOnly: Bool

    public internal(set) var mode: DMKeyMode = .starting
    var local: LocalAccount?
    /// The ring in use: the newest trusted version's, with what this phone hasn't written into one yet.
    var ring: Ring?
    public internal(set) var notices: [String: KeyNotice] = [:]
    /// A newer backup version this phone couldn't trust, kept until dismissed; or the server's
    /// trouble (server-behind, removal-lost).
    public internal(set) var alert: BackupAlert?
    public internal(set) var lostRemoval: Exposure?
    public internal(set) var serverBehind = false
    public internal(set) var joined: [JoinedDevice] = []
    public internal(set) var joinedWhile: JoinedWhile?
    var mine: [Mine] = []
    var sendKey: Mine?
    /// The id of the account's current key in the server's latest version, once set up.
    var serverCurrent: String?
    /// This phone's claim on its session, made on each start; writes wait for it.
    var claimed: Task<Void, Never>?
    var claimRefused = false
    /// The new account key and vault key the next key change uses, made before its approval names it.
    var pendingKey: StoredKey?
    var pendingVault: String?
    var theirsCache: [String: Task<Theirs, Error>] = [:]
    /// People whose keys were fetched before this phone's latest start: fetched again before sending.
    var stale: Set<String> = []
    /// A computer joining is taking its first look at the account (checkRing: the account's entries win).
    var firstLook = false
    /// Whether the server's latest version seals this phone (or there is none): else it sends nothing.
    var sealedHere = true
    /// When the server took the version this phone last wrote, by the server's clock.
    var writtenAt: String?
    var sharesDone: [String: Set<String>] = [:]
    var sharesRunning: [String: Task<Bool, Error>] = [:]
    var sharesNext: [String: Task<Bool, Error>] = [:]
    var sharesTickets: [UUID: Task<Bool, Error>] = [:]
    var refetching: [String: Task<Theirs, Error>] = [:]
    var conversations: [String: (userId: String, task: Task<Conversation, Error>)] = [:]
    /// The key each person's safety code was last shown for: what accepting their key means.
    var shown: [String: String] = [:]
    var queue: Task<Void, Never>?

    static let writeAttempts = 5
    /// How soon a message no key opens may fetch the sender's keys again.
    static let refetchAfterMs: Double = 10_000
    /// Keys of someone's history tried on a message: the most recently seen.
    static let maxTheirKeys = 64
    /// Ids of someone's keys counted for them here (local.contactKeys), the newest.
    static let maxCounted = 256
    /// Ids of someone's keys this phone saw them move on from (local.movedOn), the newest.
    static let maxMovedOn = 128
    /// Backup keys a phone keeps from before its current one.
    static let keptBackupKeys = 8
    /// Seals of versions a phone moved on from that it keeps.
    static let retiredSealsKept = 16

    public init(userId: String, api: any DMKeysAPI, store: any DMKeyStore, device: @escaping @Sendable () async -> DeviceInfo,
                readOnly: Bool = false, changed: @escaping @Sendable () -> Void = {}) {
        self.userId = userId
        self.api = api
        self.store = store
        self.device = device
        self.readOnly = readOnly
        self.changed = changed
    }

    /// Operations that read and write the account's state run one at a time.
    func serial<T: Sendable>(_ run: @escaping @Sendable () async throws -> T) async throws -> T {
        let previous = queue
        let task = Task { () async throws -> T in
            await previous?.value
            return try await run()
        }
        queue = Task { _ = try? await task.value }
        return try await task.value
    }

    var state: LocalAccount {
        get { local! }
        set { local = newValue }
    }

    func requireStarted() throws {
        if local == nil { throw DMKeyError.message("DM keys not started") }
    }

    func save() throws {
        guard let local, !readOnly else { return }
        try store.save(local)
    }

    /// The state the screens show.
    public func snapshot() -> DMKeySnapshot {
        DMKeySnapshot(mode: mode, notices: notices, alert: alert, joined: joined, joinedWhile: joinedWhile, lostRemoval: lostRemoval,
                      serverBehind: serverBehind, onRecoveryKey: onRecoveryKey, deviceId: local?.deviceId)
    }

    /// The record this phone keeps, made on first use (loadAccount).
    func loadAccount() throws -> LocalAccount {
        if let stored = try store.load(userId) { return stored }
        let fresh = LocalAccount.fresh(userId)
        if !readOnly { try store.save(fresh) }
        return fresh
    }

    // MARK: - Starting

    /// On every gateway connection: works out the mode from the server and this phone.
    public func start() async throws {
        if readOnly { throw DMKeyError.message("This reader doesn't start from the server") }
        try await serial { try await self.startNow() }
    }

    /// The notification extension's start: what the app keeps, without asking the server anything.
    /// A phone that trusts a ring reads with it, else with its own keys only (as locked).
    public func startOffline() async {
        guard let stored = try? store.load(userId) else { return }
        local = stored
        joined = stored.announced ?? []
        try? await carryOn()
    }

    func startNow() async throws {
        // Each (re)connect starts here: people's keys are fetched again before anything is sent to them.
        for id in theirsCache.keys { stale.insert(id) }
        let previous = local
        var loaded = try loadAccount()
        if let previous {
            loaded.contacts = Rings.mergeContacts(loaded.contacts, previous.contacts)
            loaded.conversationKeys = Rings.mergeConversationKeys(loaded.conversationKeys, previous.conversationKeys)
        }
        local = loaded
        joined = loaded.announced ?? joined
        joinedWhile = loaded.joinedWhile ?? joinedWhile
        if let kept = loaded.alert, alert != .serverBehind { alert = kept }
        touch()
        let latest: KeyBackup?
        do {
            latest = try await api.getKeyBackup(version: nil)
        } catch {
            if statusOf(error) == 404 { return try await startOnOldServer() }
            return try await carryOn()
        }
        serverCurrent = latest.flatMap { Keys.wireKeyId($0.publicKey) }
        sealedHere = latest.map { present($0.deviceKeys[state.deviceId]) } ?? true
        if latest == nil, state.ring != nil, state.backupKey != nil {
            serverBehind = true
            alert = .serverBehind
            changed()
            return try await carryOn()
        }
        guard let latest else {
            return state.ring != nil ? try await carryOn() : try await startUnset()
        }
        _ = try claimInstallKey(make: false)
        guard let from = try await trustedVersion() else { return try await lock() }
        let diverged = try await self.diverged(latest, from)
        serverBehind = diverged && goneBack(from.ring, serverCurrent)
        let deviceId = state.deviceId
        let listed = { (ring: Ring) in ring.devices.contains { same($0.id, deviceId) } || self.exposure(ring.current) != nil }
        if !listed(from.ring) { return try await lock() }
        if diverged {
            let exposed = serverBehind ? exposure(from.ring.current) : nil
            if let exposed {
                lostRemoval = exposed
                alert = .removalLost
            } else if serverBehind {
                alert = .serverBehind
            } else {
                raise(.untrustedBackup)
            }
            changed()
            return try await useRing(withPending(from.ring), .ready)
        }
        if alert == .serverBehind { alert = nil }
        let start = walkFrom(latest, from)
        let caught = try await catchUp(latest, start, member: true)
        if caught.state == .excluded {
            keysReplaced(caught.walk.replaced)
            try? save()
            return try await lock()
        }
        noteWalk(caught.walk)
        let trusted = caught.trusted.version > start.version ? try await adoptVersion(caught.trusted) : caught.trusted
        if !listed(trusted.ring) { return try await lock() }
        if caught.state != .current {
            raise(.untrustedBackup)
        } else if alert == .untrustedBackup, latest.version <= (state.untrustedSince ?? -1) {
            dismissAlert()
        }
        if caught.state == .current { await noteLostRemoval(latest, trusted) }
        try await useRing(withPending(trusted.ring), .ready)
        // Bring in what only this phone has, and write over a version it can't trust.
        do {
            try await write({ base, _ in
                var next = base.written
                next.ring = try await self.withThisDevice(self.mergeLocal(base.ring))
                return next
            }, skipIfSame: true)
        } catch {
            // Kept as it is here; the next start tries again.
        }
        touch()
    }

    /// Whether the server's latest version is off this phone's line of versions.
    func diverged(_ latest: KeyBackup, _ from: Trusted) async throws -> Bool {
        let serverKey = Keys.wireKeyId(latest.publicKey)
        if let serverKey, state.replacedKeys?[serverKey] != nil { return true }
        if latest.version < from.version { return true }
        if let at = from.createdAt, JS.less(latest.createdAt, at) { return true }
        if latest.version == from.version { return !sameVersion(latest) && offLine(latest, from) }
        if state.versionData == nil { return false }
        let ours = try? await fetchVersion(from.version)
        guard let ours else { return false }
        return !sameVersion(ours) && offLine(ours, from)
    }

    /// Whether `other`, the server's version under this phone's number but not its own, is off its line.
    func offLine(_ other: KeyBackup, _ from: Trusted) -> Bool {
        guard let ring = openWith(other, from.backupKey) else { return true }
        return from.ring.devices.contains { d in !ring.devices.contains { same($0.id, d.id) } && !ring.removedDevices.contains { same($0, d.id) } }
    }

    /// Whether a server off this phone's line has gone back (rather than moved on).
    func goneBack(_ ring: Ring, _ serverKey: String?) -> Bool {
        holdsKey(ring, serverKey) || (serverKey.map { state.replacedKeys?[$0] != nil } ?? false)
    }

    /// Whether `latest` is the version this phone trusts, as far as it can tell.
    func sameVersion(_ latest: KeyBackup) -> Bool {
        guard let kept = state.versionData else { return true }
        return dataHash(latest.data) == kept
    }

    func walkFrom(_ latest: KeyBackup, _ from: Trusted) -> Trusted {
        guard latest.version == from.version, !sameVersion(latest) else { return from }
        var earlier = from
        earlier.version = from.version - 1
        return earlier
    }

    /// Whether the server's latest version seals again a computer this one removed.
    func noteLostRemoval(_ latest: KeyBackup, _ trusted: Trusted, checked: Bool = true) async {
        if let id = lostRemovals(latest, trusted.ring).first {
            let listed = openWith(latest, trusted.backupKey)?.devices.first { same($0.id, id) }
            let exposure = Exposure(id: id, name: listed?.name ?? "A computer you removed")
            lostRemoval = exposure
            alert = .removalLost
            let key = Keys.wireKeyId(latest.publicKey)
            if checked, let key, state.exposedKeys?[key] == nil {
                state.exposedKeys = (state.exposedKeys ?? [:]).merging([key: exposure]) { _, new in new }
                try? save()
            }
        } else {
            lostRemoval = self.exposure(trusted.ring.current)
            if lostRemoval != nil {
                alert = .removalLost
            } else if alert == .removalLost {
                alert = nil
            }
        }
        changed()
    }

    /// Raises the backup alert (a tampering one stays over a lesser one), kept until dismissed.
    func raise(_ next: BackupAlert) {
        if next == .untrustedBackup, alert == .tampered { return }
        alert = next
        if local != nil {
            state.alert = next
            if next == .untrustedBackup { state.untrustedSince = state.version }
            try? save()
        }
        changed()
    }

    func holdsKey(_ ring: Ring, _ id: String?) -> Bool {
        guard let id else { return false }
        return ring.keys.contains { (try? Rings.storedKeyId($0)) == id }
    }

    /// Carries on with what this phone has: the ring if it trusts one, else its own key.
    func carryOn() async throws {
        try requireStarted()
        guard let local else { return }
        // The extension's copy for reading has no backup key: the app trusted its ring when it wrote it.
        if let ring = local.ring, local.backupKey != nil || (readOnly && local.reading == true) { return try await useRing(withPending(ring), .ready) }
        if local.ring != nil { return try await lock() }
        if let install = local.installKey { try useKeys([install], send: install, .unset) }
    }

    /// The key backup route is a 404.
    func startOnOldServer() async throws {
        guard let localRing = state.ring else { return try await startLegacy() }
        let ring = withPending(localRing)
        let current = try findKey(ring, ring.current)
        try? await api.setPublicKey(Keys.toWire(current.publicKey))
        var old = false
        do {
            _ = try await api.getPublicKeys(userId)
        } catch {
            old = statusOf(error) == 404
        }
        try await useRing(ring, old ? .legacy : .ready)
    }

    /// As 0.6: the install's key, uploaded on every start.
    func startLegacy() async throws {
        var pair = store.legacyIdentity()
        if pair == nil {
            let made = Keys.newPair()
            if !readOnly { try store.saveLegacyIdentity(made) }
            pair = made
        }
        let key = StoredKey(publicKey: pair!.publicKey, privateKey: pair!.privateKey, addedAt: Rings.nowIso())
        try useKeys([key], send: key, .legacy)
        try? await api.setPublicKey(Keys.toWire(key.publicKey))
    }

    func startUnset() async throws {
        let install = try claimInstallKey(make: true)!
        try useKeys([install] + (state.ring?.keys ?? []), send: install, .unset)
        do {
            try await api.setPublicKey(Keys.toWire(install.publicKey))
        } catch {
            // 409: the account got a backup meanwhile, elsewhere.
            if statusOf(error) == 409 { Task { try? await self.start() } }
        }
    }

    /// This phone's own key for the account: a 0.6 identity it holds (never, on a phone, but for a
    /// server from before key backups), else a new key when `make`.
    @discardableResult
    func claimInstallKey(make: Bool) throws -> StoredKey? {
        if let install = state.installKey { return install }
        var key: StoredKey?
        if store.claimLegacyIdentity(userId) {
            if let pair = store.legacyIdentity() { key = StoredKey(publicKey: pair.publicKey, privateKey: pair.privateKey, addedAt: Rings.nowIso()) }
        } else if state.legacyKey == nil, let pair = store.legacyIdentity() {
            state.legacyKey = StoredKey(publicKey: pair.publicKey, privateKey: pair.privateKey, addedAt: Rings.nowIso())
            try save()
        }
        if key == nil, make { key = Rings.newStoredKey() }
        if let key {
            state.installKey = key
            try save()
        }
        return key
    }

    func lock() async throws {
        try requireStarted()
        guard let local else { return }
        ring = local.ring
        try useKeys((local.ring?.keys ?? []) + (local.installKey.map { [$0] } ?? []), send: nil, .locked)
    }

    /// A removed phone comes back as a new one; its old id stays among the removals it knows.
    func comeBackAsNew() {
        let old = state.deviceId
        state.newDevice()
        state.removedDevices = unique((state.removedDevices ?? []) + [old])
    }

    /// Tells the server this phone started; one removed comes back as a new phone.
    func touch() {
        guard local != nil, !readOnly else { return }
        claimRefused = false
        claimed = Task {
            do {
                try await self.claimNow()
            } catch {
                if statusOf(error) == 429 { self.claimRefused = true }
                guard statusOf(error) == 410 else { return }
                self.comeBackAsNew()
                try? self.save()
                do {
                    try await self.claimNow()
                } catch {
                    if statusOf(error) == 429 { self.claimRefused = true }
                }
            }
        }
    }

    private func claimNow() async throws {
        let claim = try await claimSession()
        try await api.touchDevice(state.deviceId, claim: claim)
    }

    /// Waits for this phone's claim of its session, and makes it again if it was refused as one new
    /// computer too many today.
    func claimedNow() async throws {
        await claimed?.value
        guard claimRefused, local != nil else { return }
        do {
            try await api.touchDevice(state.deviceId, claim: try await claimSession())
        } catch {
            if statusOf(error) == 429 { throw DMKeyError.message("Too many new computers joined your account today. Try again tomorrow.") }
            throw error
        }
        claimRefused = false
    }

    /// This phone's claim that the session is it: its signing key, and its signature over the
    /// account, the computer and the session.
    func claimSession() async throws -> DeviceClaim {
        let statement = JSText.array([.string("flux-dm-session-v1"), .string(userId), .string(state.deviceId), .string(try await api.sessionHash())]).utf8
        return DeviceClaim(signingKey: Base64.encode(JSText.jwk(state.signingKey.publicKey).utf8),
                           proof: try Signing.sign(try state.signingKey.signing, statement))
    }

    // MARK: - Trusting versions

    /// One version by its number; one answered under another number counts as missing.
    func fetchVersion(_ version: Int) async throws -> KeyBackup? {
        do {
            let backup = try await api.getKeyBackup(version: version)
            return backup?.version == version ? backup : nil
        } catch {
            if statusOf(error) == 404 { return nil }
            throw error
        }
    }

    /// The version this phone trusts, from its record.
    func trustedVersion() async throws -> Trusted? {
        guard let ring = state.ring, let backupKey = state.backupKey else { return nil }
        if state.sealedKey == nil { state.sealedKey = (try? await fetchVersion(state.version))?.sealedKey }
        guard let sealedKey = state.sealedKey else { return nil }
        return Trusted(ring: ring, backupKey: try Base64.decode(backupKey), sealedKey: sealedKey, version: state.version, createdAt: state.versionAt)
    }

    /// A version's ring with `backupKey`, if that opens it and it is sound.
    func openWith(_ backup: KeyBackup, _ backupKey: Data) -> Ring? {
        guard let jwk = Keys.parseWire(backup.publicKey), let id = try? Keys.keyId(jwk),
              let ring = try? Rings.openRing(backup.data, backupKey, userId, backup.version, id) else { return nil }
        return Rings.soundRing(ring)
    }

    /// Whether a version can be trusted after `trusted`.
    func judge(_ backup: KeyBackup, _ trusted: Trusted, member memberIn: Bool) -> Verdict {
        if let same = openWith(backup, trusted.backupKey) { return .open(same, trusted.backupKey) }
        guard let writer = trusted.ring.devices.first(where: { d in same(d.id, backup.writer) && !trusted.ring.removedDevices.contains { same($0, d.id) } }),
              let signingKey = writer.signingKey, signedBy(backup, signingKey) else { return .untrusted(leftOut: false) }
        let deviceId = state.deviceId
        let member = memberIn && trusted.ring.devices.contains { same($0.id, deviceId) }
        if member, let sealed = backup.deviceKeys[deviceId], !sealed.isEmpty {
            if let devicePrivate = try? state.deviceKey.agreement,
               let backupKey = try? Rings.openForDevice(sealed, devicePrivate, userId, deviceId, backup.version),
               let ring = openWith(backup, backupKey) {
                return .open(ring, backupKey)
            }
            return .untrusted(leftOut: false)
        }
        let newKey = !same(Keys.wireKeyId(backup.publicKey), trusted.ring.current)
        let newRecoveryKey = !member && backup.sealedKey != trusted.sealedKey
        return newKey || newRecoveryKey ? .excluded : .untrusted(leftOut: member)
    }

    /// Whether `backup` carries its writer's signature by `signingKey`.
    func signedBy(_ backup: KeyBackup, _ signingKey: JWK) -> Bool {
        guard let writer = backup.writer, !writer.isEmpty, let signature = backup.signature, !signature.isEmpty else { return false }
        return Versions.verify(VersionContent(userId: userId, version: backup.version, writer: writer, publicKey: backup.publicKey,
                                              sealedKey: backup.sealedKey, deviceKeys: backup.deviceKeys, data: backup.data), signature, signingKey)
    }

    /// Whether a computer's entry carries its own signature, by the signing key it names.
    func selfSigned(_ d: RingDevice) -> Bool {
        guard let signingKey = d.signingKey, let proof = d.proof else { return false }
        return Signing.verify(signingKey, proof, Rings.deviceStatement(userId, d))
    }

    /// The computers this phone has taken in, with the keys it first saw (its own as they are).
    func knownHere() -> [String: KnownDevice] {
        var known = state.knownDevices ?? [:]
        known[state.deviceId] = KnownDevice(publicKey: state.deviceKey.publicKey, signingKey: state.signingKey.publicKey)
        return known
    }

    /// A version's ring as this phone takes it (account.ts screen; every rule's reason is there).
    func screen(_ ring: Ring, _ backup: KeyBackup, _ walk: Walk, firstLook: Bool,
                wroteItselfIn: ((RingDevice) async -> Bool)? = nil, previous: Ring? = nil,
                previousSeals: (() async -> [String: String]?)? = nil) async -> (ring: Ring, unverified: [String]) {
        var devices: [RingDevice] = []
        var unverified: [String] = []
        let sealed = { (id: String) in present(backup.deviceKeys[id]) }
        let changesKey = previous == nil || ring.current != previous!.current
        let newKey = previous != nil ? changesKey : !(state.ring.map { holdsKey($0, ring.current) } ?? false)
        let dropped = { (id: String) in
            !ring.removedDevices.contains { same($0, id) } && !sealed(id) && (previous != nil || ring.devices.contains { same($0.id, id) })
        }
        if !newKey, walk.removed.contains(where: dropped) { walk.tampered = true }
        let counted = { (id: String) async -> Bool in
            if ring.devices.contains(where: { same($0.id, id) }) { return true }
            guard previous?.devices.contains(where: { same($0.id, id) }) == true, let previousSeals else { return false }
            return await previousSeals()?[id] != nil
        }
        for id in ring.removedDevices {
            if walk.isRemoved(id) { continue }
            let keep: Bool
            if changesKey {
                keep = !sealed(id)
            } else {
                keep = !(await counted(id)) && !sealed(id)
            }
            if keep { walk.remove(id) } else { walk.tampered = true }
        }
        for d in ring.devices {
            if walk.isRemoved(d.id) {
                if !sealed(d.id) { walk.tampered = true }
                continue
            }
            if let k = walk.known[d.id] {
                let sameKeys = Rings.samePoint(k.publicKey, d.publicKey) && (k.signingKey == nil || d.signingKey == nil || Rings.samePoint(k.signingKey, d.signingKey))
                if !sameKeys {
                    walk.tampered = true
                    var kept = d
                    kept.publicKey = k.publicKey
                    kept.signingKey = k.signingKey
                    kept.proof = k.proof
                    devices.append(kept)
                    continue
                }
                if k.signingKey == nil, d.signingKey != nil, selfSigned(d) {
                    walk.known[d.id] = KnownDevice(publicKey: k.publicKey, signingKey: d.signingKey, proof: d.proof, takenAt: k.takenAt)
                }
                devices.append(d)
                continue
            }
            var wroteItself = same(backup.writer, d.id) && d.signingKey != nil && selfSigned(d) && signedBy(backup, d.signingKey!)
            if !wroteItself, let wroteItselfIn, present(backup.deviceKeys[d.id]) { wroteItself = await wroteItselfIn(d) }
            let sealedOnFirstLook = firstLook && present(backup.deviceKeys[d.id]) && (d.proof == nil || selfSigned(d))
            if !wroteItself && !sealedOnFirstLook {
                unverified.append(d.id)
                continue
            }
            walk.known[d.id] = KnownDevice(publicKey: d.publicKey, signingKey: d.signingKey, proof: d.proof, takenAt: Rings.nowIso())
            walk.joined.append(d)
            devices.append(d)
        }
        for d in previous?.devices ?? [] {
            if walk.isRemoved(d.id) || devices.contains(where: { same($0.id, d.id) }) { continue }
            if sealed(d.id) { devices.append(d) }
            let prior = !changesKey && !sealed(d.id) && previousSeals != nil ? await previousSeals!() : nil
            let wasPending = prior != nil && prior![d.id] == nil
            if sealed(d.id) || (!changesKey && !wasPending) { walk.tampered = true }
        }
        var out = ring
        out.devices = devices
        out.removedDevices = walk.removed
        let writer = backup.writer.flatMap { walk.known[$0] }
        if unverified.contains(where: { !sealed($0) }), let signingKey = writer?.signingKey, signedBy(backup, signingKey) {
            return (out, unverified.filter(sealed))
        }
        return (out, unverified)
    }

    /// A check of whether a computer wrote itself in, in one of the versions the server keeps.
    func ownVersionFinder() -> (RingDevice) async -> Bool {
        let kept = Locked<Task<[KeyBackup], Never>?>(nil)
        return { [self] d in
            guard let signingKey = d.signingKey, await self.selfSigned(d) else { return false }
            let task = kept.read { $0 } ?? {
                let made = Task { await self.keptVersions() }
                kept.write { $0 = made }
                return made
            }()
            for backup in await task.value where same(backup.writer, d.id) {
                if await self.signedBy(backup, signingKey) { return true }
            }
            return false
        }
    }

    private func keptVersions() async -> [KeyBackup] {
        guard let list = try? await api.listKeyBackups() else { return [] }
        var out: [KeyBackup] = []
        for v in list {
            if let backup = try? await fetchVersion(v.version) { out.append(backup) }
        }
        return out
    }

    /// The ids of the account's keys this phone holds: `ring`'s, the rings it keeps, its install key.
    func heldKeyIds(_ ring: Ring) -> Set<String> {
        let keys = ring.keys + (local?.ring?.keys ?? []) + (self.ring?.keys ?? []) + (local?.installKey.map { [$0] } ?? [])
        return Set(keys.compactMap { try? Rings.storedKeyId($0) })
    }

    /// Records when the account's keys were replaced (the earliest time seen for each).
    func keysReplaced(_ replaced: [String: String]) {
        var kept = state.replacedKeys ?? [:]
        for (id, at) in replaced where !present(kept[id]) || JS.less(at, kept[id]!) { kept[id] = at }
        state.replacedKeys = kept
    }

    /// The computer this one removed that holds account key `keyId`, if one does.
    func exposure(_ keyId: String?) -> Exposure? {
        guard let keyId else { return nil }
        return local?.exposedKeys?[keyId]
    }

    /// The computers this phone has seen removed from the account: its own record, and its ring's.
    func removedHere() -> [String] {
        unique((state.removedDevices ?? []) + (state.ring?.removedDevices ?? []))
    }

    /// Keeps what a walk learned: the computers taken in, and the alert if a version was tampered with.
    func noteWalk(_ walk: Walk) {
        let before = state.knownDevices ?? [:]
        state.knownDevices = walk.known
        state.removedDevices = unique((state.removedDevices ?? []) + walk.removed)
        keysReplaced(walk.replaced)
        let deviceId = state.deviceId
        let newcomers = walk.firstLook ? [] : walk.joined.filter { before[$0.id] == nil && $0.id != deviceId }
        if !newcomers.isEmpty {
            joined += newcomers.map { JoinedDevice(id: $0.id, name: $0.name, platform: $0.platform) }
            state.announced = joined
            try? save()
        }
        if walk.tampered { raise(.tampered) }
        if !newcomers.isEmpty { changed() }
    }

    /// Walks the versions after `from` to `latest`, keeping the newest it can trust (account.ts catchUp).
    func catchUp(_ latest: KeyBackup, _ from: Trusted, member: Bool, opened: KeyBackup? = nil) async throws -> CaughtUp {
        let deviceId = state.deviceId
        let firstLook = opened != nil && (state.knownDevices ?? [:]).keys.allSatisfy { $0 == deviceId }
        let walk = Walk(known: knownHere(), firstLook: firstLook, removed: removedHere())
        var trusted = from
        var unverified: [String] = []
        let seals = Locked<[String: String]?>(opened?.deviceKeys)
        let sealsOf = { (t: Trusted) async -> [String: String]? in
            if let known = seals.read({ $0 }) { return known }
            guard let kept = try? await self.fetchVersion(t.version),
                  let writer = kept.writer.flatMap({ walk.known[$0] }), let signingKey = writer.signingKey,
                  await self.signedBy(kept, signingKey) else { return nil }
            seals.write { $0 = kept.deviceKeys }
            return kept.deviceKeys
        }
        if let opened {
            let first = await screen(from.ring, opened, walk, firstLook: firstLook, wroteItselfIn: firstLook ? nil : ownVersionFinder())
            trusted.ring = first.ring
            unverified = first.unverified
            for key in from.ring.keys {
                if let id = try? Rings.storedKeyId(key), id != from.ring.current { walk.replace(id, at: opened.createdAt) }
            }
        }
        let wroteItselfIn = ownVersionFinder()
        var held = heldKeyIds(from.ring)
        var gap = false
        var replacedAt: String?
        var v = from.version + 1
        while v <= latest.version {
            defer { v += 1 }
            let backup = v == latest.version ? latest : try await fetchVersion(v)
            if backup == nil || (trusted.createdAt.map { JS.less(backup!.createdAt, $0) } ?? false) {
                gap = true
                continue
            }
            let version = backup!
            switch judge(version, trusted, member: member) {
            case .excluded:
                if Keys.wireKeyId(version.publicKey) != trusted.ring.current { walk.replace(trusted.ring.current, at: version.createdAt) }
                return CaughtUp(walk: walk, latest: latest, trusted: trusted, state: .excluded, replacedAt: version.createdAt)
            case let .open(ring, backupKey):
                if ring.current != trusted.ring.current { walk.replace(trusted.ring.current, at: version.createdAt) }
                for key in ring.keys {
                    guard let id = try? Rings.storedKeyId(key) else { continue }
                    if !held.contains(id), id != ring.current { walk.replace(id, at: version.createdAt) }
                    held.insert(id)
                }
                let before = trusted
                let screened = await screen(ring, version, walk, firstLook: false, wroteItselfIn: wroteItselfIn, previous: trusted.ring,
                                            previousSeals: { await sealsOf(before) })
                trusted = Trusted(ring: screened.ring, backupKey: backupKey, sealedKey: version.sealedKey, version: v, data: version.data,
                                  createdAt: version.createdAt)
                seals.write { $0 = version.deviceKeys }
                unverified = screened.unverified
                gap = false
                replacedAt = nil
            case .untrusted(let leftOut):
                if leftOut { walk.tampered = true }
                if replacedAt == nil { replacedAt = version.createdAt }
            }
        }
        if !unverified.isEmpty { walk.tampered = true }
        let state: CaughtUpState = trusted.version == latest.version ? .current : gap ? .gap : .untrusted
        return CaughtUp(walk: walk, latest: latest, trusted: trusted, state: state, replacedAt: replacedAt)
    }

    /// Makes `trusted` the version this phone trusts, and gives it as taken.
    func adoptVersion(_ trustedIn: Trusted) async throws -> Trusted {
        var trusted = trustedIn
        let kept = Rings.addKeys(trusted.ring, (state.ring?.keys ?? []) + (ring?.keys ?? []))
        trusted.ring = try await checkRing(kept)
        state.ring = trusted.ring
        let backupKey = Base64.encode(trusted.backupKey)
        if let previous = state.backupKey, previous != backupKey {
            state.previousBackupKeys = Array(((state.previousBackupKeys ?? []).filter { $0 != backupKey && $0 != previous } + [previous]).suffix(Self.keptBackupKeys))
        }
        state.backupKey = backupKey
        if let sealed = state.sealedKey, sealed != trusted.sealedKey {
            state.retiredSeals = Array(((state.retiredSeals ?? []).filter { $0 != sealed } + [sealed]).suffix(Self.retiredSealsKept))
        }
        if state.retiredSeals?.contains(trusted.sealedKey) == true { state.retiredSeals = state.retiredSeals!.filter { $0 != trusted.sealedKey } }
        state.sealedKey = trusted.sealedKey
        state.version = trusted.version
        state.versionData = trusted.data.map(dataHash)
        state.versionAt = trusted.createdAt
        let ringContacts = trusted.ring.contacts
        state.contacts = state.contacts.filter { id, c in JS.less(ringContacts[id]?.seenAt ?? "", c.seenAt) }
        let ringConversationKeys = trusted.ring.conversationKeys
        var pendingKeys: [String: [String]] = [:]
        for (dm, keys) in state.conversationKeys {
            let left = keys.filter { !(ringConversationKeys[dm] ?? []).contains($0) }
            if !left.isEmpty { pendingKeys[dm] = left }
        }
        state.conversationKeys = pendingKeys
        try save()
        return trusted
    }
}

/// SHA-256 of a version's data, base64: what a phone keeps to know its version again.
func dataHash(_ data: String) -> String {
    Base64.encode(Bytes.sha256(Data(data.utf8)))
}

extension JSText {
    /// JSON.stringify of a JWK as WebCrypto exports one (its members in the order exported keys
    /// list them: crv, d, ext, key_ops, kty, x, y), absent members left out.
    static func jwk(_ k: JWK) -> JSText {
        var members: [(String, JSText)] = []
        if let crv = k.crv { members.append(("crv", .string(crv))) }
        if let d = k.d { members.append(("d", .string(d))) }
        if let ext = k.ext { members.append(("ext", .bool(ext))) }
        if let ops = k.key_ops { members.append(("key_ops", .array(ops.map(JSText.string)))) }
        if let kty = k.kty { members.append(("kty", .string(kty))) }
        if let x = k.x { members.append(("x", .string(x))) }
        if let y = k.y { members.append(("y", .string(y))) }
        return .object(members)
    }
}
