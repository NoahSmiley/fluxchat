import PhotosUI
import SwiftUI

/// The settings sheet: avatar and username editing, the app version, and sign-out.
struct SettingsView: View {
    @Environment(AuthState.self) private var authState
    @Environment(\.dismiss) private var dismiss

    @State private var selectedPhoto: PhotosPickerItem?
    @State private var isUploadingAvatar = false
    @State private var isEditingUsername = false
    @State private var editedUsername = ""
    @State private var isSavingUsername = false
    @State private var profileError: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    Spacer().frame(height: 8)
                    if let user = authState.user {
                        profileCard(user)
                    }
                    appInfo
                    signOutButton
                    Spacer()
                }
            }
            .background(Theme.bgPrimary)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text("Settings")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(Theme.textPrimary)
                }
                ToolbarItem(placement: .topBarLeading) {
                    Button("Done") { dismiss() }
                        .foregroundStyle(.white)
                }
            }
            .toolbarBackground(Theme.bgPrimary, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
        }
        .presentationBackground(Theme.bgPrimary)
        .onChange(of: selectedPhoto) { _, item in
            guard let item else { return }
            Task { await uploadAvatar(item) }
        }
    }

    // MARK: - Profile

    private func profileCard(_ user: User) -> some View {
        VStack(spacing: 16) {
            PhotosPicker(selection: $selectedPhoto, matching: .images, photoLibrary: .shared()) {
                ZStack(alignment: .bottomTrailing) {
                    if isUploadingAvatar {
                        Circle()
                            .fill(Theme.bgTertiary)
                            .frame(width: 72, height: 72)
                            .overlay(ProgressView().tint(Theme.textSecondary))
                    } else {
                        AvatarView(username: user.username, image: user.image, size: 72)
                    }

                    Image(systemName: "camera.fill")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 24, height: 24)
                        .background(Circle().fill(Theme.bgTertiary))
                        .overlay(Circle().stroke(Theme.bgPrimary, lineWidth: 2))
                }
            }
            .buttonStyle(.plain)

            if isEditingUsername {
                usernameEditor
            } else {
                Button {
                    editedUsername = user.username
                    isEditingUsername = true
                } label: {
                    HStack(spacing: 6) {
                        Text(user.username)
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(Theme.textPrimary)
                        Image(systemName: "pencil")
                            .font(.system(size: 12))
                            .foregroundStyle(Theme.textMuted)
                    }
                }
                .buttonStyle(.plain)
            }

            Text(user.email)
                .font(.system(size: 13))
                .foregroundStyle(Theme.textSecondary)

            if let profileError {
                Text(profileError)
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.danger)
                    .multilineTextAlignment(.center)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity)
        .card(Theme.bgSecondary)
        .padding(.horizontal, 16)
    }

    private var usernameEditor: some View {
        HStack(spacing: 10) {
            TextField("Username", text: $editedUsername)
                .textFieldStyle(.plain)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(Theme.textPrimary)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .card(Theme.bgInput, cornerRadius: 8)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .onSubmit { Task { await saveUsername() } }

            Button {
                Task { await saveUsername() }
            } label: {
                if isSavingUsername {
                    ProgressView()
                        .tint(Theme.textPrimary)
                        .frame(width: 32, height: 32)
                } else {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 22))
                        .foregroundStyle(.green)
                }
            }
            .disabled(isSavingUsername || trimmedUsername.isEmpty)

            Button {
                isEditingUsername = false
                editedUsername = ""
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 22))
                    .foregroundStyle(Theme.textMuted)
            }
        }
    }

    // MARK: - App info and sign-out

    private var appInfo: some View {
        HStack(spacing: 12) {
            FluxLogoView(size: 20)
                .foregroundStyle(Theme.textSecondary)
            Text("iOS")
                .font(.system(size: 14))
                .foregroundStyle(Theme.textSecondary)
            Spacer()
            Text("1.0")
                .font(.system(size: 13))
                .foregroundStyle(Theme.textMuted)
        }
        .padding(16)
        .card(Theme.bgSecondary)
        .padding(.horizontal, 16)
    }

    private var signOutButton: some View {
        Button {
            dismiss()
            Task { await authState.signOut() }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "rectangle.portrait.and.arrow.right")
                    .font(.system(size: 14))
                Text("Sign Out")
                    .font(.system(size: 15, weight: .medium))
            }
            .foregroundStyle(Theme.danger)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .card(Theme.bgTertiary)
        }
        .padding(.horizontal, 16)
    }

    // MARK: - Actions

    private var trimmedUsername: String {
        editedUsername.trimmingCharacters(in: .whitespaces)
    }

    private func saveUsername() async {
        guard !trimmedUsername.isEmpty else { return }
        isSavingUsername = true
        profileError = nil
        defer { isSavingUsername = false }

        do {
            authState.user = try await UserAPI.updateProfile(username: trimmedUsername)
            isEditingUsername = false
            editedUsername = ""
        } catch {
            profileError = error.localizedDescription
        }
    }

    private func uploadAvatar(_ item: PhotosPickerItem) async {
        isUploadingAvatar = true
        profileError = nil
        defer {
            isUploadingAvatar = false
            selectedPhoto = nil
        }

        do {
            guard let data = try await item.loadTransferable(type: Data.self),
                  let image = UIImage(data: data),
                  let jpeg = Self.avatarJPEG(from: image) else {
                profileError = "Could not load image"
                return
            }
            let dataURL = "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
            authState.user = try await UserAPI.updateProfile(image: dataURL)
        } catch {
            profileError = error.localizedDescription
        }
    }

    /// A 256px center square, the size the web client's avatar crop produces. Uploading the
    /// photo itself sent multi-megabyte, often HEIC, data labeled image/jpeg: the server rejects
    /// images over 5 MB and desktop clients cannot display HEIC.
    private static func avatarJPEG(from image: UIImage) -> Data? {
        let side: CGFloat = 256
        let scale = side / min(image.size.width, image.size.height)
        let drawn = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let square = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { _ in
            image.draw(in: CGRect(
                origin: CGPoint(x: (side - drawn.width) / 2, y: (side - drawn.height) / 2),
                size: drawn
            ))
        }
        return square.jpegData(compressionQuality: 0.85)
    }
}
