import CryptoKit
import FluxProtocol
import Foundation
import Observation

// The signed-in account's DM keys for the screens: src/stores/crypto.ts and src/stores/password.ts,
// ported rule for rule. The password's keys, and the vault key V they open, are held only while one
// flow runs (entering the password, confirming a change) and then dropped: nothing here keeps them,
// and the password itself is never kept or sent.

/// The server's password routes as the keys use them (src/lib/api/password.ts). `APIClient` in the
/// app; a fake in tests.
public protocol PasswordAPI: Sendable {
    func passwordPrelogin(_ login: String) async throws -> Prelogin
    func passwordConfirm(authKey: String, binding: KeyChange?) async throws -> PasswordConfirmed
    func passwordVault(authKey: String, dmVault: String, epoch: Int) async throws -> Int
    func passwordVaultReplace(authKey: String, dmVault: String, current: String) async throws -> Int
    func passwordVaultStatus() async throws -> VaultStatus
    func passwordChange(oldAuthKey: String, salt: String, kdf: Password.Kdf, authKey: String) async throws -> Int
}

/// What the phone keeps besides the keys: the vault epoch the password was last entered at (with
/// the keys, so a reinstall that drops them drops it), and the Argon2 cost each account and login
/// last took (`Password.PinOwner`), kept by the app where a server can't reach.
public protocol PasswordMemory: Sendable {
    func vaultEpochSeen(_ userId: String) -> Int
    func sawVaultEpoch(_ userId: String, _ epoch: Int)
    func pinnedKdf(_ owner: Password.PinOwner) -> Password.Kdf?
    /// Raises the pin (`Password.raisedPin`); never lowers it.
    func pinKdf(_ owner: Password.PinOwner, _ kdf: Password.Kdf)
}

/// The words Flux uses when a step with the password failed (src/stores/password.ts).
public enum PasswordText {
    public static let upgrade = "Your Athion account needs a one-time upgrade: sign in on athion.me once, then sign in here."

    /// Athion wants the account signed in on athion.me once before the password works here (409 `upgrade`).
    public static func wantsUpgrade(_ e: Error) -> Bool {
        let api = e as? APIError
        return api?.status == 409 && api?.reason == "upgrade"
    }

    /// `wrong` for a password Athion turned down.
    public static func error(_ e: Error, wrong: String = "That password isn't right.") -> String {
        let api = e as? APIError
        let status = api?.status
        if status == 401 { return wrong }
        if status == 409, api?.reason == "upgrade" { return upgrade }
        if status == 429 { return "Too many tries. Wait a few minutes, then try again." }
        if status == 502 || status == 503 { return "Athion can't be reached right now. Try again in a little while." }
        if e is Password.WeakKdf || e is Password.VaultError { return e.localizedDescription }
        if e is URLError { return "Can't reach the server. Check your connection and try again." }
        if let api, !api.message.isEmpty { return api.message }
        if let described = (e as? LocalizedError)?.errorDescription, !described.isEmpty { return described }
        return "Something went wrong. Try again."
    }
}

/// A key change confirmed with the password.
public enum KeyChangeWhat: Equatable, Sendable {
    case remove(deviceId: String, deviceName: String)
    case startOver
}

public struct KeyChangeDialog: Equatable, Sendable {
    public var what: KeyChangeWhat
    public var busy = false
    public var error: String?
}

/// Putting this phone's keys back on a server gone behind.
public struct RestoreState: Equatable, Sendable {
    public enum Step: Sendable { case checking, ask, working }
    public var step: Step
    /// The account key differs: the password confirms the change first.
    public var password: Bool
    public var error: String?
}

@MainActor
@Observable
public final class DMKeysModel {
    public private(set) var snapshot = DMKeySnapshot.starting
    /// Bumps whenever keys change, so open conversations decrypt again.
    public private(set) var keysVersion = 0
    /// Ready, and the password was changed or reset since it was last entered here.
    public private(set) var resetByEmail = false
    /// Asking for the new password after a change elsewhere: the dialog is open.
    public var resetAsk = false
    /// Locked, and the password didn't open the account's keys here.
    public private(set) var stuck = false
    /// Finishing the keys with a password just entered.
    public private(set) var finishing = false
    /// "Later" on the notice asking for the password: until the app starts again.
    public var askLater = false
    public private(set) var change: KeyChangeDialog?
    public private(set) var restore: RestoreState?

    public var mode: DMKeyMode { snapshot.mode }
    public var notices: [String: KeyNotice] { snapshot.notices }

    public nonisolated let account: DMKeyAccount
    @ObservationIgnored let api: any PasswordAPI
    @ObservationIgnored let memory: any PasswordMemory
    /// What Athion knows the account by: its email.
    @ObservationIgnored let login: String?
    @ObservationIgnored let username: String
    @ObservationIgnored let userId: String
    /// The session ended (a 401 from the vault's status): the app signs out, keeping the keys.
    @ObservationIgnored public var onSessionEnded: (() -> Void)?
    @ObservationIgnored private var athionEpoch = 0
    @ObservationIgnored private var askedResetAt = -1
    @ObservationIgnored private var vaultTimer: Task<Void, Never>?
    @ObservationIgnored private var changeAttempt = 0
    @ObservationIgnored private var restoreAttempt = 0
    @ObservationIgnored private var ended = false
    /// The password's keys and the account's vault from signing in with the password here, for
    /// the DM keys to finish with as soon as they start, so the password isn't asked for twice
    /// (src/stores/auth.ts takeSignInKeys). In memory only, for a few minutes, taken once.
    @ObservationIgnored private var signInKeys: (keys: Password.Keys, vault: DmVault, at: ContinuousClock.Instant)?
    static let signInKeysFor: Duration = .seconds(5 * 60)

    /// How often a running app asks the server for the vault's epoch, besides each start and reconnect.
    static let vaultCheck: Duration = .seconds(600)

    /// `makeAccount` gets the callback the account calls when something the screens show changed.
    public init(user: User, api: any PasswordAPI, memory: any PasswordMemory,
                makeAccount: (_ changed: @escaping @Sendable () -> Void) -> DMKeyAccount) {
        userId = user.id
        login = user.email
        username = user.username
        self.api = api
        self.memory = memory
        let relay = Relay()
        account = makeAccount { relay.fire() }
        relay.model = self
    }

    /// Hands the account's "changed" to the model on the main actor.
    private final class Relay: @unchecked Sendable {
        weak var model: DMKeysModel?
        func fire() {
            Task { @MainActor [weak self] in await self?.model?.sync() }
        }
    }

    /// Reads the account's state again.
    public func sync() async {
        let next = await account.snapshot()
        snapshot = next
        stuck = stuck && next.mode == .locked
        resetByEmail = resetByEmail && next.mode == .ready
        keysVersion += 1
    }

    // MARK: Starting

    /// On sign-in and every gateway connection.
    /// The password just signed in with (`passwordLogin`): its keys and the account's vault.
    public func signedIn(with keys: Password.Keys, vault: DmVault) {
        signInKeys = (keys, vault, .now)
    }

    public func initialize() async {
        guard !ended else { return }
        do {
            try await account.start()
        } catch {
            // Carries on with what it has; the next connection tries again.
        }
        await sync()
        // Just signed in with the password: the DM keys finish with its keys, without asking again.
        if mode != .starting, let held = signInKeys {
            signInKeys = nil
            if held.at.duration(to: .now) < Self.signInKeysFor {
                finishing = true
                try? await finish(held.keys, held.vault)
                finishing = false
            }
        }
        vaultTimer?.cancel()
        vaultTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.vaultCheck)
                await self?.checkVault()
            }
        }
        await checkVault()
    }

    /// Signing out: nothing more runs for this account.
    public func end() {
        ended = true
        vaultTimer?.cancel()
        vaultTimer = nil
        changeAttempt += 1
        restoreAttempt += 1
    }

    /// Retry after an error: everyone's keys fetched again, and a start from the server.
    public func retry() async {
        await account.clearCaches()
        await initialize()
    }

    // MARK: Reading and sending

    public func decrypt(_ dmChannelId: String, _ otherUserId: String, _ message: SealedMessage) async -> String {
        await account.decrypt(dmChannelId, otherUserId, message)
    }

    public func encrypt(_ dmChannelId: String, _ otherUserId: String, _ text: String) async throws -> String {
        if notices[otherUserId]?.kind == .changed { throw DMKeyError.sendHeld }
        return try await account.encrypt(dmChannelId, otherUserId, text)
    }

    // MARK: The vault's epoch

    /// Whether this phone asks for the new password: it holds the keys, and Athion's vault epoch is
    /// past the one the password was last entered at here.
    private func reckonReset() {
        let behind = mode == .ready && athionEpoch > memory.vaultEpochSeen(userId)
        if behind, athionEpoch > askedResetAt {
            askedResetAt = athionEpoch
            resetByEmail = true
            resetAsk = true
        } else if behind != resetByEmail {
            resetByEmail = behind
            if !behind { resetAsk = false }
        }
    }

    /// The password was entered here at `epoch`, and the keys finished with its V.
    private func entered(_ epoch: Int) {
        guard mode == .ready else { return }
        memory.sawVaultEpoch(userId, epoch)
        reckonReset()
    }

    /// Asks the server for the vault's epoch (on every start and reconnect, and every ten minutes).
    public func checkVault() async {
        guard mode != .starting, login != nil, !ended else { return }
        let epoch: Int
        do {
            epoch = try await api.passwordVaultStatus().epoch
        } catch {
            if (error as? APIError)?.status == 401 { onSessionEnded?() }
            return
        }
        guard mode == .ready else { return }
        athionEpoch = max(athionEpoch, epoch)
        reckonReset()
    }

    // MARK: The password

    /// The password's keys for the account, with the cost they took. The password isn't sent.
    func passwordKeys(_ password: String) async throws -> (keys: Password.Keys, kdf: Password.Kdf) {
        guard let login else { throw DMKeyError.message("You're not signed in.") }
        let prelogin = try await api.passwordPrelogin(JS.trim(login))
        // Below the pin of the account (by its id: the email the server reports can't move it) or of
        // any of its logins, refused before anything is derived.
        let pinned = pinOwners.map(memory.pinnedKdf).reduce(nil, Password.stronger)
        guard let kdf = prelogin.kdf, kdf.acceptable, !Password.below(kdf, pinned) else { throw Password.WeakKdf() }
        let salt = prelogin.salt
        // Argon2id at 128 MiB: off the main actor.
        let keys = try await Task.detached(priority: .userInitiated) { try Password.derive(password: password, salt: salt, kdf: kdf) }.value
        return (keys, kdf)
    }

    /// The account's pin and its logins' (src/stores/password.ts pinKeys).
    var pinOwners: [Password.PinOwner] { Password.pinOwners(userId: userId, email: login, username: username) }

    /// Athion took keys derived with `kdf`: a lower cost is refused from now on, for this account and
    /// each of its logins.
    func pin(_ kdf: Password.Kdf) {
        for owner in pinOwners { memory.pinKdf(owner, kdf) }
    }

    /// V from the account's vault, or a new vault where it has none (src/stores/password.ts vaultKey).
    func vaultKey(_ keys: Password.Keys, _ vault: DmVault) async throws -> String {
        var now = vault
        for _ in 0..<3 {
            if let sealed = now.dmVault { return try Password.openVault(sealed, unlockKey: keys.unlockKey) }
            let made = newVaultKey()
            do {
                _ = try await api.passwordVault(authKey: keys.authKey, dmVault: try Password.sealVault(made, unlockKey: keys.unlockKey), epoch: now.epoch)
                return made
            } catch {
                guard (error as? APIError)?.status == 409 else { throw error }
                now = try await api.passwordConfirm(authKey: keys.authKey, binding: nil).vault
            }
        }
        throw DMKeyError.message("Your messages' vault kept changing. Try again.")
    }

    /// The password confirms `binding`: a grant for that one change, and the vault.
    func confirmed(_ keys: Password.Keys, _ binding: KeyChange) async throws -> (vault: DmVault, grant: String) {
        let answer = try await api.passwordConfirm(authKey: keys.authKey, binding: binding)
        guard let grant = answer.grant else { throw DMKeyError.message("Athion didn't confirm the change. Try again.") }
        return (answer.vault, grant)
    }

    /// Runs a key change with the grant the password gets for `binding`; once more, with a new
    /// grant, if that one ran out first.
    func withGrant(_ keys: Password.Keys, _ binding: KeyChange, _ run: (String, DmVault) async throws -> Void) async throws {
        let first = try await confirmed(keys, binding)
        do {
            try await run(first.grant, first.vault)
        } catch DMKeyError.approvalNeeded {
            let again = try await confirmed(keys, binding)
            try await run(again.grant, again.vault)
        }
    }

    /// Setting up: the grant, then V from the account's vault (or a new vault).
    func setUpKeys(_ keys: Password.Keys, _ binding: KeyChange) async throws {
        var opened: String?
        try await withGrant(keys, binding) { grant, vault in
            if opened == nil { opened = try await self.vaultKey(keys, vault) }
            try await self.account.setUp(vaultKey: opened!, grant: grant)
        }
    }

    /// Puts `next` in the account's vault, in place of the vault as the confirmation read it.
    func putVault(_ keys: Password.Keys, _ read: DmVault, _ next: String) async throws -> Int {
        var vault = read
        for _ in 0..<3 {
            let sealed = try Password.sealVault(next, unlockKey: keys.unlockKey)
            do {
                guard let current = vault.dmVault else {
                    return try await api.passwordVault(authKey: keys.authKey, dmVault: sealed, epoch: vault.epoch)
                }
                if (try? Password.openVault(current, unlockKey: keys.unlockKey)) == next { return vault.epoch }
                return try await api.passwordVaultReplace(authKey: keys.authKey, dmVault: sealed, current: current)
            } catch {
                guard (error as? APIError)?.status == 409, try await account.sealedWith(next) else { throw error }
                vault = try await api.passwordConfirm(authKey: keys.authKey, binding: nil).vault
            }
        }
        throw DMKeyError.message("Your vault kept changing. Enter your password in Settings, Privacy to finish.")
    }

    /// A key change that makes a new vault key with its new account key: the grant, the change,
    /// then the new vault key put in the vault. The vault's epoch.
    func changeKeys(_ keys: Password.Keys, _ binding: KeyChange, _ run: @escaping (String) async throws -> String?) async throws -> Int {
        guard let next = await account.preparedVaultKey else { throw DMKeyError.message("Something went wrong. Try again.") }
        var read: DmVault?
        var sealed: String?
        try await withGrant(keys, binding) { grant, vault in
            read = vault
            sealed = try await run(grant)
        }
        guard let confirmed = read else { throw DMKeyError.message("Something went wrong. Try again.") }
        // Nothing was sealed with the new vault key: the vault keeps the key it has.
        guard sealed != nil else { return confirmed.epoch }
        do {
            return try await putVault(keys, confirmed, next)
        } catch {
            // The change stands; the vault catches up the next time the password is entered on a
            // computer that has the keys.
            return confirmed.epoch
        }
    }

    /// Joins the line `vaultKey` opens by a rotation (UnlockResult stale).
    func rejoin(_ keys: Password.Keys, _ vaultKey: String) async throws {
        let keyId = await account.prepareKeyChange()
        _ = try await changeKeys(keys, KeyChange(action: .rotate, keyId: keyId)) { grant in
            try await self.account.rejoin(vaultKey: vaultKey, grant: grant)
        }
    }

    enum Finished { case done, stuck }

    /// Finishes this phone's DM keys with the password's keys and the account's vault, by mode
    /// (src/stores/crypto.ts finishKeys).
    func finishKeys(_ keys: Password.Keys, _ vault: DmVault, again: Bool = false) async throws -> Finished {
        await sync()
        switch mode {
        case .unset:
            do {
                let keyId = try await account.prepareSetup()
                try await setUpKeys(keys, KeyChange(action: .setup, keyId: keyId))
            } catch {
                await sync()
                // Set up on another computer meanwhile: this phone goes on as it finds the account now.
                if mode == .unset || again { throw error }
                return try await finishKeys(keys, try await api.passwordConfirm(authKey: keys.authKey, binding: nil).vault, again: true)
            }
            return .done
        case .locked:
            guard let sealed = vault.dmVault else { return .stuck }
            let v = try Password.openVault(sealed, unlockKey: keys.unlockKey)
            let result = try await account.unlock(vaultKey: v)
            if case .failed(.stale, _) = result {
                try await rejoin(keys, v)
                return .done
            }
            return result.ok ? .done : .stuck
        case .ready:
            let v = try vault.dmVault.map { try Password.openVault($0, unlockKey: keys.unlockKey) }
            if let v, snapshot.alert == .untrustedBackup {
                let result = try await account.unlock(vaultKey: v)
                if result.ok { return .done }
                if case .failed(.stale, _) = result {
                    try await rejoin(keys, v)
                    return .done
                }
            }
            if let v, try await account.sealedWith(v) {
                do {
                    _ = try await account.anchor(vaultKey: v)
                } catch DMKeyError.rejoinNeeded {
                    try await rejoin(keys, v)
                }
                return .done
            }
            if await account.onRecoveryKey {
                let anchorKey: String
                if let v { anchorKey = v } else { anchorKey = try await vaultKey(keys, vault) }
                _ = try await account.anchor(vaultKey: anchorKey)
                return .done
            }
            let keyId = await account.prepareKeyChange()
            _ = try await changeKeys(keys, KeyChange(action: .rotate, keyId: keyId)) { grant in
                try await self.account.rotateKey(grant: grant)
            }
            return .done
        case .starting, .legacy:
            return .done
        }
    }

    /// The keys with the password's keys, saying when this phone is stuck.
    private func finish(_ keys: Password.Keys, _ vault: DmVault) async throws {
        defer { Task { await self.sync() } }
        let outcome = try await finishKeys(keys, vault)
        await sync()
        stuck = outcome == .stuck && mode == .locked
        // The epoch the vault had when the password was entered, never a later one.
        if outcome == .done { entered(vault.epoch) }
    }

    /// The password, entered on this phone: unlocks it, sets the account up, or moves its keys to
    /// the password (after a change elsewhere). What went wrong, or nil.
    public func enterPassword(_ password: String) async -> String? {
        guard login != nil else { return "You're not signed in." }
        finishing = true
        defer { finishing = false }
        do {
            let (keys, kdf) = try await passwordKeys(password)
            let vault = try await api.passwordConfirm(authKey: keys.authKey, binding: nil).vault
            pin(kdf)
            try await finish(keys, vault)
            return nil
        } catch {
            return PasswordText.error(error)
        }
    }

    // MARK: Key changes confirmed with the password

    public func openChange(_ what: KeyChangeWhat) {
        changeAttempt += 1
        change = KeyChangeDialog(what: what)
    }

    public func closeChange() {
        changeAttempt += 1
        change = nil
    }

    /// Confirms the open change with the password, and makes it.
    public func confirmChange(_ password: String) async {
        guard let dialog = change, !dialog.busy, login != nil else { return }
        changeAttempt += 1
        let attempt = changeAttempt
        let still = { attempt == self.changeAttempt && self.change != nil }
        change = KeyChangeDialog(what: dialog.what, busy: true)
        do {
            let (keys, kdf) = try await passwordKeys(password)
            let keyId = await account.prepareKeyChange()
            switch dialog.what {
            case let .remove(deviceId, _):
                let epoch = try await changeKeys(keys, KeyChange(action: .remove, deviceId: deviceId, keyId: keyId)) { grant in
                    try await self.account.removeDevice(deviceId, grant: grant)
                }
                await sync()
                entered(epoch)
            case .startOver:
                let epoch = try await changeKeys(keys, KeyChange(action: .startOver, keyId: keyId)) { grant in
                    try await self.account.startOver(grant: grant)
                }
                await sync()
                entered(epoch)
                stuck = false
            }
            pin(kdf)
            if still() { change = nil }
        } catch {
            if still() { change = KeyChangeDialog(what: dialog.what, busy: false, error: PasswordText.error(error)) }
        }
        await sync()
    }

    public func openRestore() {
        restoreAttempt += 1
        let attempt = restoreAttempt
        restore = RestoreState(step: .checking, password: false, error: nil)
        Task {
            do {
                let needed = try await account.restoreChange()
                if attempt == restoreAttempt { restore = RestoreState(step: .ask, password: needed != nil, error: nil) }
            } catch {
                if attempt == restoreAttempt { restore = RestoreState(step: .ask, password: false, error: PasswordText.error(error)) }
            }
        }
    }

    public func closeRestore() {
        restoreAttempt += 1
        restore = nil
    }

    /// Puts the keys back; with the password when the dialog asked for it.
    public func restoreServer(password given: String?) async {
        // An empty password is none, as the desktop's `!password`.
        let password = given?.isEmpty == false ? given : nil
        guard let dialog = restore, dialog.step == .ask else { return }
        restoreAttempt += 1
        let attempt = restoreAttempt
        let still = { attempt == self.restoreAttempt && self.restore != nil }
        restore = RestoreState(step: .working, password: dialog.password, error: nil)
        do {
            let needed = try await account.restoreChange()
            if needed != nil, password == nil {
                if still() { restore = RestoreState(step: .ask, password: true, error: "Enter your password to confirm it's you.") }
                await sync()
                return
            }
            if let needed {
                let (keys, _) = try await passwordKeys(password!)
                try await withGrant(keys, needed) { grant, _ in try await self.account.restoreServer(grant: grant) }
            } else {
                try await account.restoreServer(grant: nil)
            }
            if still() { restore = nil }
        } catch {
            if still() { restore = RestoreState(step: .ask, password: dialog.password, error: PasswordText.error(error)) }
        }
        await sync()
    }

    // MARK: People's keys

    /// Accepts `keyId` for them; `verified` when the codes were compared and matched.
    public func acknowledge(_ userId: String, keyId: String, verified: Bool = false) async -> Bool {
        // Failing (a record that couldn't be saved), nothing was accepted.
        let accepted = (try? await account.acknowledge(userId, keyId: keyId, verified: verified)) ?? false
        await sync()
        return accepted
    }

    public func safetyCodeFor(_ otherUserId: String) async -> (code: String, keyId: String, verified: Bool)? {
        try? await account.safetyCodeFor(otherUserId)
    }

    public func reshare(_ dmChannelId: String, _ otherUserId: String, keyId: String) async throws {
        _ = try await account.reshare(dmChannelId, otherUserId, keyId: keyId)
    }

    public func receiveShares(_ dmChannelId: String, _ otherUserId: String) async {
        if (try? await account.receiveShares(dmChannelId, otherUserId)) == true { await sync() }
    }

    public func dismissAlert() async {
        await account.dismissAlert()
        await sync()
    }

    public func dismissJoined() async {
        await account.dismissJoined()
        await sync()
    }

    public func dismissJoinedWhile() async {
        await account.dismissJoinedWhile()
        await sync()
    }

    public func devices() async -> [AccountDevice] {
        await account.devices()
    }

    // MARK: The gateway

    /// Their account key changed (dm_key_changed).
    public func theirKeyChanged(_ userId: String) {
        Task { await account.theirKeyChanged(userId) }
    }

    /// A new backup version was written (dm_key_backup_changed).
    public func backupChanged(_ version: Int) {
        Task {
            try? await account.backupChanged(version)
            await sync()
        }
    }
}
