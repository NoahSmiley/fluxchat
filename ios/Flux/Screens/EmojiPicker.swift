import FluxChat
import FluxProtocol
import SwiftUI

/// Every emoji to react with or put in a message, as the desktop's picker (EmojiPicker.tsx): a
/// search, a jump bar, and one scrolling grid of Recently used, Favorites, the standard
/// categories and the community's emoji by who added them, yours first (emojiPickerData.ts). A
/// search shows its Results, ranked as the desktop ranks them. A press and hold adds an emoji to
/// Favorites or takes it out, as a right-click does on the desktop.
struct EmojiPicker: View {
    let custom: [CustomEmoji]
    let images: [String: UIImage]
    let pick: (String) -> Void
    /// Inside the composer's picker, one tab of three: the sheet is that picker's.
    var embedded = false
    @Environment(ChatStore.self) private var chat
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    /// Read as the picker opens, as the desktop reads them: what is picked now leads the next one.
    @State private var recents = EmojiRecents.load()

    var body: some View {
        let searching = !query.trimmingCharacters(in: .whitespaces).isEmpty
        let sections = searching
            ? EmojiSections.search(query, catalog: .bundled, custom: custom)
            : EmojiSections.browse(catalog: .bundled, custom: custom, favorites: chat.favoriteEmoji,
                                   favoriteCustomIds: chat.favoriteCustomEmoji, recents: recents, me: chat.me.id)
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                IconView(icon: .search, size: 16).foregroundStyle(Theme.textMuted)
                TextField("", text: $query, prompt: Text("Search emoji").foregroundStyle(Theme.textMuted))
                    .type(.md)
                    .foregroundStyle(Theme.textPrimary)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    // Return picks the best match, as Enter does on the desktop.
                    .onSubmit {
                        if searching, let best = sections.first?.cells.first { choose(best) }
                    }
                    .accessibilityIdentifier("emoji-search")
            }
            .padding(.horizontal, 12)
            .frame(height: 40)
            // The desktop's small Input: radius-sm.
            .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
            .padding([.horizontal, .top], 16)
            .padding(.bottom, 6)
            EmojiGrid(sections: sections, query: query, images: images, pick: choose)
        }
        .background(Theme.bgSecondary)
        .modifier(PickerSheet(active: !embedded))
        // The desktop's picker asks for the favorites each time it opens.
        .task { await chat.loadEmojiFavorites() }
    }

    /// What is picked here leads Recently used next time, wherever it goes (a message or a reaction).
    private func choose(_ cell: EmojiPickerCell) {
        EmojiRecents.record(cell.value)
        pick(cell.value)
        dismiss()
    }

    /// The reaction picker's sheet: half the screen, or all of it.
    struct PickerSheet: ViewModifier {
        let active: Bool

        func body(content: Self.Content) -> some View {
            if active {
                content.presentationDetents([.medium, .large]).presentationBackground(Theme.bgSecondary)
            } else {
                content
            }
        }
    }
}

/// The picker's jump bar and its one scrolling grid (EmojiGrid.tsx): each section's title stays at
/// the top while its emoji scroll under it, and the bar marks the section in view in the accent.
/// A search hides the bar, starts at the top, and says when nothing matches.
private struct EmojiGrid: View {
    let sections: [EmojiPickerSection]
    let query: String
    let images: [String: UIImage]
    let pick: (EmojiPickerCell) -> Void
    @Environment(ChatStore.self) private var chat
    /// The section at the top of the grid; the first one until the grid scrolls.
    @State private var inView: String?

    private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }

    /// Eight across where the desktop has ten: each cell is a touch target.
    private static let columns = 8

    /// A place in the grid: one of a section's rows, or (row -1) the point just above its title,
    /// where the jump bar scrolls to so the title sits at the top with the first row under it.
    struct Spot: Hashable {
        let section: String
        let row: Int
    }

    var body: some View {
        ScrollViewReader { proxy in
            VStack(spacing: 0) {
                if !searching { jumpBar(proxy) }
                ScrollView {
                    if searching, sections.allSatisfy(\.cells.isEmpty) {
                        // One line where the first section's title would be (.ep-no-match).
                        Text("No emoji match")
                            .type(.sm)
                            .foregroundStyle(Theme.textMuted)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 8)
                            .padding(.horizontal, 12)
                    } else {
                        LazyVStack(spacing: 0, pinnedViews: [.sectionHeaders]) {
                            ForEach(sections) { section in
                                Color.clear.frame(height: 0).id(Spot(section: section.id, row: -1))
                                Section { rows(section) } header: { header(section.title) }
                            }
                        }
                        .scrollTargetLayout()
                        .padding(.horizontal, 12)
                        .padding(.bottom, 16)
                    }
                }
                .onScrollTargetVisibilityChange(idType: Spot.self) { visible in
                    let order = Dictionary(sections.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
                    let top = visible.filter { $0.row >= 0 }.min {
                        (order[$0.section] ?? .max, $0.row) < (order[$1.section] ?? .max, $1.row)
                    }
                    if let top, top.section != inView { inView = top.section }
                }
            }
            // A new search starts at its best match, as the desktop's does.
            .onChange(of: query) {
                inView = nil
                if let first = sections.first { proxy.scrollTo(Spot(section: first.id, row: -1), anchor: .top) }
            }
        }
    }

    /// One icon per section, the one in view in the accent; the community's sections show who
    /// added them (emoji-picker.css `.ep-jump`). It scrolls sideways when they don't all fit.
    private func jumpBar(_ proxy: ScrollViewProxy) -> some View {
        let current = inView ?? sections.first?.id
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 2) {
                ForEach(sections) { section in
                    Button {
                        proxy.scrollTo(Spot(section: section.id, row: -1), anchor: .top)
                        inView = section.id
                    } label: {
                        mark(section, current: section.id == current)
                            .frame(width: 34, height: 34)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(RowButtonStyle(radius: Theme.radiusSmall))
                    .accessibilityLabel(section.title)
                    .accessibilityAddTraits(section.id == current ? .isSelected : [])
                }
            }
            .padding(.horizontal, 16)
        }
        .padding(.bottom, 6)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.border).frame(height: 1) }
    }

    @ViewBuilder
    private func mark(_ section: EmojiPickerSection, current: Bool) -> some View {
        if let uploader = section.uploader {
            // Quieter until it is the one in view, then ringed in the accent 1.5 points out.
            Avatar(name: uploader.name, url: uploader.image, size: 16, surface: Theme.bgSecondary)
                .opacity(current ? 1 : 0.7)
                .overlay(Circle().strokeBorder(current ? Theme.accent : .clear, lineWidth: 1.5).padding(-3))
        } else {
            IconView(icon: Self.icon(section.id), size: 16)
                .foregroundStyle(current ? Theme.accent : Theme.textMuted)
        }
    }

    /// The desktop's CATEGORY_ICONS; anything else is Smile.
    private static func icon(_ section: String) -> Icon {
        switch section {
        case "recent": .clock
        case "favorites": .star
        case "nature": .leaf
        case "foods": .apple
        case "activity": .volleyball
        case "places": .car
        case "objects": .lightbulb
        case "symbols": .heart
        case "flags": .flag
        default: .smile
        }
    }

    /// The title, solid behind, so the emoji scrolling under it don't show through (.ep-section-title).
    private func header(_ title: String) -> some View {
        Text(title)
            .type(.label, .semibold)
            .foregroundStyle(Theme.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 8)
            .padding(.bottom, 4)
            .background(Theme.bgSecondary)
    }

    /// The section's emoji in rows, or what it says while it has none (.ep-empty).
    @ViewBuilder
    private func rows(_ section: EmojiPickerSection) -> some View {
        if section.cells.isEmpty {
            if let empty = section.empty {
                Text(empty)
                    .type(.sm)
                    .foregroundStyle(Theme.textMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 4)
                    .padding(.bottom, 8)
            }
        } else {
            let count = (section.cells.count + Self.columns - 1) / Self.columns
            ForEach(0..<count, id: \.self) { row in
                let cells = section.cells[(row * Self.columns)..<min(section.cells.count, (row + 1) * Self.columns)]
                HStack(spacing: 2) {
                    ForEach(cells) { cell($0) }
                    // A short last row keeps the columns' widths.
                    ForEach(cells.count..<Self.columns, id: \.self) { _ in
                        Color.clear.frame(maxWidth: .infinity, minHeight: 44)
                    }
                }
                .padding(.bottom, 2)
                .id(Spot(section: section.id, row: row))
            }
        }
    }

    private func cell(_ cell: EmojiPickerCell) -> some View {
        let favorite = chat.isFavorite(cell.emoji)
        return Button { pick(cell) } label: {
            Group {
                switch cell.emoji {
                case .standard(_, _, let native):
                    Text(verbatim: native).font(.system(size: 28))
                case .custom(let custom):
                    if let image = images[custom.name] {
                        Image(uiImage: image).resizable().scaledToFit().frame(width: 30, height: 30)
                    } else {
                        Text(verbatim: cell.shortcode).type(.xs).foregroundStyle(Theme.textSecondary).lineLimit(1)
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(radius: Theme.radiusSmall))
        // The desktop cell's aria-label: the name in sentence case, or a community emoji's own.
        .accessibilityLabel(cell.name)
        .contextMenu {
            Button { Task { try? await chat.setFavorite(cell.emoji, !favorite) } } label: {
                Label(favorite ? "Remove from favorites" : "Add to favorites", image: (favorite ? Icon.starOff : Icon.star).rawValue)
            }
        }
    }
}
