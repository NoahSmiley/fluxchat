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
                .transition(.pop)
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
///
/// Its rows animate as rooms open and close and Create room comes and goes (a call ending, say),
/// and SwiftUI may make a list's items on its render thread while an animation runs: there, a
/// ForEach's closure written in a view's body traps, as the body's main actor isolation is checked
/// on entry (Swift 6), and one that reads the store is made again there whenever the store changes.
/// So every list here is a ForEach of a row's own nonisolated init, the row reading the store in its
/// body, which SwiftUI runs on the main thread.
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
    @Environment(Session.self) private var session

    var body: some View {
        let sections = self.sections
        // As the desktop lists them: the rooms someone is in, and yours. An empty room is closing.
        let rooms = chat.visibleRooms(connectedRoom: session.call.connectedRoom).filter { matches($0.name) }
        let creatable = chat.openRoomBlock(connectedRoom: session.call.connectedRoom) == nil
        let actions = MenuActions(current: current, pick: { pick($0) }, leaving: { leaving() })
        VStack(alignment: .leading, spacing: 0) {
            // Rooms, and Create room at their foot (not while finding a channel by name).
            if !rooms.isEmpty || !searching {
                MenuLabel(title: "Rooms")
                ForEach(rooms.map { MenuRoomRow.Item(room: $0, actions: actions) }, content: MenuRoomRow.init)
                if !searching { CreateRoomRow(leaving: leaving) }
            }
            ForEach(sections.map { MenuSection.Item(section: $0, actions: actions) }, content: MenuSection.init)
            if sections.isEmpty, rooms.isEmpty {
                Text("No channels match")
                    .type(size: 14, leading: 18)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
            }
        }
        // A room opening slides down into place and the rows under it make room; one closing
        // slides back up as they close over it; Create room comes and goes the same way.
        .animation(Motion.move, value: rooms.map(\.id))
        .animation(Motion.move, value: creatable)
    }

    // MARK: What it lists

    struct Item: Identifiable {
        let channel: Channel
        let threads: [ChatThread]
        var id: String { channel.id }
    }

    struct Section {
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
}

// MARK: - The menu's rows

/// What the rows do: the open channel, picking one, and what a room's row does first.
struct MenuActions {
    let current: String?
    let pick: @MainActor (String) -> Void
    let leaving: @MainActor () -> Void
}

/// The menu's rows' common parts, as the desktop's sidebar draws them.
@MainActor
private enum MenuRowParts {
    /// The second edge: a mark's width and the gap after it.
    static let markColumn: CGFloat = 22
    static let channelHeight: CGFloat = 40
    static let threadHeight: CGFloat = 36

    /// A row's shape: a tinted rounded row 6 in from the card, marked as the desktop's sidebar marks
    /// them (sidebar-items.css): the open one with a 2 point accent bar on the edge, one with
    /// something new with a white pill there, which grows onto the edge as something arrives.
    static func row<Content: View>(on: Bool, unread: Bool = false, bar: Bool = false, height: CGFloat, type: DynamicTypeSize,
                                   @ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 0) { content() }
            .padding(.horizontal, 10)
            .frame(height: (height * max(1, Inter.scale(type))).rounded())
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(on ? Theme.modifierActive : .clear))
            .contentShape(Rectangle())
            .padding(.horizontal, 6)
            .overlay(alignment: .leading) {
                if (on && bar) || unread {
                    UnevenRoundedRectangle(bottomTrailingRadius: 4, topTrailingRadius: 4)
                        .fill(on ? Theme.accent : Theme.textPrimary)
                        .frame(width: on ? 2 : 4, height: on ? nil : 8)
                        .padding(.vertical, on ? 6 : 0)
                        .transition(.grow)
                }
            }
    }

    /// What is waiting at a row's right end, as on the desktop: the mentions, popping in, and the
    /// bell-off of a muted channel. (The open one and what is new are marked on the edge.)
    @ViewBuilder
    static func marker(mentions: Int, muted: Bool) -> some View {
        if mentions > 0 {
            Badge(count: mentions, tone: .mention).transition(.pop)
        } else if muted {
            IconView(icon: .bellOff, size: 14).foregroundStyle(Theme.textMuted)
        }
    }

    static func value(on: Bool, mentions: Int, unread: Bool, muted: Bool) -> String {
        [on ? "open" : nil, mentions > 0 ? "\(mentions) \(mentions == 1 ? "mention" : "mentions")" : nil,
         unread && mentions == 0 ? "unread" : nil, muted ? "muted" : nil].compactMap { $0 }.joined(separator: ", ")
    }
}

/// A section's label: "Rooms", "Channels" or a category's name.
private struct MenuLabel: View {
    let title: String

    var body: some View {
        Text(title)
            .type(size: 11, leading: 16, .semibold, tracking: 0.06, uppercase: true)
            .foregroundStyle(Theme.textMuted)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .bottomLeading)
            .accessibilityAddTraits(.isHeader)
    }
}

/// A room: its mark, its name and who is in it (Join beside them); a tap opens its sheet. It slides
/// down into place as it opens and back up as it closes.
private struct MenuRoomRow: View {
    struct Item: Identifiable {
        let room: Channel
        let actions: MenuActions
        var id: String { room.id }
    }

    let item: Item
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    nonisolated init(_ item: Item) {
        self.item = item
    }

    var body: some View {
        let room = item.room
        let people = chat.voiceStates[room.id] ?? []
        HStack(spacing: 8) {
            Button {
                item.actions.leaving()
                nav.room = room.id
            } label: {
                HStack(spacing: 0) {
                    RoomGlyph(size: 16)
                        .opacity(people.isEmpty ? 0.6 : 1)
                        .frame(width: MenuRowParts.markColumn, alignment: .leading)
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
        .transition(.row)
    }
}

/// A section: its label (a category's, held for its menu), then its channels, each with its
/// threads.
private struct MenuSection: View {
    struct Item: Identifiable {
        let section: ChannelList.Section
        let actions: MenuActions
        var id: String { section.id }
    }

    let item: Item

    nonisolated init(_ item: Item) {
        self.item = item
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let category = item.section.category {
                // Held for its menu (what it notifies about, muting it and managing it), as the
                // sidebar's name is right-clicked.
                MenuLabel(title: category.name)
                    .contentShape(Rectangle())
                    .contextMenu { CategoryMenu(category: category) }
                    .accessibilityIdentifier("menu-category-\(category.name)")
            } else {
                MenuLabel(title: "Channels")
            }
            ForEach(item.section.channels.map { MenuChannelRow.Item(channel: $0.channel, threads: $0.threads, actions: item.actions) },
                    content: MenuChannelRow.init)
        }
    }
}

/// A channel, then its active threads under it.
private struct MenuChannelRow: View {
    struct Item: Identifiable {
        let channel: Channel
        let threads: [ChatThread]
        let actions: MenuActions
        var id: String { channel.id }
    }

    let item: Item
    @Environment(ChatStore.self) private var chat
    @Environment(\.dynamicTypeSize) private var dynamicType

    nonisolated init(_ item: Item) {
        self.item = item
    }

    var body: some View {
        let channel = item.channel
        let state = chat.readState(channel.id)
        let muted = chat.isMuted(channel)
        let on = channel.id == item.actions.current
        let unread = !muted && !on && (state.unread || state.mentions > 0)
        VStack(alignment: .leading, spacing: 0) {
            Button { item.actions.pick(channel.id) } label: {
                MenuRowParts.row(on: on, unread: unread, bar: true, height: MenuRowParts.channelHeight, type: dynamicType) {
                    Text(channel.name)
                        .type(size: 13, leading: 18, unread ? .semibold : on ? .medium : .regular)
                        .foregroundStyle(on || unread ? Theme.textPrimary : muted ? Theme.textMuted : Theme.textSecondary)
                        .lineLimit(1)
                        // Inside a category, 12 in, as the desktop indents them.
                        .padding(.leading, channel.parentId == nil ? 0 : 12)
                    Spacer(minLength: 8)
                    MenuRowParts.marker(mentions: muted ? 0 : state.mentions, muted: muted)
                }
            }
            .buttonStyle(.plain)
            .contextMenu { ChannelMenu(channel: channel) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(channel.name)
            .accessibilityValue(MenuRowParts.value(on: on, mentions: muted ? 0 : state.mentions, unread: unread, muted: muted))
            .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
            .accessibilityIdentifier("menu-channel-\(channel.name)")
            ForEach(item.threads.map { MenuThreadRow.Item(thread: $0, channel: channel, actions: item.actions) }, content: MenuThreadRow.init)
        }
    }
}

/// A thread under its channel: the thread mark on the first edge, the name one step in.
private struct MenuThreadRow: View {
    struct Item: Identifiable {
        let thread: ChatThread
        let channel: Channel
        let actions: MenuActions
        var id: String { thread.id }
    }

    let item: Item
    @Environment(ChatStore.self) private var chat
    @Environment(\.dynamicTypeSize) private var dynamicType

    nonisolated init(_ item: Item) {
        self.item = item
    }

    var body: some View {
        let thread = item.thread
        let state = chat.readState(thread.id)
        let muted = chat.isMuted(item.channel)
        let on = thread.id == item.actions.current
        let unread = !muted && !on && (state.unread || state.mentions > 0)
        Button { item.actions.pick(thread.id) } label: {
            MenuRowParts.row(on: on, unread: unread, height: MenuRowParts.threadHeight, type: dynamicType) {
                IconView(icon: .thread, size: 14)
                    .foregroundStyle(unread || on ? Theme.textSecondary : Theme.textMuted)
                    .frame(width: MenuRowParts.markColumn, alignment: .leading)
                Text(thread.name)
                    .type(.compact, unread ? .semibold : on ? .medium : .regular)
                    .foregroundStyle(on || unread ? Theme.textPrimary : Theme.textMuted)
                    .lineLimit(1)
                Spacer(minLength: 8)
                MenuRowParts.marker(mentions: muted ? 0 : state.mentions, muted: false)
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Thread \(thread.name), in \(item.channel.name)")
        .accessibilityValue(MenuRowParts.value(on: on, mentions: muted ? 0 : state.mentions, unread: unread, muted: false))
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("menu-thread-\(thread.name)")
    }
}
