import SwiftUI

/// One message in the desktop layout: avatar, name and time when it starts a group, otherwise
/// indented under the previous one; then the text, an edited marker, a link preview,
/// attachments and reactions. Long-press opens the action sheet.
struct MessageRow: View {
    @Environment(ChatState.self) private var chatState
    @Environment(AuthState.self) private var authState

    let message: Message
    let showHeader: Bool
    let onLongPress: (Message) -> Void

    @State private var isPressed = false

    private let avatarSize: CGFloat = 36
    private let avatarSpacing: CGFloat = 10

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if showHeader {
                HStack(alignment: .top, spacing: avatarSpacing) {
                    AvatarView(username: senderName, image: chatState.member(for: message.senderId)?.image, size: avatarSize)
                    VStack(alignment: .leading, spacing: 3) {
                        senderLine
                        content
                    }
                }
            } else {
                content
                    .padding(.leading, avatarSize + avatarSpacing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, showHeader ? 4 : 2)
        .background(isPressed ? Color.white.opacity(0.06) : .clear)
        .contentShape(Rectangle())
        .onLongPressGesture(minimumDuration: 0.4) {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            onLongPress(message)
        } onPressingChanged: { pressing in
            withAnimation(.easeInOut(duration: 0.1)) { isPressed = pressing }
        }
    }

    private var senderName: String {
        chatState.username(for: message.senderId)
    }

    private var senderLine: some View {
        HStack(spacing: 6) {
            Text(senderName)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(AvatarColor.color(for: senderName))

            if chatState.onlineUsers.contains(message.senderId) {
                Circle()
                    .fill(Color.green)
                    .frame(width: 6, height: 6)
            }

            Text(Timestamp.messageLabel(message.createdAt))
                .font(.system(size: 11))
                .foregroundStyle(Theme.textMuted)
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(message.content)
                .font(.system(size: 15))
                .foregroundStyle(Theme.textPrimary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)

            if message.editedAt != nil {
                Text("(edited)")
                    .font(.system(size: 10))
                    .foregroundStyle(Theme.textMuted)
            }

            LinkPreviewView(messageText: message.content)

            if let attachments = message.attachments, !attachments.isEmpty {
                MessageAttachments(attachments: attachments)
            }

            if let groups = chatState.reactions[message.id], !groups.isEmpty {
                reactions(groups)
            }
        }
    }

    private func reactions(_ groups: [ReactionGroup]) -> some View {
        FlowLayout(spacing: 4) {
            ForEach(groups) { group in
                let reacted = authState.user.map { group.userIds.contains($0.id) } ?? false
                Button {
                    if reacted {
                        chatState.removeReaction(messageId: message.id, emoji: group.emoji)
                    } else {
                        chatState.addReaction(messageId: message.id, emoji: group.emoji)
                    }
                } label: {
                    HStack(spacing: 3) {
                        Text(group.emoji)
                            .font(.system(size: 12))
                        Text("\(group.userIds.count)")
                            .font(.system(size: 11))
                            .foregroundStyle(Theme.textSecondary)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(Color.white.opacity(reacted ? 0.12 : 0.05))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6)
                            .stroke(reacted ? Color.white.opacity(0.2) : .clear, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.top, 4)
    }
}
