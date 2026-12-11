import FluxCall
import FluxChat
import FluxProtocol
import SwiftUI

/// The call's room, as the desktop's call view (VoiceChannelView.tsx, CallHeader.tsx): the room and
/// how many are in it, then its tabs, Voice (the stage of everyone in the call), Streams, Music and
/// Sounds, on the page's ground as the desktop's are. From the call bar's faces and buttons, and the
/// room's sheet. A stream starting brings it to Voice, where the stream takes the stage (unless
/// Streams is open).
struct RoomPanel: View {
    @ObservedObject var media: RoomMedia
    @State private var tab: RoomMedia.Panel
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session

    init(media: RoomMedia, start: RoomMedia.Panel) {
        self.media = media
        _tab = State(initialValue: start)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                RoomGlyph(size: 18)
                Text(roomName)
                    .type(size: 17, leading: 22, .bold)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                // The desktop's header count: "1 person", "3 people".
                PeopleCount(call: session.call)
                Spacer(minLength: 8)
                #if DEBUG
                if let fixture = StageFixture.current, fixture.controls { StageFixtureControls(fixture: fixture) }
                #endif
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
            RoomTabs(tab: tab, streams: streams, select: select)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
            Theme.border.frame(height: 1)
            // A tab's content slides in from the tab's side as the last one leaves the other way.
            ZStack(alignment: .top) {
                Group {
                    switch tab {
                    case .voice:
                        VoiceTab(call: session.call, media: media) { select(.music) }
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
                .id(tab)
                .transition(.tabSwap)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            }
            .clipped()
        }
        .background(Theme.bgPrimary)
        .presentationDetents([.large])
        .presentationBackground(Theme.bgPrimary)
        .presentationCornerRadius(18)
        .presentationDragIndicator(.visible)
        // A stream starting comes to Voice, where it takes the stage (Streams, if open, shows it).
        .onChange(of: streams) { before, now in
            if before == 0, now > 0, tab != .voice, tab != .streams { select(.voice) }
        }
        // The stage's stream full screen, over this sheet: closing it comes back to the stage.
        .fullScreenCover(isPresented: Binding(get: { media.viewing != nil && media.screen != nil }, set: { if !$0 { media.closeViewer() } })) {
            if let screen = media.screen, let member = media.viewing {
                StreamViewer(media: media, screen: screen, pip: media.pip, member: member)
            }
        }
        // A person's menu from the stage (their nickname, a moderator's mute).
        .youActions()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("room-panel")
    }

    private var roomName: String {
        #if DEBUG
        if let fixture = StageFixture.current { return fixture.roomName }
        #endif
        return media.roomId.flatMap { chat.channel($0)?.name } ?? "Room"
    }

    private var streams: Int {
        #if DEBUG
        if let fixture = StageFixture.current { return fixture.sharing.count }
        #endif
        return media.sharers.count
    }

    /// The tab to the right of this one comes in from the right, one to the left from the left.
    private func select(_ option: RoomMedia.Panel) {
        guard option != tab else { return }
        let all = RoomMedia.Panel.allCases
        PaneSide.tab = (all.firstIndex(of: option) ?? 0) > (all.firstIndex(of: tab) ?? 0) ? 1 : -1
        withAnimation(Motion.move) { tab = option }
    }
}

/// "1 person", "3 people": who is in the call, its count rolling as it changes.
private struct PeopleCount: View {
    @ObservedObject var call: CallController

    var body: some View {
        let count = shown
        Text(count == 1 ? "1 person" : "\(count) people")
            .type(.xs)
            .monospacedDigit()
            .foregroundStyle(Theme.textMuted)
            .lineLimit(1)
            .fixedSize()
            .contentTransition(.numericText(value: Double(count)))
            .animation(Motion.enterSmall, value: count)
            .accessibilityIdentifier("room-panel-count")
    }

    private var shown: Int {
        #if DEBUG
        if let fixture = StageFixture.current { return fixture.people.count }
        #endif
        return call.faces.count
    }
}

/// The desktop's SegmentedControl, at a touch's height.
private struct RoomTabs: View {
    let tab: RoomMedia.Panel
    let streams: Int
    let select: (RoomMedia.Panel) -> Void
    @Namespace private var segment

    var body: some View {
        HStack(spacing: 2) {
            ForEach(RoomMedia.Panel.allCases) { option in
                Button { select(option) } label: {
                    HStack(spacing: 6) {
                        Text(option.title).type(.md, .medium)
                        if option == .streams, streams > 0 { Badge(count: streams, tone: .accent).transition(.pop) }
                    }
                    .foregroundStyle(tab == option ? Theme.textPrimary : Theme.textSecondary)
                    .frame(maxWidth: .infinity, minHeight: 36)
                    // The chosen segment's tint slides across to the one tapped.
                    .background {
                        if tab == option {
                            RoundedRectangle(cornerRadius: Theme.radiusMedium - 2).fill(Theme.bgHover)
                                .matchedGeometryEffect(id: "chosen", in: segment)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(tab == option ? .isSelected : [])
                .accessibilityLabel(option == .streams && streams > 0 ? "Streams, \(streams) live" : option.title)
                .accessibilityIdentifier("room-tab-\(option.rawValue)")
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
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
                Avatar(name: chat.displayName(of: sharer.id), url: chat.image(of: sharer.id), size: 36, surface: Theme.bgTertiary)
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
