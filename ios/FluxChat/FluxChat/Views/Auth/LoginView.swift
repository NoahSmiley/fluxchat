import SwiftUI

struct LoginView: View {
    @Environment(AuthState.self) private var authState

    @State private var email = ""
    @State private var password = ""
    @State private var showRegister = false
    @FocusState private var focusedField: Field?

    private enum Field: Hashable {
        case email, password
    }
    var body: some View {
        if showRegister {
            RegisterView(showRegister: $showRegister)
        } else {
            loginContent
        }
    }

    // MARK: - Login Content

    private var loginContent: some View {
        ZStack {
            Theme.bgPrimary.ignoresSafeArea()

            ScrollView {
                VStack(spacing: 0) {
                    Spacer().frame(height: 80)

                    // Auth Card
                    VStack(spacing: 24) {

                        // Logo
                        FluxLogoView(size: 40)
                            .foregroundStyle(.white)

                        // Title & Subtitle
                        VStack(spacing: 8) {
                            Text("Welcome to Flux")
                                .font(.system(size: 24, weight: .bold))
                                .foregroundStyle(Theme.textPrimary)

                            Text("Sign in to continue")
                                .font(.system(size: 14))
                                .foregroundStyle(Theme.textSecondary)
                        }

                        // Error Banner
                        if let error = authState.error {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.circle.fill")
                                    .font(.system(size: 13))
                                Text(error)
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

                        // Form Fields
                        VStack(spacing: 16) {
                            // Email Field
                            VStack(alignment: .leading, spacing: 6) {
                                Text("EMAIL")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(Theme.textSecondary)
                                    .tracking(0.5)

                                TextField("", text: $email)
                                    .textContentType(.emailAddress)
                                    .keyboardType(.emailAddress)
                                    .autocorrectionDisabled()
                                    .textInputAutocapitalization(.never)
                                    .font(.system(size: 14))
                                    .foregroundStyle(Theme.textPrimary)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 10)
                                    .background(Theme.bgInput)
                                    .clipShape(RoundedRectangle(cornerRadius: 18))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 18)
                                            .stroke(
                                                focusedField == .email ? .white : Theme.border,
                                                lineWidth: 1
                                            )
                                    )
                                    .focused($focusedField, equals: .email)
                            }

                            // Password Field
                            VStack(alignment: .leading, spacing: 6) {
                                Text("PASSWORD")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(Theme.textSecondary)
                                    .tracking(0.5)

                                SecureField("", text: $password)
                                    .textContentType(.password)
                                    .font(.system(size: 14))
                                    .foregroundStyle(Theme.textPrimary)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 10)
                                    .background(Theme.bgInput)
                                    .clipShape(RoundedRectangle(cornerRadius: 18))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 18)
                                            .stroke(
                                                focusedField == .password ? .white : Theme.border,
                                                lineWidth: 1
                                            )
                                    )
                                    .focused($focusedField, equals: .password)
                            }
                        }

                        // Sign In Button
                        Button {
                            focusedField = nil
                            Task {
                                await authState.signIn(
                                    email: email.trimmingCharacters(in: .whitespacesAndNewlines),
                                    password: password
                                )
                            }
                        } label: {
                            Group {
                                if authState.isSubmitting {
                                    ProgressView()
                                        .tint(.black)
                                } else {
                                    Text("Sign In")
                                        .font(.system(size: 15, weight: .semibold))
                                }
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(.white)
                            .foregroundStyle(.black)
                            .clipShape(RoundedRectangle(cornerRadius: 18))
                        }
                        .disabled(email.isEmpty || password.isEmpty || authState.isSubmitting)
                        .opacity(email.isEmpty || password.isEmpty ? 0.5 : 1.0)
                    }
                    .padding(40)
                    .background(
                        RoundedRectangle(cornerRadius: 18)
                            .fill(Theme.bgSecondary.opacity(0.9))
                            .background(
                                RoundedRectangle(cornerRadius: 18)
                                    .fill(.ultraThinMaterial)
                            )
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 18)
                            .stroke(Theme.border, lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 18))
                    .padding(.horizontal, 24)

                    // Footer Link
                    Spacer().frame(height: 24)

                    Button {
                        showRegister = true
                    } label: {
                        HStack(spacing: 4) {
                            Text("Don't have an account?")
                                .foregroundStyle(Theme.textSecondary)
                            Text("Register")
                                .foregroundStyle(.white)
                                .fontWeight(.medium)
                        }
                        .font(.system(size: 14))
                    }

                    Spacer()
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .preferredColorScheme(.dark)
    }
}

#Preview {
    LoginView()
        .environment(AuthState())
}
