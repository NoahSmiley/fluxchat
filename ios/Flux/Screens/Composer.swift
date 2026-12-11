import FluxChat
import FluxProtocol
import PhotosUI
import SwiftUI

/// What the composer's picker sends at once: a sticker, or a GIF with the search that found it.
struct ComposerExpressions {
    let sendSticker: (Sticker) -> Void
    let sendGif: (Gif, String) -> Void
}

/// One field, with attach on the left and the picker and Send inside it on the right; Send fills
/// with the accent once there is something to send. The line above says "Reconnecting…" while the socket is down (what
/// was typed then stays in the field), what the server refused, or who is typing. Replying and
/// editing show a bar above the field, picked files a tray, and an @name being typed the people it
/// could be. In a channel the "+" also creates a poll, as the desktop's does.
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
    /// A channel's composer: Create poll (a thread's offers none).
    var createPoll: (() -> Void)?
    /// Stickers and GIFs; without them the picker has emoji alone.
    var expressions: ComposerExpressions?
    /// Counts the times the owner put text in (a message to edit, a draft back): each puts the
    /// caret at the end, where typing goes on, as the desktop's editor does.
    var filled = 0

    @State private var photos: [PhotosPickerItem] = []
    @FocusState private var focused: Bool
    @State private var pickingPhotos = false
    @State private var pickingFiles = false
    @State private var usingCamera = false
    @State private var picking = false
    /// Where the caret is, so a picked emoji lands there.
    @State private var selection: TextSelection?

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
                // The reply or edit bar and the files' tray rise out of the field; the field's
                // own buttons pop back as editing ends.
                bar
                if !uploads.isEmpty, !mode.isEditing {
                    UploadTray(queue: uploads)
                        .transition(.slide(.bottom))
                }
                HStack(alignment: .bottom, spacing: 0) {
                    if !mode.isEditing, allowsFiles { attach.transition(.pop) }
                    TextField("", text: $text, selection: $selection, prompt: Text(verbatim: placeholder).foregroundStyle(Theme.textMuted),
                              axis: .vertical)
                        .lineLimit(1...6)
                        .type(.lg)
                        .foregroundStyle(Theme.textPrimary)
                        .tint(Theme.accent)
                        .focused($focused)
                        .padding(.vertical, (Metrics.composerLine - TypeStep.lg.leading) / 2)
                        .padding(.leading, mode.isEditing ? 14 : 2)
                        .accessibilityIdentifier("composer")
                    if !mode.isEditing {
                        Button { picking = true } label: {
                            IconView(icon: .smile, size: 20)
                                .foregroundStyle(Theme.textSecondary)
                                .frame(width: 36, height: Metrics.composerLine)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Emoji")
                        .accessibilityIdentifier("expressions")
                        .transition(.pop)
                    }
                    Button {
                        if send() { text = "" }
                    } label: {
                        // The desktop's is 16 in a 28 point button (IconButton.css, size sm); here
                        // the button is 32, and the icon keeps the proportion.
                        IconView(icon: .send, size: 18)
                    }
                    .buttonStyle(SendButtonStyle(ready: canSend))
                    .disabled(!canSend)
                    .accessibilityLabel(mode.isEditing ? "Save" : "Send message")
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
        // Text put in from outside keeps whatever caret the field had (after the first letter of
        // a message being edited, say): it goes to the end.
        .onChange(of: filled) { caretToEnd() }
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
        .sheet(isPresented: $picking) {
            ExpressionPicker(
                insertEmoji: insert,
                sendSticker: { expressions?.sendSticker($0) },
                sendGif: { expressions?.sendGif($0, $1) }
            )
        }
    }

    private func caretToEnd() {
        selection = TextSelection(insertionPoint: text.endIndex)
    }

    /// An emoji where the caret is (at the end when the field never had it), as the desktop's
    /// picker inserts at the caret.
    private func insert(_ emoji: String) {
        if case .selection(let range)? = selection?.indices, range.lowerBound >= text.startIndex, range.upperBound <= text.endIndex {
            let offset = text.distance(from: text.startIndex, to: range.lowerBound)
            text.replaceSubrange(range, with: emoji)
            let caret = text.index(text.startIndex, offsetBy: min(text.count, offset + emoji.count))
            selection = TextSelection(insertionPoint: caret)
        } else {
            text += emoji
        }
        focused = true
    }

    private var attach: some View {
        Menu {
            Button { pickingPhotos = true } label: { Label { Text("Photos") } icon: { Image(Icon.photo.rawValue) } }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { usingCamera = true } label: { Label { Text("Camera") } icon: { Image(Icon.camera.rawValue) } }
            }
            Button { pickingFiles = true } label: { Label { Text("Files") } icon: { Image(Icon.file.rawValue) } }
            if let createPoll {
                Button(action: createPoll) { Label { Text("Create poll") } icon: { Image(Icon.poll.rawValue) } }
            }
        } label: {
            // The desktop's: a "+" where it also creates a poll, else its paperclip.
            IconView(icon: createPoll == nil ? .attach : .plus, size: 18)
                .foregroundStyle(Theme.textSecondary)
                .frame(width: 44, height: Metrics.composerLine)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(createPoll == nil ? "Attach files" : "Upload a file or create a poll")
        .accessibilityIdentifier("attach")
    }

    /// While an @name or :emoji is typed at the end: what it could be, as the desktop offers.
    @ViewBuilder
    private var suggestions: some View {
        if let trigger = Suggest.trigger(text) {
            let options = SuggestionOption.options(for: trigger, from: source)
            if !options.isEmpty {
                let pick: @MainActor (String) -> Void = { value in
                    text = Suggest.complete(text, trigger, with: value)
                    caretToEnd()
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        // Made by the row's own init, not a closure of this body: SwiftUI may make
                        // a list's items on its render thread while something animates
                        // (ChannelList.swift), and these change with each letter typed.
                        ForEach(options.map { SuggestionButton.Item(option: $0, pick: pick) }, content: SuggestionButton.init)
                    }
                    .padding(.vertical, 4)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(CGFloat(options.count) * 40 + 8, 216))
                .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgTertiary))
                .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
                .accessibilityLabel(trigger.kind == .mention ? "Members" : "Emoji")
                // Up a few points from the field it hangs over, and back down into it.
                .transition(.menu(.bottom))
            }
        }
    }

    /// Each line rises into its reserved place from the field, and sinks back into it.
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
                .transition(.slide(.bottom, by: Motion.Travel.line, enter: Motion.enterSmall, exit: Motion.exitSmall))
        case .notice(let notice):
            Text(notice)
                .type(.xs)
                .foregroundStyle(Theme.danger)
                .transition(.slide(.bottom, by: Motion.Travel.line, enter: Motion.enterSmall, exit: Motion.exitSmall))
        case .typing(let names):
            HStack(spacing: 6) {
                TypingDots()
                Self.typingText(names)
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
                    .lineLimit(1)
            }
            .transition(.slide(.bottom, by: Motion.Travel.line, enter: Motion.enterSmall, exit: Motion.exitSmall))
        }
    }

    /// "maya is typing", "maya and tim are typing", three names, then "Several people are typing":
    /// the line muted, the names semibold in the secondary text color (chat-editing.css).
    static func typingText(_ names: [String]) -> Text {
        func name(_ value: String) -> Text {
            Text(value).font(Inter.font(TypeStep.xs.size, .semibold)).foregroundStyle(Theme.textSecondary)
        }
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
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(1)
                }
                .type(.sm)
                .foregroundStyle(Theme.textSecondary)
                Spacer(minLength: 4)
                Button {
                    mode = .replying(original, ping: !ping)
                } label: {
                    // A toggle that is on: the accent icon on the accent tint (IconButton.css).
                    IconView(icon: .mention, size: 16)
                        .foregroundStyle(ping ? Theme.accent : Theme.textSecondary)
                        .frame(width: 32, height: 32)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(ping ? Theme.accentSoft : .clear))
                        .animation(Motion.enterSmall, value: ping)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(ping ? "Mentioning \(author(original))" : "Not mentioning \(author(original))")
                closeButton("Cancel reply")
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.border).frame(height: 1) }
            .transition(.slide(.bottom))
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
            .transition(.slide(.bottom))
        }
    }

    private func closeButton(_ label: String) -> some View {
        Button {
            if mode.isEditing { text = "" }
            mode = .writing
        } label: {
            IconView(icon: .close, size: 16)
                .foregroundStyle(Theme.textSecondary)
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(label)
    }
}

/// The desktop's Send (IconButton.css, small): a 6-point square of the accent with the icon in
/// `--on-accent` once there is something to send, the pressed accent while held; until then the
/// ghost button, its icon in the secondary text color, disabled at 40%. The square is 32 (the
/// desktop's sm button as the phone draws it, as the reply bar's are); what takes the tap is the
/// field's whole last line, 44 wide.
private struct SendButtonStyle: ButtonStyle {
    let ready: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(ready ? Theme.onAccent : Theme.textSecondary)
            .frame(width: 32, height: 32)
            .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(fill(pressed: configuration.isPressed)))
            .opacity(ready ? 1 : 0.4)
            .animation(.easeOut(duration: 0.09), value: ready)
            .frame(width: 44, height: Metrics.composerLine)
            .contentShape(Rectangle())
    }

    private func fill(pressed: Bool) -> Color {
        guard ready else { return .clear }
        return pressed ? Theme.accentPressed : Theme.accent
    }
}

/// Three dots that brighten in turn while someone types, as the desktop's `typing-dot`
/// (chat-editing.css): each rises from a quarter to full over 0.36 s and falls back by 0.72 s of
/// a 1.2 s beat, easing in and out, the second 0.15 s behind the first and the third 0.3 s.
struct TypingDots: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private static let ease = UnitCurve.bezier(startControlPoint: UnitPoint(x: 0.65, y: 0), endControlPoint: UnitPoint(x: 0.35, y: 1))

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion)) { timeline in
            let now = timeline.date.timeIntervalSinceReferenceDate
            HStack(spacing: 3) {
                ForEach(0..<3, id: \.self) { index in
                    Circle()
                        .fill(Theme.textSecondary.opacity(reduceMotion ? 1 : Self.opacity(now - 0.15 * Double(index))))
                        .frame(width: 4, height: 4)
                }
            }
        }
        .accessibilityHidden(true)
    }

    static func opacity(_ time: TimeInterval) -> Double {
        let beat = time.truncatingRemainder(dividingBy: 1.2)
        let p = (beat < 0 ? beat + 1.2 : beat) / 1.2
        if p < 0.3 { return 0.25 + 0.75 * ease.value(at: p / 0.3) }
        if p < 0.6 { return 1 - 0.75 * ease.value(at: (p - 0.3) / 0.3) }
        return 0.25
    }
}
