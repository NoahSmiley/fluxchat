import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// A channel: its history above the composer, newest at the bottom.
struct ChatScreen: View {
    let channelId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var draft = ""
    @State private var acting: Message?

    var body: some View {
        let name = chat.channel(channelId)?.name ?? ""
        let history = chat.histories[channelId]
        VStack(spacing: 0) {
            ZStack {
                MessageList(rows: Self.rows(history, in: chat, channelName: name, fileURL: session.api.fileURL), actions: actions)
                if history?.messages.isEmpty ?? true {
                    switch history?.firstPage {
                    case .failed(let message)?:
                        VStack(spacing: 12) {
                            Text(message)
                                .type(.md)
                                .foregroundStyle(Theme.textSecondary)
                            Button("Retry") { Task { await chat.loadNewest(channelId) } }
                                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 28, fullWidth: false))
                        }
                    case .loading?, nil:
                        DelayedSpinner()
                    case .loaded?:
                        EmptyView()
                    }
                }
            }
            Composer(
                placeholder: "Message \(name)",
                text: $draft,
                connected: chat.isConnected,
                notice: chat.notice
            ) {
                chat.send(draft, to: channelId)
            }
        }
        .background(Theme.bgPrimary)
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: channelId) { await chat.open(channelId) }
        .onDisappear { chat.close(channelId) }
        .sheet(item: $acting) { message in
            MessageActions(
                message: message,
                quick: quickReactions,
                mine: Set(chat.reactions(of: message).filter { $0.userIds.contains(chat.me.id) }.map(\.emoji))
            ) { emoji in
                chat.toggleReaction(emoji, on: message)
            }
        }
    }

    private var actions: MessageListActions {
        MessageListActions(
            reachedOldest: { [chat, channelId] in Task { await chat.loadOlder(channelId) } },
            openActions: { acting = $0 },
            toggleReaction: { [chat] emoji, message in chat.toggleReaction(emoji, on: message) }
        )
    }

    /// The person's favorites first, then a few everyone reaches for.
    private var quickReactions: [String] {
        var seen = Set<String>()
        return (chat.favoriteEmoji + ["👍", "❤️", "😂", "😮", "😢", "🔥"])
            .filter { seen.insert($0).inserted }
            .prefix(6)
            .map { $0 }
    }

    /// The list's rows, newest first: it is drawn upside down, so it starts at the bottom and
    /// older pages land above without moving what is on screen.
    static func rows(
        _ history: ChannelHistory?,
        in chat: ChatStore,
        channelName: String,
        fileURL: (Attachment) -> URL
    ) -> [ChatRow] {
        guard let history else { return [] }
        var rows: [ChatRow] = []
        rows.reserveCapacity(history.messages.count + 8)
        var afterDivider = false
        for item in Timeline.items(history.messages) {
            switch item.kind {
            case .day(let label):
                rows.append(ChatRow(id: item.id, kind: .day(label)))
                afterDivider = true
            case let .message(message, head):
                let time = Timestamp.parse(message.createdAt).map { Timeline.clock($0) } ?? ""
                rows.append(ChatRow(id: message.id, kind: .message(MessageRowModel(
                    message: message,
                    head: head,
                    afterDivider: afterDivider,
                    author: chat.name(of: message.senderId),
                    avatar: chat.image(of: message.senderId),
                    time: time,
                    reactions: history.reactions[message.id] ?? [],
                    me: chat.me.id,
                    files: message.attachments.map { AttachmentFile(attachment: $0, url: fileURL($0)) }
                ))))
                afterDivider = false
            }
        }
        rows.reverse()
        if history.loadingOlder {
            rows.append(ChatRow(id: "older", kind: .loadingOlder))
        } else if history.olderFailed {
            rows.append(ChatRow(id: "older", kind: .olderFailed))
        } else if !history.hasMore, history.firstPage == .loaded {
            // Said once the server has said there is nothing older.
            rows.append(ChatRow(id: "start", kind: .start(channelName)))
        }
        return rows
    }
}

/// One field: the text, and Send inside it on the right, which lights up with text. The line
/// above says "Reconnecting…" while the socket is down; what was typed then stays in the field.
struct Composer: View {
    let placeholder: String
    @Binding var text: String
    let connected: Bool
    let notice: String?
    let send: () -> Bool

    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if !connected {
                Text("Reconnecting…")
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
                    .accessibilityIdentifier("reconnecting")
            } else if let notice {
                Text(notice)
                    .type(.xs)
                    .foregroundStyle(Theme.danger)
            }
            HStack(alignment: .bottom, spacing: 4) {
                TextField("", text: $text, prompt: Text(verbatim: placeholder).foregroundStyle(Theme.textMuted), axis: .vertical)
                    .lineLimit(1...6)
                    .type(.lg)
                    .foregroundStyle(Theme.textPrimary)
                    .padding(.vertical, 7)
                    .padding(.leading, 12)
                    .accessibilityIdentifier("composer")
                Button {
                    if send() { text = "" }
                } label: {
                    IconView(icon: .send, size: 20)
                        .foregroundStyle(hasText ? Theme.accent : Theme.textMuted)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .disabled(!hasText)
                .accessibilityLabel("Send")
                .accessibilityIdentifier("send")
            }
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Theme.bgPrimary)
    }
}

/// What a long press on a message offers: a reaction, or its text.
struct MessageActions: View {
    let message: Message
    let quick: [String]
    /// The reactions already yours, which a tap takes back.
    let mine: Set<String>
    let react: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                ForEach(quick, id: \.self) { emoji in
                    let chosen = mine.contains(emoji)
                    Button {
                        react(emoji)
                        dismiss()
                    } label: {
                        Text(verbatim: emoji)
                            .font(.system(size: 24))
                            .frame(width: 48, height: 48)
                            .background(Circle().fill(chosen ? Theme.accentSoft : Theme.bgHover))
                            .overlay(Circle().strokeBorder(chosen ? Theme.accentLine : .clear))
                    }
                    .accessibilityLabel(chosen ? "Remove \(emoji)" : "React with \(emoji)")
                }
            }
            Rectangle().fill(Theme.border).frame(height: 1)
            Button {
                UIPasteboard.general.string = message.content
                dismiss()
            } label: {
                HStack(spacing: 12) {
                    IconView(icon: .copy, size: 18)
                    Text("Copy text").type(.md)
                    Spacer()
                }
                .foregroundStyle(Theme.textPrimary)
                .frame(height: 44)
                .contentShape(Rectangle())
            }
            .disabled(message.content.isEmpty)
        }
        .padding([.horizontal, .top], 16)
        // Its content, exactly: 16 + 48 + 12 + 1 + 12 + 44. The sheet keeps the home indicator's
        // strip below that, which is its bottom margin.
        .presentationDetents([.height(133)])
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(Theme.radiusLarge)
    }
}
