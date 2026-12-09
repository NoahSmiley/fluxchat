import FluxChat
import FluxProtocol
import SwiftUI

/// Where a channel list is drawn: the chat header's menu, or the Channels tab.
enum ChannelListStyle {
    case menu
    case screen
}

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
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgInput))
        .padding(.horizontal, inset)
    }
}

/// Every channel, as the sidebar orders them: the ones outside a category, then each category's,
/// each channel's active threads under it (the thread mark on the first edge, the name one step
/// in), and the rooms with who is in them. What is new is marked at each row's right end: the
/// mentions in blue, a dot for the rest. A name in the field filters it as it is typed.
///
/// In the chat's menu the open channel is checked, the rooms come first and every category is
/// open; on the Channels tab a category folds with a tap on its name, as it was left, keeping out
/// only what has nothing new.
struct ChannelList: View {
    let style: ChannelListStyle
    var current: String?
    let query: String
    let pick: (String) -> Void
    /// What a room's row does first, before its sheet opens (the menu goes away).
    var leaving: () -> Void = {}
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav
    @State private var collapsed = Set(UserDefaults.standard.stringArray(forKey: ChannelList.collapsedKey) ?? [])
    @Environment(\.dynamicTypeSize) private var dynamicType

    static let collapsedKey = "FluxCollapsedCategories"

    /// The second edge: a mark's width and the gap after it.
    private let markColumn: CGFloat = 22

    var body: some View {
        let sections = self.sections
        let rooms = chat.rooms.filter { matches($0.name) }
        VStack(alignment: .leading, spacing: 0) {
            // Rooms, and Create room at their foot (not while finding a channel by name).
            if style == .menu, !rooms.isEmpty || !searching {
                label("Rooms")
                ForEach(rooms) { room in roomRow(room) }
                if !searching { CreateRoomRow(look: .menu, leaving: leaving) }
            }
            ForEach(sections, id: \.id) { section in
                if let category = section.category {
                    categoryLabel(category)
                } else if style == .menu {
                    label("Channels")
                }
                if searching || section.category.map({ !collapsed.contains($0.id) }) ?? true {
                    ForEach(section.channels) { item in
                        channelRow(item.channel)
                        ForEach(item.threads) { thread in threadRow(thread, in: item.channel) }
                    }
                } else {
                    // Folded, it still shows what has something new in it, as Discord's does.
                    ForEach(section.channels.filter { waiting($0.channel) }) { item in
                        channelRow(item.channel)
                    }
                }
            }
            if style == .screen, !rooms.isEmpty || !searching {
                label("Rooms")
                ForEach(rooms) { room in roomRow(room) }
                if !searching { CreateRoomRow(look: .list) }
            }
            if sections.isEmpty, rooms.isEmpty {
                Text("No channel is called that.")
                    .type(size: 14, leading: 18)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
            }
        }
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

    /// Something new in it, not muted.
    private func waiting(_ channel: Channel) -> Bool {
        let state = chat.readState(channel.id)
        return !chat.isMuted(channel) && (state.unread || state.mentions > 0)
    }

    private func matches(_ name: String) -> Bool {
        wanted.isEmpty || name.localizedCaseInsensitiveContains(wanted)
    }

    /// The channels outside any category, then each category's, in the sidebar's order. While
    /// searching, a channel shows when it or one of its threads is called that, with only those
    /// threads, and a category only with something in it.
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
        return sections.filter { !$0.channels.isEmpty || (!searching && style == .screen && $0.category != nil) }
    }

    // MARK: Rows

    private var channelHeight: CGFloat { style == .menu ? 40 : Metrics.channelRow - 2 }
    private var threadHeight: CGFloat { style == .menu ? 36 : Metrics.threadRow - 2 }

    /// A row's shape: in the menu, a tinted rounded row 6 in from the card; on the tab, 8 in, 2
    /// under it to the next, as the sidebar's rows are.
    private func row<Content: View>(on: Bool, height: CGFloat, @ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 0) { content() }
            .padding(.horizontal, style == .menu ? 10 : 8)
            .frame(height: (height * max(1, Inter.scale(dynamicType))).rounded())
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(on ? Theme.modifierActive : .clear))
            .contentShape(Rectangle())
            .padding(.horizontal, style == .menu ? 6 : 8)
            .padding(.bottom, style == .menu ? 0 : 2)
    }

    private func channelRow(_ channel: Channel) -> some View {
        let state = chat.readState(channel.id)
        let muted = chat.isMuted(channel)
        let on = channel.id == current
        let unread = !muted && !on && (state.unread || state.mentions > 0)
        return Button { pick(channel.id) } label: {
            row(on: on, height: channelHeight) {
                Text(channel.name)
                    .type(size: 14, leading: 18, unread ? .semibold : on ? .medium : .regular)
                    .foregroundStyle(on || unread ? Theme.textPrimary : muted ? Theme.textMuted : Theme.textSecondary)
                    .lineLimit(1)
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
        .accessibilityIdentifier("\(style == .menu ? "menu" : "list")-channel-\(channel.name)")
    }

    private func threadRow(_ thread: ChatThread, in channel: Channel) -> some View {
        let state = chat.readState(thread.id)
        let muted = chat.isMuted(channel)
        let on = thread.id == current
        let unread = !muted && !on && (state.unread || state.mentions > 0)
        return Button { pick(thread.id) } label: {
            row(on: on, height: threadHeight) {
                IconView(icon: .thread, size: 14)
                    .foregroundStyle(unread || on ? Theme.textSecondary : Theme.textMuted)
                    .frame(width: markColumn, alignment: .leading)
                Text(thread.name)
                    .type(.sm, unread ? .semibold : on ? .medium : .regular)
                    .foregroundStyle(on || unread ? Theme.textPrimary : Theme.textMuted)
                    .lineLimit(1)
                Spacer(minLength: 8)
                marker(on: on, mentions: muted ? 0 : state.mentions, unread: unread, muted: false)
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Thread: \(thread.name), in \(channel.name)")
        .accessibilityValue(value(on: on, mentions: muted ? 0 : state.mentions, unread: unread, muted: false))
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("\(style == .menu ? "menu" : "list")-thread-\(thread.name)")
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
                    FacePile(people: people, size: 22, surface: style == .menu ? Theme.bgTertiary : Theme.bgPrimary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(people.isEmpty ? "\(room.name), empty"
                                : "\(room.name): \(people.map { chat.displayName(of: $0.userId) }.joined(separator: ", "))")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("\(style == .menu ? "menu" : "list")-room-\(room.name)")
            JoinButton(room: room.id)
        }
        .contextMenu { ChannelManageItems(channel: room) }
        .padding(.horizontal, style == .menu ? 10 : 8)
        .frame(height: style == .menu ? 44 : channelHeight)
        .padding(.horizontal, style == .menu ? 6 : 8)
        .padding(.bottom, style == .menu ? 0 : 2)
    }

    /// What is waiting at a row's right end: the check on the open one, the mentions, a dot for
    /// the rest of what is new, the bell-off of a muted channel.
    @ViewBuilder
    private func marker(on: Bool, mentions: Int, unread: Bool, muted: Bool) -> some View {
        if on {
            IconView(icon: .check, size: 16).foregroundStyle(Theme.accent)
        } else if mentions > 0 {
            Badge(count: mentions, tone: .mention)
        } else if unread {
            Circle().fill(Theme.textPrimary).frame(width: 8, height: 8)
        } else if muted, style == .screen {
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
            .type(size: 11.5, leading: 14, .semibold, tracking: 0.06, uppercase: true)
            .foregroundStyle(Theme.textMuted)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity, minHeight: style == .menu ? 28 : 30, alignment: .bottomLeading)
            .padding(.top, style == .menu ? 0 : 14)
            .accessibilityAddTraits(.isHeader)
    }

    /// A category's name: in the menu a label; on the tab, with its chevron after it, a tap folds
    /// it or opens it again, and the phone remembers which are folded.
    @ViewBuilder
    private func categoryLabel(_ category: Channel) -> some View {
        if style == .menu || searching {
            label(category.name)
        } else {
            let folded = collapsed.contains(category.id)
            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    if folded { collapsed.remove(category.id) } else { collapsed.insert(category.id) }
                }
                UserDefaults.standard.set(Array(collapsed), forKey: Self.collapsedKey)
            } label: {
                HStack(spacing: 4) {
                    Text(category.name)
                        .type(size: 11.5, leading: 14, .semibold, tracking: 0.06, uppercase: true)
                        .lineLimit(1)
                    IconView(icon: folded ? .chevronRight : .chevronDown, size: 12)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Theme.textMuted)
                .padding(.horizontal, 16)
                .padding(.bottom, 6)
                .frame(maxWidth: .infinity, minHeight: 30, alignment: .bottomLeading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu { CategoryMenu(category: category) }
            .padding(.top, 14)
            .accessibilityLabel(category.name)
            .accessibilityValue(folded ? "collapsed" : "expanded")
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("list-category-\(category.name)")
        }
    }
}
