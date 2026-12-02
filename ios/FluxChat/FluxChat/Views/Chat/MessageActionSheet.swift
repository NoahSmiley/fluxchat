import SwiftUI

/// The long-press menu for a message, as a bottom sheet over a dimmed background: ten quick
/// reactions, then the message actions. Dismissed by tapping outside or dragging it down.
struct MessageActionOverlay: View {
    let message: Message
    let isOwnMessage: Bool
    let onReaction: (String) -> Void
    let onEdit: () -> Void
    let onDelete: () -> Void
    @Binding var isPresented: Bool

    @State private var sheetOffset: CGFloat = 0

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.black.opacity(0.5)
                .ignoresSafeArea()
                .onTapGesture(perform: dismiss)

            MessageActionSheet(
                message: message,
                isOwnMessage: isOwnMessage,
                onReaction: onReaction,
                onEdit: onEdit,
                onDelete: onDelete,
                onDismiss: dismiss
            )
            .offset(y: sheetOffset)
            .gesture(
                DragGesture()
                    .onChanged { value in
                        if value.translation.height > 0 {
                            sheetOffset = value.translation.height
                        }
                    }
                    .onEnded { value in
                        if value.translation.height > 100 {
                            dismiss()
                        } else {
                            withAnimation(.spring(response: 0.3)) { sheetOffset = 0 }
                        }
                    }
            )
            .transition(.move(edge: .bottom))
        }
        .animation(.spring(response: 0.3), value: isPresented)
    }

    private func dismiss() {
        withAnimation(.spring(response: 0.3)) { isPresented = false }
    }
}

private struct MessageActionSheet: View {
    let message: Message
    let isOwnMessage: Bool
    let onReaction: (String) -> Void
    let onEdit: () -> Void
    let onDelete: () -> Void
    let onDismiss: () -> Void

    private let quickReactions = [
        "\u{1F44D}", // thumbs up
        "\u{1F44E}", // thumbs down
        "\u{2764}\u{FE0F}", // red heart
        "\u{1F602}", // laughing
        "\u{1F62E}", // surprised
        "\u{1F622}", // crying
        "\u{1F525}", // fire
        "\u{1F389}", // party
        "\u{1F440}", // eyes
        "\u{1F5FF}", // moai
    ]

    var body: some View {
        VStack(spacing: 0) {
            RoundedRectangle(cornerRadius: 3)
                .fill(Theme.textMuted)
                .frame(width: 36, height: 4)
                .padding(.top, 10)
                .padding(.bottom, 14)

            VStack(spacing: 6) {
                reactionRow(quickReactions.prefix(5))
                reactionRow(quickReactions.suffix(5))
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 16)

            divider

            VStack(spacing: 0) {
                // Reply and Pin have no backend support yet; they only close the sheet.
                actionButton("Reply", icon: "arrowshape.turn.up.left", action: onDismiss)

                if isOwnMessage {
                    actionButton("Edit Message", icon: "pencil") {
                        onDismiss()
                        onEdit()
                    }
                }

                actionButton("Copy Text", icon: "doc.on.doc") {
                    UIPasteboard.general.string = message.content
                    onDismiss()
                }

                actionButton("Pin Message", icon: "pin", action: onDismiss)

                if isOwnMessage {
                    divider
                        .padding(.vertical, 4)

                    actionButton("Delete Message", icon: "trash", color: Theme.danger) {
                        onDismiss()
                        onDelete()
                    }
                }
            }
            .padding(.vertical, 8)

            Spacer().frame(height: 20)
        }
        .background(Theme.bgSecondary)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .preferredColorScheme(.dark)
    }

    private var divider: some View {
        Rectangle()
            .fill(Theme.border)
            .frame(height: 1)
            .padding(.horizontal, 16)
    }

    private func reactionRow(_ emojis: ArraySlice<String>) -> some View {
        HStack(spacing: 6) {
            ForEach(emojis, id: \.self) { emoji in
                Button {
                    onReaction(emoji)
                    onDismiss()
                } label: {
                    Text(emoji)
                        .font(.system(size: 24))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(Theme.bgTertiary)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func actionButton(
        _ label: String,
        icon: String,
        color: Color? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 16))
                    .foregroundStyle(color ?? Theme.textSecondary)
                    .frame(width: 24)
                Text(label)
                    .font(.system(size: 15))
                    .foregroundStyle(color ?? Theme.textPrimary)
                Spacer()
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
