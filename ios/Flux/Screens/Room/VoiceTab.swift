import FluxCall
import FluxChat
import SwiftUI

/// The room sheet's Voice tab, as the desktop's (VoiceChannelView.tsx): the stage of everyone in
/// the call (Stage.swift), with the room's stream on it while someone shares, and the room's track
/// under it. Someone's card opens over the sheet; their stream, full screen over it.
struct VoiceTab: View {
    @ObservedObject var call: CallController
    @ObservedObject var media: RoomMedia
    /// The track's cover and title open the Music tab.
    let openMusic: () -> Void
    @State private var actions = StageActions()
    @State private var person: String?

    var body: some View {
        content
            .sheet(item: Binding(get: { person.map(PersonID.init) }, set: { person = $0?.id })) { person in
                ProfileSheet(userId: person.id)
            }
    }

    @ViewBuilder private var content: some View {
        #if DEBUG
        if let fixture = StageFixture.current {
            FixtureStage(fixture: fixture, actions: actions, person: $person)
        } else {
            live
        }
        #else
        live
        #endif
    }

    private var live: some View {
        let sharing = Set(media.sharers.map(\.id))
        let people = call.faces.map { face in
            StagePerson(id: face.id, name: face.name, image: face.image, isSelf: face.id == call.selfId, talking: face.talking,
                        muted: face.muted, deafened: face.deafened, moderated: face.moderated, connecting: face.connecting,
                        streaming: sharing.contains(face.id),
                        // Yourself, and someone not in the call's room yet, have no volume.
                        volume: face.id == call.selfId || face.connecting ? nil : call.volumes[face.id] ?? 1)
        }
        let staged = media.stageStream
        wire()
        return VStack(spacing: 0) {
            VoiceStage(people: people, streamId: staged, actions: actions) {
                if let staged, let screen = media.screen {
                    StageStreamTile(media: media, screen: screen, member: staged)
                }
            }
            StageMusic(media: media, music: media.music, open: openMusic)
        }
        // The stage's stream is watched while the stage is on screen.
        .onAppear { if let staged { media.showOnStage(staged) } }
        .onChange(of: staged) { _, member in
            if let member { media.showOnStage(member) } else { media.leaveStage() }
        }
        .onDisappear { media.leaveStage() }
    }

    /// What the faces do, told again each time (the actions object stays the same).
    private func wire() {
        let controller = call
        let media = media
        actions.setVolume = { id, volume in controller.setVolume(volume, for: id) }
        actions.profile = { [$person] id in $person.wrappedValue = id }
        actions.watch = { id in withAnimation(Motion.move) { media.staged = id } }
    }
}

/// The stream on the stage: its picture once it decrypts, else what it's doing; a tap shows it
/// full screen over the sheet. While that's open the picture is the viewer's, and comes back after.
struct StageStreamTile: View {
    @ObservedObject var media: RoomMedia
    @ObservedObject var screen: ScreenRoom
    let member: String
    @Environment(ChatStore.self) private var chat

    var body: some View {
        let watched = screen.watched?.member == member ? screen.watched : nil
        let name = chat.displayName(of: member)
        let aspect: CGFloat = if let watched, watched.width > 0, watched.height > 0 { CGFloat(watched.width) / CGFloat(watched.height) } else { 16 / 9 }
        StageStreamFrame(name: name, aspect: aspect, notice: Self.notice(watched?.phase, name: name), starting: watched == nil || watched?.phase == .starting,
                         open: { media.viewStage() }) {
            StreamVideoView(layer: watched == nil || media.viewing != nil ? nil : screen.renderer?.layer)
        }
    }

    /// The viewer's words (StreamViewer.swift) for a stream that isn't simply playing.
    static func notice(_ phase: WatchedStream.Phase?, name: String) -> String? {
        switch phase {
        case .playing?: nil
        case .unreadable?: "\(name): screen can't be decrypted right now."
        case .ended?: "Screen share ended"
        case .starting?, nil: "Waiting for a screen share"
        }
    }
}

/// The room's track under the stage, as the desktop's strip under its stage (call-strip): on the
/// strip's ground, in its hairline.
struct StageMusic: View {
    @ObservedObject var media: RoomMedia
    @ObservedObject var music: RoomMusicController
    let open: () -> Void

    var body: some View {
        if music.current != nil {
            NowPlayingStrip(media: media, music: music, open: open)
                .stageStrip()
        }
    }
}

extension View {
    /// A strip under the stage: on the strip's ground, in its hairline, rising into place.
    func stageStrip() -> some View {
        padding(.leading, 8)
            .padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgSecondary))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
            .padding(.horizontal, StageGeometry.edge)
            .padding(.bottom, 12)
            .transition(.slide(.bottom))
    }
}
