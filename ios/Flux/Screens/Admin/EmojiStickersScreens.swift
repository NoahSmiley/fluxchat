import FluxChat
import FluxProtocol
import PhotosUI
import SwiftUI
import UIKit

/// A picture readied for the server's rules on emoji and stickers: kept as it is when it already
/// meets them, else redrawn as a PNG small enough (a photo from the library is a HEIC of megabytes).
enum UploadPicture {
    struct Ready {
        let data: Data
        let contentType: String
        let ext: String
        let preview: UIImage?
    }

    struct Refused: Error {
        let message: String
    }

    /// What its bytes are: PNG, GIF, WebP, JPEG, or nil.
    static func kind(_ data: Data) -> (type: String, ext: String)? {
        let head = [UInt8](data.prefix(12))
        if head.starts(with: [0x89, 0x50, 0x4E, 0x47]) { return ("image/png", "png") }
        if head.starts(with: Array("GIF8".utf8)) { return ("image/gif", "gif") }
        if head.count >= 12, head[0..<4].elementsEqual(Array("RIFF".utf8)), head[8..<12].elementsEqual(Array("WEBP".utf8)) {
            return ("image/webp", "webp")
        }
        if head.starts(with: [0xFF, 0xD8, 0xFF]) { return ("image/jpeg", "jpg") }
        return nil
    }

    /// An emoji: any image up to 256 KB; bigger ones (not GIFs, whose animation would go) as a 128-pixel PNG.
    static func emoji(_ data: Data) throws -> Ready {
        let preview = UIImage(data: data)
        if let kind = kind(data), data.count <= 256 * 1024 {
            return Ready(data: data, contentType: kind.type, ext: kind.ext, preview: preview)
        }
        if kind(data)?.type == "image/gif" { throw Refused(message: "Animated emoji must be 256 KB or smaller.") }
        return try redrawn(data, sides: [128, 96], limit: 256 * 1024)
    }

    /// A sticker: a PNG, GIF or WebP up to 512 KB and 1024 pixels a side; anything else as a PNG.
    static func sticker(_ data: Data) throws -> Ready {
        let preview = UIImage(data: data)
        let kind = kind(data)
        let size = preview.map { CGSize(width: $0.size.width * $0.scale, height: $0.size.height * $0.scale) } ?? .zero
        if let kind, kind.type != "image/jpeg", data.count <= 512 * 1024, size.width <= 1024, size.height <= 1024 {
            return Ready(data: data, contentType: kind.type, ext: kind.ext, preview: preview)
        }
        if kind?.type == "image/gif" { throw Refused(message: "Animated stickers must be 512 KB or smaller and at most 1024 pixels on a side.") }
        return try redrawn(data, sides: [512, 384, 256], limit: 512 * 1024)
    }

    private static func redrawn(_ data: Data, sides: [CGFloat], limit: Int) throws -> Ready {
        for side in sides {
            guard let image = ImageStore.decode(data, maxPixel: side), let png = image.pngData() else { break }
            if png.count <= limit { return Ready(data: png, contentType: "image/png", ext: "png", preview: image) }
        }
        throw Refused(message: "Couldn't make that picture small enough.")
    }

    /// Uploads it as a file of its own, as the composer's uploads go (`POST /api/upload`).
    static func upload(_ ready: Ready, named name: String, api: APIClient, progress: @escaping @Sendable (Double) -> Void) async throws -> UploadedFile {
        let file = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString).\(ready.ext)")
        try ready.data.write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        return try await api.upload(file: file, filename: "\(name).\(ready.ext)", contentType: ready.contentType, progress: progress)
    }
}

/// The picture picked for an upload, or the mark that picks one.
private struct PickTile: View {
    let preview: UIImage?

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput)
            if let preview {
                Image(uiImage: preview).resizable().scaledToFit().padding(5)
            } else {
                IconView(icon: .photo, size: 20).foregroundStyle(Theme.textMuted)
            }
        }
        .frame(width: 44, height: 44)
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
    }
}

/// The server's custom emoji, as the desktop's Emojis page: admins add one (a picture and a name)
/// and delete them; everyone sees the set and who added each.
struct EmojiScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var pick: PhotosPickerItem?
    @State private var ready: UploadPicture.Ready?
    @State private var name = ""
    @State private var progress: Double?
    @State private var problem: String?
    @State private var deleting: CustomEmoji?

    var body: some View {
        FormPage("Emoji") {
            if chat.powers.emoji {
                FormSection("Add emoji", footer: "PNG, GIF or WebP, up to 256 KB. Names are 1 to 32 letters, numbers and underscores.") {
                    HStack(spacing: 10) {
                        let preview = ready?.preview
                        PhotosPicker(selection: $pick, matching: .images) { PickTile(preview: preview) }
                        .accessibilityLabel(ready == nil ? "Choose a picture" : "Change the picture")
                        .accessibilityIdentifier("emoji-pick")
                        FormField(placeholder: "emoji_name", text: $name, id: "emoji-name")
                        Button(progress == nil ? "Upload" : "Uploading", action: upload)
                            .buttonStyle(FluxButtonStyle(variant: .primary, height: 44, fullWidth: false))
                            .disabled(ready == nil || name.isEmpty || progress != nil)
                            .accessibilityIdentifier("emoji-upload")
                    }
                    .padding(12)
                    if let progress { ProgressView(value: progress).tint(Theme.accent).padding([.horizontal, .bottom], 12) }
                }
                FormError(message: problem)
            }
            FormSection("\(chat.customEmojis.count) \(chat.customEmojis.count == 1 ? "emoji" : "emoji")") {
                if chat.customEmojis.isEmpty {
                    FormRow(icon: nil, "No custom emoji yet.")
                }
                ForEach(Array(chat.customEmojis.enumerated()), id: \.element.id) { index, emoji in
                    if index > 0 { RowDivider(inset: 58) }
                    HStack(spacing: 12) {
                        RemoteImage(url: session.api.baseURL.appending(path: "api/files/\(emoji.attachmentId)/\(emoji.filename)"), maxPixel: 96) {
                            Color.clear
                        }
                        .scaledToFit()
                        .frame(width: 32, height: 32)
                        .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(":\(emoji.name):").type(.md, .medium).foregroundStyle(Theme.textPrimary).lineLimit(1)
                            if let who = emoji.uploaderUsername {
                                Text("Added by \(who)").type(.sm).foregroundStyle(Theme.textMuted).lineLimit(1)
                            }
                        }
                        Spacer(minLength: 8)
                        if chat.powers.emoji {
                            Button { deleting = emoji } label: {
                                IconView(icon: .delete, size: 18)
                            }
                            .buttonStyle(IconButtonStyle(size: 40))
                            .accessibilityLabel("Delete :\(emoji.name):")
                            .accessibilityIdentifier("emoji-delete-\(emoji.name)")
                        }
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 52)
                    .accessibilityElement(children: .contain)
                }
            }
        }
        .onChange(of: pick) { _, item in
            guard let item else { return }
            Task {
                defer { pick = nil }
                problem = nil
                guard let data = try? await item.loadTransferable(type: Data.self) else { return problem = "Couldn't read that picture." }
                do {
                    ready = try UploadPicture.emoji(data)
                } catch {
                    problem = (error as? UploadPicture.Refused)?.message
                }
            }
        }
        .alert("Delete :\(deleting?.name ?? ""):", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
               presenting: deleting) { emoji in
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) {
                Task {
                    do { try await manage.deleteEmoji(emoji.id) } catch { problem = (error as? ManagementError)?.message }
                }
            }
        } message: { _ in
            Text("It leaves the server's emoji. Messages that used it show its name instead.")
        }
    }

    private var manage: Management { Management(chat: chat, service: session.api) }

    private func upload() {
        guard let ready else { return }
        let typed = name.trimmingCharacters(in: .whitespaces)
        if let rule = Naming.emojiProblem(typed) { return problem = rule + "." }
        problem = nil
        progress = 0
        Task {
            defer { progress = nil }
            do {
                let file = try await UploadPicture.upload(ready, named: typed, api: session.api) { share in
                    Task { @MainActor in if progress != nil { progress = share } }
                }
                try await manage.addEmoji(typed, attachmentId: file.id)
                self.ready = nil
                name = ""
            } catch {
                problem = ManagementError.from(error, fallback: "Couldn't upload the emoji.").message
            }
        }
    }
}

/// The server's stickers, as the desktop's Stickers page: admins add, rename and delete them;
/// everyone sees the set.
struct StickersScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var pick: PhotosPickerItem?
    @State private var ready: UploadPicture.Ready?
    @State private var name = ""
    @State private var progress: Double?
    @State private var problem: String?
    @State private var renaming: Sticker?
    @State private var newName = ""
    @State private var deleting: Sticker?

    var body: some View {
        let stickers = chat.stickers.values.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        FormPage("Stickers") {
            if chat.powers.stickers {
                FormSection("Add sticker", footer: "PNG, APNG, GIF or WebP, up to 512 KB and 1024 pixels on a side; other pictures become a PNG. Names are 1 to 30 letters, numbers, spaces, - and _.") {
                    HStack(spacing: 10) {
                        let preview = ready?.preview
                        PhotosPicker(selection: $pick, matching: .images) { PickTile(preview: preview) }
                        .accessibilityLabel(ready == nil ? "Choose a picture" : "Change the picture")
                        .accessibilityIdentifier("sticker-pick")
                        FormField(placeholder: "Sticker name", text: $name, id: "sticker-name")
                        Button(progress == nil ? "Upload" : "Uploading", action: upload)
                            .buttonStyle(FluxButtonStyle(variant: .primary, height: 44, fullWidth: false))
                            .disabled(ready == nil || name.trimmingCharacters(in: .whitespaces).isEmpty || progress != nil)
                            .accessibilityIdentifier("sticker-upload")
                    }
                    .padding(12)
                    if let progress { ProgressView(value: progress).tint(Theme.accent).padding([.horizontal, .bottom], 12) }
                }
                FormError(message: problem)
            }
            Text("\(stickers.count) \(stickers.count == 1 ? "sticker" : "stickers")")
                .type(.label)
                .foregroundStyle(Theme.textMuted)
                .padding(.horizontal, 16)
                .padding(.top, 22)
                .padding(.bottom, 6)
            if stickers.isEmpty {
                Text("No stickers yet.").type(.md).foregroundStyle(Theme.textMuted).padding(.horizontal, 16)
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 104), spacing: 10)], spacing: 10) {
                ForEach(stickers) { sticker in tile(sticker) }
            }
            .padding(.horizontal, 12)
        }
        .onChange(of: pick) { _, item in
            guard let item else { return }
            Task {
                defer { pick = nil }
                problem = nil
                guard let data = try? await item.loadTransferable(type: Data.self) else { return problem = "Couldn't read that picture." }
                do {
                    ready = try UploadPicture.sticker(data)
                } catch {
                    problem = (error as? UploadPicture.Refused)?.message
                }
            }
        }
        .alert("Rename sticker", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { sticker in
            TextField("Sticker name", text: $newName)
                .accessibilityIdentifier("sticker-rename-field")
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                Task {
                    do { try await manage.renameSticker(sticker.id, to: newName) } catch { problem = (error as? ManagementError)?.message }
                }
            }
        }
        .alert("Delete sticker", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { sticker in
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) {
                Task {
                    do { try await manage.deleteSticker(sticker.id) } catch { problem = (error as? ManagementError)?.message }
                }
            }
        } message: { sticker in
            Text("\(sticker.name) leaves the server's stickers. Messages that sent it will say Sticker.")
        }
    }

    private var manage: Management { Management(chat: chat, service: session.api) }

    private func tile(_ sticker: Sticker) -> some View {
        VStack(spacing: 6) {
            RemoteImage(url: session.api.baseURL.appending(path: "api/files/\(sticker.attachmentId)/\(sticker.filename)"), maxPixel: 300) {
                Color.clear
            }
            .scaledToFit()
            .frame(height: 72)
            .frame(maxWidth: .infinity)
            .clipped()
            .accessibilityHidden(true)
            Text(sticker.name).type(.sm, .medium).foregroundStyle(Theme.textPrimary).lineLimit(1)
            if let who = sticker.uploaderUsername {
                Text(who).type(.xs).foregroundStyle(Theme.textMuted).lineLimit(1)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
        .contextMenu {
            if chat.powers.stickers {
                Button {
                    newName = sticker.name
                    renaming = sticker
                } label: { Label { Text("Rename") } icon: { Image(Icon.edit.rawValue) } }
                Button(role: .destructive) { deleting = sticker } label: { Label { Text("Delete") } icon: { Image(Icon.delete.rawValue) } }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Sticker \(sticker.name)")
        .accessibilityHint(chat.powers.stickers ? "Hold for rename and delete" : "")
        .accessibilityIdentifier("sticker-\(sticker.name)")
    }

    private func upload() {
        guard let ready else { return }
        let typed = Naming.stickerName(name)
        if let rule = Naming.stickerProblem(typed) { return problem = rule + "." }
        problem = nil
        progress = 0
        Task {
            defer { progress = nil }
            do {
                let file = try await UploadPicture.upload(ready, named: typed.replacingOccurrences(of: " ", with: "_"), api: session.api) { share in
                    Task { @MainActor in if progress != nil { progress = share } }
                }
                try await manage.addSticker(typed, attachmentId: file.id)
                self.ready = nil
                name = ""
            } catch {
                problem = ManagementError.from(error, fallback: "Couldn't upload the sticker.").message
            }
        }
    }
}

/// The audit log, for admins, as the desktop's: who did what to what, and when, newest first,
/// a plain sentence a row, narrowed to a kind of action or to who acted.
struct AuditLogScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var filter = "all"
    @State private var actor: String?
    @State private var entries: [AuditEntry]?
    @State private var cursor: Int?
    @State private var hasMore = false
    @State private var actors: [AuditActor] = []
    @State private var retention: Int?
    @State private var failed = false
    @State private var loadingMore = false

    var body: some View {
        FormPage("Audit log") {
            HStack(spacing: 8) {
                Menu {
                    Picker("Action", selection: $filter) {
                        ForEach(AuditText.filters, id: \.value) { Text($0.label).tag($0.value) }
                    }
                } label: {
                    chip(AuditText.filters.first { $0.value == filter }?.label ?? "All actions")
                }
                .accessibilityLabel("Action")
                .accessibilityIdentifier("audit-action")
                Menu {
                    Picker("Who", selection: $actor) {
                        Text("Anyone").tag(String?.none)
                        ForEach(actors) { Text($0.username).tag(Optional($0.id)) }
                    }
                } label: {
                    chip(actors.first { $0.id == actor }?.username ?? "Anyone")
                }
                .accessibilityLabel("Who")
                .accessibilityIdentifier("audit-who")
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)

            if let entries {
                FormSection(footer: retention.map { "Entries are kept for \($0) days." }) {
                    if entries.isEmpty {
                        FormRow(icon: nil, filter != "all" || actor != nil ? "Nothing matches these filters." : "Nothing has been recorded yet.")
                    }
                    ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                        if index > 0 { RowDivider(inset: 48) }
                        row(entry)
                    }
                    if hasMore {
                        RowDivider()
                        Button(loadingMore ? "Loading" : "Load more") { Task { await load(more: true) } }
                            .buttonStyle(FluxButtonStyle(variant: .ghost, height: 40))
                            .disabled(loadingMore)
                            .padding(6)
                    }
                }
            } else if failed {
                FormSection {
                    Button { Task { await load(more: false) } } label: {
                        FormRow(icon: .alert, "Couldn't load the audit log.", detail: "Tap to try again.", tone: Theme.danger)
                    }
                    .buttonStyle(RowButtonStyle())
                }
            } else {
                DelayedSpinner().frame(maxWidth: .infinity).padding(.top, 40)
            }
        }
        .task(id: "\(filter)|\(actor ?? "")") { await load(more: false) }
    }

    private func chip(_ text: String) -> some View {
        HStack(spacing: 4) {
            Text(text).type(.sm, .medium).lineLimit(1)
            IconView(icon: .chevronDown, size: 12)
        }
        .foregroundStyle(Theme.textSecondary)
        .padding(.horizontal, 12)
        .frame(minHeight: 32)
        .background(Capsule().fill(Theme.bgTertiary))
        .overlay(Capsule().strokeBorder(Theme.border))
    }

    private func row(_ entry: AuditEntry) -> some View {
        let parts = AuditText.describe(entry)
        let sentence = parts.reduce(Text("")) { text, part in
            switch part {
            case .text(let words): text + Text(words).foregroundColor(Theme.textSecondary)
            case .name(let name): text + Text(name).foregroundColor(Theme.textPrimary).fontWeight(.medium)
            }
        }
        return HStack(alignment: .top, spacing: 10) {
            Avatar(name: entry.actor.username, url: entry.actor.image, size: 24)
            sentence
                .type(.sm)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Text(Self.when(entry.createdAt))
                .type(.xs)
                .monospacedDigit()
                .foregroundStyle(Theme.textMuted)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(AuditText.sentence(parts)), \(Self.when(entry.createdAt))")
    }

    /// Today's time, otherwise the date.
    static func when(_ iso: String) -> String {
        guard let date = Timestamp.parse(iso) else { return "" }
        return Calendar.current.isDateInToday(date) ? date.formatted(date: .omitted, time: .shortened)
            : date.formatted(.dateTime.month(.abbreviated).day())
    }

    private func load(more: Bool) async {
        guard let server = chat.community?.id else { return }
        failed = false
        if more { loadingMore = true } else { entries = nil }
        defer { loadingMore = false }
        do {
            let actions = AuditText.filters.first { $0.value == filter }?.actions ?? []
            let page = try await session.api.auditLog(serverId: server, actions: actions, actorId: actor, cursor: more ? cursor : nil)
            entries = (more ? entries ?? [] : []) + page.items
            cursor = page.cursor
            hasMore = page.hasMore
            actors = page.actors
            retention = page.retentionDays
        } catch {
            failed = entries == nil
        }
    }
}
