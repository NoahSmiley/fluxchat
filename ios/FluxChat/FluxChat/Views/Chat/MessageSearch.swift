import OSLog
import SwiftUI

/// Server-side message search within a channel, run after a short pause in typing.
@MainActor
@Observable
final class MessageSearch {
    var isActive = false
    var query = ""
    private(set) var results: [Message] = []
    private(set) var isLoading = false
    private var pending: Task<Void, Never>?

    /// Starts a search for the current query once `delay` passes without another call.
    /// A newer search cancels an older one, so slow responses never overwrite newer results.
    func search(in channelId: String, after delay: Duration = .milliseconds(400)) {
        pending?.cancel()
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            results = []
            isLoading = false
            return
        }

        pending = Task {
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            isLoading = true
            let found: [Message]
            do {
                found = try await MessageAPI.searchMessages(channelId: channelId, query: query)
            } catch {
                guard !Task.isCancelled else { return }
                Logger.chat.error("Search failed: \(error.localizedDescription, privacy: .public)")
                found = []
            }
            guard !Task.isCancelled else { return }
            results = found
            isLoading = false
        }
    }

    func close() {
        pending?.cancel()
        isActive = false
        query = ""
        results = []
        isLoading = false
    }
}

struct MessageSearchBar: View {
    @Bindable var search: MessageSearch
    let channelId: String

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14))
                .foregroundStyle(Theme.textMuted)

            TextField("Search messages...", text: $search.query)
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .foregroundStyle(Theme.textPrimary)
                .onSubmit { search.search(in: channelId, after: .zero) }
                .onChange(of: search.query) { search.search(in: channelId) }

            if !search.query.isEmpty {
                Button {
                    search.query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 14))
                        .foregroundStyle(Theme.textMuted)
                }
            }

            Button {
                withAnimation(.easeInOut(duration: 0.2)) { search.close() }
            } label: {
                Text("Cancel")
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.textSecondary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Theme.bgInput)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(Theme.border)
                .frame(height: 1)
        }
        .transition(.move(edge: .top).combined(with: .opacity))
    }
}

struct MessageSearchResults: View {
    @Environment(ChatState.self) private var chatState

    let search: MessageSearch
    let onSelect: (Message) -> Void

    var body: some View {
        VStack(spacing: 0) {
            if search.isLoading {
                Spacer()
                ProgressView()
                    .tint(Theme.textMuted)
                Spacer()
            } else if search.results.isEmpty {
                Spacer()
                VStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 32))
                        .foregroundStyle(Theme.textMuted)
                    Text("No results found")
                        .font(.system(size: 14))
                        .foregroundStyle(Theme.textSecondary)
                    Text("Try a different search query")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.textMuted)
                }
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(search.results) { message in
                            row(message)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bgSecondary)
    }

    private func row(_ message: Message) -> some View {
        let sender = chatState.username(for: message.senderId)
        return Button {
            onSelect(message)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                AvatarView(username: sender, image: chatState.member(for: message.senderId)?.image, size: 32)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(sender)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(AvatarColor.color(for: sender))
                        Text(Timestamp.messageLabel(message.createdAt))
                            .font(.system(size: 10))
                            .foregroundStyle(Theme.textMuted)
                    }
                    Text(message.content)
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(3)
                        .multilineTextAlignment(.leading)
                }

                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(Theme.border)
                .frame(height: 1)
        }
    }
}
