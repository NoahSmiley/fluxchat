import FluxDM
import SwiftUI

/// Sign in, as the desktop does (src/pages/LoginPage.tsx): the mark, one title, and the Athion
/// password with an email or a username. The password stays on the phone: its keys are worked out
/// here and only what proves it goes to Athion, and the same keys open the DM keys after. The
/// desktop's other way in is a setup code; until the phone takes one, its other way is Athion's
/// own page, in a sign-in sheet. The panel hangs from a fixed point a little above the middle, so
/// the mark and title stay put while a line comes and goes under them.
struct SignInView: View {
    @Environment(AuthModel.self) private var auth
    @Environment(\.openURL) private var openURL
    @State private var login = ""
    @State private var password = ""
    @FocusState private var field: Field?
    #if DEBUG
    @State private var localName = ""
    #endif

    private enum Field { case login, password }

    private var ready: Bool { !login.trimmingCharacters(in: .whitespaces).isEmpty && !password.isEmpty }

    var body: some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    FluxMark(size: 44)
                        .padding(.bottom, 32)
                    Text("Sign in to Flux")
                        .type(.xl3, .semibold)
                        .foregroundStyle(Theme.textPrimary)
                        .accessibilityAddTraits(.isHeader)

                    // What went wrong slides down into place under the title, and back up as it's
                    // cleared.
                    if auth.upgrade {
                        alert {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(PasswordText.upgrade)
                                    .type(.sm)
                                    .foregroundStyle(Theme.textPrimary)
                                    .fixedSize(horizontal: false, vertical: true)
                                Button("Open athion.me") { openURL(AppConfig.athionLogin) }
                                    .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                            }
                        }
                        .transition(.row)
                    } else if let error = auth.error {
                        alert {
                            Text(error)
                                .type(.sm)
                                .foregroundStyle(Theme.textPrimary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .transition(.row)
                    }

                    passwordForm
                        .padding(.top, auth.error == nil && !auth.upgrade ? 32 : 16)

                    Button {
                        auth.clearError()
                        auth.signInWithAthion()
                    } label: {
                        Text("Sign in with Athion")
                    }
                    .buttonStyle(FluxButtonStyle(variant: .ghost))
                    .disabled(auth.signingIn)
                    .padding(.top, 8)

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
            .scrollDismissesKeyboard(.interactively)
        }
        .background(Theme.bgPrimary)
    }

    /// The desktop's PasswordSignIn: "Email or username", "Password", Sign in, and while the keys
    /// are worked out, "Checking your password. This takes a moment."
    private var passwordForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            input(TextField("", text: $login, prompt: Text("Email or username").foregroundStyle(Theme.textMuted)), .login)
                .textContentType(.username)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.emailAddress)
                .submitLabel(.next)
                .onSubmit { field = .password }
                .accessibilityLabel("Email or username")
                .accessibilityIdentifier("signin-login")
            input(SecureField("", text: $password, prompt: Text("Password").foregroundStyle(Theme.textMuted)), .password)
                .textContentType(.password)
                .submitLabel(.go)
                .onSubmit(signIn)
                .accessibilityLabel("Password")
                .accessibilityIdentifier("signin-password")
            Button(action: signIn) {
                if auth.checkingPassword {
                    ProgressView().tint(Theme.onAccent).controlSize(.small)
                } else {
                    Text("Sign in")
                }
            }
            .buttonStyle(FluxButtonStyle(variant: .primary, height: 44))
            .disabled(!ready || auth.signingIn)
            .padding(.top, 8)
            .accessibilityLabel("Sign in")
            .accessibilityIdentifier("signin-submit")
            Text(auth.checkingPassword ? "Checking your password. This takes a moment." : " ")
                .type(.sm)
                .foregroundStyle(Theme.textMuted)
                .accessibilityHidden(!auth.checkingPassword)
        }
        .disabled(auth.checkingPassword)
    }

    private func input(_ field: some View, _ which: Field) -> some View {
        field
            .type(.md)
            .foregroundStyle(Theme.textPrimary)
            .tint(Theme.accent)
            .focused($field, equals: which)
            .padding(.horizontal, 12)
            .frame(height: 44)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium)
                .strokeBorder(self.field == which ? Theme.accentLine : Theme.border))
    }

    private func alert(@ViewBuilder _ content: () -> some View) -> some View {
        HStack(alignment: .top, spacing: 8) {
            IconView(icon: .alert)
                .foregroundStyle(Theme.danger)
                .padding(.top, 1)
            content()
            Spacer(minLength: 0)
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 12)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.dangerSoft))
        .padding(.top, 24)
        .accessibilityElement(children: .contain)
    }

    private func signIn() {
        guard ready, !auth.signingIn else { return }
        field = nil
        let (login, password) = (login, password)
        Task {
            if await auth.signInWithPassword(login, password) { self.password = "" }
        }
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
