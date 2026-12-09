import FluxChat
import FluxProtocol
import PhotosUI
import SwiftUI

/// One field, with attach on the left and Send inside it on the right, which lights up with
/// something to send. The line above says "Reconnecting…" while the socket is down (what was typed
/// then stays in the field), what the server refused, or who is typing. Replying and editing show
/// a bar above the field, picked files a tray, and an @name being typed the people it could be.
struct Composer: View {
    let placeholder: String
    @Binding var text: String
    @Binding var mode: ComposerMode
    let status: ComposerStatus
    /// The name a reply's bar shows for whoever wrote the original.
    let author: (Message) -> String
    let uploads: UploadQueue
    /// Who an @mention can name, and the emoji a :name can be.
    let source: SuggestionSource
    let send: () -> Bool
    /// Takes the keyboard once it shows (Reply in thread opens a thread with its composer ready).
    var focusOnAppear = false
    /// False where messages carry no files (a DM: the server couldn't read them, so it can't keep them).
    var allowsFiles = true

    @State private var photos: [PhotosPickerItem] = []
    @FocusState private var focused: Bool
    @State private var pickingPhotos = false
    @State private var pickingFiles = false
    @State private var usingCamera = false

    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// Something to send, and nothing still uploading.
    private var canSend: Bool {
        mode.isEditing || (hasText || !uploads.isEmpty) && uploads.isReady
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            suggestions
                .padding(.bottom, 4)
            // Who is typing: a reserved line between the list and the field, so nothing jumps.
            statusLine
                .padding(.horizontal, 4)
                .frame(height: 18, alignment: .leading)
            VStack(spacing: 0) {
                bar
                if !uploads.isEmpty, !mode.isEditing {
                    UploadTray(queue: uploads)
                }
                HStack(alignment: .bottom, spacing: 0) {
                    if !mode.isEditing, allowsFiles { attach }
                    TextField("", text: $text, prompt: Text(verbatim: placeholder).foregroundStyle(Theme.textMuted), axis: .vertical)
                        .lineLimit(1...6)
                        .type(.lg)
                        .foregroundStyle(Theme.textPrimary)
                        .tint(Theme.accent)
                        .focused($focused)
                        .padding(.vertical, (Metrics.composerLine - TypeStep.lg.leading) / 2)
                        .padding(.leading, mode.isEditing ? 14 : 2)
                        .accessibilityIdentifier("composer")
                    Button {
                        if send() { text = "" }
                    } label: {
                        IconView(icon: .send, size: 20)
                            .foregroundStyle(canSend ? Theme.accent : Theme.textMuted)
                            .frame(width: 44, height: Metrics.composerLine)
                            .contentShape(Rectangle())
                    }
                    .disabled(!canSend)
                    .accessibilityLabel(mode.isEditing ? "Save" : "Send")
                    .accessibilityIdentifier("send")
                }
                .padding(.horizontal, 2)
            }
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgInput))
            // The border takes the accent line while the field has the keyboard.
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(focused ? Theme.accentLine : Theme.border))
            .animation(.easeOut(duration: 0.09), value: focused)
        }
        .padding(.horizontal, Metrics.edge)
        .padding(.bottom, 6)
        .background(Theme.bgPrimary)
        .task {
            guard focusOnAppear else { return }
            try? await Task.sleep(for: .milliseconds(350))
            focused = true
        }
        // Replying and editing take the keyboard, as the desktop's composer takes the focus.
        .onChange(of: mode) { _, mode in
            if mode != .writing { focused = true }
        }
        .photosPicker(isPresented: $pickingPhotos, selection: $photos, maxSelectionCount: 10, matching: .any(of: [.images, .videos]))
        .onChange(of: photos) { _, picked in
            for pick in picked { uploads.add(pick) }
            photos = []
        }
        .fileImporter(isPresented: $pickingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            for url in (try? result.get()) ?? [] { uploads.add(file: url) }
        }
        .fullScreenCover(isPresented: $usingCamera) {
            CameraPicker { uploads.add(camera: $0) }.ignoresSafeArea()
        }
    }

    private var attach: some View {
        Menu {
            Button { pickingPhotos = true } label: { Label { Text("Photos") } icon: { Image(Icon.photo.rawValue) } }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { usingCamera = true } label: { Label { Text("Camera") } icon: { Image(Icon.camera.rawValue) } }
            }
            Button { pickingFiles = true } label: { Label { Text("Files") } icon: { Image(Icon.file.rawValue) } }
        } label: {
            // The desktop's "+": the field's left edge stays as it is, and the menu has room.
            IconView(icon: .plus, size: 20)
                .foregroundStyle(Theme.textSecondary)
                .frame(width: 44, height: Metrics.composerLine)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("Attach")
        .accessibilityIdentifier("attach")
    }

    /// While an @name or :emoji is typed at the end: what it could be, as the desktop offers.
    @ViewBuilder
    private var suggestions: some View {
        if let trigger = Suggest.trigger(text) {
            let options = SuggestionOption.options(for: trigger, from: source)
            if !options.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(options) { option in
                            Button {
                                text = Suggest.complete(text, trigger, with: option.value)
                            } label: {
                                SuggestionRow(option: option)
                            }
                            .buttonStyle(RowButtonStyle())
                            .accessibilityIdentifier("suggestion-\(option.value)")
                        }
                    }
                    .padding(.vertical, 4)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(CGFloat(options.count) * 40 + 8, 216))
                .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgTertiary))
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
                .accessibilityLabel(trigger.kind == .mention ? "Members" : "Emoji")
            }
        }
    }

    @ViewBuilder
    private var statusLine: some View {
        switch status {
        case .none:
            EmptyView()
        case .reconnecting:
            Text("Reconnecting…")
                .type(.xs)
                .foregroundStyle(Theme.textMuted)
                .accessibilityIdentifier("reconnecting")
        case .notice(let notice):
            Text(notice)
                .type(.xs)
                .foregroundStyle(Theme.danger)
        case .typing(let names):
            HStack(spacing: 6) {
                TypingDots()
                Self.typingText(names)
                    .type(.xs)
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
            }
        }
    }

    /// "maya is typing", "maya and tim are typing", three names, then "Several people are typing".
    static func typingText(_ names: [String]) -> Text {
        func name(_ value: String) -> Text { Text(value).font(Inter.font(12, .semibold)) }
        switch names.count {
        case 1: return Text("\(name(names[0])) is typing")
        case 2: return Text("\(name(names[0])) and \(name(names[1])) are typing")
        case 3: return Text("\(name(names[0])), \(name(names[1])) and \(name(names[2])) are typing")
        default: return Text("Several people are typing")
        }
    }

    @ViewBuilder
    private var bar: some View {
        switch mode {
        case .writing:
            EmptyView()
        case let .replying(original, ping):
            HStack(spacing: 4) {
                HStack(spacing: 6) {
                    Text("Replying to \(Text(author(original)).font(Inter.font(13, .semibold)).foregroundStyle(Theme.textPrimary))")
                        .lineLimit(1)
                        .fixedSize()
                    Text(Replies.snippet(of: Replies.parse(original.content).body, max: 80))
                        .lineLimit(1)
                }
                .type(.sm)
                .foregroundStyle(Theme.textSecondary)
                Spacer(minLength: 4)
                Button {
                    mode = .replying(original, ping: !ping)
                } label: {
                    IconView(icon: .mention, size: 16)
                        .foregroundStyle(ping ? Theme.accent : Theme.textMuted)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(ping ? "Mentioning \(author(original))" : "Not mentioning \(author(original))")
                closeButton("Cancel reply")
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.border).frame(height: 1) }
        case .editing:
            HStack(spacing: 4) {
                Text("Editing message")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                Spacer(minLength: 4)
                closeButton("Cancel edit")
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.border).frame(height: 1) }
        }
    }

    private func closeButton(_ label: String) -> some View {
        Button {
            if mode.isEditing { text = "" }
            mode = .writing
        } label: {
            IconView(icon: .close, size: 16)
                .foregroundStyle(Theme.textMuted)
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(label)
    }
}

/// Three dots that brighten in turn while someone types: one of the few motions allowed.
struct TypingDots: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 0.15, paused: reduceMotion)) { timeline in
            let phase = Int(timeline.date.timeIntervalSinceReferenceDate / 0.3) % 3
            HStack(spacing: 3) {
                ForEach(0..<3, id: \.self) { index in
                    Circle()
                        .fill(Theme.textSecondary.opacity(reduceMotion || index == phase ? 1 : 0.35))
                        .frame(width: 4, height: 4)
                }
            }
        }
        .accessibilityHidden(true)
    }
}

/// What a long press on a message offers, as the desktop's message menu (messageActions.tsx): a
/// reaction, then Reply in thread (in a channel, where a reply goes in the message's thread) or
/// Reply (in a thread, quoting it), Edit message, Copy text, and Delete message last, in red.
struct MessageActions: View {
    let message: Message
    let mine: Bool
    /// In a channel: replying goes to the message's thread.
    var inChannel = true
    let quick: [String]
    /// The reactions already yours, which a tap takes back.
    let chosen: Set<String>
    let react: (String) -> Void
    let reply: () -> Void
    let edit: () -> Void
    let delete: () -> Void
    /// The whole picker, once the sheet has gone.
    var more: () -> Void = {}
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                ForEach(quick, id: \.self) { emoji in
                    let isChosen = chosen.contains(emoji)
                    Button {
                        react(emoji)
                        dismiss()
                    } label: {
                        Text(verbatim: emoji)
                            .font(.system(size: 24))
                            .frame(width: 48, height: 48)
                            .background(Circle().fill(isChosen ? Theme.accentSoft : Theme.bgHover))
                            .overlay(Circle().strokeBorder(isChosen ? Theme.accentLine : Theme.border))
                    }
                    .accessibilityLabel(isChosen ? "Remove \(emoji)" : "React with \(emoji)")
                    .frame(maxWidth: .infinity)
                }
                Button {
                    more()
                    dismiss()
                } label: {
                    IconView(icon: .react, size: 22)
                        .foregroundStyle(Theme.textSecondary)
                        .frame(width: 48, height: 48)
                        .background(Circle().fill(Theme.bgHover))
                        .overlay(Circle().strokeBorder(Theme.border))
                }
                .accessibilityLabel("More reactions")
                .accessibilityIdentifier("more-reactions")
                .frame(maxWidth: .infinity)
            }
            .padding(.bottom, 12)
            VStack(spacing: 0) {
                if inChannel {
                    // In a channel a reply goes in the message's thread: one entry for both.
                    action(.reply, "Reply in thread") { reply() }
                } else {
                    action(.reply, "Reply") { reply() }
                }
                if mine {
                    action(.edit, "Edit message") { edit() }
                }
                if hasText {
                    separator
                    action(.copy, "Copy text") { UIPasteboard.general.string = message.content }
                }
                if mine {
                    separator
                    action(.delete, "Delete message", danger: true) { delete() }
                }
            }
            .padding(4)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgSecondary))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
        }
        .padding([.horizontal, .top], 16)
        .presentationDetents([.height(height)])
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(Theme.radiusLarge)
        .presentationDragIndicator(.hidden)
    }

    private var hasText: Bool { !message.content.trimmingCharacters(in: .whitespaces).isEmpty }

    /// Its content, exactly: the reactions (16 + 48 + 12), then the menu's rows of 48, its
    /// separators of 9 and its 8 of padding. The sheet keeps the home indicator's strip below.
    private var height: CGFloat {
        var rows = 1
        var separators = 0
        if mine { rows += 2; separators += 1 }
        if hasText { rows += 1; separators += 1 }
        return 16 + 48 + 12 + CGFloat(rows) * 48 + CGFloat(separators) * 9 + 8 + 8
    }

    private var separator: some View {
        Theme.border.frame(height: 1).padding(.vertical, 4).padding(.horizontal, -4)
    }

    private func action(_ icon: Icon, _ label: String, id: String? = nil, danger: Bool = false, run: @escaping () -> Void) -> some View {
        Button {
            dismiss()
            run()
        } label: {
            HStack(spacing: 12) {
                IconView(icon: icon, size: 18)
                    .foregroundStyle(danger ? Theme.danger : Theme.textSecondary)
                Text(label).type(.md)
                Spacer()
            }
            .foregroundStyle(danger ? Theme.danger : Theme.textPrimary)
            .padding(.horizontal, 12)
            .frame(height: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(MenuRowStyle(danger: danger))
        .accessibilityIdentifier("action-\(id ?? label)")
    }

    /// A menu row: the raised hover color while pressed (the danger tint on the red one).
    private struct MenuRowStyle: ButtonStyle {
        let danger: Bool

        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .background(RoundedRectangle(cornerRadius: Theme.radiusSmall)
                    .fill(configuration.isPressed ? (danger ? Theme.dangerSoft : Theme.bgHover) : .clear))
        }
    }
}
