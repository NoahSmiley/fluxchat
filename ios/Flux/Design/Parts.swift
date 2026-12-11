import SwiftUI
import UIKit

/// The lucide icons the app uses, drawn as the desktop draws them (ios/scripts/icons.mjs).
enum Icon: String {
    case alert = "circle-alert"
    case attach = "paperclip"
    /// Someone talking in a room, as their card says it.
    case inRoom = "audio-lines"
    case back = "arrow-left"
    case bell
    case bellOff = "bell-off"
    case camera
    case check
    case chevronDown = "chevron-down"
    case chevronRight = "chevron-right"
    case close = "x"
    case copy
    case delete = "trash-2"
    case directMessages = "messages-square"
    case edit = "pencil"
    case file
    case fileArchive = "file-archive"
    case fileAudio = "file-audio"
    case fileCode = "file-code"
    case fileText = "file-text"
    case fileVideo = "file-video"
    case folder
    case messageSquare = "message-square"
    case userPen = "user-pen"
    case hash
    case home = "house"
    case lock
    case menu
    case mention = "at-sign"
    case members = "users"
    case photo = "image"
    case pin
    case play
    case plus
    case reply
    case search
    case settings
    case share
    case signOut = "log-out"
    case smile
    case channelStart = "message-square-text"
    case send = "send-horizontal"
    case react = "smile-plus"
    /// Threads' own mark (lucide's Workflow), wherever a thread shows, as on the desktop.
    case thread = "workflow"
    case voice = "volume-2"
    // The call bar, as the desktop's voice controls.
    case mic
    case micOff = "mic-off"
    case headphones
    case headphonesOff = "headphone-off"
    case leaveCall = "phone-off"
    /// A sharer's mark on their face on the call's stage, as the desktop's.
    case screenShare = "screen-share"
    // Streams, the room's music and the soundboard (Screens/Room).
    case stream = "monitor"
    case music
    case pause
    case skip = "skip-forward"
    case volumeLow = "volume-1"
    case volumeOff = "volume-x"
    case fullScreen = "maximize-2"
    case exitFullScreen = "minimize-2"
    case pictureInPicture = "picture-in-picture-2"
    case star
    /// A favorite's star: lucide's Star filled, as the desktop fills it (gifs.css).
    case starFilled = "star-filled"
    case starOff = "star-off"
    case details = "activity"
    // Direct messages and their keys.
    case keyRound = "key-round"
    case shieldAlert = "shield-alert"
    case shieldCheck = "shield-check"
    case newMessage = "square-pen"
    case triangleAlert = "triangle-alert"
    // The emoji picker's jump bar, by section, as the desktop's (EmojiPicker.tsx, CATEGORY_ICONS).
    case clock
    case leaf
    case apple
    case volleyball
    case car
    case lightbulb
    case heart
    case flag
    // The rest of the chat: the message sheet, pins, polls, the expression picker, search.
    case arrowDown = "arrow-down"
    case calendar = "calendar-days"
    case download
    case ellipsis
    case externalLink = "external-link"
    case forward
    case gif
    case imageDown = "image-down"
    case jump = "corner-down-right"
    case link
    case pinOff = "pin-off"
    case poll = "chart-bar-big"
    case sticker
    case user
    case video
}

struct IconView: View {
    let icon: Icon
    var size: CGFloat = 16

    var body: some View {
        Image(icon.rawValue)
            .renderingMode(.template)
            .resizable()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// The Flux mark: a ring with two arrows leaving it (src/components/FluxLogo.tsx).
struct FluxMark: View {
    var size: CGFloat = 44

    var body: some View {
        Canvas { context, canvas in
            let s = canvas.width / 100
            var ring = Path()
            ring.addEllipse(in: CGRect(x: 26 * s, y: 26 * s, width: 48 * s, height: 48 * s))
            ring.addEllipse(in: CGRect(x: 36 * s, y: 36 * s, width: 28 * s, height: 28 * s))
            context.fill(ring, with: .color(Theme.textPrimary), style: FillStyle(eoFill: true))
            let arrows: [(CGPoint, CGPoint, [CGPoint])] = [
                (CGPoint(x: 68, y: 32), CGPoint(x: 80, y: 20), [CGPoint(x: 74, y: 18), CGPoint(x: 82, y: 18), CGPoint(x: 82, y: 26)]),
                (CGPoint(x: 32, y: 68), CGPoint(x: 20, y: 80), [CGPoint(x: 18, y: 74), CGPoint(x: 18, y: 82), CGPoint(x: 26, y: 82)]),
            ]
            for (start, end, head) in arrows {
                var line = Path()
                line.move(to: CGPoint(x: start.x * s, y: start.y * s))
                line.addLine(to: CGPoint(x: end.x * s, y: end.y * s))
                context.stroke(line, with: .color(Theme.textPrimary), style: StrokeStyle(lineWidth: 3.5 * s, lineCap: .round))
                var tip = Path()
                tip.addLines(head.map { CGPoint(x: $0.x * s, y: $0.y * s) })
                tip.closeSubpath()
                context.fill(tip, with: .color(Theme.textPrimary))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// A person: their picture, or their initials on graphite (identity is not cyan's job), with the
/// desktop's status dot cut out of the surface behind it (Avatar.css).
struct Avatar: View {
    let name: String
    let url: String?
    var size: CGFloat = 40
    /// online, idle or dnd shows a dot; anything else none.
    var status: String?
    /// The surface behind the avatar, which the dot is cut out of.
    var surface: Color = Theme.bgPrimary
    /// The longest side to decode the picture at, in pixels: by default three times the size. A
    /// face that changes size (the call's stage) decodes once at its largest.
    var pixels: CGFloat?

    var body: some View {
        ZStack {
            Circle().fill(Theme.avatarFace)
            if let url, let address = URL(string: url) {
                RemoteImage(url: address, maxPixel: pixels ?? size * 3) { initials }
            } else {
                initials
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        // A hairline inside the edge keeps dark pictures from bleeding into dark surfaces.
        .overlay(Circle().strokeBorder(Theme.textPrimary.opacity(0.08), lineWidth: 1))
        .overlay(alignment: .bottomTrailing) {
            if let color = Self.statusColor(status) {
                let cut = min(max(2, size * 0.06), 3)
                // The desktop's dot box holds its cut-out ring (Avatar.css): the colour is the box less the ring.
                let dot = min(max(10, size * 0.3), 18) - 2 * cut
                Circle()
                    .fill(color)
                    .frame(width: dot, height: dot)
                    .padding(cut)
                    .background(Circle().fill(surface))
                    // Centered on the point 15% in from the corner, as the desktop places it.
                    .offset(x: dot / 2 + cut - size * 0.15, y: dot / 2 + cut - size * 0.15)
            }
        }
        .accessibilityHidden(true)
    }

    /// DESIGN.md's presence colors.
    static func statusColor(_ status: String?) -> Color? {
        switch status {
        case "online": Theme.statusOnline
        case "idle": Theme.statusIdle
        case "dnd": Theme.statusDnd
        default: nil
        }
    }

    /// The desktop's words for a status (profile/ProfileCard.tsx, STATUS_LABELS).
    nonisolated static func statusLabel(_ status: String?) -> String {
        switch status {
        case "online": "Online"
        case "idle": "Idle"
        case "dnd": "Do not disturb"
        case "invisible": "Invisible"
        default: "Offline"
        }
    }

    private var initials: some View {
        let letters = Self.initials(of: name)
        return Text(letters)
            .font(Inter.font(size * (letters.count == 2 ? 0.36 : 0.4), .semibold))
            .foregroundStyle(Theme.textSecondary)
    }

    static func initials(of name: String) -> String {
        Monogram.initials(of: name)
    }
}

/// The desktop's Badge: a count (a pill, a circle for one digit) or a label ("Owner").
struct Badge: View {
    enum Tone {
        case neutral
        case accent
        case mention
        case danger
    }

    var count: Int?
    var label: String?
    var tone = Tone.neutral

    var body: some View {
        if let count {
            Text(count > 99 ? "99+" : "\(count)")
                .font(Inter.font(11, .semibold))
                .monospacedDigit()
                .foregroundStyle(on)
                // Its digits roll to the next count (it pops in where it's shown: `.transition(.pop)`).
                .rolling(min(count, 100))
                .padding(.horizontal, 4)
                .frame(minWidth: 16, minHeight: 16)
                .background(Capsule().fill(color))
        } else if let label {
            Text(label)
                .type(size: 12, leading: 16, .medium)
                .foregroundStyle(tone == .neutral ? Theme.textSecondary : color)
                .padding(.horizontal, 6)
                .frame(minHeight: 18)
                .background(RoundedRectangle(cornerRadius: Theme.radiusXS).fill(tone == .neutral ? Theme.modifierActive : color.opacity(0.14)))
        }
    }

    private var color: Color {
        switch tone {
        case .neutral: Theme.bgHover
        case .accent: Theme.accent
        case .mention: Theme.mention
        case .danger: Theme.danger
        }
    }

    private var on: Color {
        switch tone {
        case .neutral: Theme.textPrimary
        case .accent: Theme.onAccent
        case .mention: Theme.onMention
        case .danger: Color(hex: 0x1D0A0B)
        }
    }
}

/// The desktop's IconButton at a touch's size: the icon in the secondary text color on nothing,
/// the active tint under it while pressed.
struct IconButtonStyle: ButtonStyle {
    var size: CGFloat = 44

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(configuration.isPressed ? Theme.textPrimary : Theme.textSecondary)
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(configuration.isPressed ? Theme.modifierActive : .clear))
            .contentShape(Rectangle())
    }
}

/// A row that tints while pressed, as rows on the desktop do while pointed at.
struct RowButtonStyle: ButtonStyle {
    var radius: CGFloat = 0

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(RoundedRectangle(cornerRadius: radius).fill(configuration.isPressed ? Theme.modifierHover : .clear))
    }
}

/// Decoded pictures, kept in memory; the bytes are kept on disk by URLCache, and profile
/// pictures and uploads come with long cache lifetimes.
@MainActor
final class ImageStore {
    static let shared = ImageStore()
    private let cache = NSCache<NSURL, UIImage>()
    private var loading: [URL: Task<UIImage?, Never>] = [:]

    func cached(_ url: URL, maxPixel: CGFloat? = nil) -> UIImage? { cache.object(forKey: key(url, maxPixel)) }

    /// The picture at `url`, decoded no larger than `maxPixel` on its long side: a photo from a
    /// phone is twelve megapixels, and the list shows it a few hundred points wide.
    func load(_ url: URL, maxPixel: CGFloat? = nil) async -> UIImage? {
        let key = key(url, maxPixel)
        if let image = cache.object(forKey: key) { return image }
        if let task = loading[key as URL] { return await task.value }
        let task = Task<UIImage?, Never> {
            guard let (data, response) = try? await URLSession.shared.data(from: url),
                  (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            return await Task.detached(priority: .userInitiated) { Self.decode(data, maxPixel: maxPixel) }.value
        }
        loading[key as URL] = task
        let image = await task.value
        loading[key as URL] = nil
        if let image { cache.setObject(image, forKey: key) }
        return image
    }

    /// A video's first frame, once read (Attachments.swift).
    func cachedStill(_ url: URL) -> UIImage? { cache.object(forKey: key(url, fragment: "still")) }

    func keepStill(_ still: UIImage, for url: URL) {
        cache.setObject(still, forKey: key(url, fragment: "still"))
    }

    private func key(_ url: URL, _ maxPixel: CGFloat?) -> NSURL {
        guard let maxPixel else { return url as NSURL }
        return key(url, fragment: "\(Int(maxPixel))")
    }

    private func key(_ url: URL, fragment: String) -> NSURL {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        parts.fragment = fragment
        return parts.url! as NSURL
    }

    nonisolated static func decode(_ data: Data, maxPixel: CGFloat?) -> UIImage? {
        guard let maxPixel, let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            return UIImage(data: data)?.preparingForDisplay()
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
            kCGImageSourceCreateThumbnailWithTransform: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }
}

struct RemoteImage<Placeholder: View>: View {
    let url: URL
    /// The longest side to decode, in pixels; nil keeps the picture's own size.
    var maxPixel: CGFloat?
    @ViewBuilder var placeholder: () -> Placeholder
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image = image ?? ImageStore.shared.cached(url, maxPixel: maxPixel) {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                placeholder()
            }
        }
        .task(id: url) {
            if image == nil { image = await ImageStore.shared.load(url, maxPixel: maxPixel) }
        }
    }
}

/// The desktop's Button primitive: primary (accent), secondary (hairline) or ghost.
struct FluxButtonStyle: ButtonStyle {
    enum Variant {
        case primary
        case secondary
        case ghost
    }

    var variant: Variant
    /// 40 is the desktop's large size, 32 its default.
    var height: CGFloat = 40
    var fullWidth = true

    func makeBody(configuration: Configuration) -> some View {
        FluxButton(configuration: configuration, variant: variant, height: height, fullWidth: fullWidth)
    }

    private struct FluxButton: View {
        let configuration: ButtonStyleConfiguration
        let variant: Variant
        let height: CGFloat
        let fullWidth: Bool
        @Environment(\.isEnabled) private var isEnabled
        /// Larger with the reader's text size, never smaller.
        @Environment(\.dynamicTypeSize) private var dynamicType

        var body: some View {
            configuration.label
                .font(Inter.font((height >= 40 ? 14 : 13) * max(1, Inter.scale(dynamicType)), .medium))
                .foregroundStyle(foreground)
                .padding(.horizontal, height >= 40 ? 16 : 12)
                .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: height)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(background))
                .overlay {
                    if variant == .secondary {
                        RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border)
                    }
                }
                .opacity(isEnabled ? 1 : 0.4)
                .contentShape(Rectangle())
        }

        private var foreground: Color {
            switch variant {
            case .primary: Theme.onAccent
            case .secondary: Theme.textPrimary
            case .ghost: configuration.isPressed ? Theme.textPrimary : Theme.textSecondary
            }
        }

        private var background: Color {
            switch variant {
            case .primary: configuration.isPressed ? Theme.accentPressed : Theme.accent
            case .secondary: configuration.isPressed ? Theme.textPrimary.opacity(0.12) : Theme.textPrimary.opacity(0.05)
            case .ghost: configuration.isPressed ? Theme.pressed : .clear
            }
        }
    }
}

/// A spinner that appears only once something has taken a moment (300 ms), so quick loads
/// flash nothing. `label` is the desktop Spinner's ("Loading", or what is loading).
struct DelayedSpinner: View {
    var label = "Loading"
    @State private var shown = false

    var body: some View {
        ProgressView()
            .controlSize(.small)
            .tint(Theme.textMuted)
            .opacity(shown ? 1 : 0)
            .task {
                try? await Task.sleep(for: .milliseconds(300))
                shown = true
            }
            .accessibilityLabel(label)
    }
}
