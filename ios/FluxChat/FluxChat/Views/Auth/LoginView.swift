import SwiftUI

/// Sign-in through Athion, as on desktop: the login page opens in the browser and the app
/// signs in on its own once the browser login completes. Accounts are created on first sign-in.
struct LoginView: View {
    @Environment(AuthState.self) private var authState
    @Environment(\.openURL) private var openURL

    var body: some View {
        ZStack {
            Theme.bgPrimary.ignoresSafeArea()

            ScrollView {
                VStack(spacing: 0) {
                    Spacer().frame(height: 80)

                    VStack(spacing: 24) {
                        FluxLogoView(size: 40)
                            .foregroundStyle(.white)

                        VStack(spacing: 8) {
                            Text("Welcome to Flux")
                                .font(.system(size: 24, weight: .bold))
                                .foregroundStyle(Theme.textPrimary)
                            Text("Sign in to continue")
                                .font(.system(size: 14))
                                .foregroundStyle(Theme.textSecondary)
                        }

                        if let error = authState.error {
                            errorBanner(error)
                        }

                        if authState.isSigningIn {
                            waitingForBrowser
                        } else {
                            signInButton
                        }
                    }
                    .padding(40)
                    .background(
                        RoundedRectangle(cornerRadius: 18)
                            .fill(Theme.bgSecondary.opacity(0.9))
                            .background(RoundedRectangle(cornerRadius: 18).fill(.ultraThinMaterial))
                    )
                    .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.border, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 18))
                    .padding(.horizontal, 24)

                    Spacer()
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private var signInButton: some View {
        Button {
            Task {
                if let url = await authState.startSignIn() {
                    openURL(url)
                }
            }
        } label: {
            Text("Sign in with Athion")
                .font(.system(size: 15, weight: .semibold))
                .frame(maxWidth: .infinity)
                .frame(height: 44)
                .background(.white)
                .foregroundStyle(.black)
                .clipShape(RoundedRectangle(cornerRadius: 18))
        }
    }

    private var waitingForBrowser: some View {
        VStack(spacing: 16) {
            ProgressView()
                .tint(Theme.textSecondary)
            Text("Complete sign-in in your browser, then return here.")
                .font(.system(size: 14))
                .foregroundStyle(Theme.textSecondary)
                .multilineTextAlignment(.center)
            Button("Cancel") {
                authState.cancelSignIn()
            }
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(Theme.textPrimary)
        }
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 13))
            Text(message)
                .font(.system(size: 13))
                .multilineTextAlignment(.leading)
        }
        .foregroundStyle(Theme.danger)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 12)
                .fill(Color(red: 0.906, green: 0.298, blue: 0.235).opacity(0.15))
        )
    }
}

#Preview {
    LoginView()
        .environment(AuthState())
}
