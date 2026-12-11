import FluxCall
import FluxChat
import FluxProtocol
import SwiftUI

/// The call bar's room line: the room's track playing (the desktop's music strip, NowPlayingBar.tsx)
/// and the way to its streams, music and sounds. A stream someone is sharing says so, with Watch.
struct RoomStrip: View {
    @ObservedObject var media: RoomMedia

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Someone's stream and the room's track each slide down into the card as they start,
            // and back up out of it as they stop (StreamLine, NowPlayingStrip).
            if let screen = media.screen { StreamLine(media: media, screen: screen) }
            NowPlayingStrip(media: media, music: media.music)
            HStack(spacing: 8) {
                StreamsChip(media: media, screen: media.screen)
                chip(.music, .music, "Music")
                chip(.sounds, .inRoom, "Sounds")
            }
        }
    }

    private func chip(_ panel: RoomMedia.Panel, _ icon: Icon, _ label: String) -> some View {
        Button { media.panel = panel } label: {
            RoomChipLabel(icon: icon, label: label)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier("call-\(panel.rawValue)")
    }
}

/// A chip's face: its icon and name on the call card's control tone.
private struct RoomChipLabel: View {
    let icon: Icon
    let label: String
    var count = 0

    var body: some View {
        HStack(spacing: 6) {
            IconView(icon: icon, size: 16)
            Text(label).font(Inter.font(12.5, .semibold))
            if count > 0 { Badge(count: count, tone: .accent).transition(.pop) }
        }
        .foregroundStyle(count > 0 ? Theme.textPrimary : Theme.textSecondary)
        .frame(maxWidth: .infinity, minHeight: 36)
        .background(RoundedRectangle(cornerRadius: 10).fill(CallColors.control))
        .contentShape(Rectangle())
    }
}

private struct StreamsChip: View {
    @ObservedObject var media: RoomMedia
    let screen: ScreenRoom?

    var body: some View {
        if let screen {
            Counted(media: media, screen: screen)
        } else {
            Button { media.panel = .streams } label: { RoomChipLabel(icon: .stream, label: "Streams") }
                .buttonStyle(.plain)
                .accessibilityIdentifier("call-streams")
        }
    }

    private struct Counted: View {
        @ObservedObject var media: RoomMedia
        @ObservedObject var screen: ScreenRoom

        var body: some View {
            let count = screen.sharers.count
            Button { media.panel = .streams } label: { RoomChipLabel(icon: .stream, label: "Streams", count: count) }
                .buttonStyle(.plain)
                .accessibilityLabel(count > 0 ? "Streams, \(count) live" : "Streams")
                .accessibilityIdentifier("call-streams")
        }
    }
}

/// "maya is streaming", with Watch; two or more, how many.
private struct StreamLine: View {
    @ObservedObject var media: RoomMedia
    @ObservedObject var screen: ScreenRoom
    @Environment(ChatStore.self) private var chat

    var body: some View {
        if let first = screen.sharers.first {
            let one = screen.sharers.count == 1
            HStack(spacing: 10) {
                LiveBadge()
                // The desktop's words: whose screen (the pop-out's title), or the Streams tab's count.
                Text(one ? "\(chat.displayName(of: first.id))'s screen" : "Streams, \(screen.sharers.count) live")
                    .font(Inter.font(13, .medium))
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Button {
                    if one { media.watch(first.id) } else { media.panel = .streams }
                } label: {
                    Text("Watch")
                        .font(Inter.font(12.5, .bold))
                        .foregroundStyle(Theme.onAccent)
                        .padding(.horizontal, 14)
                        .frame(height: 30)
                        .background(Capsule().fill(Theme.accent))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(one ? "Watch \(chat.displayName(of: first.id))'s screen" : "Streams, \(screen.sharers.count) live")
                .accessibilityIdentifier("call-watch")
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("call-streaming")
            .transition(.row)
        }
    }
}

/// The room's track under the call: the cover (a pause mark while paused, a spinner while the
/// server gets it ready), the title and artist, who queued or played it and its latest pause or
/// resume, then Play or Pause and Skip. The cover and title open the music.
struct NowPlayingStrip: View {
    @ObservedObject var media: RoomMedia
    @ObservedObject var music: RoomMusicController
    /// What the cover and title open: the room's Music (in the room's sheet, its own tab).
    var open: (() -> Void)?
    @Environment(ChatStore.self) private var chat

    var body: some View {
        if let current = music.current {
            let entry = current.entry
            let said = current.isPaused ? "Paused" : current.loading ? "Getting it ready" : "Now playing"
            HStack(spacing: 10) {
                Button { if let open { open() } else { media.panel = .music } } label: {
                    // The next track slides in from the right as the last goes out to the left.
                    HStack(spacing: 10) {
                        MusicArt(art: entry.art, size: 36, paused: current.isPaused, loading: current.loading)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(entry.title).font(Inter.font(13, .semibold)).foregroundStyle(Theme.textPrimary).lineLimit(1)
                            Text(entry.artist).font(Inter.font(12)).foregroundStyle(Theme.textSecondary).lineLimit(1)
                            Text(MusicText.sentence(MusicText.credits(current, me: music.me.id, compact: true) { chat.displayName(of: $0.userId) }))
                                .font(Inter.font(11))
                                .foregroundStyle(Theme.textMuted)
                                .lineLimit(1)
                                .accessibilityIdentifier("strip-credits")
                        }
                        Spacer(minLength: 4)
                    }
                    .id(entry.id)
                    .transition(.asymmetric(insertion: .slide(.trailing, by: Motion.Travel.pane), removal: .slide(.leading, by: Motion.Travel.pane)))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(said): \(entry.title) by \(entry.artist). Open music")
                .accessibilityIdentifier("call-now-playing")
                Button { current.isPaused ? music.play() : music.pause() } label: {
                    TurningIcon(icon: current.isPaused ? .play : .pause, size: 18)
                }
                .buttonStyle(IconButtonStyle(size: 40))
                .disabled(current.loading)
                .accessibilityLabel(current.isPaused ? "Play" : "Pause")
                .accessibilityIdentifier("strip-play")
                Button { music.skip() } label: { IconView(icon: .skip, size: 18) }
                    .buttonStyle(IconButtonStyle(size: 40))
                    .accessibilityLabel(music.room?.queue.first.map { "Skip to \($0.title)" } ?? "Skip")
                    .accessibilityIdentifier("strip-skip")
            }
            .transition(.row)
        }
    }
}

/// What the room's sheet shows of the room you're in: its streams, each with Watch, and its track.
struct RoomSheetMedia: View {
    let roomId: String
    @ObservedObject var media: RoomMedia
    let close: () -> Void

    var body: some View {
        if media.roomId == roomId {
            VStack(alignment: .leading, spacing: 4) {
                if let screen = media.screen { Sharers(screen: screen, media: media, close: close) }
                NowPlayingStrip(media: media, music: media.music).padding(.horizontal, 16)
            }
            .padding(.bottom, 4)
        }
    }

    /// How much taller the sheet is for it.
    static func extra(_ media: RoomMedia, roomId: String) -> CGFloat {
        guard media.roomId == roomId else { return 0 }
        return CGFloat(media.sharers.count) * 60 + (media.music.current != nil ? 56 : 0)
    }

    private struct Sharers: View {
        @ObservedObject var screen: ScreenRoom
        @ObservedObject var media: RoomMedia
        let close: () -> Void

        var body: some View {
            ForEach(screen.sharers) { sharer in
                StreamRow(sharer: sharer) {
                    close()
                    // After the sheet has gone.
                    media.watch(sharer.id, after: .milliseconds(450))
                }
            }
        }
    }
}

/// The room sheet's height, with what it shows of your room's streams and music.
struct RoomSheetDetents: ViewModifier {
    let base: CGFloat
    let roomId: String
    @ObservedObject var media: RoomMedia
    @ObservedObject var music: RoomMusicController

    func body(content: Self.Content) -> some View {
        content.presentationDetents([.height(base + RoomSheetMedia.extra(media, roomId: roomId))])
    }
}
