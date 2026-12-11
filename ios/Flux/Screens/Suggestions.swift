import FluxChat
import FluxProtocol
import SwiftUI

/// Who and what the composer can suggest.
struct SuggestionSource {
    var members: [Member] = []
    var presence: [String: String] = [:]
    var customEmoji: [CustomEmoji] = []
    var emojiImages: [String: UIImage] = [:]
}

extension EmojiCatalog {
    /// The standard emoji, from Resources/emoji.json (ios/scripts/emoji-data.mjs), read once.
    static let bundled: EmojiCatalog = {
        guard let url = Bundle.main.url(forResource: "emoji", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let catalog = try? JSONDecoder().decode(EmojiCatalog.self, from: data)
        else { return EmojiCatalog(categories: [], entries: []) }
        return catalog
    }()
}

/// One suggestion: a person, @everyone or @here, or an emoji.
struct SuggestionOption: Identifiable {
    enum Leading {
        case avatar(name: String, image: String?, status: String?)
        case at
        case emoji(String)
        case custom(UIImage?)
    }

    let id: String
    /// What replaces the word being typed.
    let value: String
    let leading: Leading
    let label: String
    let hint: String?
    /// A nickname's username, after it and a step quieter (chat-editing.css `.suggest-username`).
    var username: String?

    /// The desktop's status hints: online goes without saying.
    static let statusHints = ["idle": "Idle", "dnd": "Do not disturb", "offline": "Offline", "invisible": "Offline"]

    static func options(for trigger: Suggest.Trigger, from source: SuggestionSource) -> [SuggestionOption] {
        switch trigger.kind {
        case .mention:
            let people = Suggest.people(trigger.query, among: source.members).map { member in
                let status = source.presence[member.userId] ?? "offline"
                return SuggestionOption(
                    id: member.userId,
                    value: "@\(member.username)",
                    leading: .avatar(name: member.displayName, image: member.image, status: status),
                    // Their nickname here, then the username the mention names.
                    label: member.nickname ?? member.username,
                    hint: statusHints[status],
                    username: member.nickname == nil ? nil : member.username
                )
            }
            let special = Suggest.special(trigger.query).map {
                SuggestionOption(id: $0.name, value: "@\($0.name)", leading: .at, label: "@\($0.name)", hint: $0.hint)
            }
            return people + special
        case .emoji:
            return EmojiCatalog.bundled.search(trigger.query, custom: source.customEmoji, limit: 8).map { found in
                switch found {
                case let .standard(id, name, native):
                    SuggestionOption(id: id, value: native, leading: .emoji(native), label: sentenceCase(name), hint: ":\(id):")
                case .custom(let emoji):
                    SuggestionOption(id: emoji.id, value: ":\(emoji.name):", leading: .custom(source.emojiImages[emoji.name]),
                                     label: emoji.name, hint: ":\(emoji.name):")
                }
            }
        }
    }

    /// An emoji's name as the desktop words it (emojiPickerData.ts): emoji-mart's "Grinning Face"
    /// reads "Grinning face".
    static func sentenceCase(_ name: String) -> String {
        name.prefix(1).uppercased() + name.dropFirst().lowercased()
    }
}

/// One of the composer's suggestions, which completes what is typed (Composer's list).
struct SuggestionButton: View {
    struct Item: Identifiable {
        let option: SuggestionOption
        let pick: @MainActor (String) -> Void
        var id: SuggestionOption.ID { option.id }
    }

    let item: Item

    /// Made off the main actor when SwiftUI makes the list's items there (Composer).
    nonisolated init(_ item: Item) {
        self.item = item
    }

    var body: some View {
        Button { item.pick(item.option.value) } label: {
            SuggestionRow(option: item.option)
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityIdentifier("suggestion-\(item.option.value)")
    }
}

struct SuggestionRow: View {
    let option: SuggestionOption

    var body: some View {
        HStack(spacing: 10) {
            leading.frame(width: 24, height: 24)
            (option.username.map { Text("\(Text(option.label)) \(Text($0).foregroundStyle(Theme.textMuted))") } ?? Text(option.label))
                .type(.md)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
            Spacer(minLength: 8)
            if let hint = option.hint {
                Text(hint)
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var leading: some View {
        switch option.leading {
        case let .avatar(name, image, status):
            Avatar(name: name, url: image, size: 24, status: status, surface: Theme.bgTertiary)
        case .at:
            IconView(icon: .mention, size: 16).foregroundStyle(Theme.textSecondary)
        case .emoji(let native):
            Text(verbatim: native).font(.system(size: 20))
        case .custom(let image):
            if let image {
                Image(uiImage: image).resizable().scaledToFit()
            } else {
                RoundedRectangle(cornerRadius: 4).fill(Theme.bgHover)
            }
        }
    }
}
