import SwiftUI

/// Sign in through Athion, as on the desktop (src/pages/LoginPage.tsx): the mark, one title, one
/// line, one button. The panel hangs from a fixed point a little above the middle, so the mark
/// and title stay put while a line comes and goes under them.
struct SignInView: View {
    @Environment(AuthModel.self) private var auth
    #if DEBUG
    @State private var localName = ""
    #endif

    var body: some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    FluxMark(size: 44)
                        .padding(.bottom, 32)
                    Text("Sign in to Flux")
                        .type(.xl3, .semibold)
                        .foregroundStyle(Theme.textPrimary)
                    Text("Use your Athion account to continue.")
                        .type(.md)
                        .foregroundStyle(Theme.textSecondary)
                        .padding(.top, 8)

                    if let error = auth.error {
                        HStack(alignment: .top, spacing: 8) {
                            IconView(icon: .alert)
                                .foregroundStyle(Theme.danger)
                                .padding(.top, 1)
                            Text(error)
                                .type(.sm)
                                .foregroundStyle(Theme.textPrimary)
                            Spacer(minLength: 0)
                        }
                        .padding(.vertical, 8)
                        .padding(.horizontal, 12)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.dangerSoft))
                        .padding(.top, 24)
                        .accessibilityElement(children: .combine)
                    }

                    Button {
                        auth.signInWithAthion()
                    } label: {
                        if auth.signingIn {
                            ProgressView().tint(Theme.onAccent).controlSize(.small)
                        } else {
                            Text("Sign in with Athion")
                        }
                    }
                    .buttonStyle(FluxButtonStyle(variant: .primary))
                    .disabled(auth.signingIn)
                    .padding(.top, auth.error == nil ? 32 : 16)
                    .accessibilityLabel(auth.signingIn ? "Signing in" : "Sign in with Athion")

                    #if DEBUG
                    localSignIn
                    #endif
                }
                .frame(maxWidth: 360, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.top, max(32, geometry.size.height * 0.46 - 174))
                .frame(maxWidth: .infinity)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(Theme.bgPrimary)
    }

    #if DEBUG
    /// Development servers only: a quiet second way in, set apart below a hairline.
    private var localSignIn: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Development")
                .type(.label)
                .foregroundStyle(Theme.textMuted)
            HStack(spacing: 8) {
                TextField("", text: $localName, prompt: Text("Username").foregroundStyle(Theme.textMuted))
                    .type(.sm)
                    .foregroundStyle(Theme.textPrimary)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 12)
                    .frame(height: 32)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
                    .accessibilityIdentifier("local-username")
                Button("Sign in locally (dev)") {
                    let name = localName.trimmingCharacters(in: .whitespaces)
                    Task { await auth.signInLocally(name) }
                }
                .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                .disabled(localName.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(.top, 16)
        .overlay(alignment: .top) { Rectangle().fill(Theme.border).frame(height: 1) }
        .padding(.top, 40)
    }
    #endif
}
