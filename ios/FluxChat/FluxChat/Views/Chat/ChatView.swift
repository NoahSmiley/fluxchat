import SwiftUI

/// A text channel: header with search, message history, typing indicator and composer.
/// Long-pressing a message opens its action sheet.
struct ChatView: View {
    @Environment(ChatState.self) private var chatState
    @Environment(AuthState.self) private var authState

    let channel: Channel
    let onOpenDrawer: () -> Void

    @State private var search = MessageSearch()
    @State private var highlightedMessageId: String?
    @State private var editingMessage: Message?
    @State private var actionSheetMessage: Message?

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                header

                if search.isActive {
                    MessageSearchBar(search: search, channelId: channel.id)
                }

                if search.isActive && !search.query.isEmpty {
                    MessageSearchResults(search: search) { message in
                        withAnimation(.easeInOut(duration: 0.2)) { search.close() }
                        highlightedMessageId = message.id
                    }
                } else {
                    MessageList(channel: channel, highlightedMessageId: $highlightedMessageId) { message in
                        withAnimation(.spring(response: 0.3)) { actionSheetMessage = message }
                    }
                }

                typingIndicator

                MessageInput(
                    channelId: channel.id,
                    channelName: channel.name,
                    editingMessage: editingMessage,
                    onSend: { text, attachmentIds in
                        chatState.sendMessage(text, channelId: channel.id, attachmentIds: attachmentIds)
                    },
                    onSubmitEdit: { newText in
                        if let editingMessage {
                            chatState.editMessage(editingMessage.id, newText: newText)
                        }
                        editingMessage = nil
                    },
                    onCancelEdit: { editingMessage = nil }
                )
                // A fresh composer per channel, so a draft, pending uploads or typing state
                // never carry over into the next channel.
                .id(channel.id)
            }
            .background(Theme.bgSecondary)

            if let message = actionSheetMessage {
                MessageActionOverlay(
                    message: message,
                    isOwnMessage: message.senderId == authState.user?.id,
                    onReaction: { emoji in chatState.addReaction(messageId: message.id, emoji: emoji) },
                    onEdit: { editingMessage = message },
                    onDelete: { chatState.deleteMessage(message.id) },
                    isPresented: Binding(
                        get: { actionSheetMessage != nil },
                        set: { if !$0 { actionSheetMessage = nil } }
                    )
                )
                .transition(.opacity)
            }
        }
        .onChange(of: channel.id) {
            editingMessage = nil
            actionSheetMessage = nil
            search.close()
        }
    }

    private var header: some View {
        ChannelHeader(onMenu: onOpenDrawer) {
            ChannelTitle(icon: channel.type == .voice ? "speaker.wave.2" : "text.bubble", name: channel.name)
            Spacer()
            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    if search.isActive {
                        search.close()
                    } else {
                        search.isActive = true
                    }
                }
            } label: {
                Image(systemName: search.isActive ? "magnifyingglass.circle.fill" : "magnifyingglass")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(search.isActive ? Theme.accent : Theme.textPrimary)
                    .frame(width: 36, height: 36)
            }
        }
    }

    @ViewBuilder
    private var typingIndicator: some View {
        let myId = authState.user?.id
        let typers = (chatState.typingUsers[channel.id] ?? [])
            .filter { $0 != myId }
            .map { chatState.username(for: $0) }
        if !typers.isEmpty {
            TypingIndicator(usernames: typers)
                .padding(.horizontal, 16)
                .padding(.vertical, 2)
                .background(Theme.bgSecondary)
                .animation(.easeInOut(duration: 0.2), value: typers.count)
        }
    }
}
