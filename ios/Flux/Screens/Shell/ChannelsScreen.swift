import FluxChat
import FluxProtocol
import SwiftUI

/// The channels screen: the desktop's sidebar with its rail along the very right edge, as the
/// desktop places it. The sidebar has the community's channels under their categories, each
/// channel's active threads under it, and the rooms with who is in them; the rail the community
/// (the Flux mark), direct messages, and everyone in it, online first, a tap opening their card.
/// The sidebar is the desktop's mirrored, so it hugs the rail: names end against it, threads step
/// in from it, and the marks of the open and unread rows sit on its edge.
struct ChannelsScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        let layout = ChannelsLayout.current
        HStack(spacing: 0) {
            if layout == .discord { rail(on: .leading) }
            Group {
                switch nav.rail {
                case .community: ChannelColumn(tidy: layout.isTidy)
                case .directMessages: DirectMessagesColumn()
                }
            }
            // Mirrored, laid out from the right against the rail. The words still read left to
            // right: each name takes its direction from its own letters, so its punctuation stays
            // at its end.
            .environment(\.layoutDirection, layout == .mirrored ? .rightToLeft : .leftToRight)
            .frame(maxWidth: .infinity)
            if layout != .discord { rail(on: .trailing) }
        }
        .background(Theme.bgSecondary)
    }

    /// The rail on the screen's edge, its hairline toward the channels.
    private func rail(on edge: HorizontalEdge) -> some View {
        Rail(edge: edge)
            .frame(width: Metrics.railWidth)
            .background(Theme.bgSecondary)
            .overlay(alignment: edge == .trailing ? .leading : .trailing) {
                Theme.border.frame(width: 1).ignoresSafeArea()
            }
    }
}

// MARK: - The rail

/// Home and direct messages, then the community's people with their presence (the offline ones at
/// the far end, dimmed), as the desktop's rail lists them (ServerSidebar.tsx).
private struct Rail: View {
    /// The screen's edge it stands on, where the open destination's accent sits.
    var edge: HorizontalEdge = .trailing
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        VStack(spacing: Metrics.railSpacing) {
            item(label: chat.community?.name ?? "Flux", active: nav.rail == .community) {
                FluxMark(size: 26)
            } action: {
                nav.rail = .community
            }
            .accessibilityIdentifier("rail-community")
            item(label: "Direct messages", active: nav.rail == .directMessages) {
                IconView(icon: .directMessages, size: 20)
            } action: {
                nav.rail = .directMessages
            }
            .accessibilityIdentifier("rail-dms")
            Theme.border.frame(width: 24, height: 1)
            // Everyone, with who is online first: a tap opens their card.
            ScrollView(showsIndicators: false) {
                VStack(spacing: Metrics.railSpacing) {
                    ForEach(MemberEntry.all(chat)) { person in
                        Button { nav.person = person.id } label: {
                            Avatar(name: person.member.username, url: person.member.image, size: Metrics.railAvatar,
                                   status: person.online && person.status != "invisible" ? person.status : nil,
                                   surface: Theme.bgSecondary)
                                .opacity(person.online ? 1 : 0.4)
                                .frame(width: Metrics.railItem, height: Metrics.railItem)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(RowButtonStyle(radius: Theme.radiusMedium))
                        .accessibilityLabel("\(person.member.username)\(person.isMe ? " (you)" : ""), \(person.detail)")
                        .accessibilityIdentifier("rail-person-\(person.member.username)")
                    }
                }
                .padding(.vertical, 2)
            }
            .contentMargins(.bottom, 72, for: .scrollContent)
        }
        .padding(.top, 8)
        .frame(maxHeight: .infinity, alignment: .top)
    }

    /// A destination: a square with the active tint and the accent at the rail's edge when open.
    private func item<Label: View>(label: String, active: Bool, @ViewBuilder content: () -> Label,
                                   action: @escaping () -> Void) -> some View {
        Button(action: action) {
            content()
                .foregroundStyle(active ? Theme.textPrimary : Theme.textSecondary)
                .frame(width: Metrics.railItem, height: Metrics.railItem)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(active ? Theme.modifierActive : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle(radius: Theme.radiusMedium))
        .frame(maxWidth: .infinity)
        // On the rail's outer edge, the screen's side, as the desktop's right rail marks it.
        .overlay(alignment: edge == .trailing ? .trailing : .leading) {
            if active {
                let round: CGFloat = 2
                UnevenRoundedRectangle(topLeadingRadius: edge == .trailing ? round : 0,
                                       bottomLeadingRadius: edge == .trailing ? round : 0,
                                       bottomTrailingRadius: edge == .leading ? round : 0,
                                       topTrailingRadius: edge == .leading ? round : 0)
                    .fill(Theme.accent)
                    .frame(width: 2, height: 20)
            }
        }
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

extension ChatStore {
    /// The room each person is in, by name.
    var roomNames: [String: String] {
        var names: [String: String] = [:]
        for (channelId, participants) in voiceStates {
            guard let room = channel(channelId) else { continue }
            for person in participants { names[person.userId] = room.name }
        }
        return names
    }
}

// MARK: - The community's channels

private struct ChannelColumn: View {
    /// The tidy list (`TidyChannelList`) in place of the desktop's.
    var tidy = false
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav
    @State private var collapsed = Set(UserDefaults.standard.stringArray(forKey: "FluxCollapsedCategories") ?? [])
    @State private var collapsedRooms = Set(UserDefaults.standard.stringArray(forKey: "FluxCollapsedRooms") ?? [])

    var body: some View {
        VStack(spacing: 0) {
            ColumnHeader(title: chat.community?.name ?? "") {
                Button { nav.searching = true } label: { IconView(icon: .search, size: 20) }
                    .buttonStyle(IconButtonStyle())
                    .accessibilityLabel("Search")
                    .accessibilityIdentifier("channels-search")
            }
            switch chat.state {
            case .loading where chat.channels.isEmpty:
                DelayedSpinner().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failed(let message) where chat.channels.isEmpty:
                VStack(spacing: 12) {
                    Text(message).type(.md).foregroundStyle(Theme.textSecondary)
                    Button("Retry") { Task { await chat.load() } }
                        .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            default:
                list
            }
        }
    }

    private var list: some View {
        ScrollView {
            if tidy {
                TidyChannelList(rows: visibleRows, collapsed: collapsed) {
                    toggle($0, in: &collapsed, key: "FluxCollapsedCategories")
                }
            } else {
                desktopList
            }
        }
        .contentMargins(.bottom, 80, for: .scrollContent)
    }

    private var desktopList: some View {
        VStack(alignment: .leading, spacing: 0) {
            SectionLabel(title: "Channels")
            ForEach(visibleRows) { row in
                if row.channel.type == .category {
                    CategoryRow(row: row, collapsed: collapsed.contains(row.channel.id), muted: chat.isMuted(row.channel)) {
                        toggle(row.channel.id, in: &collapsed, key: "FluxCollapsedCategories")
                    }
                } else {
                    channel(row)
                    if row.channel.type == .text {
                        ForEach(chat.activeThreads(in: row.channel.id)) { thread in
                            ThreadRow(thread: thread, depth: row.depth, muted: chat.isMuted(row.channel))
                        }
                    }
                }
            }
            if !chat.rooms.isEmpty {
                VStack(spacing: 6) {
                    ForEach(chat.rooms) { room in
                        RoomCard(room: room, people: chat.voiceStates[room.id] ?? [], collapsed: collapsedRooms.contains(room.id)) {
                            toggle(room.id, in: &collapsedRooms, key: "FluxCollapsedRooms")
                        }
                    }
                }
                .padding(.top, 20)
            }
        }
        .padding(.top, 8)
    }

    @ViewBuilder
    private func channel(_ row: ChannelRow) -> some View {
        let state = chat.readState(row.channel.id)
        let muted = chat.isMuted(row.channel)
        Button { nav.open(row.channel.id) } label: {
            ChannelRowLabel(name: row.channel.name, depth: row.depth, voice: row.channel.type == .voice,
                            active: nav.place?.channelId == row.channel.id,
                            unread: state.unread && !muted, mentions: state.mentions, muted: muted)
        }
        .buttonStyle(.plain)
        .contextMenu { ChannelMenu(channel: row.channel).environment(\.layoutDirection, .leftToRight) }
        .accessibilityIdentifier("channel-\(row.channel.name)")
    }

    /// The rows a collapsed category folds away are left out; the open channel's way stays.
    private var visibleRows: [ChannelRow] {
        var hidden: Set<String> = []
        var rows: [ChannelRow] = []
        for row in chat.channelRows {
            if let parent = row.channel.parentId, hidden.contains(parent) {
                if row.channel.type == .category { hidden.insert(row.channel.id) }
                guard nav.place?.channelId == row.channel.id else { continue }
            }
            if row.channel.type == .category, collapsed.contains(row.channel.id) { hidden.insert(row.channel.id) }
            rows.append(row)
        }
        return rows
    }

    private func toggle(_ id: String, in set: inout Set<String>, key: String) {
        withAnimation(.easeInOut(duration: 0.22)) {
            if set.contains(id) { set.remove(id) } else { set.insert(id) }
        }
        UserDefaults.standard.set(Array(set), forKey: key)
    }
}

/// The column's top: a name in the header's height, with the conversation's hairline under it.
struct ColumnHeader<Actions: View>: View {
    let title: String
    var subtitle: String?
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        HStack(spacing: 4) {
            VStack(alignment: .leading, spacing: 0) {
                Text(title)
                    .type(.xl, .semibold)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                if let subtitle {
                    Text(subtitle)
                        .type(.xs)
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(1)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            actions()
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(height: Theme.headerHeight)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }
}

/// An 11px uppercase label over a section, as the sidebar's "Channels".
struct SectionLabel: View {
    let title: String

    var body: some View {
        Text(title)
            .type(.label)
            .foregroundStyle(Theme.textMuted)
            .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
            .padding(.horizontal, 16)
            .accessibilityAddTraits(.isHeader)
    }
}

/// A channel row (sidebar-channels.css): its name alone, brighter and bold with a pill on the
/// column's edge while it has something new, the active tint and the accent bar while open, the
/// mention count in the mention blue, quieter with a bell-off when muted.
private struct ChannelRowLabel: View {
    let name: String
    let depth: Int
    var voice = false
    var active = false
    var unread = false
    var mentions = 0
    var muted = false
    /// The row, 2 under it to the next.
    @Scaled(Metrics.channelRow - 2) private var height

    var body: some View {
        HStack(spacing: 8) {
            if voice { IconView(icon: .voice, size: 16).foregroundStyle(Theme.textMuted) }
            Text(name)
                .type(.md, unread ? .semibold : active ? .medium : .regular)
                .lineLimit(1)
            Spacer(minLength: 0)
            if mentions > 0 {
                Badge(count: mentions, tone: .mention)
            } else if muted {
                IconView(icon: .bellOff, size: 14).foregroundStyle(Theme.textMuted)
            }
        }
        .foregroundStyle(active || unread ? Theme.textPrimary : muted ? Theme.textMuted : Theme.textSecondary)
        .padding(.leading, 8 + CGFloat(depth) * 12)
        .padding(.trailing, 8)
        .frame(height: height)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(active ? Theme.modifierActive : .clear))
        .contentShape(Rectangle())
        .padding(.horizontal, 8)
        .padding(.bottom, 2)
        .overlay(alignment: .leading) { EdgeMark(active: active, unread: unread, height: height) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue([unread ? "unread" : nil, mentions > 0 ? "\(mentions) \(mentions == 1 ? "mention" : "mentions")" : nil,
                             muted ? "muted" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(active ? [.isButton, .isSelected] : .isButton)
    }
}

/// What a row shows on the column's edge: the accent bar while open, a short white pill while it
/// has something new.
private struct EdgeMark: View {
    let active: Bool
    let unread: Bool
    let height: CGFloat

    var body: some View {
        if active {
            UnevenRoundedRectangle(bottomTrailingRadius: 2, topTrailingRadius: 2)
                .fill(Theme.accent)
                .frame(width: 2, height: height - 16)
                .padding(.bottom, 2)
        } else if unread {
            UnevenRoundedRectangle(bottomTrailingRadius: 4, topTrailingRadius: 4)
                .fill(Theme.textPrimary)
                .frame(width: 4, height: 8)
                .padding(.bottom, 2)
        }
    }
}

/// A category: the disclosure chevron and its name as an 11px label; a tap folds it.
private struct CategoryRow: View {
    let row: ChannelRow
    let collapsed: Bool
    let muted: Bool
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 4) {
                IconView(icon: .chevronRight, size: 12)
                    .rotationEffect(.degrees(collapsed ? 0 : 90))
                    // Turned, then mirrored with the column: toward the name while folded.
                    .flipsForRightToLeftLayoutDirection(true)
                Text(row.channel.name)
                    .type(.label)
                    .lineLimit(1)
                    .opacity(muted ? 0.7 : 1)
                Spacer(minLength: 0)
                if muted { IconView(icon: .bellOff, size: 14) }
            }
            .foregroundStyle(Theme.textMuted)
            .padding(.leading, 4 + CGFloat(row.depth) * 12)
            .padding(.trailing, 8)
            .frame(height: 30)
            .contentShape(Rectangle())
            .padding(.horizontal, 8)
        }
        .buttonStyle(.plain)
        .padding(.top, 14)
        .accessibilityLabel(row.channel.name)
        .accessibilityValue(collapsed ? "collapsed" : "expanded")
        .accessibilityAddTraits(.isHeader)
    }
}

/// A channel's active thread under it: the thread mark a step in, smaller and muted, with a
/// channel row's marks.
private struct ThreadRow: View {
    let thread: ChatThread
    let depth: Int
    let muted: Bool
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav
    @Scaled(Metrics.threadRow - 2) private var height

    var body: some View {
        let state = chat.readState(thread.id)
        let active = nav.place?.channelId == thread.id
        let unread = state.unread && !muted && !active
        Button { nav.open(thread.id) } label: {
            HStack(spacing: 6) {
                IconView(icon: .thread, size: 14)
                    .flipsForRightToLeftLayoutDirection(true)
                    .foregroundStyle(unread || active ? Theme.textSecondary : Theme.textMuted)
                Text(thread.name)
                    .type(.sm, unread ? .semibold : active ? .medium : .regular)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if state.mentions > 0 { Badge(count: state.mentions, tone: .mention) }
            }
            .foregroundStyle(unread || active ? Theme.textPrimary : Theme.textMuted)
            .padding(.leading, 12 + CGFloat(depth) * 12)
            .padding(.trailing, 8)
            .frame(height: height)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(active ? Theme.modifierActive : .clear))
            .contentShape(Rectangle())
            .padding(.horizontal, 8)
            .padding(.bottom, 2)
            .overlay(alignment: .leading) {
                if unread {
                    UnevenRoundedRectangle(bottomTrailingRadius: 4, topTrailingRadius: 4)
                        .fill(Theme.textPrimary)
                        .frame(width: 4, height: 8)
                        .padding(.bottom, 2)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Thread: \(thread.name)")
        .accessibilityIdentifier("thread-\(thread.name)")
    }
}

/// A room as the desktop's card (voice-rooms.css): its name and count over the people in it, or
/// their faces while folded. Calls are on the desktop for now, so the card only shows who is there.
private struct RoomCard: View {
    let room: Channel
    let people: [VoiceParticipant]
    let collapsed: Bool
    let toggle: () -> Void
    @Environment(ChatStore.self) private var chat

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: toggle) {
                HStack(spacing: 6) {
                    IconView(icon: .chevronRight, size: 14)
                        .rotationEffect(.degrees(collapsed ? 0 : 90))
                        .flipsForRightToLeftLayoutDirection(true)
                        .foregroundStyle(Theme.textMuted)
                        .frame(width: 20, height: 20)
                    Text(room.name)
                        .type(.sm, people.contains { $0.userId == chat.me.id } ? .medium : .regular)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(1)
                    if room.isLocked { IconView(icon: .lock, size: 12).foregroundStyle(Theme.textMuted) }
                    Spacer(minLength: 4)
                    if collapsed, !people.isEmpty {
                        faces
                    } else {
                        Text("\(people.count)")
                            .type(.xs)
                            .monospacedDigit()
                            .foregroundStyle(Theme.textMuted)
                            .padding(.trailing, 4)
                    }
                }
                .frame(height: 34)
                .padding(.leading, 2)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(room.name), \(people.count) \(people.count == 1 ? "person" : "people")")
            .accessibilityValue(collapsed ? "collapsed" : "expanded")
            if !collapsed, !people.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(people, id: \.userId) { person in
                        HStack(spacing: 8) {
                            Avatar(name: chat.name(of: person.userId), url: chat.image(of: person.userId), size: 24)
                            Text(chat.name(of: person.userId))
                                .type(.sm)
                                .foregroundStyle(Theme.textSecondary)
                                .lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .padding(.leading, 30)
                        .frame(height: 34)
                        .accessibilityElement(children: .combine)
                    }
                }
                .padding(.bottom, 4)
            }
        }
        .padding(5)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
        .padding(.horizontal, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("room-\(room.name)")
    }

    /// Up to four faces, overlapping, then how many more.
    private var faces: some View {
        HStack(spacing: -6) {
            ForEach(people.prefix(4), id: \.userId) { person in
                Avatar(name: chat.name(of: person.userId), url: chat.image(of: person.userId), size: 20)
                    .overlay(Circle().strokeBorder(Theme.bgTertiary, lineWidth: 2).padding(-2))
            }
            if people.count > 4 {
                Text("+\(people.count - 4)")
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.leading, 10)
            }
        }
        .padding(.trailing, 4)
    }
}

/// A channel's long press: read it, mute it, or choose what it notifies about. Saved on the
/// server, so every device follows.
struct ChannelMenu: View {
    let channel: Channel
    @Environment(ChatStore.self) private var chat

    /// What a channel notifies about, as the desktop names the choices.
    static let levels: [(value: String, label: String)] = [
        ("all", "All messages"), ("only_mentions", "Only @mentions"), ("none", "Nothing"),
    ]

    var body: some View {
        if chat.readState(channel.id).unread || chat.readState(channel.id).mentions > 0 {
            Button { chat.markRead(channel.id) } label: { Label { Text("Mark as read") } icon: { Image(Icon.check.rawValue) } }
        }
        let settings = chat.notificationSettings
        Button {
            var next = settings
            if chat.isMuted(channel) { next.mutedChannels[channel.id] = nil } else { next.mutedChannels[channel.id] = -1 }
            Task { await chat.setNotificationSettings(next) }
        } label: {
            Label { Text(chat.isMuted(channel) ? "Unmute channel" : "Mute channel") } icon: {
                Image(chat.isMuted(channel) ? Icon.bell.rawValue : Icon.bellOff.rawValue)
            }
        }
        Picker(selection: Binding(
            get: { settings.channelSettings[channel.id] ?? "default" },
            set: { value in
                var next = settings
                next.channelSettings[channel.id] = value == "default" ? nil : value
                Task { await chat.setNotificationSettings(next) }
            }
        )) {
            Text("Use default").tag("default")
            ForEach(Self.levels, id: \.value) { Text($0.label).tag($0.value) }
        } label: {
            Label { Text("Notifications") } icon: { Image(Icon.bell.rawValue) }
        }
        .pickerStyle(.menu)
    }
}

// MARK: - Direct messages

/// Direct messages are end-to-end encrypted, and their keys aren't on the phone yet: the place is
/// here, said plainly, until they are.
private struct DirectMessagesColumn: View {
    var body: some View {
        VStack(spacing: 0) {
            ColumnHeader(title: "Direct messages") { EmptyView() }
            VStack(alignment: .leading, spacing: 6) {
                Text("Direct messages are on the desktop for now.")
                    .type(.md, .medium)
                    .foregroundStyle(Theme.textPrimary)
                Text("They're end-to-end encrypted, and the phone doesn't have your keys yet. Your conversations stay on the computers you use Flux on.")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            Spacer()
        }
    }
}
