import FluxDM
import FluxProtocol
import Observation
import UIKit
import UserNotifications

/// Who is signed in: with a username and password, whose keys are worked out on the phone.
@MainActor
@Observable
final class AuthModel {
    enum Phase {
        case restoring
        case signedOut
        case signedIn(Session)
    }

    private(set) var phase: Phase = .restoring
    private(set) var signingIn = false
    /// Signing in with the password: its keys are being worked out (a moment, on purpose).
    private(set) var checkingPassword = false
    private(set) var error: String?

    @ObservationIgnored private let api = APIClient(baseURL: AppConfig.serverURL)
    @ObservationIgnored private var restored = false

    var session: Session? {
        if case .signedIn(let session) = phase { return session }
        return nil
    }

    /// The session from a previous launch. Offline, the app opens on it anyway and the gateway
    /// keeps trying; only a server that says the token is no good signs it out.
    func restore() async {
        guard !restored else { return }
        restored = true
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "FluxSignedOut") {
            Keychain.clear()
            KeychainDMKeyStore.wipe()
            // A fresh start, for tests and screenshots: nothing left on the lock screen or the icon.
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
            try? await UNUserNotificationCenter.current().setBadgeCount(0)
        }
        // A development server's session, for looking at screens (`-FluxDevToken <token>`).
        if let token = UserDefaults.standard.string(forKey: "FluxDevToken"),
           let user = try? await api.signedIn(as: token).currentUser() {
            Keychain.save(.init(token: token, user: user))
        }
        #endif
        guard let stored = Keychain.load() else {
            phase = .signedOut
            return
        }
        do {
            if let user = try await api.signedIn(as: stored.token).currentUser() {
                begin(SignedIn(user: user, token: stored.token))
            } else {
                Keychain.clear()
                phase = .signedOut
            }
        } catch {
            begin(SignedIn(user: stored.user, token: stored.token))
        }
    }

    /// The username and password, as the desktop signs in (src/stores/auth.ts passwordSignIn): the
    /// password stays on the phone, its keys are worked out here, and only what proves it goes to
    /// the server. The same keys then open the DM keys, so it isn't asked for twice.
    func signInWithPassword(_ login: String, _ password: String) async -> Bool {
        guard !signingIn else { return false }
        error = nil
        signingIn = true
        checkingPassword = true
        defer {
            signingIn = false
            checkingPassword = false
        }
        let memory = PhonePasswordMemory()
        do {
            let trimmed = JS.trim(login)
            let prelogin = try await api.passwordPrelogin(trimmed)
            // The account isn't known yet: the pin this login took on this phone holds.
            guard let kdf = prelogin.kdf, kdf.acceptable, !Password.below(kdf, memory.pinnedKdf(.login(login))) else { throw Password.WeakKdf() }
            let salt = prelogin.salt
            let keys = try await Task.detached(priority: .userInitiated) { try Password.derive(password: password, salt: salt, kdf: kdf) }.value
            let result = try await api.passwordLogin(login: trimmed, authKey: keys.authKey)
            // The account's pin, its logins', and the login as typed (src/stores/auth.ts).
            for owner in Password.pinOwners(userId: result.user.id, email: result.user.email, username: result.user.username) + [.login(login)] {
                memory.pinKdf(owner, kdf)
            }
            let user = (try? await api.signedIn(as: result.token).currentUser()) ?? result.user
            begin(SignedIn(user: user, token: result.token), signInKeys: (keys, result.vault))
            return true
        } catch {
            self.error = PasswordText.error(error, wrong: "Wrong username or password.")
            return false
        }
    }

    func clearError() {
        error = nil
    }

    #if DEBUG
    /// Development servers only (an auth secret starting `test-`), as the desktop's dev build offers.
    func signInLocally(_ username: String) async {
        error = nil
        do {
            let signedIn = try await api.signInLocally(username: username)
            begin(signedIn)
        } catch {
            self.error = (error as? APIError)?.message ?? "Local sign-in failed"
        }
    }
    #endif

    func signOut() async {
        guard let session else { return }
        session.end()
        // While the token still works: this phone stops being pushed to.
        await PushCenter.shared.signedOut(session)
        session.forget()
        try? await session.api.signOut()
        Keychain.clear()
        phase = .signedOut
    }

    /// Kept in the Keychain with the server it is for, which the notification extension reads.
    private func begin(_ signedIn: SignedIn, signInKeys: (keys: Password.Keys, vault: DmVault)? = nil) {
        Keychain.save(.init(token: signedIn.token, user: signedIn.user, server: AppConfig.serverURL))
        let session = Session(signedIn: signedIn, serverURL: AppConfig.serverURL) { [weak self] in
            // The server no longer takes the token (signed out elsewhere, or 30 days passed).
            guard let self, let session = self.session else { return }
            session.end()
            Task { await PushCenter.shared.signedOut(session) }
            session.forget(keepDMKeys: true)
            Keychain.clear()
            self.phase = .signedOut
        }
        if let signInKeys { session.keys.signedIn(with: signInKeys.keys, vault: signInKeys.vault) }
        phase = .signedIn(session)
        session.start()
        PushCenter.shared.signedIn(session)
    }
}
