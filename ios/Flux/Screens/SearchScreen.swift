import FluxChat
import FluxProtocol
import SwiftUI

/// Search across the community's channels, over everything (a swipe from the left edge or the
/// back arrow closes it): the server's full-text search, newest first, as you type. The bar over
/// the results says how many there are, as the desktop's does; each result is the message as it
/// reads, the words that matched in the selection tint, and opens its channel.
struct SearchScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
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
            header
            if phase == .done || !results.isEmpty {
                banner
            }
            content.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Theme.bgPrimary)
        // A swipe in from the left edge goes back, as a pushed screen's does.
        .overlay(alignment: .leading) {
            Color.clear
                .frame(width: 20)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 12).onEnded { drag in
                    if drag.translation.width > 60 { close() }
                })
        }
        .task(id: query) { await search() }
        .onAppear {
            #if DEBUG
            if query.isEmpty, let text = UserDefaults.standard.string(forKey: "FluxSearch") { query = text }
            #endif
            focused = query.isEmpty
        }
    }

    private func close() {
        focused = false
        withAnimation(Navigator.slide) { nav.searching = false }
    }

    private var header: some View {
        HStack(spacing: 4) {
            Button(action: close) { IconView(icon: .back, size: 20) }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Back")
                .accessibilityIdentifier("search-back")
            HStack(spacing: 8) {
                IconView(icon: .search, size: 16).foregroundStyle(Theme.textMuted)
                TextField("", text: $query, prompt: Text("Search \(chat.community?.name ?? "messages")").foregroundStyle(Theme.textMuted))
                    .type(.md)
                    .foregroundStyle(Theme.textPrimary)
                    .tint(Theme.accent)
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
            .frame(height: 36)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(focused ? Theme.accentLine : Theme.border))
        }
        .padding(.leading, 4)
        .padding(.trailing, 12)
        .frame(height: Theme.headerHeight)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    /// "4 results", or "No results" once.
    private var banner: some View {
        HStack(spacing: 4) {
            if results.isEmpty {
                Text("No results").type(.sm).foregroundStyle(Theme.textSecondary)
            } else {
                Text("\(Text("\(results.count)").foregroundStyle(Theme.textPrimary).fontWeight(.semibold)) \(results.count == 1 ? "result" : "results")")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .monospacedDigit()
            }
            Spacer()
        }
        .padding(.horizontal, 16)
        .frame(height: 40)
        .background(Theme.bgSecondary)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    @ViewBuilder
    private var content: some View {
        if !results.isEmpty {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(results) { message in
                        Button {
                            focused = false
                            nav.open(message.channelId)
                        } label: {
                            ResultRow(message: message, query: query,
                                      mentionsYou: Replies.mentionsMe(message.content, username: chat.name(of: chat.me.id),
                                                                      memberNames: chat.memberNames))
                        }
                        .buttonStyle(RowButtonStyle())
                        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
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

/// A message found (search, mentions): its author's face, name, where and when, then its text as
/// plain words, the words searched for in the selection tint.
struct ResultRow: View {
    let message: Message
    var query = ""
    /// It mentions you: the mention bar and tint.
    var mentionsYou = false
    @Environment(ChatStore.self) private var chat

    var body: some View {
        let author = chat.name(of: message.senderId)
        // "Dec 9, 2026, 1:07 AM", as the desktop dates a result.
        let when = Timestamp.parse(message.createdAt).map {
            "\($0.formatted(.dateTime.month(.abbreviated).day().year())), \($0.formatted(date: .omitted, time: .shortened))"
        } ?? ""
        let reply = Replies.parse(message.content, memberNames: chat.memberNames).reply
        VStack(alignment: .leading, spacing: 2) {
            if let reply {
                ReplyLine(reply: reply, avatar: chat.members.values.first { $0.username == reply.author }?.image)
            }
        HStack(alignment: .top, spacing: Metrics.avatarGap) {
            Avatar(name: author, url: chat.image(of: message.senderId), size: Metrics.messageAvatar)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(author)
                        .type(.lg, .semibold)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(1)
                    Text(place)
                        .type(.xs, .medium)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(1)
                    Text(when)
                        .type(.xs)
                        .monospacedDigit()
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(1)
                }
                Text(highlighted)
                    .type(.lg)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(6)
                    .multilineTextAlignment(.leading)
                if !message.attachments.isEmpty, !message.content.trimmingCharacters(in: .whitespaces).isEmpty {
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
        .background {
            if mentionsYou {
                Theme.mentionSoft.overlay(alignment: .leading) { Theme.mention.frame(width: 2) }
            }
        }
        .contentShape(Rectangle())
    }

    /// "in general", or in a thread's name.
    private var place: String {
        chat.placeName(message.channelId).map { "in \($0)" } ?? ""
    }

    private var highlighted: AttributedString {
        var text = AttributedString(NotificationText.body(of: message, memberNames: chat.memberNames))
        // Mentions as the message draws them: yours in the mention blue, anyone else's in the accent.
        let me = chat.name(of: chat.me.id).lowercased()
        let source = String(text.characters)
        for match in source.matches(of: /@([A-Za-z0-9_-]+)/) {
            let name = String(match.output.1)
            let yours = [me, "everyone", "here"].contains(name.lowercased())
            guard yours || chat.memberNames.contains(name) else { continue }
            let lower = text.index(text.startIndex, offsetByCharacters: source.distance(from: source.startIndex, to: match.range.lowerBound))
            let range = lower..<text.index(lower, offsetByCharacters: source[match.range].count)
            text[range].foregroundColor = yours ? Theme.mention : Theme.accent
            text[range].backgroundColor = yours ? Theme.mention.opacity(0.18) : Theme.accentSoft
            text[range].font = Inter.font(TypeStep.lg.size, .medium)
        }
        let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init).filter { $0.count > 1 }
        let plain = String(text.characters).lowercased()
        for word in words {
            var from = plain.startIndex
            while let found = plain.range(of: word, range: from..<plain.endIndex) {
                let start = plain.distance(from: plain.startIndex, to: found.lowerBound)
                let lower = text.index(text.startIndex, offsetByCharacters: start)
                let upper = text.index(lower, offsetByCharacters: word.count)
                text[lower..<upper].backgroundColor = Theme.selection
                from = found.upperBound
            }
        }
        return text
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
