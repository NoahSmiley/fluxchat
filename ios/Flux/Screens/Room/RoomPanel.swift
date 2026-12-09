import FluxCall
import FluxChat
import FluxProtocol
import SwiftUI

/// The call's room, beside its voices, as the desktop's call tabs (CallHeader.tsx): Streams, Music
/// and Sounds, from the call bar's buttons and the room's sheet.
struct RoomPanel: View {
    @ObservedObject var media: RoomMedia
    @State private var tab: RoomMedia.Panel
    @Environment(ChatStore.self) private var chat

    init(media: RoomMedia, start: RoomMedia.Panel) {
        self.media = media
        _tab = State(initialValue: start)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                RoomGlyph(size: 18)
                Text(media.roomId.flatMap { chat.channel($0)?.name } ?? "Room")
                    .type(size: 17, leading: 22, .bold)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Button { media.panel = nil } label: {
                    IconView(icon: .close, size: 18)
                }
                .buttonStyle(IconButtonStyle(size: 44))
                .accessibilityLabel("Close")
                .accessibilityIdentifier("room-panel-close")
            }
            .padding(.leading, 16)
            .padding(.trailing, 6)
            .padding(.top, 14)
            RoomTabs(tab: $tab, streams: media.screen?.sharers.count ?? 0)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
            Theme.border.frame(height: 1)
            Group {
                switch tab {
                case .streams:
                    if let screen = media.screen {
                        StreamsTab(media: media, screen: screen)
                    } else {
                        RoomEmpty(title: "No one is sharing", text: "When someone shares their screen, it shows here.")
                    }
                case .music: MusicTab(music: media.music)
                case .sounds: SoundsTab(sounds: media.sounds)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .background(Theme.bgSecondary)
        .presentationDetents([.large])
        .presentationBackground(Theme.bgSecondary)
        .presentationCornerRadius(18)
        .presentationDragIndicator(.visible)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("room-panel")
    }
}

/// The desktop's SegmentedControl, at a touch's height.
private struct RoomTabs: View {
    @Binding var tab: RoomMedia.Panel
    let streams: Int

    var body: some View {
        HStack(spacing: 2) {
            ForEach(RoomMedia.Panel.allCases) { option in
                Button { tab = option } label: {
                    HStack(spacing: 6) {
                        Text(option.title).type(.md, .medium)
                        if option == .streams, streams > 0 { Badge(count: streams, tone: .accent) }
                    }
                    .foregroundStyle(tab == option ? Theme.textPrimary : Theme.textSecondary)
                    .frame(maxWidth: .infinity, minHeight: 36)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusMedium - 2).fill(tab == option ? Theme.bgHover : .clear))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(tab == option ? .isSelected : [])
                .accessibilityLabel(option == .streams && streams > 0 ? "Streams, \(streams) live" : option.title)
                .accessibilityIdentifier("room-tab-\(option.rawValue)")
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
    }
}

/// An empty view's two lines, as the desktop's call-empty.
struct RoomEmpty: View {
    let title: String
    let text: String

    var body: some View {
        VStack(spacing: 6) {
            Text(title).type(.md, .medium).foregroundStyle(Theme.textPrimary)
            Text(text).type(.sm).foregroundStyle(Theme.textSecondary)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 32)
        .padding(.top, 48)
        .frame(maxWidth: .infinity)
    }
}

// MARK: - Streams

/// Who is streaming in the call, a row each: their face, whose screen it is, and Watch.
struct StreamsTab: View {
    @ObservedObject var media: RoomMedia
    @ObservedObject var screen: ScreenRoom
    @Environment(ChatStore.self) private var chat

    var body: some View {
        if screen.sharers.isEmpty {
            VStack(spacing: 0) {
                RoomEmpty(title: "No one is sharing", text: "When someone shares their screen, it shows here.")
                unseen
            }
        } else {
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(screen.sharers) { sharer in
                        StreamRow(sharer: sharer) { media.watch(sharer.id) }
                    }
                    unseen
                }
                .padding(.vertical, 8)
            }
        }
    }

    /// Streams the phone won't show, and why: in clear, or not decrypting with the call's keys.
    @ViewBuilder private var unseen: some View {
        let clear = screen.refused.sorted().map { chat.displayName(of: $0) }
        let broken = screen.unreadable.sorted().map { chat.displayName(of: $0) }
        if !clear.isEmpty || !broken.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                if !broken.isEmpty {
                    Text("\(broken.joined(separator: ", ")): screen can't be decrypted right now.")
                }
                if !clear.isEmpty {
                    Text("\(clear.joined(separator: ", ")): screen isn't encrypted, so it isn't shown.")
                }
            }
            .type(.sm)
            .foregroundStyle(Theme.textMuted)
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("streams-unseen")
        }
    }
}

/// One stream: whose, with Watch.
struct StreamRow: View {
    let sharer: StreamSharer
    let watch: () -> Void
    @Environment(ChatStore.self) private var chat

    var body: some View {
        Button(action: watch) {
            HStack(spacing: 12) {
                Avatar(name: chat.displayName(of: sharer.id), url: chat.image(of: sharer.id), size: 36, surface: Theme.bgSecondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(chat.displayName(of: sharer.id))'s screen")
                        .type(.md, .semibold)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(1)
                    LiveBadge()
                }
                Spacer(minLength: 8)
                Text("Watch")
                    .type(size: 13, leading: 16, .bold)
                    .foregroundStyle(Theme.onAccent)
                    .padding(.horizontal, 14)
                    .frame(height: 32)
                    .background(Capsule().fill(Theme.accent))
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 60)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Watch \(chat.displayName(of: sharer.id))'s screen")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("watch-\(sharer.id)")
    }
}
