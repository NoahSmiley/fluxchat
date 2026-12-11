import FluxChat
import FluxProtocol
import SwiftUI

/// What the chat header holds on the right of the faces (ChatHeader's `extras`): in a channel its
/// threads, with how many are active, and its pins, as the desktop's header has them (ChatHeader.tsx);
/// in a thread, Follow and its menu (threads/ThreadPanel.tsx).
struct ChatHeaderExtras: View {
    let channelId: String
    let isThread: Bool
    let showThreads: () -> Void
    let showPins: () -> Void
    let rename: () -> Void
    let delete: () -> Void
    @Environment(ChatStore.self) private var chat

    var body: some View {
        if isThread {
            threadActions
        } else {
            HStack(spacing: 0) {
                let count = chat.activeThreads(in: channelId).count
                Button(action: showThreads) {
                    IconView(icon: .thread, size: 20)
                        .overlay(alignment: .topTrailing) {
                            if count > 0 {
                                // Pops on with the first thread; its count rolls with the rest.
                                Text("\(count)")
                                    .font(Inter.font(10, .semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(Theme.textPrimary)
                                    .rolling(count)
                                    .padding(.horizontal, 4)
                                    .frame(minWidth: 16, minHeight: 16)
                                    .background(Capsule().fill(Theme.bgHover))
                                    .offset(x: 9, y: -7)
                                    .transition(.pop)
                            }
                        }
                }
                .buttonStyle(IconButtonStyle())
                // The desktop's IconButton with a count: "Threads, 3".
                .accessibilityLabel(count > 0 ? "Threads, \(count)" : "Threads")
                .accessibilityIdentifier("threads")
                Button(action: showPins) { IconView(icon: .pin, size: 20) }
                    .buttonStyle(IconButtonStyle())
                    .accessibilityLabel("Pinned messages")
                    .accessibilityIdentifier("pins")
            }
            .fixedSize()
        }
    }

    @ViewBuilder
    private var threadActions: some View {
        let following = chat.isFollowing(channelId)
        let thread = chat.thread(channelId)
        HStack(spacing: 0) {
            Button {
                Task { await chat.setFollowing(channelId, !following) }
            } label: {
                // The bell turns into its other self as you follow or stop.
                TurningIcon(icon: following ? .bellOff : .bell, size: 20)
            }
            .buttonStyle(IconButtonStyle())
            // The thread panel's button (ThreadPanel.tsx), whose text the phone's icon stands for.
            .accessibilityLabel(following ? "Unfollow" : "Follow")
            .accessibilityIdentifier("follow-thread")
            if let thread, chat.mayRename(thread) {
                Menu {
                    Button(action: rename) { Label { Text("Rename thread") } icon: { Image(Icon.edit.rawValue) } }
                    if chat.isAdmin {
                        Button(role: .destructive, action: delete) {
                            Label { Text("Delete thread") } icon: { Image(Icon.delete.rawValue) }
                        }
                    }
                } label: {
                    IconView(icon: .ellipsis, size: 20)
                        .foregroundStyle(Theme.textSecondary)
                        .frame(width: 40, height: 40)
                        .contentShape(Rectangle())
                }
                // The desktop's trigger is More; "Thread actions" names the menu it opens.
                .accessibilityLabel("More")
                .accessibilityIdentifier("thread-actions")
            }
        }
        .fixedSize()
    }
}

/// A channel's threads (threads/ThreadsButton.tsx): its active ones, the most recently active
/// first, and behind a quiet Archived threads its archived ones, searchable by name, a page at a time.
struct ThreadsSheet: View {
    let channelId: String
    let open: (ChatThread) -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(\.dismiss) private var dismiss
    @State private var showingArchived = false
    @State private var search = ""

    var body: some View {
        // Archived threads push in from the right, as a screen does, the active ones stepping
        // aside to the left; back, they slide out to the right again.
        ZStack(alignment: .top) {
            if showingArchived {
                VStack(spacing: 0) {
                    HStack(spacing: 4) {
                        Button { withAnimation(Motion.push) { showingArchived = false } } label: { IconView(icon: .back, size: 20) }
                            .buttonStyle(IconButtonStyle())
                            .accessibilityLabel("Back to active threads")
                        Text("Archived threads").type(.xl, .semibold).foregroundStyle(Theme.textPrimary).accessibilityAddTraits(.isHeader)
                        Spacer()
                    }
                    .padding(.horizontal, 8)
                    .frame(minHeight: Metrics.headerHeight)
                    .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
                    archived
                }
                .background(Theme.bgTertiary)
                .transition(Motion.reduced ? .opacity : .move(edge: .trailing))
            } else {
                VStack(spacing: 0) {
                    SheetHeader(title: "Threads", cancel: "Done")
                    active
                }
                .transition(.offset(x: -Motion.travel(Motion.Travel.pane * 2)).combined(with: .opacity))
            }
        }
        .clipped()
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Theme.bgTertiary)
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bgTertiary)
    }

    private var active: some View {
        let threads = chat.activeThreads(in: channelId).sorted { $0.lastMessageAt > $1.lastMessageAt }
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if threads.isEmpty {
                    Text("No active threads. To start one, press and hold a message and choose Reply in thread.")
                        .type(.md)
                        .foregroundStyle(Theme.textMuted)
                        .padding(16)
                } else {
                    ForEach(threads) { thread in row(thread) }
                }
                Button { withAnimation(Motion.push) { showingArchived = true } } label: {
                    HStack {
                        Text("Archived threads").type(.md)
                        Spacer()
                        IconView(icon: .chevronRight, size: 16).foregroundStyle(Theme.textMuted)
                    }
                    .foregroundStyle(Theme.textSecondary)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(RowButtonStyle())
                .accessibilityIdentifier("archived-threads")
            }
        }
    }

    private var archived: some View {
        let list = chat.archived?.channelId == channelId ? chat.archived : nil
        let name = chat.channel(channelId)?.name ?? ""
        return VStack(spacing: 0) {
            FieldBox(text: $search, prompt: "Search archived threads", id: "archived-search", icon: .search)
                .padding(16)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    // What the last answer said stays while the next search waits; a spinner only with nothing to show.
                    if let list, !(list.loading && list.items.isEmpty) {
                        if list.items.isEmpty {
                            Text(list.search.isEmpty ? "No archived threads in \(name)." : "No archived threads match.")
                                .type(.md)
                                .foregroundStyle(Theme.textMuted)
                                .padding(16)
                        }
                        ForEach(list.items) { thread in row(thread) }
                        if list.hasMore {
                            Button("Show more") { Task { await chat.loadArchived(channelId, more: true) } }
                                .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                                .disabled(list.loading)
                        }
                    } else {
                        DelayedSpinner().frame(maxWidth: .infinity, minHeight: 80)
                    }
                }
            }
        }
        // At once when it opens, then as typing stops.
        .task(id: search) {
            if !search.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
            guard !Task.isCancelled else { return }
            await chat.loadArchived(channelId, search: search)
        }
    }

    /// A thread: its name on one line, then who wrote in it last, how many messages and when the
    /// last came, muted. Read or not, every row looks the same, as in the desktop's list (the card
    /// under a message is what marks something new).
    private func row(_ thread: ChatThread) -> some View {
        Button {
            dismiss()
            open(thread)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(thread.name)
                    .type(.md, .medium)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    HStack(spacing: -5) {
                        ForEach(Array(thread.recentSenderIds.prefix(3).enumerated()), id: \.offset) { index, id in
                            Avatar(name: chat.displayName(of: id), url: chat.image(of: id), size: 16)
                                .overlay(Circle().strokeBorder(Theme.bgTertiary, lineWidth: 1.5).padding(-1.5))
                                .zIndex(Double(3 - index))
                        }
                    }
                    Text(meta(thread))
                        .type(.xs)
                        .monospacedDigit()
                        .foregroundStyle(Theme.textMuted)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("thread-row-\(thread.name)")
    }

    /// "12 messages · 3:41 PM", "No messages yet": the last one's time today, else its day
    /// ("Yesterday", "Monday, November 30"), as the desktop's formatLastActivity.
    private func meta(_ thread: ChatThread) -> String {
        let count = thread.messageCount == 0 ? "No messages yet" : "\(thread.messageCount) \(thread.messageCount == 1 ? "message" : "messages")"
        guard thread.messageCount > 0, let last = Timestamp.parse(thread.lastMessageAt) else { return count }
        let when = Calendar.current.isDateInToday(last) ? Timeline.clock(last) : Timeline.dayLabel(last)
        return "\(count) \u{00B7} \(when)"
    }
}
