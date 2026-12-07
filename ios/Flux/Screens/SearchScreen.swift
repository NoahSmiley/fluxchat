import FluxChat
import FluxProtocol
import SwiftUI

/// Search across the community's channels: the server's full-text search, newest first, as you
/// type. A result opens its channel; Back comes back to the results.
struct SearchScreen: View {
    let open: (String) -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var query = ""
    @State private var results: [Message] = []
    @State private var phase = Phase.idle
    @FocusState private var focused: Bool

    enum Phase: Equatable {
        case idle
        case searching
        case done
        case failed
    }

    var body: some View {
        VStack(spacing: 0) {
            field
            content.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Theme.bgPrimary)
        .navigationTitle("Search")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: query) { await search() }
        .onAppear {
            #if DEBUG
            if query.isEmpty, let text = UserDefaults.standard.string(forKey: "FluxSearch") { query = text }
            #endif
            focused = query.isEmpty
        }
    }

    private var field: some View {
        HStack(spacing: 8) {
            IconView(icon: .search, size: 16).foregroundStyle(Theme.textMuted)
            TextField("", text: $query, prompt: Text("Search messages").foregroundStyle(Theme.textMuted))
                .type(.lg)
                .foregroundStyle(Theme.textPrimary)
                .focused($focused)
                .submitLabel(.search)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .accessibilityIdentifier("search-field")
            if !query.isEmpty {
                Button { query = "" } label: {
                    IconView(icon: .close, size: 14)
                        .foregroundStyle(Theme.textSecondary)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Clear")
            }
        }
        .padding(.leading, 12)
        .frame(height: 44)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgInput))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private var content: some View {
        if !results.isEmpty {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(results) { message in
                        Button { open(message.channelId) } label: { SearchResultRow(message: message) }
                            .buttonStyle(RowButtonStyle())
                            .accessibilityIdentifier("result-\(message.id)")
                    }
                }
                .padding(.bottom, 16)
            }
            .scrollDismissesKeyboard(.immediately)
        } else {
            switch phase {
            case .idle:
                note("Search messages in \(chat.community?.name ?? "this community").")
            case .searching:
                DelayedSpinner()
            case .done:
                note("Nothing found for \u{201C}\(query.trimmingCharacters(in: .whitespacesAndNewlines))\u{201D}.")
            case .failed:
                VStack(spacing: 12) {
                    note("Search didn't work. Check your connection and try again.")
                    Button("Try again") { Task { await search(waiting: false) } }
                        .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                }
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .type(.md)
            .foregroundStyle(Theme.textSecondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 32)
    }

    /// A pause in typing runs the search; each keystroke cancels the one before.
    private func search(waiting: Bool = true) async {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let community = chat.community else {
            results = []
            phase = .idle
            return
        }
        if waiting {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
        }
        phase = .searching
        do {
            let found = try await session.api.search(serverId: community.id, text: text)
            guard !Task.isCancelled else { return }
            results = found
            phase = .done
        } catch {
            guard !Task.isCancelled else { return }
            results = []
            phase = .failed
        }
    }
}

/// One message found: where and when, who, and its text as the channel shows it.
private struct SearchResultRow: View {
    let message: Message
    @Environment(ChatStore.self) private var chat

    var body: some View {
        let context = chat.markupContext
        let body = Replies.parse(message.content, memberNames: context.memberNames).body
        let blocks = body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? [] : Markdown.parse(body) { context.customEmoji.contains($0) }
        let when = Timestamp.parse(message.createdAt).map(relativeTime) ?? ""
        VStack(alignment: .leading, spacing: 6) {
            Text("#\(chat.channel(message.channelId)?.name ?? "channel")\(when.isEmpty ? "" : " \u{00B7} \(when)")")
                .type(.xs, .medium)
                .foregroundStyle(Theme.textMuted)
            HStack(alignment: .top, spacing: 12) {
                Avatar(name: chat.name(of: message.senderId), url: chat.image(of: message.senderId), size: 32)
                VStack(alignment: .leading, spacing: 2) {
                    Text(chat.name(of: message.senderId))
                        .type(.md, .semibold)
                        .foregroundStyle(Theme.textPrimary)
                    if !blocks.isEmpty {
                        MessageBlocks(
                            blocks: blocks,
                            context: BodyContext(me: chat.name(of: chat.me.id), markup: context),
                            edited: message.editedAt != nil,
                            emojiOnly: false
                        )
                        .lineLimit(6)
                    }
                    if !message.attachments.isEmpty {
                        Text(message.attachments.map(\.filename).joined(separator: ", "))
                            .type(.sm)
                            .foregroundStyle(Theme.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// "Today at 3:41 PM", "Yesterday at 9:02 AM", or "10/26/2022": the desktop's `footerTime`.
func relativeTime(_ date: Date) -> String {
    let calendar = Calendar.current
    let clock = date.formatted(date: .omitted, time: .shortened)
    if calendar.isDateInToday(date) { return "Today at \(clock)" }
    if calendar.isDateInYesterday(date) { return "Yesterday at \(clock)" }
    return date.formatted(date: .numeric, time: .omitted)
}
