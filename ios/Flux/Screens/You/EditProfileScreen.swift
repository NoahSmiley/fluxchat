import FluxChat
import FluxProtocol
import PhotosUI
import SwiftUI

/// Edit profile, as the desktop's Profile settings: your card as it will look, your avatar and
/// header (picked from the library and cropped; a GIF avatar keeps its animation), what this
/// server calls you, and your username.
struct EditProfileScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var avatarPick: PhotosPickerItem?
    @State private var bannerPick: PhotosPickerItem?
    @State private var cropping: Cropping?
    @State private var pendingAvatar: UIImage?
    @State private var pendingBanner: UIImage?
    @State private var savingAvatar = false
    @State private var savingBanner = false
    @State private var username = ""
    @State private var savingName = false
    @State private var problem: (place: Place, message: String)?
    @State private var nicknaming = false

    enum Place { case avatar, banner, username }

    struct Cropping: Identifiable {
        let id = UUID()
        let image: UIImage
        let shape: CropShape
    }

    var body: some View {
        let me = chat.members[chat.me.id]
        FormPage("Edit profile") {
            ProfileCard(userId: chat.me.id, surface: Theme.bgTertiary, pendingAvatar: pendingAvatar, pendingBanner: pendingBanner)
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
                .padding(.horizontal, 12)
                .padding(.top, 12)

            FormSection("Pictures") {
                FormRow(icon: .photo, "Avatar", detail: "A square image. GIFs keep their animation.") {
                    pictureButtons(pick: $avatarPick, has: (me?.image ?? chat.me.image) != nil, saving: savingAvatar, id: "avatar",
                                   remove: { save(ProfileUpdate(image: .remove), place: .avatar) })
                }
                if problem?.place == .avatar { FormError(message: problem?.message).padding(.bottom, 10) }
                RowDivider()
                FormRow(icon: .photo, "Header", detail: "A wide image across the top of your profile, cropped to 3:1.") {
                    pictureButtons(pick: $bannerPick, has: (me?.bannerCss ?? chat.me.bannerCss) != nil, saving: savingBanner, id: "header",
                                   remove: { save(ProfileUpdate(banner: .remove), place: .banner) })
                }
                if problem?.place == .banner { FormError(message: problem?.message).padding(.bottom, 10) }
            }

            if let community = chat.community {
                FormSection("Server profile", footer: "Direct messages and your account keep your username.") {
                    Button { nicknaming = true } label: {
                        FormRow(icon: .edit, "Nickname",
                                detail: me?.nickname.map { "\(community.name) shows you as \($0)." } ?? "What \(community.name) calls you instead of your username.") {
                            RowChevron(value: me?.nickname == nil ? "Set nickname" : "Change")
                        }
                    }
                    .buttonStyle(RowButtonStyle())
                    .accessibilityIdentifier("nickname-row")
                }
            }

            FormSection("Account", footer: "2 to 32 letters, numbers, - and _. People mention you by it.") {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Username").type(.label).foregroundStyle(Theme.textMuted)
                    HStack(spacing: 8) {
                        FormField(placeholder: "Username", text: $username, invalid: problem?.place == .username, id: "username-field")
                            .submitLabel(.done)
                            .onSubmit(saveUsername)
                            .onChange(of: username) { if problem?.place == .username { problem = nil } }
                        Button(savingName ? "Saving" : "Save", action: saveUsername)
                            .buttonStyle(FluxButtonStyle(variant: .primary, height: 44, fullWidth: false))
                            .disabled(savingName || username.trimmingCharacters(in: .whitespaces) == currentUsername)
                            .accessibilityIdentifier("username-save")
                    }
                }
                .padding(14)
                if problem?.place == .username { FormError(message: problem?.message).padding(.bottom, 12) }
            }
        }
        .onAppear { if username.isEmpty { username = currentUsername } }
        .onChange(of: avatarPick) { _, item in picked(item, shape: .avatar) }
        .onChange(of: bannerPick) { _, item in picked(item, shape: .banner) }
        .fullScreenCover(item: $cropping) { crop in
            ImageCropper(image: crop.image, shape: crop.shape) { result in
                cropping = nil
                guard let result, let url = crop.shape.encode(result) else { return }
                if crop.shape.round {
                    pendingAvatar = result
                    save(ProfileUpdate(image: .set(url)), place: .avatar)
                } else {
                    pendingBanner = result
                    save(ProfileUpdate(banner: .set(url)), place: .banner)
                }
            }
        }
        .sheet(isPresented: $nicknaming) { NicknameSheet(userId: chat.me.id) }
        #if DEBUG
        // For looking at screens: `-FluxCrop avatar|header` opens the cropper on a drawn picture.
        .task {
            guard let which = UserDefaults.standard.string(forKey: "FluxCrop"), cropping == nil else { return }
            cropping = Cropping(image: Self.samplePicture(), shape: which == "header" ? .banner : .avatar)
        }
        #endif
    }

    private var currentUsername: String { chat.members[chat.me.id]?.username ?? chat.me.username }

    private func pictureButtons(pick: Binding<PhotosPickerItem?>, has: Bool, saving: Bool, id: String,
                                remove: @escaping () -> Void) -> some View {
        HStack(spacing: 6) {
            if saving {
                ProgressView().controlSize(.small).tint(Theme.textMuted).accessibilityLabel("Saving")
            } else {
                if has {
                    Button("Remove", action: remove)
                        .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                        .accessibilityIdentifier("\(id)-remove")
                }
                PhotosPicker(selection: pick, matching: .images, photoLibrary: .shared()) {
                    Text(id == "avatar" ? "Upload avatar" : "Upload header")
                }
                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                .accessibilityIdentifier("\(id)-change")
            }
        }
        // Each label on one line; the description beside them wraps instead.
        .fixedSize()
    }

    private func picked(_ item: PhotosPickerItem?, shape: CropShape) {
        guard let item else { return }
        Task {
            defer { if shape.round { avatarPick = nil } else { bannerPick = nil } }
            guard let data = try? await item.loadTransferable(type: Data.self) else {
                problem = (shape.round ? .avatar : .banner, "Failed to read image.")
                return
            }
            if shape.round, PickedImage.isGIF(data) {
                pendingAvatar = UIImage(data: data)
                save(ProfileUpdate(image: .set("data:image/gif;base64,\(data.base64EncodedString())")), place: .avatar)
                return
            }
            guard let image = PickedImage.load(data) else {
                problem = (shape.round ? .avatar : .banner, "Failed to read image.")
                return
            }
            cropping = Cropping(image: image, shape: shape)
        }
    }

    private func save(_ update: ProfileUpdate, place: Place) {
        problem = nil
        if place == .avatar { savingAvatar = true } else { savingBanner = true }
        Task {
            defer {
                if place == .avatar { savingAvatar = false } else { savingBanner = false }
            }
            // What didn't happen, as the desktop's Profile page says it.
            let removing = update.image == .remove || update.banner == .remove
            let fallback = place == .avatar ? (removing ? "Failed to remove image." : "Failed to upload image.")
                : (removing ? "Failed to remove header." : "Failed to upload header.")
            do {
                try await Management(chat: chat, service: session.api).updateProfile(update, fallback: fallback)
            } catch {
                problem = (place, (error as? ManagementError)?.message ?? fallback)
            }
            // What shows now is the server's.
            if place == .avatar { pendingAvatar = nil } else { pendingBanner = nil }
        }
    }

    private func saveUsername() {
        let typed = username.trimmingCharacters(in: .whitespaces)
        guard typed != currentUsername, !savingName else { return }
        savingName = true
        problem = nil
        Task {
            defer { savingName = false }
            do {
                try await Management(chat: chat, service: session.api).updateProfile(ProfileUpdate(username: typed),
                                                                                    fallback: "Failed to update username.")
            } catch {
                problem = (.username, (error as? ManagementError)?.message ?? "Failed to update username.")
            }
        }
    }

    #if DEBUG
    /// A picture for the cropper's screenshots: graphite with the accent's light across it.
    static func samplePicture() -> UIImage {
        let size = CGSize(width: 1600, height: 1000)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).image { context in
            let colors = [UIColor(Theme.bgHover).cgColor, UIColor(Theme.accent).withAlphaComponent(0.7).cgColor, UIColor(Theme.bgTertiary).cgColor]
            let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 0.5, 1])!
            context.cgContext.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            UIColor(Theme.textPrimary).withAlphaComponent(0.85).setFill()
            context.cgContext.fillEllipse(in: CGRect(x: 600, y: 300, width: 400, height: 400))
        }
    }
    #endif
}
