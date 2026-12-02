import SwiftUI

/// The selected channel's history, newest at the bottom.
struct MessageList: View {
    @Environment(ChatState.self) private var chatState

    let channel: Channel
    /// Scrolled to and briefly highlighted, e.g. after picking a search result.
    @Binding var highlightedMessageId: String?
    let onLongPress: (Message) -> Void

    private static let bottomAnchor = "bottom"

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if chatState.hasMoreMessages {
                        loadEarlierButton
                    } else if !chatState.messages.isEmpty {
                        channelWelcome
                    }

                    ForEach(Array(chatState.messages.enumerated()), id: \.element.id) { index, message in
                        MessageRow(message: message, showHeader: startsGroup(at: index), onLongPress: onLongPress)
                            .id(message.id)
                            .background(highlightedMessageId == message.id ? Color.white.opacity(0.08) : .clear)
                    }

                    Color.clear
                        .frame(height: 1)
                        .id(Self.bottomAnchor)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollDismissesKeyboard(.interactively)
            // Follow new messages, but not older pages prepended by "Load earlier messages".
            .onChange(of: chatState.messages.last?.id) {
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo(Self.bottomAnchor, anchor: .bottom)
                }
            }
            .onChange(of: chatState.selectedChannelId) {
                proxy.scrollTo(Self.bottomAnchor, anchor: .bottom)
            }
            .onChange(of: highlightedMessageId) { _, id in
                guard let id else { return }
                withAnimation(.easeOut(duration: 0.3)) {
                    proxy.scrollTo(id, anchor: .center)
                }
                Task {
                    try? await Task.sleep(for: .seconds(2))
                    withAnimation(.easeOut(duration: 0.5)) {
                        highlightedMessageId = nil
                    }
                }
            }
        }
        .background(Theme.bgSecondary)
    }

    private var loadEarlierButton: some View {
        Button {
            Task { await chatState.loadMoreMessages() }
        } label: {
            Group {
                if chatState.isLoadingMessages {
                    ProgressView()
                        .tint(Theme.textMuted)
                } else {
                    Text("Load earlier messages")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.textMuted)
                }
            }
            .padding(.vertical, 16)
        }
        .frame(maxWidth: .infinity)
    }

    private var channelWelcome: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: "text.bubble")
                    .font(.system(size: 20, weight: .bold))
                    .foregroundStyle(Theme.textPrimary)
                Text(channel.name)
                    .font(.system(size: 20, weight: .bold))
                    .foregroundStyle(Theme.textPrimary)
            }
            Text("This is the start of #\(channel.name)")
                .font(.system(size: 13))
                .foregroundStyle(Theme.textMuted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.top, 24)
        .padding(.bottom, 16)
    }

    /// A message starts a new group, with avatar and name, unless the same person sent the
    /// previous one less than five minutes earlier.
    private func startsGroup(at index: Int) -> Bool {
        guard index > 0 else { return true }
        let message = chatState.messages[index]
        let previous = chatState.messages[index - 1]
        guard message.senderId == previous.senderId,
              let sent = Timestamp.date(from: message.createdAt),
              let previousSent = Timestamp.date(from: previous.createdAt)
        else { return true }
        return sent.timeIntervalSince(previousSent) > 300
    }
}
