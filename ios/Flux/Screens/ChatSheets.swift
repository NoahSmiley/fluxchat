import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// A sheet's title row: Cancel on the left, its title, and its action on the right, as iOS
/// sheets put them.
struct SheetHeader: View {
    let title: String
    var cancel = "Cancel"
    var action: String?
    var actionEnabled = true
    var actionId: String?
    var onAction: () -> Void = {}
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack {
            Text(title)
                .type(.xl, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .accessibilityAddTraits(.isHeader)
            HStack {
                Button(cancel) { dismiss() }
                    .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                Spacer()
                if let action {
                    Button(action, action: onAction)
                        .buttonStyle(FluxButtonStyle(variant: .primary, height: 32, fullWidth: false))
                        .disabled(!actionEnabled)
                        .accessibilityIdentifier(actionId ?? action)
                }
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: Metrics.headerHeight)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }
}

// MARK: - Forward

/// Forward message (forward/ForwardDialog.tsx): the community's text channels with a filter, one
/// destination, a preview of what goes, and a note sent after it. Direct messages aren't on the
/// phone yet, so it goes to channels. The preview leads, where the sheet opens: the list isn't
/// held to six rows here as the dialog's is, and the message would sit under all of it. Return in
/// the filter takes the first match and moves on to the note; Return in the note forwards, as
/// Enter does in each on the desktop.
struct ForwardSheet: View {
    let message: Message
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var filter = ""
    @State private var chosen: String?
    @State private var note = ""
    @State private var problem: String?
    @FocusState private var noting: Bool

    private struct Destination: Identifiable {
        let id: String
        let name: String
        let category: String?
    }

    /// Text channels in the sidebar's order, each with its category's name.
    private var destinations: [Destination] {
        var category: [String: String] = [:]
        var out: [Destination] = []
        for row in chat.channelRows {
            if row.channel.type == .category {
                category[row.channel.id] = row.channel.name
            } else if row.channel.type == .text {
                out.append(Destination(id: row.channel.id, name: row.channel.name, category: row.channel.parentId.flatMap { category[$0] }))
            }
        }
        let needle = filter.trimmingCharacters(in: .whitespaces).lowercased()
        return out.filter { needle.isEmpty || $0.name.lowercased().contains(needle) || ($0.category?.lowercased().contains(needle) ?? false) }
    }

    var body: some View {
        VStack(spacing: 0) {
            SheetHeader(title: "Forward message", action: "Forward", actionEnabled: chosen != nil, actionId: "forward-send") { forward() }
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    preview
                    FieldBox(text: $filter, prompt: "Search", id: "forward-filter", icon: .search, label: "Search channels and people")
                        .submitLabel(.next)
                        .onSubmit {
                            guard let first = destinations.first else { return }
                            chosen = first.id
                            noting = true
                        }
                    destinationList
                    // The desktop's note takes up to 4,000 characters.
                    FieldBox(text: $note, prompt: "Add a message", id: "forward-note", limit: 4000)
                        .focused($noting)
                        .submitLabel(.send)
                        .onSubmit { forward() }
                    if let problem {
                        Text(problem).type(.sm).foregroundStyle(Theme.danger).transition(.row)
                    }
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(Theme.bgTertiary)
        .presentationDetents([.large])
        .presentationBackground(Theme.bgTertiary)
    }

    /// Where it can go (`.fwd-destinations`): "Nothing matches." when the filter finds none,
    /// else the channels under their section label. The rows reach 8 past the column on each
    /// side, so their icons line up with the fields' edges, as the dialog's do.
    private var destinationList: some View {
        let shown = destinations
        return VStack(alignment: .leading, spacing: 0) {
            if shown.isEmpty {
                Text("Nothing matches.")
                    .type(.sm)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 12)
            } else {
                // `.fwd-section`: the 11-point uppercase label, first in the list, so nothing above it.
                Text("Channels")
                    .type(.label)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 8)
                    .padding(.bottom, 4)
                ForEach(shown) { destinationRow($0) }
            }
        }
        .padding(.horizontal, -8)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Forward to")
    }

    /// One choice (`.fwd-destination`): the channel's name in the secondary text color, its
    /// category after it, and a ring; chosen, the row takes the accent tint, the name the text
    /// color, and the ring fills with the accent. 44 tall for a finger (the dialog's are 36).
    private func destinationRow(_ destination: Destination) -> some View {
        let isChosen = chosen == destination.id
        return Button { chosen = destination.id } label: {
            HStack(spacing: 8) {
                IconView(icon: .hash, size: 16).foregroundStyle(Theme.textMuted)
                Text(destination.name)
                    .type(.md)
                    .foregroundStyle(isChosen ? Theme.textPrimary : Theme.textSecondary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let category = destination.category {
                    Text(category).type(.xs).foregroundStyle(Theme.textMuted).lineLimit(1)
                }
                Circle()
                    .strokeBorder(isChosen ? Theme.accent : Theme.textMuted, lineWidth: 1.5)
                    .overlay {
                        // The dot grows in as the desktop's does; a scale of zero would be a singular transform.
                        Circle()
                            .fill(Theme.accent)
                            .frame(width: 8, height: 8)
                            .scaleEffect(isChosen || Motion.reduced ? 1 : 0.01)
                            .opacity(isChosen ? 1 : 0)
                            // It pops in (just past its size and back) and shrinks away.
                            .animation(isChosen ? Motion.pop : Motion.exitSmall, value: isChosen)
                    }
                    .frame(width: 16, height: 16)
            }
            .padding(.horizontal, 8)
            .frame(minHeight: 44)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(isChosen ? Theme.accentSoft : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(radius: Theme.radiusMedium))
        .accessibilityAddTraits(isChosen ? .isSelected : [])
        .accessibilityIdentifier("forward-to-\(destination.name)")
    }

    /// What goes, framed as it will show (`.fwd-preview`): who wrote it and when, its text to
    /// three lines, its photos as thumbnails and its other files by name, as the forward will hold
    /// them.
    private var preview: some View {
        let original = message.forward
        let authorId = original?.authorId ?? message.senderId
        let author = original?.told?.authorName ?? chat.displayName(of: authorId)
        // A told forward is only the forwarder's word for who wrote it: no face to show.
        let face = original?.told == nil ? chat.image(of: authorId) : nil
        let when = shortDateTime(original?.createdAt ?? message.createdAt)
        let text = Replies.snippet(of: original?.content ?? message.content, max: 400)
        let files = original?.attachments.map(\.attachment) ?? message.attachments
        return HStack(alignment: .top, spacing: 0) {
            RoundedRectangle(cornerRadius: 1).fill(Theme.textPrimary.opacity(0.2)).frame(width: 2)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Avatar(name: author, url: face, size: 20)
                    Text(author).type(.sm, .semibold).foregroundStyle(Theme.textPrimary).lineLimit(1)
                    Text(when).type(.xs).monospacedDigit().foregroundStyle(Theme.textMuted).lineLimit(1).layoutPriority(1)
                }
                if !text.isEmpty {
                    Text(text).type(.sm).foregroundStyle(Theme.textSecondary).lineLimit(3)
                }
                if !files.isEmpty {
                    previewFiles(files)
                }
            }
            .padding(.vertical, 2)
            .padding(.leading, 12)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
    }

    /// The files as search results show them (MessageAttachments, compact): photos as 64-point
    /// thumbnails in rows, then each other file's name and size.
    @ViewBuilder
    private func previewFiles(_ files: [Attachment]) -> some View {
        let photos = files.filter(\.isImage)
        if !photos.isEmpty {
            FlowLayout(spacing: 4) {
                ForEach(photos) { file in
                    RemoteImage(url: session.api.fileURL(file), maxPixel: 192) { Theme.bgTertiary }
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                        .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border))
                        .accessibilityLabel(file.filename)
                }
            }
        }
        ForEach(files.filter { !$0.isImage }) { file in
            HStack(spacing: 6) {
                IconView(icon: FileCard.icon(file), size: 16).foregroundStyle(Theme.textSecondary)
                Text(file.filename).type(.sm, .medium).foregroundStyle(Theme.accent).lineLimit(1).truncationMode(.middle)
                Text(FileCard.size(file.size)).type(.xs).monospacedDigit().foregroundStyle(Theme.textMuted).layoutPriority(1)
            }
        }
    }

    private func forward() {
        guard let chosen else { return }
        if chat.forward(message, to: chosen, note: note) {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
        } else {
            problem = "Not connected. Try again in a moment."
        }
    }
}

/// A field on a sheet: the input color with a hairline, an icon before it when given. The
/// hairline takes the accent line while the field has the keyboard, as the desktop's Input does
/// with the focus inside it.
struct FieldBox: View {
    @Binding var text: String
    let prompt: String
    var id: String?
    var icon: Icon?
    /// What VoiceOver calls the field where the prompt alone doesn't say (the desktop's
    /// aria-label: "Search channels and people" for a field that shows "Search"); else the prompt.
    var label: String?
    var invalid = false
    var limit: Int?
    var axis: Axis = .horizontal
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            if let icon { IconView(icon: icon, size: 16).foregroundStyle(Theme.textMuted) }
            TextField("", text: $text, prompt: Text(prompt).foregroundStyle(Theme.textMuted), axis: axis)
                .type(.md)
                .foregroundStyle(Theme.textPrimary)
                .tint(Theme.accent)
                .lineLimit(1...4)
                .focused($focused)
                .onChange(of: text) { _, value in
                    if let limit, value.count > limit { text = String(value.prefix(limit)) }
                }
                .accessibilityLabel(label ?? prompt)
                .accessibilityIdentifier(id ?? prompt)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(minHeight: 40)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
        // Input.css: `--accent-line` while focused; an invalid field keeps `--danger-line`, the
        // danger color at 45%, focused or not, as its rule comes after the focus rule.
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(border))
        .animation(.easeOut(duration: 0.09), value: focused)
    }

    private var border: Color {
        if invalid { return Theme.danger.opacity(0.45) }
        return focused ? Theme.accentLine : Theme.border
    }
}

// MARK: - Create poll

/// Create poll, from the composer's "+" in a channel (polls/CreatePollDialog.tsx): the question,
/// two answers to start (Add answer up to ten, remove buttons from the third), Allow multiple
/// answers and the duration. Post enables once the server would take it; empty answer fields are
/// left out.
struct CreatePollSheet: View {
    let channelId: String
    @Environment(ChatStore.self) private var chat
    @Environment(\.dismiss) private var dismiss
    @State private var question = ""
    @State private var answers = ["", ""]
    @State private var multi = false
    @State private var duration = PollText.defaultDuration
    @State private var offline = false
    @FocusState private var focus: Int?

    var body: some View {
        let check = PollText.check(question: question, answers: answers)
        VStack(spacing: 0) {
            SheetHeader(title: "Create poll", action: "Post", actionEnabled: check.ok, actionId: "poll-post") { post(check) }
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 8) {
                        // A dialog field's label (modals-specific.css): small, medium, secondary.
                        Text("Question").type(.sm, .medium).foregroundStyle(Theme.textSecondary)
                        FieldBox(text: $question, prompt: "What do you want to ask?", id: "poll-question", limit: PollText.maxQuestion, axis: .vertical)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Answers").type(.sm, .medium).foregroundStyle(Theme.textSecondary)
                        ForEach(answers.indices, id: \.self) { index in
                            HStack(spacing: 8) {
                                FieldBox(text: $answers[index], prompt: "Answer \(index + 1)", id: "poll-answer-field-\(index)",
                                         invalid: check.repeats.contains(index), limit: PollText.maxAnswer)
                                    .focused($focus, equals: index)
                                if index >= PollText.minAnswers {
                                    Button {
                                        withAnimation(Motion.move) { _ = answers.remove(at: index) }
                                        focus = min(index, answers.count - 1)
                                    } label: { IconView(icon: .close, size: 16) }
                                        .buttonStyle(IconButtonStyle())
                                        .accessibilityLabel("Remove answer \(index + 1)")
                                }
                            }
                            // A new answer slides down into place under the last, the rest making
                            // room; a removed one slides back up as they close over it.
                            .transition(.row)
                        }
                        if answers.count < PollText.maxAnswers {
                            Button {
                                withAnimation(Motion.move) { answers.append("") }
                                focus = answers.count - 1
                            } label: {
                                Label { Text("Add answer") } icon: { IconView(icon: .plus, size: 16) }
                            }
                            .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                            .accessibilityIdentifier("poll-add-answer")
                        }
                    }
                    VStack(spacing: 0) {
                        Toggle(isOn: $multi) { Text("Allow multiple answers").type(.md, .medium).foregroundStyle(Theme.textPrimary) }
                            .tint(Theme.accent)
                            .frame(minHeight: 48)
                        Theme.border.frame(height: 1)
                        HStack {
                            Text("Duration").type(.md, .medium).foregroundStyle(Theme.textPrimary)
                            Spacer()
                            Picker("Duration", selection: $duration) {
                                ForEach(PollText.durations, id: \.hours) { Text($0.label).tag($0.hours) }
                            }
                            .tint(Theme.textSecondary)
                            .accessibilityIdentifier("poll-duration")
                        }
                        .frame(minHeight: 48)
                    }
                    .padding(.horizontal, 12)
                    .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgTertiary))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
                    if let error = check.error {
                        Text(error).type(.sm).foregroundStyle(Theme.danger).transition(.row)
                    } else if offline {
                        Text("Reconnecting. Post again in a moment.").type(.sm).foregroundStyle(Theme.danger).transition(.row)
                    }
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(Theme.bgTertiary)
        .presentationDetents([.large])
        .presentationBackground(Theme.bgTertiary)
    }

    private func post(_ check: PollText.Check) {
        guard check.ok else { return }
        let poll = NewPoll(question: question.trimmingCharacters(in: .whitespacesAndNewlines), answers: check.answers,
                           multi: multi, durationHours: duration)
        if chat.post(poll, in: channelId) {
            dismiss()
        } else {
            offline = true
        }
    }
}

// MARK: - Pins

/// The channel's pinned messages, the latest pin first (pins/PinsButton.tsx): who wrote each and
/// when, its text and files. A tap jumps to it in the channel; admins unpin.
struct PinsSheet: View {
    let channelId: String
    /// Jump to a pin in its channel, once the sheet has gone.
    let jump: (Message) -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var cache = ParseCache()

    var body: some View {
        let list = chat.pins[channelId]
        let name = chat.placeName(channelId) ?? ""
        VStack(spacing: 0) {
            SheetHeader(title: "Pinned messages", cancel: "Done")
            Group {
                if let messages = list?.messages {
                    if messages.isEmpty {
                        note("No pinned messages in \(name).")
                    } else {
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(messages) { message in pin(message) }
                            }
                            .padding(.bottom, 16)
                        }
                    }
                } else if list?.failed == true {
                    VStack(spacing: 12) {
                        note("Couldn't load the pins.")
                        Button("Retry") { Task { await chat.loadPins(channelId) } }
                            .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                    }
                } else {
                    DelayedSpinner(label: "Loading pins")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Theme.bgTertiary)
        .confirmingLinks()
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bgTertiary)
        .task { await chat.loadPins(channelId) }
    }

    private func note(_ text: String) -> some View {
        Text(text).type(.md).foregroundStyle(Theme.textSecondary).multilineTextAlignment(.center).padding(32)
    }

    private func pin(_ message: Message) -> some View {
        let parsed = cache.parsed(message, chat.markupContext, me: chat.name(of: chat.me.id))
        let author = chat.displayName(of: message.senderId)
        let files = message.forward?.attachments.map(\.attachment) ?? message.attachments
        // "Dec 9, 2026, 1:07 AM", the desktop's formatShortDateTime.
        let when = Timestamp.parse(message.createdAt).map {
            "\($0.formatted(.dateTime.month(.abbreviated).day().year())), \($0.formatted(date: .omitted, time: .shortened))"
        } ?? ""
        return HStack(alignment: .top, spacing: 12) {
            Avatar(name: author, url: chat.image(of: message.senderId), size: 32)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(author).type(.md, .semibold).foregroundStyle(Theme.textPrimary).lineLimit(1)
                    Text(when).type(.xs).monospacedDigit().foregroundStyle(Theme.textMuted).lineLimit(1)
                }
                if message.forward != nil {
                    HStack(spacing: 4) {
                        IconView(icon: .forward, size: 11)
                        Text("Forwarded").type(.xs, .medium)
                    }
                    .foregroundStyle(Theme.textMuted)
                }
                let blocks = message.forward == nil ? parsed.blocks : parsed.forwardBlocks
                if !blocks.isEmpty {
                    MessageBlocks(blocks: blocks, context: BodyContext(me: chat.name(of: chat.me.id), markup: chat.markupContext))
                        .lineLimit(8)
                }
                if !files.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(files.prefix(4)) { file in
                            if file.isImage {
                                RemoteImage(url: session.api.fileURL(file), maxPixel: 180) { Theme.bgTertiary }
                                    .frame(width: 56, height: 56)
                                    .clipShape(RoundedRectangle(cornerRadius: Theme.radiusSmall))
                            } else {
                                Text(file.filename).type(.xs).foregroundStyle(Theme.accent).lineLimit(1).truncationMode(.middle)
                            }
                        }
                    }
                }
                HStack(spacing: 4) {
                    Button { open(message) } label: {
                        Label { Text("Jump to message") } icon: { IconView(icon: .jump, size: 14) }
                    }
                    .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                    .accessibilityLabel("Jump to message")
                    if chat.isAdmin {
                        Button { chat.setPinned(message, false) } label: {
                            Label { Text("Unpin") } icon: { IconView(icon: .pinOff, size: 14) }
                        }
                        .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                        .accessibilityIdentifier("unpin-\(message.id)")
                    }
                }
                .padding(.leading, -12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
        .onTapGesture { open(message) }
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
        .accessibilityIdentifier("pin-\(message.id)")
    }

    private func open(_ message: Message) {
        dismiss()
        jump(message)
    }
}
