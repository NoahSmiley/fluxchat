import OSLog
import SwiftUI

/// Who is signed in, and the `Session` that exists while they are.
@MainActor
@Observable
final class AuthState {
    var user: User?
    var isLoading = true
    var error: String?
    private(set) var session: Session?
    private var hasRestored = false

    /// Restores the persisted session on launch. Later calls do nothing, so a re-run `.task`
    /// cannot start a second session.
    func initialize() async {
        guard !hasRestored else { return }
        hasRestored = true

        guard KeychainStore.sessionToken != nil else {
            isLoading = false
            return
        }

        do {
            if let user = try await AuthAPI.getSession().user {
                beginSession(for: user)
            }
        } catch {
            // Token expired or invalid: drop it so the login screen shows.
            KeychainStore.sessionToken = nil
            user = nil
        }
        isLoading = false
    }

    func signIn(email: String, password: String) async {
        error = nil
        isLoading = true
        do {
            beginSession(for: try await AuthAPI.signIn(email: email, password: password).user)
        } catch {
            self.error = error.localizedDescription
        }
        isLoading = false
    }

    func signUp(email: String, password: String, username: String) async {
        error = nil
        isLoading = true
        do {
            beginSession(for: try await AuthAPI.signUp(email: email, password: password, username: username).user)
        } catch {
            self.error = error.localizedDescription
        }
        isLoading = false
    }

    func signOut() async {
        await session?.end()
        session = nil

        do {
            try await AuthAPI.signOut()
        } catch {
            Logger.auth.error("Sign-out request failed: \(error.localizedDescription, privacy: .public)")
        }
        user = nil
        error = nil
    }

    private func beginSession(for user: User) {
        self.user = user
        let session = Session()
        self.session = session
        if let token = KeychainStore.sessionToken {
            Task { await session.start(token: token) }
        }
    }
}
