import AVFoundation
import FluxChat
import FluxProtocol
import SwiftUI

/// What a row's pictures and embeds need from the session, and how wide they may be. Rows live
/// in cells, which the screen's environment doesn't reach.
struct RowMedia: Equatable {
    let api: APIClient
    let previews: LinkPreviews
    /// The message text's column, which pictures and cards fit inside.
    let width: CGFloat

    static func == (a: RowMedia, b: RowMedia) -> Bool {
        a.api === b.api && a.previews === b.previews && a.width == b.width
    }

    /// The desktop's boxes (src/components/chat/embeds/layout.ts), no wider than the column.
    var bare: CGSize { CGSize(width: min(420, width), height: 320) }
    var gallery: CGSize {
        let side = min(400, width)
        return CGSize(width: side, height: (side * 0.75).rounded())
    }
}

/// Something in a message to look at full screen.
enum Viewing: Identifiable {
    case image(URL, title: String)
    case video(URL)

    var id: String {
        switch self {
        case .image(let url, _): "image " + url.absoluteString
        case .video(let url): "video " + url.absoluteString
        }
    }
}

enum MediaSize {
    /// `w` x `h` scaled down (never up) to fit `box`. Unknown sizes fill the box at `fallback`'s
    /// shape (the box's own by default). The desktop's `fit`.
    static func fit(_ w: Int?, _ h: Int?, in box: CGSize, fallback: CGSize? = nil) -> CGSize {
        guard let w, let h, w > 0, h > 0 else {
            let aspect = fallback.map { $0.width / $0.height } ?? box.width / box.height
            let width = min(box.width, (box.height * aspect).rounded())
            return CGSize(width: width, height: (width / aspect).rounded())
        }
        let scale = min(1, box.width / CGFloat(w), box.height / CGFloat(h))
        return CGSize(width: max(1, (CGFloat(w) * scale).rounded()), height: max(1, (CGFloat(h) * scale).rounded()))
    }

    static let wide = CGSize(width: 16, height: 9)

    /// Two to four pictures share a box: two side by side, three as one and two, four as a square.
    static func galleryCells(_ count: Int, in box: CGSize, gap: CGFloat = 4) -> [CGRect] {
        let half = (box.width - gap) / 2
        let tall = box.height
        let short = (box.height - gap) / 2
        switch count {
        case 2:
            return [CGRect(x: 0, y: 0, width: half, height: tall), CGRect(x: half + gap, y: 0, width: half, height: tall)]
        case 3:
            return [
                CGRect(x: 0, y: 0, width: half, height: tall),
                CGRect(x: half + gap, y: 0, width: half, height: short),
                CGRect(x: half + gap, y: short + gap, width: half, height: short),
            ]
        default:
            return [
                CGRect(x: 0, y: 0, width: half, height: short),
                CGRect(x: half + gap, y: 0, width: half, height: short),
                CGRect(x: 0, y: short + gap, width: half, height: short),
                CGRect(x: half + gap, y: short + gap, width: half, height: short),
            ]
        }
    }
}

/// A message's files, as the desktop shows them: photos first as galleries of up to four, then
/// videos, then other files as cards with their name and size.
struct MessageAttachments: View {
    let files: [AttachmentFile]
    let media: RowMedia
    let actions: MessageListActions

    var body: some View {
        let photos = files.filter { $0.attachment.isImage }
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(stride(from: 0, to: photos.count, by: 4)), id: \.self) { start in
                gallery(Array(photos[start..<min(start + 4, photos.count)]))
            }
            ForEach(files.filter { !$0.attachment.isImage }) { file in
                if file.attachment.contentType.hasPrefix("video/") {
                    let size = MediaSize.fit(file.attachment.width, file.attachment.height, in: media.bare, fallback: MediaSize.wide)
                    VideoTile(url: file.url, size: size, label: file.attachment.filename) { actions.view(.video(file.url)) }
                } else {
                    FileCard(file: file, width: media.gallery.width) { actions.openFile(file) }
                }
            }
        }
    }

    @ViewBuilder
    private func gallery(_ group: [AttachmentFile]) -> some View {
        if group.count == 1, let file = group.first {
            let size = MediaSize.fit(file.attachment.width, file.attachment.height, in: media.bare)
            Photo(url: file.url, size: size, label: file.attachment.filename) { actions.view(.image(file.url, title: file.attachment.filename)) }
        } else {
            let box = media.gallery
            let cells = MediaSize.galleryCells(group.count, in: box)
            ZStack(alignment: .topLeading) {
                ForEach(Array(group.enumerated()), id: \.element.id) { index, file in
                    let cell = cells[index]
                    Photo(url: file.url, size: cell.size, label: file.attachment.filename) {
                        actions.view(.image(file.url, title: file.attachment.filename))
                    }
                    .offset(x: cell.minX, y: cell.minY)
                }
            }
            .frame(width: box.width, height: box.height, alignment: .topLeading)
        }
    }
}

/// A picture in a box of its own shape, as a button that opens it full screen. It is decoded at
/// the box's size: a phone's photo is twelve megapixels, the box a few hundred points.
struct Photo: View {
    let url: URL
    let size: CGSize
    let label: String
    let open: () -> Void
    @Environment(\.displayScale) private var scale

    var body: some View {
        Button(action: open) {
            RemoteImage(url: url, maxPixel: max(size.width, size.height) * scale) { Theme.bgTertiary }
                .frame(width: size.width, height: size.height)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open image: \(label)")
    }
}

/// A video's first frame with a play button; it plays full screen.
struct VideoTile: View {
    let url: URL
    let size: CGSize
    let label: String
    let play: () -> Void
    @State private var still: UIImage?
    @Environment(\.displayScale) private var scale

    var body: some View {
        Button(action: play) {
            ZStack {
                Theme.bgTertiary
                if let still = still ?? ImageStore.shared.cachedStill(url) {
                    Image(uiImage: still).resizable().scaledToFill()
                }
                PlayGlyph()
            }
            .frame(width: size.width, height: size.height)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Play video: \(label)")
        .task(id: url) {
            if still == nil { still = await ImageStore.shared.still(of: url, maxPixel: max(size.width, size.height) * scale) }
        }
    }
}

/// The round play button over a still.
struct PlayGlyph: View {
    var body: some View {
        IconView(icon: .play, size: 20)
            .foregroundStyle(Theme.textPrimary)
            .offset(x: 1)
            .frame(width: 48, height: 48)
            .background(Circle().fill(Theme.bgPrimary.opacity(0.72)))
            .overlay(Circle().strokeBorder(Theme.textPrimary.opacity(0.12)))
            .accessibilityHidden(true)
    }
}

/// A file that isn't a photo or a video: its name and size; a tap opens it in Quick Look.
struct FileCard: View {
    let file: AttachmentFile
    let width: CGFloat
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 12) {
                IconView(icon: Self.icon(file.attachment), size: 24)
                    .foregroundStyle(Theme.textSecondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(file.attachment.filename)
                        .type(.md, .medium)
                        .foregroundStyle(Theme.accent)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text(Self.size(file.attachment.size))
                        .type(.xs)
                        .monospacedDigit()
                        .foregroundStyle(Theme.textMuted)
                }
                Spacer(minLength: 0)
            }
            .padding(12)
            .frame(width: width, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgTertiary))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(file.attachment.filename), \(Self.size(file.attachment.size))")
        .accessibilityHint("Opens the file")
    }

    /// The desktop's `fileIcon`: by the file's type, then its extension.
    static func icon(_ attachment: Attachment) -> Icon {
        let type = attachment.contentType
        let name = attachment.filename.lowercased()
        let ext = (name as NSString).pathExtension
        if type.hasPrefix("audio/") { return .fileAudio }
        if type.hasPrefix("video/") { return .fileVideo }
        if ["zip", "tar", "gzip", "7z", "rar", "compressed"].contains(where: type.contains) || ["zip", "tar", "gz", "7z", "rar"].contains(ext) {
            return .fileArchive
        }
        if ["json", "javascript", "typescript", "xml", "x-sh", "x-python", "x-rust"].contains(where: type.contains)
            || ["js", "ts", "tsx", "json", "rs", "py", "sh", "toml", "yml", "yaml"].contains(ext) {
            return .fileCode
        }
        return .fileText
    }

    /// The desktop's `formatFileSize`: "812 B", "1.2 KB", "3.4 MB", "1.1 GB".
    static func size(_ bytes: Int) -> String {
        let value = Double(bytes)
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1_048_576 { return String(format: "%.1f KB", value / 1024) }
        if bytes < 1_073_741_824 { return String(format: "%.1f MB", value / 1_048_576) }
        return String(format: "%.1f GB", value / 1_073_741_824)
    }
}

extension ImageStore {
    /// A video's first frame, read from the server with range requests (only what the frame
    /// needs), and kept with the pictures.
    func still(of url: URL, maxPixel: CGFloat) async -> UIImage? {
        if let still = cachedStill(url) { return still }
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: maxPixel, height: maxPixel)
        guard let frame = try? await generator.image(at: .zero).image else { return nil }
        let still = UIImage(cgImage: frame)
        keepStill(still, for: url)
        return still
    }
}
