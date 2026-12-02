import CryptoKit
import SwiftUI

/// An end-to-end encrypted conversation with one user. Messages are encrypted and decrypted with
/// a key both sides derive from their identity keys; the server only relays ciphertext.
struct DMChatView: View {
    let dmChannel: DMChannel

    @Environment(AuthState.self) private var authState
    @Environment(ChatState.self) private var chatState
    @Environment(CryptoState.self) private var cryptoState

    @State private var draft = ""
    @State private var dmKey: SymmetricKey?
    @State private var keyError: String?

    private let background = Color(red: 0.07, green: 0.07, blue: 0.09)
    private let barBackground = Color(red: 0.11, green: 0.11, blue: 0.14)
    private let fieldBackground = Color(red: 0.13, green: 0.13, blue: 0.16)
    private let accent = Color(red: 0.35, green: 0.55, blue: 1.0)

    var body: some View {
        VStack(spacing: 0) {
            header

            Divider()
                .background(Color.white.opacity(0.1))

            if let keyError {
                keyErrorView(keyError)
            } else {
                messageList
            }

            inputBar
        }
        .background(background)
        .task { await loadConversation() }
    }

    private var header: some View {
        let isOnline = chatState.onlineUsers.contains(dmChannel.otherUser.id)
        return HStack(spacing: 12) {
            AvatarView(username: dmChannel.otherUser.username, image: dmChannel.otherUser.image, size: 32)

            VStack(alignment: .leading, spacing: 1) {
                Text(dmChannel.otherUser.username)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.white)
                Text(isOnline ? "Online" : "Offline")
                    .font(.system(size: 12))
                    .foregroundStyle(isOnline ? .green : .gray)
            }

            Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(barBackground)
    }

    private func keyErrorView(_ message: String) -> some View {
        VStack(spacing: 12) {
            Spacer()
            Image(systemName: "lock.slash")
                .font(.system(size: 40))
                .foregroundStyle(.red.opacity(0.7))
            Text("Encryption Error")
                .font(.headline)
                .foregroundStyle(.white)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.gray)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
            Button("Retry") {
                Task { await loadConversation() }
            }
            .buttonStyle(.borderedProminent)
            .tint(accent)
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }

    private var messageList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 2) {
                    ForEach(chatState.dmMessages) { message in
                        DMMessageRow(
                            message: message,
                            dmKey: dmKey,
                            isOwnMessage: message.senderId == authState.user?.id,
                            otherUser: dmChannel.otherUser
                        )
                        .id(message.id)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
            .onChange(of: chatState.dmMessages.last?.id) { _, lastId in
                guard let lastId else { return }
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo(lastId, anchor: .bottom)
                }
            }
            .onAppear {
                if let lastId = chatState.dmMessages.last?.id {
                    proxy.scrollTo(lastId, anchor: .bottom)
                }
            }
        }
    }

    private var inputBar: some View {
        HStack(spacing: 12) {
            TextField("Message \(dmChannel.otherUser.username)", text: $draft)
                .foregroundStyle(.white)
                .font(.system(size: 15))
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(fieldBackground)
                .clipShape(RoundedRectangle(cornerRadius: 20))
                .onSubmit(send)

            Button(action: send) {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 32))
                    .foregroundStyle(canSend ? accent : .gray.opacity(0.4))
            }
            .disabled(!canSend)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(barBackground)
    }

    private var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var canSend: Bool {
        !trimmedDraft.isEmpty && dmKey != nil
    }

    private func loadConversation() async {
        do {
            dmKey = try await cryptoState.dmKey(for: dmChannel)
            keyError = nil
        } catch {
            keyError = error.localizedDescription
            return
        }
        await chatState.selectDM(dmChannel.id)
    }

    private func send() {
        guard canSend, let dmKey else { return }
        chatState.sendDM(trimmedDraft, dmChannelId: dmChannel.id, key: dmKey)
        draft = ""
    }
}

/// One DM as a bubble: yours on the right, theirs on the left with their avatar and name.
private struct DMMessageRow: View {
    let message: DMMessage
    let dmKey: SymmetricKey?
    let isOwnMessage: Bool
    let otherUser: DMUser

    private let ownBubble = Color(red: 0.2, green: 0.35, blue: 0.65)
    private let otherBubble = Color(red: 0.15, green: 0.15, blue: 0.18)

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            if isOwnMessage {
                Spacer(minLength: 60)
            } else {
                AvatarView(username: otherUser.username, image: otherUser.image, size: 32)
            }

            VStack(alignment: isOwnMessage ? .trailing : .leading, spacing: 4) {
                HStack(spacing: 6) {
                    if !isOwnMessage {
                        Text(otherUser.username)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(AvatarColor.color(for: otherUser.username))
                    }
                    Text(Timestamp.dmLabel(message.createdAt))
                        .font(.system(size: 11))
                        .foregroundStyle(.gray)
                }

                Text(MessageCrypto.decryptMessage(message.ciphertext, key: dmKey, mlsEpoch: message.mlsEpoch))
                    .font(.system(size: 15))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(isOwnMessage ? ownBubble : otherBubble)
                    .clipShape(RoundedRectangle(cornerRadius: 16))
            }

            if !isOwnMessage {
                Spacer(minLength: 60)
            }
        }
        .padding(.vertical, 2)
    }
}
