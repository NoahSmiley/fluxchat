import FluxCall
import FluxChat
import FluxProtocol
import SwiftUI

/// The room's music, as the desktop's music panel (MusicPanel.tsx): what plays for everyone, one
/// search over the library and YouTube, and the queue.
struct MusicTab: View {
    @ObservedObject var music: RoomMusicController

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                // The track playing slides down into the idle line's place as music starts, and
                // back up out of it as the room falls quiet.
                if let current = music.current {
                    MusicNowPlaying(music: music, current: current)
                        .transition(.row)
                } else {
                    HStack(spacing: 12) {
                        IconView(icon: .music, size: 22)
                            .foregroundStyle(Theme.textMuted)
                            .frame(width: 56, height: 56)
                            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.modifierHover))
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Nothing playing").type(.md, .semibold).foregroundStyle(Theme.textPrimary)
                            Text("Search to play something for the room.").type(.sm).foregroundStyle(Theme.textSecondary)
                        }
                    }
                    .padding(16)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("music-idle")
                    .transition(.row)
                }
                MusicSearch(music: music)
                MusicQueue(music: music)
            }
            .padding(.bottom, 24)
        }
        .scrollDismissesKeyboard(.interactively)
    }
}

// MARK: - Now playing

struct MusicNowPlaying: View {
    @ObservedObject var music: RoomMusicController
    let current: MusicCurrent
    @Environment(Session.self) private var session
    @Environment(ChatStore.self) private var chat
    @State private var scrub: Double?
    @State private var asking = false

    var body: some View {
        let entry = current.entry
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 14) {
                MusicArt(art: entry.art, size: 96, paused: current.isPaused, loading: current.loading)
                VStack(alignment: .leading, spacing: 3) {
                    Text(entry.title)
                        .type(.xl, .semibold)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(2)
                        .accessibilityIdentifier("music-title")
                    Text(entry.album.map { "\(entry.artist) · \($0)" } ?? entry.artist)
                        .type(.sm)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(2)
                    Text(MusicText.sentence(MusicText.credits(current, me: music.me.id, name: name)))
                        .type(.xs)
                        .foregroundStyle(Theme.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("music-credits")
                    quality.padding(.top, 2)
                }
            }
            if let notice = music.room?.notice {
                Text(notice.text).type(.sm).foregroundStyle(Theme.textSecondary).accessibilityIdentifier("music-notice")
            }
            if music.playback.unplayable {
                Text("This phone can't play this track's audio. Everyone else in the room hears it.")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("music-unplayable")
            }
            progress
            controls
            if music.mayRequest, entry.isYouTube { askForAlbum(entry.id) }
            if let error = music.error {
                Text(error).type(.sm).foregroundStyle(Theme.danger).accessibilityIdentifier("music-error")
            }
        }
        .padding(16)
    }

    private func name(_ who: MusicBy) -> String {
        chat.displayName(of: who.userId)
    }

    /// What you hear, quietly: "Opus 256", "Lossless", "MP3 320", or YouTube; when you chose
    /// lossless and hear Opus, why.
    @ViewBuilder private var quality: some View {
        let entry = current.entry
        if entry.isYouTube {
            HStack(spacing: 4) {
                YouTubeGlyph().frame(width: 12, height: 12)
                Text("YouTube")
            }
            .type(.xs, .medium)
            .foregroundStyle(Theme.textMuted)
        } else if let label = MusicText.streamLabel(codec: music.playback.codec, lossless: music.playback.lossless, bitrate: music.playback.bitrate) {
            HStack(spacing: 8) {
                Text(MusicText.opusReason(music.playback.reason).map { "\(label) · \($0)" } ?? label)
                    .type(.xs, .medium)
                    .foregroundStyle(Theme.textMuted)
                    .accessibilityIdentifier("music-quality")
                if music.playback.reason == "connection" {
                    Button("Try lossless") { music.retryLossless() }
                        .type(.xs, .semibold)
                        .foregroundStyle(Theme.accent)
                }
            }
        }
    }

    private var progress: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { _ in
            let duration = Double(max(current.entry.durationMs, 1))
            let position = scrub ?? MusicSync.shownPosition(current, serverTime: music.serverNow)
            VStack(spacing: 4) {
                Slider(value: Binding(get: { position }, set: { scrub = $0 }), in: 0...duration, step: 1000) { editing in
                    if !editing, let scrub {
                        music.seek(scrub)
                        self.scrub = nil
                    }
                }
                .tint(Theme.accent)
                .disabled(current.loading)
                .accessibilityLabel("Position")
                .accessibilityValue(MusicText.time(position))
                .accessibilityIdentifier("music-position")
                HStack {
                    if current.loading {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini).tint(Theme.textMuted)
                            Text(current.entry.isYouTube ? "Getting it from YouTube" : "Getting it ready")
                        }
                    } else {
                        Text(MusicText.time(position)).monospacedDigit()
                    }
                    Spacer()
                    Text(MusicText.time(duration)).monospacedDigit()
                }
                .type(.xs)
                .foregroundStyle(Theme.textMuted)
            }
        }
    }

    private var controls: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                Button { current.isPaused ? music.play() : music.pause() } label: {
                    IconView(icon: current.isPaused ? .play : .pause, size: 22)
                        .foregroundStyle(Theme.onAccent)
                        .frame(width: 52, height: 52)
                        .background(Circle().fill(Theme.accent))
                }
                .buttonStyle(.plain)
                .disabled(current.loading)
                .opacity(current.loading ? 0.5 : 1)
                .accessibilityLabel(current.isPaused ? "Play" : "Pause")
                .accessibilityIdentifier("music-play")
                Button { music.skip() } label: {
                    IconView(icon: .skip, size: 22)
                }
                .buttonStyle(IconButtonStyle(size: 48))
                .accessibilityLabel(music.room?.queue.first.map { "Skip to \($0.title)" } ?? "Skip")
                .accessibilityIdentifier("music-skip")
                Spacer(minLength: 8)
                MusicVolume(music: music)
            }
            Toggle(isOn: $music.lossless) {
                Text("Lossless").type(.sm, .medium).foregroundStyle(Theme.textSecondary)
            }
            .tint(Theme.accent)
            .accessibilityIdentifier("music-lossless")
        }
    }

    private func askForAlbum(_ entryId: String) -> some View {
        Group {
            if let answer = music.requested[entryId] {
                Text(answer).type(.sm).foregroundStyle(Theme.textSecondary)
            } else {
                Button {
                    asking = true
                    Task {
                        await music.requestAlbum(entryId)
                        asking = false
                    }
                } label: {
                    if asking { ProgressView().controlSize(.small) } else { Text("Ask for this album") }
                }
                .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
            }
        }
    }
}

/// The music's volume: mute and a slider, the slider the square root of the volume (loudness is
/// about quadratic), as the desktop's.
struct MusicVolume: View {
    @ObservedObject var music: RoomMusicController

    var body: some View {
        HStack(spacing: 4) {
            Button { music.volume = music.volume == 0 ? 0.5 : 0 } label: {
                IconView(icon: music.volume == 0 ? .volumeOff : .volumeLow, size: 20)
            }
            .buttonStyle(IconButtonStyle(size: 44))
            .accessibilityLabel(music.volume == 0 ? "Unmute music" : "Mute music")
            Slider(value: Binding(get: { music.volume.squareRoot() }, set: { music.volume = $0 * $0 }), in: 0...1)
                .tint(Theme.accent)
                .frame(width: 120)
                .accessibilityLabel("Music volume")
                .accessibilityIdentifier("music-volume")
        }
    }
}

/// A cover, square and rounded, holding a pause mark while the room's track is paused and a
/// spinner while the server gets it ready.
struct MusicArt: View {
    let art: String?
    var size: CGFloat
    var paused = false
    var loading = false
    @Environment(Session.self) private var session

    var body: some View {
        let pixels = Int(size * UIScreen.main.scale)
        ZStack {
            RoundedRectangle(cornerRadius: size > 60 ? Theme.radius : Theme.radiusSmall).fill(Theme.modifierHover)
            if let url = session.api.musicArt(art, pixels: pixels) {
                RemoteImage(url: url, maxPixel: CGFloat(pixels)) { Color.clear }
                    // A new track's cover, not the last one's kept in the view's state.
                    .id(url)
                    .frame(width: size, height: size)
                    .clipShape(RoundedRectangle(cornerRadius: size > 60 ? Theme.radius : Theme.radiusSmall))
            } else {
                IconView(icon: .music, size: size * 0.4).foregroundStyle(Theme.textMuted)
            }
            if paused || loading {
                RoundedRectangle(cornerRadius: size > 60 ? Theme.radius : Theme.radiusSmall).fill(Color.black.opacity(0.45))
                if loading {
                    ProgressView().controlSize(.small).tint(Theme.textPrimary)
                } else {
                    IconView(icon: .pause, size: size * 0.4).foregroundStyle(Theme.textPrimary)
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// MARK: - Search

/// One search over the library and YouTube: the library's tracks first, marked when lossless, then
/// YouTube's videos, each with Play now and Add.
struct MusicSearch: View {
    @ObservedObject var music: RoomMusicController
    @FocusState private var focused: Bool

    var body: some View {
        let searched = !music.query.trimmingCharacters(in: .whitespaces).isEmpty
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                IconView(icon: .search, size: 16).foregroundStyle(Theme.textMuted)
                TextField("", text: Binding(get: { music.query }, set: { music.setQuery($0) }),
                          prompt: Text("Search the library and YouTube, or paste a link").foregroundStyle(Theme.textMuted))
                    .type(.md)
                    .foregroundStyle(Theme.textPrimary)
                    .focused($focused)
                    .submitLabel(.search)
                    .onSubmit { music.searchNow() }
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .accessibilityIdentifier("music-search")
                if searched {
                    Button { music.setQuery("") } label: { IconView(icon: .close, size: 14) }
                        .buttonStyle(IconButtonStyle(size: 32))
                        .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 44)
            .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(focused ? Theme.accentLine : Theme.border))
            .padding(.horizontal, 16)
            .padding(.top, 4)
            if searched, music.libraryStatus != "off" { library }
            if searched { youtube }
        }
    }

    @ViewBuilder private var library: some View {
        SectionLabel(title: "In the library").padding(.top, 10)
        switch music.libraryStatus {
        case "loading":
            status("Loading the library\u{2026}", spinner: true)
        case "unavailable":
            status("The library isn't answering")
        default:
            if music.library.isEmpty {
                status("Not in the library")
            } else {
                ForEach(music.library) { track in
                    MusicResultRow(art: track.art, name: track.title,
                              detail: [track.artist, track.album, track.durationMs.map { MusicText.time(Double($0)) }].compactMap { $0 }.joined(separator: " · "),
                              lossless: track.quality.lossless, id: "library-\(track.id)") {
                        pick("library", track.id, now: true)
                    } add: {
                        pick("library", track.id, now: false)
                    }
                }
            }
        }
    }

    @ViewBuilder private var youtube: some View {
        SectionLabel(title: "YouTube").padding(.top, 10)
        if music.youtubeSearching, music.youtube.isEmpty {
            status("Searching YouTube", spinner: true)
        } else if let error = music.youtubeError {
            status(error)
        } else {
            ForEach(music.youtube) { video in
                MusicResultRow(art: video.thumbnail, name: video.title,
                          detail: [video.channel, video.durationMs.map { MusicText.time(Double($0)) }].compactMap { $0 }.joined(separator: " · "),
                          lossless: false, id: "youtube-\(video.id)") {
                    pick("youtube", video.id, now: true)
                } add: {
                    pick("youtube", video.id, now: false)
                }
            }
        }
    }

    /// Plays or queues a result; the keyboard steps aside so the player and the queue show.
    private func pick(_ source: String, _ id: String, now: Bool) {
        focused = false
        music.add(source, id: id, playNow: now)
    }

    private func status(_ text: String, spinner: Bool = false) -> some View {
        HStack(spacing: 8) {
            if spinner { ProgressView().controlSize(.small).tint(Theme.textMuted) }
            Text(text).type(.sm).foregroundStyle(Theme.textMuted)
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 36)
    }
}

/// A result: art, title, a detail line, and Play now and Add.
private struct MusicResultRow: View {
    let art: String?
    let name: String
    let detail: String
    let lossless: Bool
    let id: String
    let play: () -> Void
    let add: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            MusicArt(art: art, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).type(.md, .medium).foregroundStyle(Theme.textPrimary).lineLimit(1)
                Text(detail).type(.xs).foregroundStyle(Theme.textMuted).lineLimit(1)
            }
            Spacer(minLength: 4)
            if lossless { Badge(label: "Lossless") }
            Button(action: play) { IconView(icon: .play, size: 18) }
                .buttonStyle(IconButtonStyle(size: 44))
                .accessibilityLabel("Play \(name) now")
                .accessibilityIdentifier("play-\(id)")
            Button(action: add) { IconView(icon: .plus, size: 18) }
                .buttonStyle(IconButtonStyle(size: 44))
                .accessibilityLabel("Add \(name) to the queue")
                .accessibilityIdentifier("add-\(id)")
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(minHeight: 56)
    }
}

// MARK: - The queue

/// Up next: everyone's additions in order, each with where it plays from and who added it.
struct MusicQueue: View {
    @ObservedObject var music: RoomMusicController

    var body: some View {
        let queue = music.room?.queue ?? []
        VStack(alignment: .leading, spacing: 0) {
            SectionLabel(title: "Up next  \(queue.count)").padding(.top, 14)
            if queue.isEmpty {
                Text(music.current != nil ? "Nothing queued. Search to add tracks." : "Tracks you add appear here.")
                    .type(.sm)
                    .foregroundStyle(Theme.textMuted)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 36)
                    .accessibilityIdentifier("music-queue-empty")
            }
            // Made by the row's own init, not a closure of this body: SwiftUI may make a list's
            // items on its render thread while something animates (ChannelList.swift).
            ForEach(queue.map { QueueRow.Item(entry: $0, mine: $0.addedBy == music.me.id, remove: { music.remove($0) }) },
                    content: QueueRow.init)
        }
        // A track added slides down into place at the foot; one played or removed slides back up
        // as the rest close over it.
        .animation(Motion.move, value: queue.map(\.id))
    }
}

/// A track waiting: its art, title, artist and who added it, and a way to take it out.
private struct QueueRow: View {
    struct Item: Identifiable {
        let entry: MusicEntry
        let mine: Bool
        let remove: @MainActor (String) -> Void
        var id: String { entry.id }
    }

    let item: Item
    @Environment(ChatStore.self) private var chat

    nonisolated init(_ item: Item) {
        self.item = item
    }

    var body: some View {
        let entry = item.entry
        HStack(spacing: 10) {
            MusicArt(art: entry.art, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.title).type(.md, .medium).foregroundStyle(Theme.textPrimary).lineLimit(1)
                Text("\(entry.artist) · added by \(item.mine ? "you" : chat.displayName(of: entry.addedBy))")
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            if entry.isYouTube {
                YouTubeGlyph().frame(width: 14, height: 14).foregroundStyle(Theme.textMuted).accessibilityLabel("YouTube")
            } else if entry.quality?.lossless == true {
                Badge(label: "Lossless")
            }
            Button { item.remove(entry.id) } label: { IconView(icon: .close, size: 16) }
                .buttonStyle(IconButtonStyle(size: 44))
                .accessibilityLabel("Remove \(entry.title)")
                .accessibilityIdentifier("remove-\(entry.id)")
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(minHeight: 56)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("queue-\(entry.id)")
        .transition(.row)
    }
}
