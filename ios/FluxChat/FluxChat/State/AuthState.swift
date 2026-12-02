import OSLog
import SwiftUI

/// Who is signed in, and the `Session` that exists while they are.
@MainActor
@Observable
final class AuthState {
    var user: User?
    var error: String?
    /// True until the stored token has been checked at launch.
    private(set) var isRestoringSession = true
    /// True while a sign-in or sign-up request is in flight.
    private(set) var isSubmitting = false
    private(set) var session: Session?
    private var hasRestored = false

    /// Checks the token saved by a previous launch. Later calls do nothing, so a re-run `.task`
    /// cannot start a second session.
    func restoreSession() async {
        guard !hasRestored else { return }
        hasRestored = true
        defer { isRestoringSession = false }

        guard KeychainStore.sessionToken != nil else { return }
        do {
            if let user = try await AuthAPI.getSession() {
                beginSession(for: user)
            } else {
                KeychainStore.sessionToken = nil
            }
        } catch APIError.unauthorized {
            KeychainStore.sessionToken = nil
        } catch {
            // Offline or unreachable: keep the token so the next launch can still restore it.
            self.error = error.localizedDescription
        }
    }

    func signIn(email: String, password: String) async {
        await submit { try await AuthAPI.signIn(email: email, password: password) }
    }

    func signUp(email: String, password: String, username: String) async {
        await submit { try await AuthAPI.signUp(email: email, password: password, username: username) }
    }

    func signOut() async {
        await session?.end()
        session = nil

        do {
            try await AuthAPI.signOut()
        } catch {
            Logger.auth.error("Sign-out request failed: \(error.localizedDescription, privacy: .public)")
        }
        // Forget the token even if the request failed, or the next launch would sign back in.
        KeychainStore.sessionToken = nil
        user = nil
        error = nil
    }

    private func submit(_ request: () async throws -> AuthResponse) async {
        error = nil
        isSubmitting = true
        defer { isSubmitting = false }

        do {
            let response = try await request()
            KeychainStore.sessionToken = response.token
            beginSession(for: response.user)
        } catch {
            self.error = error.localizedDescription
        }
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
