import FluxChat
import FluxProtocol
import SwiftUI

/// Every emoji to react with: the community's first, then the standard set by the desktop's
/// categories, and a search ranked as the desktop's picker ranks it.
struct EmojiPicker: View {
    let custom: [CustomEmoji]
    let images: [String: UIImage]
    let pick: (String) -> Void
    /// Inside the composer's picker, one tab of three: the sheet is that picker's.
    var embedded = false
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private let columns = Array(repeating: GridItem(.flexible(), spacing: 2), count: 8)

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                IconView(icon: .search, size: 16).foregroundStyle(Theme.textMuted)
                TextField("", text: $query, prompt: Text("Search emoji").foregroundStyle(Theme.textMuted))
                    .type(.md)
                    .foregroundStyle(Theme.textPrimary)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .accessibilityIdentifier("emoji-search")
            }
            .padding(.horizontal, 12)
            .frame(height: 40)
            // The desktop's small Input: radius-sm.
            .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
            .padding(16)
            ScrollView {
                LazyVGrid(columns: columns, spacing: 2, pinnedViews: [.sectionHeaders]) {
                    if query.trimmingCharacters(in: .whitespaces).isEmpty {
                        if !custom.isEmpty {
                            Section { ForEach(custom) { cell(.custom($0)) } } header: { header("This community") }
                        }
                        ForEach(EmojiCatalog.bundled.categories) { category in
                            Section {
                                ForEach(category.emojis, id: \.self) { id in
                                    if let entry = EmojiCatalog.bundled.entry(id) {
                                        cell(.standard(id: id, name: entry.name, native: entry.native))
                                    }
                                }
                            } header: {
                                header(category.name)
                            }
                        }
                    } else {
                        let found = EmojiCatalog.bundled.search(query, custom: custom, limit: 120)
                        ForEach(Array(found.enumerated()), id: \.offset) { _, emoji in cell(emoji) }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 16)
            }
        }
        .background(Theme.bgSecondary)
        .modifier(PickerSheet(active: !embedded))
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

    private func header(_ title: String) -> some View {
        Text(title)
            .type(.label, .semibold)
            .foregroundStyle(Theme.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 6)
            .padding(.horizontal, 4)
            .background(Theme.bgSecondary)
    }

    private func cell(_ emoji: EmojiCatalog.Found) -> some View {
        Button {
            pick(emoji.value)
            dismiss()
        } label: {
            Group {
                switch emoji {
                case .standard(_, _, let native):
                    Text(verbatim: native).font(.system(size: 28))
                case .custom(let custom):
                    if let image = images[custom.name] {
                        Image(uiImage: image).resizable().scaledToFit().frame(width: 30, height: 30)
                    } else {
                        Text(":\(custom.name):").type(.xs).foregroundStyle(Theme.textSecondary).lineLimit(1)
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(radius: Theme.radiusSmall))
        .accessibilityLabel(Self.label(emoji))
    }

    /// The desktop cell's aria-label: the name, sentence case, or a community emoji's own name.
    static func label(_ emoji: EmojiCatalog.Found) -> String {
        switch emoji {
        case .standard(_, let name, _): SuggestionOption.sentenceCase(name)
        case .custom(let custom): custom.name
        }
    }
}
