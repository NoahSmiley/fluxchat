import OSLog
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// The composer under the message list: a growing text field, an attachment picker whose files
/// upload as soon as they are chosen, and an edit mode for changing one of your messages.
/// Typing is announced like the web client does: refreshed while text changes, stopped after
/// three idle seconds, on send, or when the field empties.
struct MessageInput: View {
    @Environment(ChatState.self) private var chatState

    let channelId: String
    let channelName: String
    /// Set while editing one of your messages; the field is prefilled with its text.
    let editingMessage: Message?
    let onSend: (_ text: String, _ attachmentIds: [String]) -> Void
    let onSubmitEdit: (String) -> Void
    let onCancelEdit: () -> Void

    @State private var text = ""
    @State private var lastTypingStart: Date?
    @State private var typingIdleTimer: Task<Void, Never>?
    @FocusState private var isFocused: Bool
    @State private var attachments: [PendingAttachment] = []
    @State private var showAttachmentOptions = false
    @State private var showPhotoPicker = false
    @State private var showFilePicker = false
    @State private var pickedPhotos: [PhotosPickerItem] = []

    var body: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(Theme.bgTertiary)
                .frame(height: 1)

            if let editingMessage {
                editBar(editingMessage)
            }

            if !attachments.isEmpty {
                attachmentPreviews
            }

            HStack(alignment: .bottom, spacing: 10) {
                if editingMessage == nil {
                    Button {
                        showAttachmentOptions = true
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.system(size: 22))
                            .foregroundStyle(Theme.textMuted)
                    }
                    .padding(.bottom, 4)
                }

                TextField(
                    editingMessage == nil ? "Message #\(channelName)" : "Edit message",
                    text: $text,
                    axis: .vertical
                )
                .textFieldStyle(.plain)
                .font(.system(size: 15))
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1...6)
                .focused($isFocused)
                .onChange(of: text) { _, newValue in textChanged(newValue) }
                .onSubmit(send)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Theme.bgInput)
                .clipShape(RoundedRectangle(cornerRadius: 18))
                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.bgTertiary, lineWidth: 1))

                Button(action: send) {
                    Image(systemName: editingMessage == nil ? "arrow.up.circle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 28))
                        .foregroundStyle(canSend ? .white : Theme.textMuted)
                }
                .disabled(!canSend)
                .padding(.bottom, 4)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Theme.bgSecondary)
        }
        .onChange(of: editingMessage?.id) {
            if let editingMessage {
                text = editingMessage.content
                isFocused = true
            }
        }
        .onChange(of: pickedPhotos) { _, items in
            Task {
                await stagePhotos(items)
                pickedPhotos = []
            }
        }
        .photosPicker(
            isPresented: $showPhotoPicker,
            selection: $pickedPhotos,
            maxSelectionCount: 5,
            matching: .any(of: [.images, .videos])
        )
        .fileImporter(isPresented: $showFilePicker, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            Task { await stageFiles(result) }
        }
        .confirmationDialog("Add Attachment", isPresented: $showAttachmentOptions) {
            Button("Photo Library") { showPhotoPicker = true }
            Button("Choose File") { showFilePicker = true }
            Button("Cancel", role: .cancel) {}
        }
        .onDisappear(perform: stopTyping)
    }

    // MARK: - Subviews

    private func editBar(_ message: Message) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "pencil")
                .font(.system(size: 13))
                .foregroundStyle(Theme.accent)

            VStack(alignment: .leading, spacing: 1) {
                Text("Editing message")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.accent)
                Text(message.content)
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
            }

            Spacer()

            Button {
                onCancelEdit()
                text = ""
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 18))
                    .foregroundStyle(Theme.textMuted)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Theme.bgSecondary)
    }

    private var attachmentPreviews: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { attachment in
                    preview(attachment)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(Theme.bgSecondary)
    }

    private func preview(_ attachment: PendingAttachment) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ZStack(alignment: .topTrailing) {
                if let thumbnail = attachment.thumbnail {
                    Image(uiImage: thumbnail)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 80, height: 60)
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                } else {
                    RoundedRectangle(cornerRadius: 6)
                        .fill(Theme.bgInput)
                        .frame(width: 80, height: 60)
                        .overlay(
                            Image(systemName: "doc.fill")
                                .font(.system(size: 20))
                                .foregroundStyle(Theme.textMuted)
                        )
                }

                Button {
                    attachments.removeAll { $0.id == attachment.id }
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(.white)
                        .background(Circle().fill(Color.black.opacity(0.6)))
                }
                .offset(x: 4, y: -4)

                if attachment.isUploading {
                    ProgressView()
                        .tint(.white)
                        .scaleEffect(0.7)
                        .frame(width: 80, height: 60)
                        .background(Color.black.opacity(0.4))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                }

                if attachment.uploadFailed {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(.red)
                        .frame(width: 80, height: 60)
                        .background(Color.black.opacity(0.4))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                }
            }

            Text(attachment.filename)
                .font(.system(size: 10))
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(1)
                .frame(width: 80, alignment: .leading)
        }
    }

    // MARK: - Sending

    private var trimmedText: String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var canSend: Bool {
        if editingMessage != nil {
            return !trimmedText.isEmpty
        }
        // Sending mid-upload would silently drop the files that had not finished.
        guard !attachments.contains(where: \.isUploading) else { return false }
        let attachmentsReady = !attachments.isEmpty && attachments.allSatisfy { $0.uploadedId != nil }
        return !trimmedText.isEmpty || attachmentsReady
    }

    private func send() {
        guard canSend else { return }
        if editingMessage != nil {
            onSubmitEdit(trimmedText)
        } else {
            onSend(trimmedText, attachments.compactMap(\.uploadedId))
            attachments = []
        }
        text = ""
        stopTyping()
    }

    /// Receivers drop a typing user after a few seconds without a fresh event, so typing_start
    /// is repeated every 2 seconds while the text keeps changing.
    private func textChanged(_ value: String) {
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            stopTyping()
            return
        }
        if lastTypingStart.map({ Date().timeIntervalSince($0) >= 2 }) ?? true {
            chatState.startTyping(channelId: channelId)
            lastTypingStart = Date()
        }
        typingIdleTimer?.cancel()
        typingIdleTimer = Task {
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            stopTyping()
        }
    }

    private func stopTyping() {
        typingIdleTimer?.cancel()
        typingIdleTimer = nil
        guard lastTypingStart != nil else { return }
        lastTypingStart = nil
        chatState.stopTyping(channelId: channelId)
    }

    // MARK: - Attachments

    /// HEIC, the camera's default, is re-encoded as JPEG: desktop clients cannot display it.
    private func stagePhotos(_ items: [PhotosPickerItem]) async {
        for item in items {
            guard var data = try? await item.loadTransferable(type: Data.self) else { continue }
            var type = item.supportedContentTypes.first ?? .jpeg
            if type.conforms(to: .heic) || type.conforms(to: .heif),
               let jpeg = UIImage(data: data)?.jpegData(compressionQuality: 0.9) {
                data = jpeg
                type = .jpeg
            }
            let filename = "photo_\(Date().timeIntervalSince1970).\(type.preferredFilenameExtension ?? "jpg")"
            await stage(data, filename: filename, contentType: type.preferredMIMEType ?? "image/jpeg")
        }
    }

    private func stageFiles(_ result: Result<[URL], Error>) async {
        guard let urls = try? result.get() else { return }
        for url in urls {
            guard url.startAccessingSecurityScopedResource() else { continue }
            let data = try? Data(contentsOf: url)
            url.stopAccessingSecurityScopedResource()
            guard let data else { continue }
            let contentType = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            await stage(data, filename: url.lastPathComponent, contentType: contentType)
        }
    }

    /// Shows the file in the preview row and uploads it; sending uses the ids of finished uploads.
    private func stage(_ data: Data, filename: String, contentType: String) async {
        let thumbnail = contentType.hasPrefix("image/")
            ? UIImage(data: data)?.preparingThumbnail(of: CGSize(width: 160, height: 120))
            : nil
        let pending = PendingAttachment(filename: filename, contentType: contentType, thumbnail: thumbnail)
        attachments.append(pending)

        do {
            let uploaded = try await FileAPI.upload(data, filename: filename, contentType: contentType)
            updateAttachment(pending.id) {
                $0.uploadedId = uploaded.id
                $0.isUploading = false
            }
        } catch {
            Logger.chat.error("Upload failed: \(error.localizedDescription, privacy: .public)")
            updateAttachment(pending.id) {
                $0.isUploading = false
                $0.uploadFailed = true
            }
        }
    }

    private func updateAttachment(_ id: UUID, _ change: (inout PendingAttachment) -> Void) {
        guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
        change(&attachments[index])
    }
}

/// A file picked for the next message.
private struct PendingAttachment: Identifiable {
    let id = UUID()
    let filename: String
    let contentType: String
    let thumbnail: UIImage?
    var uploadedId: String?
    var isUploading = true
    var uploadFailed = false
}
