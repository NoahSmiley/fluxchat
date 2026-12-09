import FluxChat
import FluxProtocol
import SwiftUI

/// Home: what people open the app for. Who is on (a strip of faces), the rooms people are in now,
/// and every channel with what was last said in it, the ones that mention you first, then the
/// newest. A channel opens over it; the @ in the header lists your mentions.
struct HomeScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        let people = MemberEntry.ordered(chat)
        let live = chat.rooms.filter { !(chat.voiceStates[$0.id] ?? []).isEmpty }
        VStack(spacing: 0) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    HomeLabel(title: "Online · \(people.filter(\.online).count)")
                    OnlineStrip(people: people)
                    if !live.isEmpty {
                        HomeLabel(title: "Live now")
                        ForEach(live) { room in
                            LiveRow(room: room, people: chat.voiceStates[room.id] ?? [])
                        }
                    }
                    HomeLabel(title: "Recent").padding(.top, 6)
                    ForEach(RecentItem.all(chat)) { item in
                        RecentRow(item: item)
                    }
                }
                .padding(.bottom, 16)
            }
            .refreshable { await chat.loadRecent() }
        }
        .background(Theme.bgPrimary)
        .task(id: chat.channels.count) { await chat.loadRecent() }
        .task(id: chat.isConnected) { if chat.isConnected { await chat.loadRecent() } }
    }

    /// The community's name, then your mentions (with how many are waiting) and search.
    private var header: some View {
        HStack(spacing: 0) {
            Text(chat.community?.name ?? "Flux")
                .type(size: 28, leading: 34, .bold, tracking: -0.01)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            Button { nav.showMentions() } label: {
                IconView(icon: .mention, size: 22)
                    .foregroundStyle(Theme.textSecondary)
                    .frame(width: 44, height: 44)
                    .overlay(alignment: .topTrailing) {
                        if mentions > 0 {
                            Badge(count: mentions, tone: .mention)
                                .offset(x: 2, y: 3)
                        }
                    }
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(mentions > 0 ? "Mentions, \(mentions) unread" : "Mentions")
            .accessibilityIdentifier("home-mentions")
            Button { withAnimation(Navigator.slide) { nav.searching = true } } label: {
                IconView(icon: .search, size: 22)
                    .foregroundStyle(Theme.textSecondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search")
            .accessibilityIdentifier("search")
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(height: 52)
    }

    private var mentions: Int {
        chat.readStates.values.reduce(0) { $0 + $1.mentions }
    }
}

/// A section's name: small capitals, muted, sitting on the line under it.
private struct HomeLabel: View {
    let title: String

    var body: some View {
        Text(title)
            .type(size: 11.5, leading: 14, .semibold, tracking: 0.06, uppercase: true)
            .foregroundStyle(Theme.textMuted)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .bottomLeading)
            .accessibilityAddTraits(.isHeader)
    }
}

// MARK: - Who is on

/// Everyone's face, sideways: you, the people in rooms (a green speaker on their face), then
/// online, idle and do not disturb, the offline ones last and faded. A face opens their card.
private struct OnlineStrip: View {
    let people: [MemberEntry]
    @Environment(Navigator.self) private var nav

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .top, spacing: 10) {
                ForEach(people) { person in
                    Button { nav.person = person.id } label: { face(person) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(person.shownName), \(person.detail)")
                        .accessibilityIdentifier("online-\(person.member.username)")
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 4)
            .padding(.bottom, 12)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("online-strip")
    }

    private func face(_ person: MemberEntry) -> some View {
        VStack(spacing: 6) {
            Avatar(name: person.member.displayName, url: person.member.image, size: 52, status: person.dot)
                .opacity(person.online ? 1 : 0.55)
                .overlay(alignment: .topTrailing) {
                    if person.room != nil {
                        IconView(icon: .voice, size: 10)
                            .foregroundStyle(Color(hex: 0x04140C))
                            .frame(width: 18, height: 18)
                            .background(Circle().fill(Theme.statusOnline))
                            .padding(2)
                            .background(Circle().fill(Theme.bgPrimary))
                            .offset(x: 6, y: -6)
                    }
                }
            Text(person.shownName)
                .type(size: 11.5, leading: 14)
                .foregroundStyle(person.isMe ? Theme.textPrimary : person.online ? Theme.textSecondary : Theme.textMuted)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .frame(width: 60)
        .contentShape(Rectangle())
    }
}

// MARK: - Live now

/// A room people are in: its mark, its name, who is in it (and since when, if the server says),
/// their faces, and Join once the phone can take part. The row opens the room's sheet.
private struct LiveRow: View {
    let room: Channel
    let people: [VoiceParticipant]
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        HStack(spacing: 12) {
            Button { nav.room = room.id } label: {
                HStack(spacing: 12) {
                    IconView(icon: .voice, size: 20)
                        .foregroundStyle(Theme.statusOnline)
                        .frame(width: 40, height: 40)
                        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.statusOnline.opacity(0.12)))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(room.name)
                            .type(size: 15, leading: 19, .semibold)
                            .foregroundStyle(Theme.textPrimary)
                            .lineLimit(1)
                        Text(names)
                            .type(size: 13, leading: 17)
                            .foregroundStyle(Theme.textMuted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    FacePile(people: people)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(room.name): \(names)")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("live-\(room.name)")
            JoinButton(room: room.id, solid: true)
        }
        .padding(.horizontal, 16)
        .frame(height: 58)
    }

    /// Who is in it, by the names this server gives them. The server doesn't say when each came
    /// in, so no time is given.
    private var names: String {
        people.map { chat.displayName(of: $0.userId) }.joined(separator: ", ")
    }
}

// MARK: - Recent

/// A row of Home's list: a channel, or a thread written in during the last day.
struct RecentItem: Identifiable {
    let id: String
    let name: String
    /// A thread's channel ("in general").
    let channel: String?
    let latest: Message?
    let mentions: Int
    let unreadCount: Int?
    let unread: Bool
    let muted: Bool
    let position: Int

    var time: Date? {
        latest.flatMap { Timestamp.parse($0.createdAt) }
    }

    /// Every text channel and each thread with something new in the last day: what mentions you
    /// first, then the newest; channels with nothing loaded yet keep the sidebar's order at the end.
    @MainActor
    static func all(_ chat: ChatStore, now: Date = Date()) -> [RecentItem] {
        var items: [RecentItem] = []
        for (index, row) in chat.channelRows.enumerated() where row.channel.type == .text {
            let state = chat.readState(row.channel.id)
            let muted = chat.isMuted(row.channel)
            items.append(RecentItem(id: row.channel.id, name: row.channel.name, channel: nil,
                                    latest: chat.latestMessage(in: row.channel.id), mentions: muted ? 0 : state.mentions,
                                    unreadCount: muted ? nil : chat.unreadCount(in: row.channel.id),
                                    unread: !muted && state.unread, muted: muted, position: index))
        }
        let dayAgo = now.addingTimeInterval(-24 * 60 * 60)
        for thread in chat.threads.values {
            guard let last = Timestamp.parse(thread.lastMessageAt), last > dayAgo,
                  let parent = chat.channel(thread.parentChannelId) else { continue }
            let state = chat.readState(thread.id)
            let muted = chat.isMuted(parent)
            items.append(RecentItem(id: thread.id, name: thread.name, channel: parent.name,
                                    latest: chat.latestMessage(in: thread.id) ?? Message(
                                        id: "", channelId: thread.id, senderId: "", content: "", createdAt: thread.lastMessageAt),
                                    mentions: muted ? 0 : state.mentions, unreadCount: muted ? nil : chat.unreadCount(in: thread.id),
                                    unread: !muted && state.unread, muted: muted, position: Int.max))
        }
        return items.sorted { a, b in
            if (a.mentions > 0) != (b.mentions > 0) { return a.mentions > 0 }
            switch (a.time, b.time) {
            case let (x?, y?): return x > y
            case (_?, nil): return true
            case (nil, _?): return false
            default: return a.position < b.position
            }
        }
    }
}

/// A channel's row: its name (bright and bold while something is new), when the last message
/// came, and that message in a line; on the right the mentions in blue, how many are new in
/// white, or a dot. Muted channels are grey and count nothing. A thread says where it hangs.
private struct RecentRow: View {
    let item: RecentItem
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        let bright = item.unread || item.mentions > 0
        Button { nav.open(item.id) } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    if item.channel != nil {
                        IconView(icon: .thread, size: 14)
                            .foregroundStyle(Theme.textMuted)
                    }
                    Text(item.name)
                        .type(size: 15, leading: 19, bright ? .semibold : .medium)
                        .foregroundStyle(item.muted ? Theme.textMuted : bright ? Theme.textPrimary : Theme.textSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    if let time = item.time {
                        Text(RecentLine.when(time))
                            .type(size: 12, leading: 15)
                            .monospacedDigit()
                            .foregroundStyle(Theme.textMuted)
                    }
                }
                HStack(spacing: 8) {
                    Text(line)
                        .type(size: 13.5, leading: 17)
                        .foregroundStyle(item.muted ? Theme.textMuted.opacity(0.8) : bright ? Theme.textSecondary : Theme.textMuted)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    waiting
                }
            }
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
            .overlay(alignment: .bottom) { Theme.bgTertiary.frame(height: 1) }
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle())
        .contextMenu {
            if let channel = chat.channel(item.id) { ChannelMenu(channel: channel) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(item.channel.map { "\(item.name), thread in \($0)" } ?? item.name)
        .accessibilityValue([line, item.mentions > 0 ? "\(item.mentions) \(item.mentions == 1 ? "mention" : "mentions")" : nil,
                             item.unread && item.mentions == 0 ? "unread" : nil, item.muted ? "muted" : nil]
            .compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("channel-\(item.name)")
    }

    /// The message in a line; for a thread, where it hangs.
    private var line: String {
        if let channel = item.channel { return "in \(channel)" }
        guard let latest = item.latest else { return chat.histories[item.id]?.firstPage == .loaded ? "No messages yet" : " " }
        return RecentLine.text(of: latest, author: chat.displayName(of: latest.senderId), memberNames: chat.memberNames)
    }

    @ViewBuilder
    private var waiting: some View {
        if item.muted {
            EmptyView()
        } else if item.mentions > 0 {
            Badge(count: item.mentions, tone: .mention)
        } else if let count = item.unreadCount {
            Text("\(count)")
                .type(size: 11, leading: 13, .bold)
                .monospacedDigit()
                .foregroundStyle(Theme.bgPrimary)
                .padding(.horizontal, 5)
                .frame(minWidth: 18, minHeight: 18)
                .background(Capsule().fill(Theme.textPrimary))
        } else if item.unread {
            Circle().fill(Theme.textPrimary).frame(width: 8, height: 8)
        }
    }
}
