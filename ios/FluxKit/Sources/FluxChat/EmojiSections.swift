import Foundation
import FluxProtocol

/// One emoji in the picker's grid (src/components/emojiPickerData.ts, `PickerCell`): a standard
/// one by its character, or one of the community's by name.
public struct EmojiPickerCell: Identifiable, Equatable, Sendable {
    public let emoji: EmojiCatalog.Found
    /// "Grinning face": a standard emoji's name in sentence case, as the desktop writes it, or a
    /// community emoji's own name.
    public let name: String
    /// ":grinning:"
    public let shortcode: String

    public init(_ emoji: EmojiCatalog.Found) {
        self.emoji = emoji
        switch emoji {
        case let .standard(id, name, _):
            self.name = name.prefix(1).uppercased() + name.dropFirst().lowercased()
            shortcode = ":\(id):"
        case .custom(let custom):
            name = custom.name
            shortcode = ":\(custom.name):"
        }
    }

    /// Unique within its section; the same emoji can be in Recently used, Favorites and its category.
    public var id: String {
        switch emoji {
        case .standard(_, _, let native): "s:\(native)"
        case .custom(let custom): "c:\(custom.id)"
        }
    }

    /// What is sent or reacted with: the character, or ":name:".
    public var value: String { emoji.value }
}

/// A titled run of the picker's emoji (emojiPickerData.ts, `PickerSection`).
public struct EmojiPickerSection: Identifiable, Equatable, Sendable {
    /// Who added a community section's emoji: the jump bar shows their avatar for it.
    public struct Uploader: Equatable, Sendable {
        public let name: String
        public let image: String?
    }

    /// "results", "recent", "favorites", a category's id ("people"), or "custom-" and the uploader's id.
    public let id: String
    public let title: String
    public let cells: [EmojiPickerCell]
    /// Said in place of an empty grid.
    public let empty: String?
    public let uploader: Uploader?
}

/// The picker's sections, by the desktop's rules (emojiPickerData.ts, `buildSections` and
/// `searchSections`).
public enum EmojiSections {
    /// What an empty Favorites says: the desktop's "Right-click an emoji to add it here", for a
    /// phone, where a press and hold offers what a right-click does.
    public static let favoritesEmpty = "Press and hold an emoji to add it here"

    /// Recently used (when anything has been), Favorites (always, saying how to add one while it
    /// is empty), the standard categories, then the community's emoji by who added them: yours
    /// first as "Your emoji", the others as "maya's emoji", in the order each added their first.
    /// Recents and favorites the phone can't show (an emoji since deleted, a character the data
    /// doesn't have) are left out.
    public static func browse(catalog: EmojiCatalog, custom: [CustomEmoji], favorites: [String],
                              favoriteCustomIds: [String], recents: [String], me: String?) -> [EmojiPickerSection] {
        var byNative: [String: EmojiCatalog.Entry]?
        func standard(_ native: String) -> EmojiPickerCell? {
            if byNative == nil {
                byNative = Dictionary(catalog.entries.map { ($0.native, $0) }, uniquingKeysWith: { first, _ in first })
            }
            guard let entry = byNative?[native] else { return nil }
            return EmojiPickerCell(.standard(id: entry.id, name: entry.name, native: entry.native))
        }
        let customByName = Dictionary(custom.map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
        let customById = Dictionary(custom.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var sections: [EmojiPickerSection] = []

        // Recents hold what was picked: a character, or ":name:" for one of the community's.
        let recentCells = recents.compactMap { value -> EmojiPickerCell? in
            guard value.count > 2, value.hasPrefix(":"), value.hasSuffix(":") else { return standard(value) }
            return customByName[String(value.dropFirst().dropLast())].map { EmojiPickerCell(.custom($0)) }
        }
        if !recentCells.isEmpty {
            sections.append(EmojiPickerSection(id: "recent", title: "Recently used", cells: recentCells, empty: nil, uploader: nil))
        }

        let favoriteCells = favorites.compactMap(standard) + favoriteCustomIds.compactMap { customById[$0] }.map { EmojiPickerCell(.custom($0)) }
        sections.append(EmojiPickerSection(id: "favorites", title: "Favorites", cells: favoriteCells, empty: favoritesEmpty, uploader: nil))

        for category in catalog.categories {
            let cells = category.emojis.compactMap(catalog.entry).map {
                EmojiPickerCell(.standard(id: $0.id, name: $0.name, native: $0.native))
            }
            sections.append(EmojiPickerSection(id: category.id, title: category.name, cells: cells, empty: nil, uploader: nil))
        }

        // An older server's list has no uploader id: its emoji group by name.
        let uploader = { (emoji: CustomEmoji) in emoji.uploaderId ?? emoji.uploaderUsername ?? "" }
        var groups: [[CustomEmoji]] = []
        var placed: [String: Int] = [:]
        for emoji in custom {
            if let index = placed[uploader(emoji)] {
                groups[index].append(emoji)
            } else {
                placed[uploader(emoji)] = groups.count
                groups.append([emoji])
            }
        }
        if let me, let mine = groups.firstIndex(where: { $0[0].uploaderId == me }), mine > 0 {
            groups.insert(groups.remove(at: mine), at: 0)
        }
        for group in groups {
            let first = group[0]
            // The server's own word for an account that is gone.
            let name = first.uploaderUsername ?? "Unknown"
            let yours = me != nil && first.uploaderId == me
            sections.append(EmojiPickerSection(
                id: "custom-\(uploader(first))",
                title: yours ? "Your emoji" : "\(name)'s emoji",
                cells: group.map { EmojiPickerCell(.custom($0)) },
                empty: nil,
                uploader: .init(name: name, image: first.uploaderImage)
            ))
        }
        return sections
    }

    /// A search's one section, Results: the community's emoji and the standard ones, ranked as
    /// the desktop ranks them (`EmojiCatalog.search`). Its grid is empty when nothing matches.
    public static func search(_ query: String, catalog: EmojiCatalog, custom: [CustomEmoji]) -> [EmojiPickerSection] {
        let cells = catalog.search(query, custom: custom).map(EmojiPickerCell.init)
        return [EmojiPickerSection(id: "results", title: "Results", cells: cells, empty: nil, uploader: nil)]
    }
}

/// The emoji picked lately from the picker, newest first, kept on this phone as the desktop keeps
/// them on its computer (emojiPickerData.ts, `loadRecents` and `recordRecent`, under the same
/// key): at most two of the desktop's rows of ten.
public enum EmojiRecents {
    public static let key = "flux-emoji-recent"
    public static let limit = 20

    public static func load(from defaults: UserDefaults = .standard) -> [String] {
        Array((defaults.stringArray(forKey: key) ?? []).prefix(limit))
    }

    /// Puts what was picked first, once: a character, or ":name:" for one of the community's.
    public static func record(_ value: String, in defaults: UserDefaults = .standard) {
        let next = [value] + load(from: defaults).filter { $0 != value }
        defaults.set(Array(next.prefix(limit)), forKey: key)
    }
}

extension ChatStore {
    /// The emoji this person favorited, as the server lists them: at sign-in, and again as a
    /// picker opens, as the desktop's picker asks each time it opens. A failure keeps what was here.
    public func loadEmojiFavorites() async {
        guard let favorites = try? await service.emojiFavorites() else { return }
        favoriteEmoji = favorites.standard
        favoriteCustomEmoji = favorites.customIds
    }

    public func isFavorite(_ emoji: EmojiCatalog.Found) -> Bool {
        switch emoji {
        case .standard(_, _, let native): favoriteEmoji.contains(native)
        case .custom(let custom): favoriteCustomEmoji.contains(custom.id)
        }
    }

    /// Adds an emoji to this person's favorites, or takes it out, once the server has it, as the
    /// desktop's picker does: a refusal throws and changes nothing. A new favorite goes first,
    /// where the server lists it next time.
    public func setFavorite(_ emoji: EmojiCatalog.Found, _ favorite: Bool) async throws {
        switch emoji {
        case .standard(_, _, let native):
            try await service.setStandardEmojiFavorite(native, favorite: favorite)
            favoriteEmoji.removeAll { $0 == native }
            if favorite { favoriteEmoji.insert(native, at: 0) }
        case .custom(let custom):
            try await service.setCustomEmojiFavorite(custom.id, favorite: favorite)
            favoriteCustomEmoji.removeAll { $0 == custom.id }
            if favorite { favoriteCustomEmoji.insert(custom.id, at: 0) }
        }
    }
}
