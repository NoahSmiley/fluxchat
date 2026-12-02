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
    /// True from the moment sign-in starts until the browser login completes, expires or is cancelled.
    private(set) var isSigningIn = false
    private(set) var session: Session?
    private var hasRestored = false
    private var signInPolling: Task<Void, Never>?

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

    /// Starts Athion sign-in and returns the login page for the caller to open in the browser.
    /// Polls in the background like the web client: every 2 seconds, for up to 10 minutes.
    func startSignIn() async -> URL? {
        cancelSignIn()
        isSigningIn = true

        let login: AuthAPI.SSOLogin
        do {
            login = try await AuthAPI.startSSO()
        } catch {
            self.error = error.localizedDescription
            isSigningIn = false
            return nil
        }
        guard let url = URL(string: login.loginUrl) else {
            error = "Received an invalid sign-in link"
            isSigningIn = false
            return nil
        }

        signInPolling = Task { await pollSignIn(code: login.code) }
        return url
    }

    func cancelSignIn() {
        signInPolling?.cancel()
        signInPolling = nil
        isSigningIn = false
        error = nil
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

    private func pollSignIn(code: String) async {
        for _ in 0..<300 {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }

            let status: AuthAPI.SSOStatus
            do {
                status = try await AuthAPI.pollSSO(code: code)
            } catch {
                // Transient failures (offline, server hiccup) are retried on the next tick.
                Logger.auth.error("Sign-in poll failed: \(error.localizedDescription, privacy: .public)")
                continue
            }
            guard !Task.isCancelled else { return }

            switch status {
            case .pending:
                continue
            case .expired:
                finishSignIn(error: "Login expired. Please try again.")
                return
            case .complete(let user, let token):
                finishSignIn(error: nil)
                KeychainStore.sessionToken = token
                beginSession(for: user)
                return
            }
        }
        finishSignIn(error: "Login timed out. Please try again.")
    }

    private func finishSignIn(error: String?) {
        self.error = error
        isSigningIn = false
        signInPolling = nil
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
