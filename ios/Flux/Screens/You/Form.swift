import FluxProtocol
import SwiftUI

// The parts You and server settings are built from, grouped as iOS Settings groups its rows: a
// small-capitals label over a raised card, rows on hairlines inside it, a line of explanation
// under it. Colors and type are the desktop's (DESIGN.md): cyan only for what is on or chosen,
// red only for what can't be undone.

/// A page pushed from You: its title over a hairline, the back chevron before it, something to
/// do at the right end, and its sections scrolling under.
struct FormPage<Content: View, Trailing: View>: View {
    let title: String
    @ViewBuilder var trailing: () -> Trailing
    @ViewBuilder var content: () -> Content
    @Environment(\.dismiss) private var dismiss

    init(_ title: String, @ViewBuilder trailing: @escaping () -> Trailing = { EmptyView() },
         @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.trailing = trailing
        self.content = content
    }

    var body: some View {
        VStack(spacing: 0) {
            FormHeader(title: title, back: { dismiss() }, trailing: trailing)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) { content() }
                    .padding(.bottom, 32)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(Theme.bgPrimary)
        .toolbar(.hidden, for: .navigationBar)
    }
}

/// A page's or a sheet's title: the back chevron (on a pushed page) before it, an action after.
struct FormHeader<Trailing: View>: View {
    let title: String
    var back: (() -> Void)?
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 0) {
            if let back { BackButton(action: back) }
            Text(title)
                .type(.xl2, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            trailing()
        }
        .padding(.leading, back == nil ? 16 : 4)
        .padding(.trailing, 8)
        .frame(minHeight: Metrics.headerHeight)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }
}

extension FormHeader where Trailing == EmptyView {
    init(title: String, back: (() -> Void)? = nil) {
        self.init(title: title, back: back, trailing: { EmptyView() })
    }
}

/// A section: its label, its rows in a raised card, and what it means under it.
struct FormSection<Content: View>: View {
    var title: String?
    var footer: String?
    @ViewBuilder var content: () -> Content

    init(_ title: String? = nil, footer: String? = nil, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.footer = footer
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let title {
                Text(title)
                    .type(.label)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 6)
                    .accessibilityAddTraits(.isHeader)
            }
            VStack(spacing: 0) { content() }
                // As the desktop's settings (settings-layout.css): rows on hairlines, no card.
                .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
                .padding(.horizontal, 2)
            if let footer {
                Text(footer)
                    .type(.sm)
                    .foregroundStyle(Theme.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 16)
                    .padding(.top, 6)
            }
        }
        .padding(.top, 22)
    }
}

/// A row's hairline, from where its text starts.
struct RowDivider: View {
    var inset: CGFloat = 14

    var body: some View {
        Theme.border.frame(height: 1).padding(.leading, inset)
    }
}

/// A row: an icon, the label (and what it does under it), and at its right end a value, a
/// control or the chevron of a page it opens. At accessibility sizes the value goes under the
/// label, where it has the width.
struct FormRow<Trailing: View>: View {
    var icon: Icon?
    let label: String
    var detail: String?
    var tone: Color = Theme.textPrimary
    @ViewBuilder var trailing: () -> Trailing
    @Environment(\.dynamicTypeSize) private var dynamicType

    init(icon: Icon? = nil, _ label: String, detail: String? = nil, tone: Color = Theme.textPrimary,
         @ViewBuilder trailing: @escaping () -> Trailing = { EmptyView() }) {
        self.icon = icon
        self.label = label
        self.detail = detail
        self.tone = tone
        self.trailing = trailing
    }

    var body: some View {
        let stacked = dynamicType.isAccessibilitySize
        HStack(alignment: stacked ? .top : .center, spacing: 12) {
            if let icon {
                IconView(icon: icon, size: 18)
                    .foregroundStyle(tone == Theme.textPrimary ? Theme.textSecondary : tone)
                    .padding(.top, stacked ? 2 : 0)
            }
            if stacked {
                VStack(alignment: .leading, spacing: 4) {
                    words
                    trailing()
                }
                Spacer(minLength: 0)
            } else {
                words
                Spacer(minLength: 8)
                trailing()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .type(.md, .medium)
                .foregroundStyle(tone)
                .fixedSize(horizontal: false, vertical: true)
            if let detail {
                Text(detail)
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .multilineTextAlignment(.leading)
    }
}

/// What a row shows at its right end: its value in the secondary color.
struct RowValue: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .type(.md)
            .foregroundStyle(Theme.textSecondary)
            .lineLimit(2)
            .multilineTextAlignment(.trailing)
    }
}

/// The chevron of a row that opens a page, after its value.
struct RowChevron: View {
    var value: String?

    var body: some View {
        HStack(spacing: 6) {
            if let value { RowValue(value) }
            IconView(icon: .chevronRight, size: 16).foregroundStyle(Theme.textMuted)
        }
    }
}

/// A row that opens a page, pushed over this one.
struct FormLink<Destination: View>: View {
    var icon: Icon?
    let label: String
    var detail: String?
    var value: String?
    let id: String
    @ViewBuilder var destination: () -> Destination

    var body: some View {
        NavigationLink {
            destination()
        } label: {
            FormRow(icon: icon, label, detail: detail) { RowChevron(value: value) }
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityIdentifier(id)
    }
}

/// A row with a switch, the accent when it is on.
struct FormToggle: View {
    var icon: Icon?
    let label: String
    var detail: String?
    @Binding var isOn: Bool
    var id: String

    var body: some View {
        FormRow(icon: icon, label, detail: detail) {
            Toggle(label, isOn: $isOn)
                .labelsHidden()
                .tint(Theme.accent)
                .accessibilityIdentifier(id)
        }
        .accessibilityElement(children: .combine)
    }
}

/// One of several choices, checked when it is the one.
struct ChoiceRow: View {
    let label: String
    var detail: String?
    let chosen: Bool
    var leading: AnyView?
    let id: String
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack(spacing: 12) {
                if let leading { leading }
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).type(.md, .medium).foregroundStyle(Theme.textPrimary)
                    if let detail {
                        Text(detail).type(.sm).foregroundStyle(Theme.textMuted).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 8)
                // The check pops onto the one chosen and shrinks off the last.
                if chosen { IconView(icon: .check, size: 18).foregroundStyle(Theme.accent).transition(.pop) }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityAddTraits(chosen ? [.isSelected] : [])
        .accessibilityIdentifier(id)
    }
}

/// What went wrong, in the danger color, where it happened.
struct FormError: View {
    let message: String?

    var body: some View {
        if let message {
            HStack(alignment: .top, spacing: 8) {
                IconView(icon: .alert, size: 16).padding(.top, 2)
                Text(message).type(.sm).fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(Theme.danger)
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("form-error")
            // Down into place under what it's about, back up as it's put right.
            .transition(.row)
        }
    }
}

/// A text field in the desktop's input (Input.css): the field's ground, a hairline, cyan while
/// typing in it, a faint red when it is wrong.
struct FormField: View {
    let placeholder: String
    @Binding var text: String
    var invalid = false
    var id: String
    /// The sheet's own focus, when it puts the cursor here itself.
    var focus: FocusState<Bool>.Binding?
    @FocusState private var own: Bool

    private var focused: Bool { focus?.wrappedValue ?? own }

    var body: some View {
        TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(Theme.textMuted))
            .focused(focus ?? $own)
            .type(.md)
            .foregroundStyle(Theme.textPrimary)
            .tint(Theme.accent)
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium)
                .strokeBorder(invalid ? Theme.danger.opacity(0.45) : focused ? Theme.accent : Theme.border))
            .accessibilityLabel(placeholder)
            .accessibilityIdentifier(id)
    }
}

/// The desktop's danger button: red on a red wash, for what can't be undone.
struct DangerButtonStyle: ButtonStyle {
    var height: CGFloat = 40
    var fullWidth = true

    func makeBody(configuration: Configuration) -> some View {
        DangerButton(configuration: configuration, height: height, fullWidth: fullWidth)
    }

    private struct DangerButton: View {
        let configuration: ButtonStyleConfiguration
        let height: CGFloat
        let fullWidth: Bool
        @Environment(\.isEnabled) private var isEnabled
        /// Larger with the reader's text size, never smaller.
        @Environment(\.dynamicTypeSize) private var dynamicType

        var body: some View {
            configuration.label
                .font(Inter.font((height >= 40 ? 14 : 13) * max(1, Inter.scale(dynamicType)), .medium))
                .foregroundStyle(Theme.danger)
                .padding(.horizontal, height >= 40 ? 16 : 12)
                .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: height)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMedium)
                    .fill(Theme.danger.opacity(configuration.isPressed ? 0.24 : 0.14)))
                .opacity(isEnabled ? 1 : 0.4)
                .contentShape(Rectangle())
        }
    }
}

/// A sheet's frame: its title with Cancel, its content, and the sheet's own ground.
struct SheetPage<Content: View>: View {
    let title: String
    var cancel: String = "Cancel"
    @ViewBuilder var content: () -> Content
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            FormHeader(title: title, back: nil) {
                Button(cancel) { dismiss() }
                    .font(Inter.font(14, .medium))
                    .foregroundStyle(Theme.textSecondary)
                    .frame(minHeight: 44)
                    .padding(.horizontal, 8)
                    .accessibilityIdentifier("sheet-cancel")
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) { content() }
                    .padding(.bottom, 24)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(Theme.bgTertiary.ignoresSafeArea())
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(Theme.radiusLarge)
        .presentationDragIndicator(.visible)
    }
}

/// When something happened, as settings say dates: "Dec 9, 2026".
enum FormDates {
    static func day(_ iso: String?) -> String? {
        guard let iso, let date = Timestamp.parse(iso) else { return nil }
        return date.formatted(.dateTime.month(.abbreviated).day().year())
    }
}

/// A field that finds as it is typed, with the search mark before it and a way to clear it.
struct SearchField: View {
    let prompt: String
    @Binding var query: String
    let id: String

    var body: some View {
        HStack(spacing: 8) {
            IconView(icon: .search, size: 17).foregroundStyle(Theme.textMuted)
            TextField("", text: $query, prompt: Text(prompt).foregroundStyle(Theme.textMuted))
                .type(.md)
                .foregroundStyle(Theme.textPrimary)
                .tint(Theme.accent)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
                .accessibilityLabel(prompt)
                .accessibilityIdentifier(id)
            if !query.isEmpty {
                Button { query = "" } label: {
                    IconView(icon: .close, size: 14).foregroundStyle(Theme.textMuted)
                        .frame(width: 28, height: 28).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear")
                .transition(.pop)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, query.isEmpty ? 12 : 6)
        .frame(minHeight: 40)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
    }
}
