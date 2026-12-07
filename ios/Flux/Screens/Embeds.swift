import AVFoundation
import FluxChat
import FluxProtocol
import Observation
import SwiftUI
import WebKit

/// Embeds asked for one link at a time, for messages the server hasn't unfurled (the desktop's
/// useLinkEmbed). Kept for the session, "none" included, so a row drawn again doesn't ask again.
@MainActor
@Observable
final class LinkPreviews {
    enum Result: Equatable {
        case none
        case embed(Embed)
    }

    private(set) var results: [String: Result] = [:]
    @ObservationIgnored private var asking: Set<String> = []
    @ObservationIgnored private let api: APIClient

    init(api: APIClient) {
        self.api = api
    }

    func layout(_ url: String) -> EmbedLayout? {
        guard case .embed(let embed)? = results[url] else { return nil }
        return EmbedLayout.layout(embed)
    }

    func load(_ url: String) async {
        guard results[url] == nil, asking.insert(url).inserted else { return }
        defer { asking.remove(url) }
        // A failure isn't kept: the next look asks again.
        if let embed = try? await api.linkPreview(url) {
            results[url] = .embed(embed)
        } else if !Task.isCancelled {
            results[url] = results[url] ?? .none
        }
    }
}

/// A message's embeds in link order: the server's once it has unfurled the message, and until
/// then each link asked for.
struct MessageEmbeds: View {
    let embeds: [EmbedLayout]?
    let links: [String]
    let media: RowMedia
    let actions: MessageListActions

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let embeds {
                ForEach(Array(embeds.enumerated()), id: \.offset) { _, layout in
                    EmbedSlot(layout: layout, media: media, actions: actions).padding(.top, 4)
                }
            } else {
                ForEach(links, id: \.self) { url in
                    ZStack(alignment: .topLeading) {
                        if let layout = media.previews.layout(url) {
                            EmbedSlot(layout: layout, media: media, actions: actions).padding(.top, 4)
                        }
                    }
                    .task(id: url) { await media.previews.load(url) }
                }
            }
        }
    }
}

/// One embed: a bare picture, GIF or video, or a card.
struct EmbedSlot: View {
    let layout: EmbedLayout
    let media: RowMedia
    let actions: MessageListActions

    var body: some View {
        switch layout {
        case .image(_, let picture):
            let size = MediaSize.fit(picture.width, picture.height, in: media.bare)
            EmbedPicture(picture: picture, size: size, api: media.api, label: "Image") {
                actions.view(.image(media.api.embedMediaURL(picture), title: "Image"))
            }
        case .gifv(let embed, let video):
            let size = MediaSize.fit(video.width, video.height, in: media.bare, fallback: MediaSize.wide)
            LoopingVideo(url: media.api.embedMediaURL(video))
                .frame(width: size.width, height: size.height)
                .background(Theme.bgTertiary)
                .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                .accessibilityElement()
                .accessibilityLabel(embed.title ?? "GIF")
        case .video(_, let video):
            let size = MediaSize.fit(video.width, video.height, in: media.bare, fallback: MediaSize.wide)
            let url = media.api.embedMediaURL(video)
            VideoTile(url: url, size: size, label: "Video") { actions.view(.video(url)) }
        case .card(let card):
            EmbedCard(card: card, media: media, actions: actions)
        }
    }
}

/// A picture through the server's media proxy, asked for at the width it is shown at.
struct EmbedPicture: View {
    let picture: Embed.Media
    let size: CGSize
    let api: APIClient
    let label: String
    var open: (() -> Void)?
    @Environment(\.displayScale) private var scale

    var body: some View {
        let image = RemoteImage(url: api.embedMediaURL(picture, width: pixels)) { Theme.bgTertiary }
            .frame(width: size.width, height: size.height)
            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
        if let open {
            Button(action: open) { image.contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .accessibilityLabel("Open image: \(label)")
        } else {
            image.accessibilityHidden(true)
        }
    }

    /// As wide as the picture must be to cover the box (wider when it is wider than the box),
    /// in pixels. The desktop's `coverWidth`.
    private var pixels: Int {
        var width = size.width
        if let w = picture.width, let h = picture.height, w > 0, h > 0 {
            width = max(size.width, (size.height * CGFloat(w) / CGFloat(h)).rounded(.down))
        }
        return Int((width * min(scale, 3)).rounded(.up))
    }
}

/// A link's card, as the desktop draws it: where it's from, who made it, its title and
/// description, fields, a thumbnail beside the text, pictures, video or a player under it, and a
/// footer.
struct EmbedCard: View {
    let card: EmbedLayout.Card
    let media: RowMedia
    let actions: MessageListActions
    @State private var playing = false

    private var width: CGFloat { min(432, media.width) }
    private var inner: CGFloat { width - 32 }
    private var strip: Embed.Player? {
        card.player.flatMap { $0.kind == "spotify" || $0.kind == "soundcloud" ? $0 : nil }
    }
    private var label: String { card.embed.title ?? card.embed.provider?.name ?? "Link preview" }

    var body: some View {
        let embed = card.embed
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 8) {
                    if let provider = embed.provider {
                        LinkText(text: provider.name, url: provider.url, step: .xs, weight: .regular, color: Theme.textMuted)
                    }
                    if let author = embed.author, author.name != embed.provider?.name {
                        LinkText(text: author.name, url: author.url, step: .sm, weight: .medium, color: Theme.textPrimary)
                    }
                    if let title = embed.title {
                        LinkText(text: title, url: card.titleLink, step: .md, weight: .semibold, color: Theme.textPrimary)
                    }
                    if let description = embed.description {
                        Text(Self.linkified(description))
                            .type(.sm)
                            .foregroundStyle(Theme.textSecondary)
                            .tint(Theme.accent)
                            .lineLimit(embed.kind == .rich ? 12 : 4)
                    }
                    if let fields = embed.fields, !fields.isEmpty {
                        fieldRows(fields)
                    }
                }
                .padding(.top, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                if let thumbnail = card.thumbnail, !(strip != nil && playing) {
                    thumbnailView(thumbnail)
                }
            }
            mediaArea
            footer
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 16)
        .frame(width: width, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }

    private func fieldRows(_ fields: [Embed.Field]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(EmbedLayout.fieldRows(fields).enumerated()), id: \.offset) { _, row in
                HStack(alignment: .top, spacing: 16) {
                    ForEach(Array(row.enumerated()), id: \.offset) { _, field in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(field.name).type(.xs, .semibold).foregroundStyle(Theme.textPrimary)
                            Text(field.value).type(.sm).foregroundStyle(Theme.textSecondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func thumbnailView(_ thumbnail: Embed.Media) -> some View {
        let size = MediaSize.fit(thumbnail.width, thumbnail.height, in: CGSize(width: 80, height: 80))
        if strip != nil {
            Button { playing = true } label: {
                EmbedPicture(picture: thumbnail, size: size, api: media.api, label: label)
                    .overlay { PlayGlyph().scaleEffect(0.75) }
            }
            .buttonStyle(.plain)
            .padding(.top, 8)
            .accessibilityLabel("Play \(label)")
        } else {
            EmbedPicture(picture: thumbnail, size: size, api: media.api, label: label) {
                actions.view(.image(media.api.embedMediaURL(thumbnail), title: label))
            }
            .padding(.top, 8)
        }
    }

    @ViewBuilder
    private var mediaArea: some View {
        let box = CGSize(width: min(400, inner), height: 300)
        let frame = card.player.flatMap { $0.kind == "youtube" || $0.kind == "vimeo" ? $0 : nil }
        if !card.images.isEmpty || card.video != nil || frame != nil || (strip != nil && (playing || card.thumbnail == nil)) {
            VStack(alignment: .leading, spacing: 8) {
                if !card.images.isEmpty {
                    gallery(box)
                }
                if let video = card.video {
                    let size = MediaSize.fit(video.width, video.height, in: box, fallback: MediaSize.wide)
                    let url = media.api.embedMediaURL(video)
                    VideoTile(url: url, size: size, label: label) { actions.view(.video(url)) }
                }
                if let frame {
                    let size = MediaSize.fit(frame.width, frame.height, in: box, fallback: MediaSize.wide)
                    if playing, let src = WebPlayer.source(frame) {
                        WebPlayer(src: src, origin: media.api.baseURL)
                            .frame(width: size.width, height: size.height)
                            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                    } else {
                        Button { playing = true } label: {
                            ZStack {
                                Theme.bgPrimary
                                if let poster = card.poster {
                                    EmbedPicture(picture: poster, size: size, api: media.api, label: label)
                                }
                                PlayGlyph()
                            }
                            .frame(width: size.width, height: size.height)
                            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Play \(label)")
                    }
                }
                if let strip {
                    if playing, let src = WebPlayer.source(strip) {
                        WebPlayer(src: src, origin: media.api.baseURL)
                            .frame(width: inner, height: CGFloat(min(strip.height, 380)))
                            .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                    } else if card.thumbnail == nil {
                        Button { playing = true } label: {
                            HStack(spacing: 6) {
                                IconView(icon: .play, size: 14)
                                Text("Play on \(card.embed.provider?.name ?? "the site")")
                            }
                        }
                        .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                    }
                }
            }
            .padding(.top, 12)
        }
    }

    private func gallery(_ box: CGSize) -> some View {
        Group {
            if card.images.count == 1, let picture = card.images.first {
                let size = MediaSize.fit(picture.width, picture.height, in: box)
                EmbedPicture(picture: picture, size: size, api: media.api, label: label) {
                    actions.view(.image(media.api.embedMediaURL(picture), title: label))
                }
            } else {
                let cells = MediaSize.galleryCells(card.images.count, in: CGSize(width: box.width, height: (box.width * 0.75).rounded()))
                ZStack(alignment: .topLeading) {
                    ForEach(Array(card.images.enumerated()), id: \.offset) { index, picture in
                        EmbedPicture(picture: picture, size: cells[index].size, api: media.api, label: label) {
                            actions.view(.image(media.api.embedMediaURL(picture), title: label))
                        }
                        .offset(x: cells[index].minX, y: cells[index].minY)
                    }
                }
                .frame(width: box.width, height: (box.width * 0.75).rounded(), alignment: .topLeading)
            }
        }
    }

    @ViewBuilder
    private var footer: some View {
        let time = card.embed.timestamp.flatMap(Timestamp.parse).map(relativeTime) ?? ""
        let text = [card.embed.footer?.text, time.isEmpty ? nil : time].compactMap { $0 }.joined(separator: " · ")
        if !text.isEmpty {
            Text(text)
                .type(.xs)
                .foregroundStyle(Theme.textMuted)
                .padding(.top, 8)
        }
    }

    /// The description's links, made tappable; nothing else in it is formatted.
    static func linkified(_ text: String) -> AttributedString {
        var result = AttributedString()
        var cursor = text.startIndex
        for link in Links.find(text) {
            guard let range = text.range(of: link.url, range: cursor..<text.endIndex) else { continue }
            result += AttributedString(text[cursor..<range.lowerBound])
            var linked = AttributedString(link.url)
            linked.link = URL(string: link.url)
            result += linked
            cursor = range.upperBound
        }
        result += AttributedString(text[cursor...])
        return result
    }
}

/// A line of a card that goes somewhere when it has an address.
private struct LinkText: View {
    let text: String
    let url: String?
    let step: TypeStep
    let weight: Inter.Weight
    let color: Color

    var body: some View {
        let label = Text(text).type(step, weight).foregroundStyle(color).multilineTextAlignment(.leading)
        if let url, Links.parses(url), let address = URL(string: url) {
            Link(destination: address) { label }
        } else {
            label
        }
    }
}

/// A GIF (served as a video): muted, on a loop, while it is on screen, as the desktop's plays.
struct LoopingVideo: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> LoopView {
        LoopView()
    }

    func updateUIView(_ view: LoopView, context: Context) {
        view.show(url)
    }

    static func dismantleUIView(_ view: LoopView, coordinator: ()) {
        view.stop()
    }

    final class LoopView: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
        private var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
        private var looper: AVPlayerLooper?
        private var url: URL?

        func show(_ url: URL) {
            guard url != self.url else { return }
            self.url = url
            let player = AVQueuePlayer()
            player.isMuted = true
            player.preventsDisplaySleepDuringVideoPlayback = false
            looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: url))
            playerLayer.videoGravity = .resizeAspectFill
            playerLayer.player = player
            if window != nil { player.play() }
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window == nil { playerLayer.player?.pause() } else { playerLayer.player?.play() }
        }

        func stop() {
            playerLayer.player?.pause()
            looper = nil
            playerLayer.player = nil
            url = nil
        }
    }
}

/// A YouTube, Vimeo, Spotify or SoundCloud player, framed as the desktop frames it: an iframe
/// in a page from the server's address, which these players want as the referrer. Links out of
/// it open in their own app or Safari.
struct WebPlayer: UIViewRepresentable {
    let src: URL
    let origin: URL

    /// The player's address, played in the message rather than full screen.
    static func source(_ player: Embed.Player) -> URL? {
        guard var parts = URLComponents(string: player.src) else { return nil }
        if player.kind == "youtube" {
            parts.queryItems = (parts.queryItems ?? []) + [URLQueryItem(name: "playsinline", value: "1")]
        }
        return parts.url
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.websiteDataStore = .nonPersistent()
        if AppConfig.silent {
            // In every frame, before the player's own scripts: media "plays" without playing, and
            // audio contexts stay suspended.
            let script = """
            HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
            for (const name of ["AudioContext", "webkitAudioContext"]) {
              const Original = window[name];
              if (!Original) continue;
              window[name] = class extends Original {
                constructor(...args) { super(...args); this.suspend(); }
                resume() { return Promise.resolve(); }
              };
            }
            """
            configuration.userContentController.addUserScript(
                WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: false)
            )
        }
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false
        view.backgroundColor = .black
        view.scrollView.isScrollEnabled = false
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.loadHTMLString(Self.page(src), baseURL: origin)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.stopLoading()
        view.loadHTMLString("", baseURL: nil)
    }

    static func page(_ src: URL) -> String {
        let attribute = src.absoluteString
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        return """
        <!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
        <style>html,body{margin:0;height:100%;background:#000;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style>
        </head><body><iframe src="\(attribute)" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></body></html>
        """
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        private var loaded = false

        /// The page itself and the player's own frame load here; anything else leaves the app.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if action.targetFrame?.isMainFrame == false { return .allow }
            if !loaded {
                loaded = true
                return .allow
            }
            if let url = action.request.url, Links.parses(url.absoluteString) { await UIApplication.shared.open(url) }
            return .cancel
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = action.request.url, Links.parses(url.absoluteString) { UIApplication.shared.open(url) }
            return nil
        }
    }
}
