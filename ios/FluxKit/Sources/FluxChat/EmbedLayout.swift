import Foundation
import FluxProtocol

/// How an embed shows, by the desktop's rules (src/components/chat/embeds/layout.ts): a bare
/// picture, GIF or video when that's all it is, otherwise a card with whatever it has.
public enum EmbedLayout: Equatable, Sendable {
    case image(Embed, Embed.Media)
    case gifv(Embed, Embed.Media)
    case video(Embed, Embed.Media)
    case card(Card)

    public struct Card: Equatable, Sendable {
        public let embed: Embed
        /// Where the card's title goes.
        public let titleLink: String
        /// Up to four pictures, shown as a gallery.
        public let images: [Embed.Media]
        public let thumbnail: Embed.Media?
        public let video: Embed.Media?
        public let player: Embed.Player?
        /// A YouTube or Vimeo video's still, shown until the video is asked for.
        public let poster: Embed.Media?
    }

    /// Hosts whose players may be framed; the server builds the addresses, this checks them again.
    static let playerHosts: [String: Set<String>] = [
        "youtube": ["www.youtube-nocookie.com", "www.youtube.com"],
        "vimeo": ["player.vimeo.com"],
        "spotify": ["open.spotify.com"],
        "soundcloud": ["w.soundcloud.com"],
    ]

    static func isSafe(_ player: Embed.Player) -> Bool {
        guard let src = URL(string: player.src), src.scheme == "https", let host = src.host() else { return false }
        return playerHosts[player.kind]?.contains(host) == true
    }

    public static func layout(_ embed: Embed) -> EmbedLayout? {
        guard Links.parses(embed.url) else { return nil }
        let images = (embed.images ?? []).filter { !$0.id.isEmpty }
        let bareText = embed.title == nil && embed.description == nil
        if embed.kind == .image, let first = images.first, bareText {
            return .image(embed, first)
        }
        if embed.kind == .gifv, let video = embed.video, !video.id.isEmpty {
            return .gifv(embed, video)
        }
        if embed.kind == .video, let video = embed.video, !video.id.isEmpty, bareText, embed.player == nil {
            return .video(embed, video)
        }
        let player = embed.player.flatMap { isSafe($0) ? $0 : nil }
        var cardImages = Array(images.prefix(4))
        var thumbnail = embed.thumbnail.flatMap { $0.id.isEmpty ? nil : $0 }
        var poster: Embed.Media?
        if let player, player.kind == "youtube" || player.kind == "vimeo" {
            // The video's still stands in for the player until it's asked for.
            poster = cardImages.first ?? thumbnail
            cardImages = []
            thumbnail = nil
        }
        let titleLink = embed.titleUrl.flatMap { Links.parses($0) ? $0 : nil } ?? embed.url
        return .card(Card(
            embed: embed,
            titleLink: titleLink,
            images: cardImages,
            thumbnail: thumbnail,
            video: embed.video.flatMap { $0.id.isEmpty ? nil : $0 },
            player: player,
            poster: poster
        ))
    }

    /// A card's fields in rows: inline fields share a row, up to three; any other has its own.
    public static func fieldRows(_ fields: [Embed.Field]) -> [[Embed.Field]] {
        var rows: [[Embed.Field]] = []
        for field in fields {
            if field.inline == true, let last = rows.last, last.count < 3, last.allSatisfy({ $0.inline == true }) {
                rows[rows.count - 1].append(field)
            } else {
                rows.append([field])
            }
        }
        return rows
    }

    /// Whether it can stand in for the link it came from: media can, and a card with a title.
    public var replacesLink: Bool {
        if case .card(let card) = self { return card.embed.title != nil }
        return true
    }

    public var embed: Embed {
        switch self {
        case .image(let embed, _), .gifv(let embed, _), .video(let embed, _): embed
        case .card(let card): card.embed
        }
    }
}

/// The links in message text by the rules of src/lib/links.ts and the server's `embeds::urls`, so
/// a message reads the same before and after its embeds arrive.
extension Links {
    /// Each message embeds at most this many links.
    public static let maxEmbeds = 5

    public struct Found: Equatable, Sendable {
        public let url: String
        /// Where the link text starts and ends, in UTF-16 offsets as the desktop counts them.
        public let start: Int
        public let end: Int
        /// Written as `<url>`: shown as a link, never embedded.
        public let suppressed: Bool

        public init(url: String, start: Int, end: Int, suppressed: Bool) {
            self.url = url
            self.start = start
            self.end = end
            self.suppressed = suppressed
        }
    }

    /// Every http(s) link in `text`, in order (lib/links.ts findLinks). A link runs to whitespace
    /// or an angle bracket, less trailing punctuation and brackets it didn't open.
    public static func find(_ text: String) -> [Found] {
        let s = U16(text)
        var found: [Found] = []
        var from = 0
        while true {
            let http = s.index(of: "http://", from: from)
            let https = s.index(of: "https://", from: from)
            let start = [http, https].filter { $0 >= 0 }.min() ?? -1
            if start < 0 { return found }
            var stop = start
            while stop < s.count, !Chars.isAddressStop(s.u[stop]) { stop += 1 }
            let url = trim(s.text(start, stop))
            let end = start + url.utf16.count
            from = max(end, start + 1)
            guard parses(url) else { continue }
            found.append(Found(url: url, start: start, end: end, suppressed: s[start - 1] == 0x3C && s[end] == 0x3E))
        }
    }

    /// The links that get embeds: outside code, not suppressed, each once, at most five.
    public static func embedLinks(_ text: String) -> [String] {
        let outsideCode = text
            .replacingOccurrences(of: "```([A-Za-z0-9_+-]*)\\n?([\\s\\S]*?)```", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "`([^`\\n]+)`", with: " ", options: .regularExpression)
        var urls: [String] = []
        for link in find(outsideCode) where !link.suppressed && !urls.contains(link.url) {
            urls.append(link.url)
            if urls.count == maxEmbeds { break }
        }
        return urls
    }

    /// The text is one link and nothing else, as `isLinkOnly` in renderMessage.ts reads it.
    public static func isOnlyLink(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let links = find(trimmed)
        return links.count == 1 && links[0].url == trimmed
    }
}
