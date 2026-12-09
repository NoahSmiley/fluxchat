import FluxChat
import FluxProtocol
import SwiftUI

/// How the channels screen is arranged. The phone ships the mirrored one; debug builds can show
/// the others side by side (`-FluxChannels left|tidy|discord`).
enum ChannelsLayout {
    /// The desktop's sidebar mirrored against the rail on the right (the default).
    case mirrored
    /// The desktop's sidebar as it is, the rail on the right.
    case left
    /// The tidy list (`TidyChannelList`), the rail on the right.
    case tidy
    /// The tidy list with the rail on the left, as Discord's phone app has it.
    case discord

    var isTidy: Bool { self == .tidy || self == .discord }

    static var current: ChannelsLayout {
        #if DEBUG
        switch UserDefaults.standard.string(forKey: "FluxChannels") {
        case "left": .left
        case "tidy": .tidy
        case "discord": .discord
        default: .mirrored
        }
        #else
        .mirrored
        #endif
    }
}

/// The tidy channel list. Two edges only: channels and labels start on the first, 16 in; what is
/// named after a mark (a channel's threads, the rooms) starts one step in, its mark on the first
/// edge. Everything a row has waiting (mentions, something new, who is in a room) sits at its
/// right end, so the right side of the list carries something beside the rail. No "Channels"
/// label under the community's name, and rooms are rows like channels, not cards.
struct TidyChannelList: View {
    let rows: [ChannelRow]
    let collapsed: Set<String>
    let toggle: (String) -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(rows) { row in
                if row.channel.type == .category {
                    TidyLabel(title: row.channel.name, collapsed: collapsed.contains(row.channel.id),
                              muted: chat.isMuted(row.channel)) { toggle(row.channel.id) }
                } else {
                    channel(row.channel)
                    if row.channel.type == .text {
                        ForEach(chat.activeThreads(in: row.channel.id)) { thread in
                            TidyThreadRow(thread: thread, muted: chat.isMuted(row.channel))
                        }
                    }
                }
            }
            if !chat.rooms.isEmpty {
                TidyLabel(title: "Rooms")
                ForEach(chat.rooms) { room in
                    TidyRoomRow(room: room, people: chat.voiceStates[room.id] ?? [])
                }
            }
        }
        .padding(.top, 8)
    }

    private func channel(_ channel: Channel) -> some View {
        let state = chat.readState(channel.id)
        let muted = chat.isMuted(channel)
        let active = nav.place?.channelId == channel.id
        return Button { nav.open(channel.id) } label: {
            TidyRow(active: active) {
                Text(channel.name)
                    .type(.md, state.unread && !muted ? .semibold : active ? .medium : .regular)
                    .lineLimit(1)
                Spacer(minLength: 8)
                TidyWaiting(mentions: state.mentions, unread: state.unread && !muted && !active, muted: muted)
            }
            .foregroundStyle(active || state.unread && !muted ? Theme.textPrimary : muted ? Theme.textMuted : Theme.textSecondary)
        }
        .buttonStyle(.plain)
        .contextMenu { ChannelMenu(channel: channel) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(channel.name)
        .accessibilityValue([state.unread && !muted ? "unread" : nil,
                             state.mentions > 0 ? "\(state.mentions) \(state.mentions == 1 ? "mention" : "mentions")" : nil,
                             muted ? "muted" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(active ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("channel-\(channel.name)")
    }
}

/// The second edge: a mark's width and the gap after it.
private let markColumn: CGFloat = 22

/// A row of the list: 8 in from the column, 8 more to its text, the open one tinted with the
/// accent bar on the column's edge, 2 under it to the next.
private struct TidyRow<Content: View>: View {
    var active = false
    var height: CGFloat = Metrics.channelRow - 2
    @ViewBuilder let content: () -> Content
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        let height = (height * max(1, Inter.scale(dynamicType))).rounded()
        HStack(spacing: 0) { content() }
            .padding(.horizontal, 8)
            .frame(height: height)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(active ? Theme.modifierActive : .clear))
            .contentShape(Rectangle())
            .padding(.horizontal, 8)
            .padding(.bottom, 2)
            .overlay(alignment: .leading) {
                if active {
                    UnevenRoundedRectangle(bottomTrailingRadius: 2, topTrailingRadius: 2)
                        .fill(Theme.accent)
                        .frame(width: 2, height: height - 16)
                        .padding(.bottom, 2)
                }
            }
    }
}

/// What a row has waiting, at its right end: the mention count in the mention blue, else a dot
/// for something new, else the bell-off of a muted row.
private struct TidyWaiting: View {
    let mentions: Int
    let unread: Bool
    var muted = false

    var body: some View {
        if mentions > 0 {
            Badge(count: mentions, tone: .mention)
        } else if unread {
            Circle().fill(Theme.textPrimary).frame(width: 6, height: 6).padding(.trailing, 4)
        } else if muted {
            IconView(icon: .bellOff, size: 14).foregroundStyle(Theme.textMuted)
        }
    }
}

/// A category's label (a tap folds it, its chevron after the name so the label keeps the first
/// edge), or the rooms' label.
private struct TidyLabel: View {
    let title: String
    var collapsed: Bool?
    var muted = false
    var toggle: () -> Void = {}

    var body: some View {
        Group {
            if collapsed != nil {
                Button(action: toggle) { label }.buttonStyle(.plain)
            } else {
                label.accessibilityElement(children: .ignore)
            }
        }
        .padding(.top, 14)
        .accessibilityLabel(title)
        .accessibilityValue(collapsed.map { $0 ? "collapsed" : "expanded" } ?? "")
        .accessibilityAddTraits(.isHeader)
    }

    private var label: some View {
        HStack(spacing: 4) {
            Text(title)
                .type(.label)
                .lineLimit(1)
                .opacity(muted ? 0.7 : 1)
            if let collapsed {
                IconView(icon: collapsed ? .chevronRight : .chevronDown, size: 12)
            }
            Spacer(minLength: 0)
            if muted { IconView(icon: .bellOff, size: 14) }
        }
        .foregroundStyle(Theme.textMuted)
        .padding(.horizontal, 16)
        .frame(height: 30)
        .contentShape(Rectangle())
    }
}

/// A channel's active thread: its mark on the first edge, its name one step in.
private struct TidyThreadRow: View {
    let thread: ChatThread
    let muted: Bool
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        let state = chat.readState(thread.id)
        let active = nav.place?.channelId == thread.id
        let unread = state.unread && !muted && !active
        Button { nav.open(thread.id) } label: {
            TidyRow(active: active, height: Metrics.threadRow - 2) {
                IconView(icon: .thread, size: 14)
                    .foregroundStyle(unread || active ? Theme.textSecondary : Theme.textMuted)
                    .frame(width: markColumn, alignment: .leading)
                Text(thread.name)
                    .type(.sm, unread ? .semibold : active ? .medium : .regular)
                    .lineLimit(1)
                Spacer(minLength: 8)
                TidyWaiting(mentions: state.mentions, unread: unread)
            }
            .foregroundStyle(unread || active ? Theme.textPrimary : Theme.textMuted)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Thread: \(thread.name)")
        .accessibilityIdentifier("thread-\(thread.name)")
    }
}

/// A room as a row: its mark on the first edge, its name one step in, and the faces of who is in
/// it at the right end, three at most and how many more. Calls are on the desktop for now, so the
/// row only says who is there.
private struct TidyRoomRow: View {
    let room: Channel
    let people: [VoiceParticipant]
    @Environment(ChatStore.self) private var chat

    var body: some View {
        let here = people.contains { $0.userId == chat.me.id }
        TidyRow {
            IconView(icon: .voice, size: 14)
                .foregroundStyle(people.isEmpty ? Theme.textMuted : Theme.textSecondary)
                .frame(width: markColumn, alignment: .leading)
            Text(room.name)
                .type(.md, here ? .medium : .regular)
                .lineLimit(1)
            if room.isLocked { IconView(icon: .lock, size: 12).foregroundStyle(Theme.textMuted).padding(.leading, 4) }
            Spacer(minLength: 8)
            faces
        }
        .foregroundStyle(people.isEmpty ? Theme.textMuted : Theme.textSecondary)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(people.isEmpty ? "\(room.name), empty"
                            : "\(room.name): \(people.map { chat.name(of: $0.userId) }.joined(separator: ", "))")
        .accessibilityIdentifier("room-\(room.name)")
    }

    private var faces: some View {
        HStack(spacing: -6) {
            ForEach(people.prefix(3), id: \.userId) { person in
                Avatar(name: chat.name(of: person.userId), url: chat.image(of: person.userId), size: 20)
                    .overlay(Circle().strokeBorder(Theme.bgSecondary, lineWidth: 2).padding(-2))
            }
            if people.count > 3 {
                Text("+\(people.count - 3)")
                    .type(.xs, .medium)
                    .monospacedDigit()
                    .foregroundStyle(Theme.textMuted)
                    .padding(.leading, 10)
            }
        }
    }
}
