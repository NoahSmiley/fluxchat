import FluxChat
import FluxProtocol
import ImageIO
import SwiftUI
import UIKit

/// The composer's picker, as the desktop's (picker/PickerTabs.tsx): Emoji, the community's
/// Stickers, and GIFs, along the top. An emoji goes into the text; a sticker or a GIF goes out at
/// once, on its own, and the draft stays. GIFs show while the server has them on, and for admins
/// while it needs a key, which their tab then says.
struct ExpressionPicker: View {
    enum Tab: String, CaseIterable {
        case emoji = "Emoji"
        case stickers = "Stickers"
        case gifs = "GIFs"
    }

    let insertEmoji: (String) -> Void
    let sendSticker: (Sticker) -> Void
    let sendGif: (Gif, String) -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @AppStorage("flux-picker-tab") private var tab = Tab.emoji
    @State private var gifStatus: GifStatus?
    @State private var emojiImages: [String: UIImage] = [:]

    private var tabs: [Tab] {
        let gifs = gifStatus.map { $0.enabled || $0.keyMissing } ?? false
        return gifs ? Tab.allCases : [.emoji, .stickers]
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 2) {
                ForEach(tabs, id: \.self) { option in
                    Button { tab = option } label: {
                        Text(option.rawValue)
                            .type(.sm, .medium)
                            .foregroundStyle(tab == option ? Theme.textPrimary : Theme.textSecondary)
                            .frame(maxWidth: .infinity, minHeight: 32)
                            // The small SegmentedControl's raised key: radius-sm less its padding, a hairline round it.
                            .background(RoundedRectangle(cornerRadius: Theme.radiusXS).fill(tab == option ? Theme.bgHover : .clear))
                            .overlay(RoundedRectangle(cornerRadius: Theme.radiusXS).strokeBorder(tab == option ? Theme.textPrimary.opacity(0.1) : .clear))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(tab == option ? .isSelected : [])
                    .accessibilityIdentifier("picker-\(option.rawValue)")
                }
            }
            .padding(2)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
            .padding(.horizontal, 16)
            .padding(.top, 16)
            switch tabs.contains(tab) ? tab : .emoji {
            case .emoji:
                EmojiPicker(custom: chat.customEmojis, images: emojiImages, pick: insertEmoji, embedded: true)
            case .stickers:
                StickerTab(send: sendSticker)
            case .gifs:
                GifTab(status: gifStatus, send: sendGif)
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Theme.bgSecondary)
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bgSecondary)
        .task { gifStatus = try? await session.api.gifStatus() }
        .task { await loadEmojiImages() }
    }

    private func loadEmojiImages() async {
        for emoji in chat.customEmojis where emojiImages[emoji.name] == nil {
            let url = session.api.baseURL.appending(path: "api/files/\(emoji.attachmentId)/\(emoji.filename)")
            if let image = await ImageStore.shared.load(url) { emojiImages[emoji.name] = image }
        }
    }
}

/// Stickers lately sent from this phone, newest first (stickers/recents.ts): they lead the grid.
enum StickerRecents {
    private static let key = "flux-sticker-recents"

    static func load() -> [String] {
        Array((UserDefaults.standard.stringArray(forKey: key) ?? []).prefix(24))
    }

    static func record(_ id: String) {
        UserDefaults.standard.set(Array(([id] + load().filter { $0 != id }).prefix(24)), forKey: key)
    }
}

/// The picker's Stickers tab (StickerTab.tsx): the community's set as a grid, the ones sent lately
/// first, with a search by name. Picking one sends it. The set loads again as the tab opens; until
/// it is here the tab says it is loading, or that it couldn't load, with a retry.
private struct StickerTab: View {
    let send: (Sticker) -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var recents = StickerRecents.load()

    private let columns = Array(repeating: GridItem(.flexible(), spacing: 8), count: 4)

    private var shown: [Sticker] {
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        let rank = Dictionary(recents.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        return chat.stickerList.enumerated()
            .filter { query.isEmpty || $0.element.name.lowercased().contains(query) }
            .sorted { (rank[$0.element.id] ?? .max, $0.offset) < (rank[$1.element.id] ?? .max, $1.offset) }
            .map(\.element)
    }

    var body: some View {
        VStack(spacing: 0) {
            PickerSearch(text: $search, prompt: "Search stickers", id: "sticker-search")
            if case .failed(let problem) = chat.stickersState, chat.stickerList.isEmpty {
                PickerRetry(text: problem) { Task { await chat.loadStickers() } }
                Spacer(minLength: 0)
            } else if chat.stickersState == .loading, chat.stickerList.isEmpty {
                DelayedSpinner(label: "Loading stickers").frame(maxWidth: .infinity, minHeight: 120)
                Spacer(minLength: 0)
            } else if chat.stickerList.isEmpty {
                // Where to add them, for those who can: the community's owner and its admins.
                PickerNote(text: chat.isAdmin ? "No stickers yet. Add them in Settings, Stickers." : "No stickers yet.")
                Spacer(minLength: 0)
            } else if shown.isEmpty {
                PickerNote(text: "No stickers match")
                Spacer(minLength: 0)
            } else {
                ScrollView {
                    LazyVGrid(columns: columns, spacing: 8) {
                        ForEach(shown) { sticker in
                            Button {
                                StickerRecents.record(sticker.id)
                                send(sticker)
                                dismiss()
                            } label: {
                                RemoteImage(url: url(sticker), maxPixel: 240) { Theme.bgTertiary }
                                    .scaledToFit()
                                    .frame(maxWidth: .infinity)
                                    .aspectRatio(1, contentMode: .fit)
                                    .padding(6)
                                    .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgTertiary))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(sticker.name)
                            .accessibilityIdentifier("sticker-\(sticker.name)")
                        }
                    }
                    .padding(16)
                }
            }
            Text("Picking one sends it")
                .type(.xs)
                .foregroundStyle(Theme.textMuted)
                .padding(.vertical, 8)
        }
        .task { await chat.loadStickers() }
    }

    private func url(_ sticker: Sticker) -> URL {
        session.api.baseURL.appending(path: "api/files/\(sticker.attachmentId)/\(sticker.filename)")
    }
}

/// The picker's GIFs tab (GifTab.tsx): "Search KLIPY" (the provider asks for its name there), your
/// favorites then trending, or a search's results, in two columns, more as you scroll. A star
/// keeps one as a favorite; picking one sends it.
private struct GifTab: View {
    let status: GifStatus?
    let send: (Gif, String) -> Void
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var feed = Feed()
    @State private var favorites: GifFavorites?

    struct Feed: Equatable {
        var query = ""
        var gifs: [Gif] = []
        var next: Int?
        var loaded = false
        var loading = false
        var failed = false
    }

    var body: some View {
        VStack(spacing: 0) {
            if let status, !status.enabled {
                VStack(alignment: .leading, spacing: 6) {
                    Text("GIFs need a KLIPY key on the server.").type(.md, .medium).foregroundStyle(Theme.textPrimary)
                    Text("It goes in the server's environment as GIF_API_KEY, with GIF_PROVIDER=klipy.")
                        .type(.sm)
                        .foregroundStyle(Theme.textSecondary)
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                PickerSearch(text: $search, prompt: "Search \(status?.provider ?? "GIFs")", id: "gif-search")
                content
            }
        }
        .task(id: search) {
            // Typing settles before it searches.
            if !search.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            guard !Task.isCancelled, status?.enabled != false else { return }
            await load(String(search.trimmingCharacters(in: .whitespaces).prefix(100)), page: 1)
        }
        .task { favorites = try? await session.api.gifFavorites() }
    }

    @ViewBuilder
    private var content: some View {
        if feed.gifs.isEmpty {
            if feed.failed {
                PickerRetry(text: "Couldn't load GIFs.") { Task { await load(feed.query, page: 1) } }
            } else if !feed.loaded {
                DelayedSpinner(label: "Loading GIFs").frame(maxWidth: .infinity, minHeight: 120)
            } else {
                PickerNote(text: feed.query.isEmpty ? "No GIFs right now" : "No GIFs match")
            }
            Spacer(minLength: 0)
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    if feed.query.isEmpty, let favorites, !favorites.gifs.isEmpty {
                        section("Favorites")
                        grid(favorites.gifs)
                    }
                    if feed.query.isEmpty { section("Trending") }
                    grid(feed.gifs)
                    if feed.failed {
                        // A later page that failed: what came stays, with a retry of that page (gifs.css `.xp-more`).
                        HStack(spacing: 8) {
                            Text("Couldn't load GIFs.").type(.sm).foregroundStyle(Theme.textMuted)
                            Button("Retry") { Task { await more() } }
                                .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 8)
                        .padding(.bottom, 12)
                    } else if feed.next != nil {
                        DelayedSpinner(label: "Loading more GIFs")
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .onAppear { Task { await more() } }
                    }
                }
                .padding(16)
            }
        }
    }

    private func section(_ title: String) -> some View {
        Text(title).type(.label).foregroundStyle(Theme.textMuted).padding(.top, 4)
    }

    /// Two columns, each GIF in the shorter one, in the order they came.
    private func grid(_ gifs: [Gif]) -> some View {
        Masonry(spacing: 8) {
            ForEach(gifs) { gif in tile(gif) }
        }
    }

    private func tile(_ gif: Gif) -> some View {
        let favorite = favorites?.ids.contains(gif.id) ?? false
        let aspect = CGFloat(max(1, gif.preview.width)) / CGFloat(max(1, gif.preview.height))
        let label = gif.title.isEmpty ? "GIF" : gif.title
        return Button {
            send(gif, feed.query)
            dismiss()
        } label: {
            // A quiet tint of its size until it arrives (gifs.css `.xp-gif`).
            Theme.bgHover
                .aspectRatio(max(0.4, aspect), contentMode: .fit)
                .overlay { AnimatedImage(url: session.api.gifMediaURL(gif.preview)) }
                .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityHint("Sends it")
        .accessibilityIdentifier("gif-\(gif.id)")
        .overlay(alignment: .topTrailing) {
            Button { Task { await toggle(gif) } } label: {
                // A favorite's star is filled in the accent (gifs.css `.xp-gif-star[aria-pressed]`).
                IconView(icon: favorite ? .starFilled : .star, size: 16)
                    .foregroundStyle(favorite ? Theme.accent : Theme.textSecondary)
                    .frame(width: 28, height: 28)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgTertiary))
                    .padding(4)
            }
            .accessibilityLabel(favorite ? "Remove \(label) from favorites" : "Add \(label) to favorites")
            .accessibilityAddTraits(favorite ? .isSelected : [])
            .accessibilityIdentifier("gif-star-\(gif.id)")
        }
    }

    private func load(_ query: String, page: Int) async {
        if feed.query != query { feed = Feed(query: query) }
        feed.loading = true
        feed.failed = false
        do {
            let answer = try await session.api.gifs(query: query, page: page)
            guard feed.query == query else { return }
            let seen = Set(feed.gifs.map(\.id))
            feed.gifs += answer.gifs.filter { !seen.contains($0.id) }
            feed.next = answer.next
            feed.loaded = true
            feed.loading = false
        } catch {
            guard feed.query == query else { return }
            feed.loading = false
            feed.loaded = true
            // The page that failed stays next, for its retry.
            feed.failed = true
        }
    }

    private func more() async {
        guard !feed.loading, let next = feed.next else { return }
        await load(feed.query, page: next)
    }

    /// The star follows at once, and goes back if the server says no.
    private func toggle(_ gif: Gif) async {
        let before = favorites ?? GifFavorites(ids: [], gifs: [])
        let had = before.ids.contains(gif.id)
        favorites = had
            ? GifFavorites(ids: before.ids.filter { $0 != gif.id }, gifs: before.gifs.filter { $0.id != gif.id })
            : GifFavorites(ids: [gif.id] + before.ids, gifs: [gif] + before.gifs)
        do {
            try await session.api.setGifFavorite(gif.id, favorite: !had)
        } catch {
            favorites = before
        }
    }
}

/// A picker tab's search field.
private struct PickerSearch: View {
    @Binding var text: String
    let prompt: String
    let id: String

    var body: some View {
        HStack(spacing: 8) {
            IconView(icon: .search, size: 16).foregroundStyle(Theme.textMuted)
            TextField("", text: $text, prompt: Text(prompt).foregroundStyle(Theme.textMuted))
                .type(.md)
                .foregroundStyle(Theme.textPrimary)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .accessibilityIdentifier(id)
        }
        .padding(.horizontal, 12)
        .frame(height: 40)
        // The desktop's small Input: radius-sm.
        .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgInput))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
        .padding(16)
    }
}

private struct PickerNote: View {
    let text: String

    var body: some View {
        // A tab with nothing to show (`.ep-empty.xp-empty`): one small, muted line at the top,
        // where the grid would start.
        Text(text)
            .type(.sm)
            .foregroundStyle(Theme.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 12)
            .padding(.bottom, 8)
            .padding(.horizontal, 16)
    }
}

/// A tab that couldn't load: what went wrong and a Retry beside it, on the one line where the
/// grid would be (stickers.css `.xp-state`).
private struct PickerRetry: View {
    let text: String
    let retry: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Text(text).type(.sm).foregroundStyle(Theme.textMuted)
            Button("Retry", action: retry)
                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
        }
        .frame(maxWidth: .infinity, minHeight: 120)
    }
}

/// Two columns of pieces at their own heights, each into the shorter column, in order: the
/// desktop's GIF grid (gifs/GifTab.tsx `columns`).
struct Masonry: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 320
        return CGSize(width: width, height: arrange(subviews, width: width).height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let placed = arrange(subviews, width: bounds.width)
        for (subview, frame) in zip(subviews, placed.frames) {
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                          proposal: ProposedViewSize(width: frame.width, height: frame.height))
        }
    }

    private func arrange(_ subviews: Subviews, width: CGFloat) -> (frames: [CGRect], height: CGFloat) {
        let column = max(1, (width - spacing) / 2)
        var heights: [CGFloat] = [0, 0]
        var frames: [CGRect] = []
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: column, height: nil))
            let index = heights[1] < heights[0] ? 1 : 0
            frames.append(CGRect(x: CGFloat(index) * (column + spacing), y: heights[index], width: column, height: size.height))
            heights[index] += size.height + spacing
        }
        return (frames, max(0, (heights.max() ?? 0) - spacing))
    }
}

/// An animated picture (a GIF's WebP preview) playing in place, decoded by ImageIO frame by frame.
struct AnimatedImage: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> AnimatedView { AnimatedView(frame: .zero) }

    func updateUIView(_ view: AnimatedView, context: Context) { view.show(url) }

    static func dismantleUIView(_ view: AnimatedView, coordinator: ()) { view.stop() }

    final class AnimatedView: UIImageView {
        private var url: URL?
        private var task: Task<Void, Never>?
        private var stopped = false

        override init(frame: CGRect) {
            super.init(frame: frame)
            contentMode = .scaleAspectFill
            clipsToBounds = true
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        func show(_ url: URL) {
            guard url != self.url else { return }
            self.url = url
            stopped = false
            task?.cancel()
            task = Task { [weak self] in
                guard let (data, _) = try? await URLSession.shared.data(from: url), !Task.isCancelled else { return }
                self?.animate(data)
            }
        }

        private func animate(_ data: Data) {
            CGAnimateImageDataWithBlock(data as CFData, nil) { [weak self] _, frame, stop in
                guard let self, !self.stopped else {
                    stop.pointee = true
                    return
                }
                self.image = UIImage(cgImage: frame)
            }
        }

        func stop() {
            stopped = true
            task?.cancel()
            image = nil
            url = nil
        }
    }
}
