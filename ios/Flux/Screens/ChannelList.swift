import FluxChat
import FluxProtocol
import SwiftUI

/// The field a channel list is found by name with.
struct ChannelFind: View {
    @Binding var query: String
    /// From the edges of what holds it.
    var inset: CGFloat = 10

    var body: some View {
        HStack(spacing: 8) {
            IconView(icon: .search, size: 17).foregroundStyle(Theme.textMuted)
            TextField("", text: $query, prompt: Text("Find a channel").foregroundStyle(Theme.textMuted))
                .type(size: 14, leading: 18)
                .foregroundStyle(Theme.textPrimary)
                .tint(Theme.accent)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
                .accessibilityIdentifier("find-channel")
            if !query.isEmpty {
                Button { query = "" } label: {
                    IconView(icon: .close, size: 14)
                        .foregroundStyle(Theme.textMuted)
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear")
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, query.isEmpty ? 12 : 6)
        .frame(height: 40)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
        .padding(.horizontal, inset)
    }
}

/// Every channel, as the sidebar orders them: the ones outside a category, then each category's,
/// each channel's active threads under it (the thread mark on the first edge, the name one step
/// in), and the rooms with who is in them. What is new is marked at each row's right end: the
/// mentions in blue, a dot for the rest, the bell-off of a muted channel. A name in the field
/// filters it as it is typed.
///
/// It is the channel menu's list (Home's channel bar, a thread's header): the open channel is
/// checked, the rooms come first with Create room at their foot, and every category is open, its
/// name held for what may be done with it.
struct ChannelList: View, Equatable {
    var current: String?
    let query: String
    let pick: (String) -> Void
    /// What a room's row does first, before its sheet opens (the menu goes away).
    var leaving: () -> Void = {}

    /// Redrawn for the open channel and the name typed, and for what it reads of the store; not
    /// each time the menu around it opens or closes, every row with it.
    nonisolated static func == (lhs: ChannelList, rhs: ChannelList) -> Bool {
        lhs.current == rhs.current && lhs.query == rhs.query
    }
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav
    @Environment(Session.self) private var session
    @Environment(\.dynamicTypeSize) private var dynamicType

    /// The second edge: a mark's width and the gap after it.
    private let markColumn: CGFloat = 22

    var body: some View {
        let sections = self.sections
        // As the desktop lists them: the rooms someone is in, and yours. An empty room is closing.
        let rooms = chat.visibleRooms(connectedRoom: session.call.connectedRoom).filter { matches($0.name) }
        VStack(alignment: .leading, spacing: 0) {
            // Rooms, and Create room at their foot (not while finding a channel by name).
            if !rooms.isEmpty || !searching {
                label("Rooms")
                ForEach(rooms) { room in roomRow(room) }
                if !searching { CreateRoomRow(leaving: leaving) }
            }
            ForEach(sections, id: \.id) { section in
                if let category = section.category {
                    categoryLabel(category)
                } else {
                    label("Channels")
                }
                ForEach(section.channels) { item in
                    channelRow(item.channel)
                    ForEach(item.threads) { thread in threadRow(thread, in: item.channel) }
                }
            }
            if sections.isEmpty, rooms.isEmpty {
                Text("No channels match")
                    .type(size: 14, leading: 18)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
            }
        }
        // No glide here: the menu's rows animating while the rooms change had SwiftUI lay this
        // list out off the main actor (CreateRoom.swift).
    }

    // MARK: What it lists

    private struct Item: Identifiable {
        let channel: Channel
        let threads: [ChatThread]
        var id: String { channel.id }
    }

    private struct Section {
        let category: Channel?
        let channels: [Item]
        var id: String { category?.id ?? "" }
    }

    private var wanted: String { query.trimmingCharacters(in: .whitespaces) }
    private var searching: Bool { !wanted.isEmpty }

    private func matches(_ name: String) -> Bool {
        wanted.isEmpty || name.localizedCaseInsensitiveContains(wanted)
    }

    /// The channels outside any category, then each category's, in the sidebar's order (an empty
    /// category too, as the sidebar has it). While searching, a channel shows when it or one of its
    /// threads is called that, with only those threads, and a category only with something in it.
    private var sections: [Section] {
        let rows = chat.channelRows.map(\.channel)
        func items(in category: String?) -> [Item] {
            rows.filter { $0.type == .text && $0.parentId == category }.compactMap { channel in
                let threads = chat.activeThreads(in: channel.id)
                let found = threads.filter { matches($0.name) }
                guard matches(channel.name) || !found.isEmpty else { return nil }
                return Item(channel: channel, threads: searching ? found : threads)
            }
        }
        var sections = [Section(category: nil, channels: items(in: nil))]
        for category in rows where category.type == .category {
            sections.append(Section(category: category, channels: items(in: category.id)))
        }
        return sections.filter { !$0.channels.isEmpty || (!searching && $0.category != nil) }
    }

    // MARK: Rows

    private let channelHeight: CGFloat = 40
    private let threadHeight: CGFloat = 36

    /// A row's shape: a tinted rounded row 6 in from the card, marked as the desktop's sidebar marks
    /// them (sidebar-items.css): the open one with a 2 point accent bar on the edge, one with
    /// something new with a white pill there.
    private func row<Content: View>(on: Bool, unread: Bool = false, bar: Bool = false, height: CGFloat,
                                    @ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 0) { content() }
            .padding(.horizontal, 10)
            .frame(height: (height * max(1, Inter.scale(dynamicType))).rounded())
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(on ? Theme.modifierActive : .clear))
            .contentShape(Rectangle())
            .padding(.horizontal, 6)
            .overlay(alignment: .leading) {
                if (on && bar) || unread {
                    UnevenRoundedRectangle(bottomTrailingRadius: 4, topTrailingRadius: 4)
                        .fill(on ? Theme.accent : Theme.textPrimary)
                        .frame(width: on ? 2 : 4, height: on ? nil : 8)
                        .padding(.vertical, on ? 6 : 0)
                }
            }
    }

    private func channelRow(_ channel: Channel) -> some View {
        let state = chat.readState(channel.id)
        let muted = chat.isMuted(channel)
        let on = channel.id == current
        let unread = !muted && !on && (state.unread || state.mentions > 0)
        return Button { pick(channel.id) } label: {
            row(on: on, unread: unread, bar: true, height: channelHeight) {
                Text(channel.name)
                    .type(size: 13, leading: 18, unread ? .semibold : on ? .medium : .regular)
                    .foregroundStyle(on || unread ? Theme.textPrimary : muted ? Theme.textMuted : Theme.textSecondary)
                    .lineLimit(1)
                    // Inside a category, 12 in, as the desktop indents them.
                    .padding(.leading, channel.parentId == nil ? 0 : 12)
                Spacer(minLength: 8)
                marker(on: on, mentions: muted ? 0 : state.mentions, unread: unread, muted: muted)
            }
        }
        .buttonStyle(.plain)
        .contextMenu { ChannelMenu(channel: channel) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(channel.name)
        .accessibilityValue(value(on: on, mentions: muted ? 0 : state.mentions, unread: unread, muted: muted))
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("menu-channel-\(channel.name)")
    }

    private func threadRow(_ thread: ChatThread, in channel: Channel) -> some View {
        let state = chat.readState(thread.id)
        let muted = chat.isMuted(channel)
        let on = thread.id == current
        let unread = !muted && !on && (state.unread || state.mentions > 0)
        return Button { pick(thread.id) } label: {
            row(on: on, unread: unread, height: threadHeight) {
                IconView(icon: .thread, size: 14)
                    .foregroundStyle(unread || on ? Theme.textSecondary : Theme.textMuted)
                    .frame(width: markColumn, alignment: .leading)
                Text(thread.name)
                    .type(.compact, unread ? .semibold : on ? .medium : .regular)
                    .foregroundStyle(on || unread ? Theme.textPrimary : Theme.textMuted)
                    .lineLimit(1)
                Spacer(minLength: 8)
                marker(on: on, mentions: muted ? 0 : state.mentions, unread: unread, muted: false)
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Thread \(thread.name), in \(channel.name)")
        .accessibilityValue(value(on: on, mentions: muted ? 0 : state.mentions, unread: unread, muted: false))
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("menu-thread-\(thread.name)")
    }

    private func roomRow(_ room: Channel) -> some View {
        let people = chat.voiceStates[room.id] ?? []
        return HStack(spacing: 8) {
            Button {
                leaving()
                nav.room = room.id
            } label: {
                HStack(spacing: 0) {
                    RoomGlyph(size: 16)
                        .opacity(people.isEmpty ? 0.6 : 1)
                        .frame(width: markColumn, alignment: .leading)
                    Text(room.name)
                        .type(size: 14, leading: 18, .medium)
                        .foregroundStyle(people.isEmpty ? Theme.textSecondary : Theme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    FacePile(people: people, size: 22, surface: Theme.bgTertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(room.name), \(people.count) \(people.count == 1 ? "person" : "people")\(room.isLocked ? ", locked" : "")")
            .accessibilityValue(people.map { chat.displayName(of: $0.userId) }.joined(separator: ", "))
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("menu-room-\(room.name)")
            JoinButton(room: room.id)
        }
        .contextMenu { ChannelManageItems(channel: room) }
        .padding(.horizontal, 10)
        .frame(height: 44)
        .padding(.horizontal, 6)
    }

    /// What is waiting at a row's right end, as on the desktop: the mentions, and the bell-off of a
    /// muted channel. (The open one and what is new are marked on the edge.)
    @ViewBuilder
    private func marker(on: Bool, mentions: Int, unread: Bool, muted: Bool) -> some View {
        if mentions > 0 {
            Badge(count: mentions, tone: .mention)
        } else if muted {
            IconView(icon: .bellOff, size: 14).foregroundStyle(Theme.textMuted)
        }
    }

    private func value(on: Bool, mentions: Int, unread: Bool, muted: Bool) -> String {
        [on ? "open" : nil, mentions > 0 ? "\(mentions) \(mentions == 1 ? "mention" : "mentions")" : nil,
         unread && mentions == 0 ? "unread" : nil, muted ? "muted" : nil].compactMap { $0 }.joined(separator: ", ")
    }

    // MARK: Labels

    private func label(_ title: String) -> some View {
        Text(title)
            .type(size: 11, leading: 16, .semibold, tracking: 0.06, uppercase: true)
            .foregroundStyle(Theme.textMuted)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .bottomLeading)
            .accessibilityAddTraits(.isHeader)
    }

    /// A category's name, held for its menu (what it notifies about, muting it and managing it),
    /// as the sidebar's name is right-clicked.
    private func categoryLabel(_ category: Channel) -> some View {
        label(category.name)
            .contentShape(Rectangle())
            .contextMenu { CategoryMenu(category: category) }
            .accessibilityIdentifier("menu-category-\(category.name)")
    }
}
