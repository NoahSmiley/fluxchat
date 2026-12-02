import OSLog
import PhotosUI
import SwiftUI

/// The composer under the message list: a growing text field, an attachment picker whose files
/// upload as soon as they are chosen, and an edit mode for changing one of your messages.
/// Typing start/stop is sent as the field gains and loses text.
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
    @State private var isTyping = false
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
        let uploadsFinished = !attachments.isEmpty && attachments.allSatisfy { !$0.isUploading && !$0.uploadFailed }
        return !trimmedText.isEmpty || uploadsFinished
    }

    private func send() {
        let message = trimmedText
        if editingMessage != nil {
            guard !message.isEmpty else { return }
            onSubmitEdit(message)
        } else {
            let uploadedIds = attachments.compactMap(\.uploadedId)
            guard !message.isEmpty || !uploadedIds.isEmpty else { return }
            onSend(message, uploadedIds)
            attachments = []
        }
        text = ""
        stopTyping()
    }

    private func textChanged(_ value: String) {
        let hasContent = !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasContent && !isTyping {
            isTyping = true
            chatState.startTyping(channelId: channelId)
        } else if !hasContent {
            stopTyping()
        }
    }

    private func stopTyping() {
        guard isTyping else { return }
        isTyping = false
        chatState.stopTyping(channelId: channelId)
    }

    // MARK: - Attachments

    private func stagePhotos(_ items: [PhotosPickerItem]) async {
        for item in items {
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let contentType = item.supportedContentTypes.first?.preferredMIMEType ?? "image/jpeg"
            await stage(data, filename: "photo_\(Date().timeIntervalSince1970).jpg", contentType: contentType)
        }
    }

    private func stageFiles(_ result: Result<[URL], Error>) async {
        guard let urls = try? result.get() else { return }
        for url in urls {
            guard url.startAccessingSecurityScopedResource() else { continue }
            let data = try? Data(contentsOf: url)
            url.stopAccessingSecurityScopedResource()
            guard let data else { continue }
            await stage(data, filename: url.lastPathComponent, contentType: mimeType(for: url.pathExtension))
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

    private func mimeType(for pathExtension: String) -> String {
        switch pathExtension.lowercased() {
        case "jpg", "jpeg": "image/jpeg"
        case "png": "image/png"
        case "gif": "image/gif"
        case "webp": "image/webp"
        case "mp4": "video/mp4"
        case "mov": "video/quicktime"
        case "pdf": "application/pdf"
        case "zip": "application/zip"
        case "txt": "text/plain"
        default: "application/octet-stream"
        }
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
