import Foundation
import Testing
@testable import FluxCall
@testable import FluxProtocol

/// A room's streams, music and soundboard as the phone reads them: the desktop's rules
/// (src/stores/voice/stream-identity.ts, src/stores/music/sync.ts and clock.ts,
/// src/components/music/format.ts, SoundboardPanel.tsx) with the desktop's own cases.
@Suite struct RoomMediaTests {
    // MARK: The server's words

    /// `music_state` as crates/server/src/music/mod.rs (`RoomView`) writes it.
    static let musicState = #"""
    {"type":"music_state","channelId":"c1","state":{"current":{"entry":{"id":"e1","source":"library","sourceId":"t1",
    "title":"Harder, Better, Faster, Stronger","artist":"Daft Punk","album":"Discovery","durationMs":224000,
    "quality":{"codec":"flac","lossless":true,"bitDepth":16,"sampleRate":44100,"channels":2},"image":"img1","size":2000000,
    "gain":-9.5,"albumGain":-7.0,"albumId":"al1","addedBy":"u1","addedByName":"maya","art":"http://s/api/music/art/img1"},
    "startedAt":1700000000000,"pausedAt":null,"loading":false,"startedBy":{"userId":"u2","username":"tim"},
    "toggled":{"paused":false,"by":{"userId":"u2","username":"tim"}}},
    "queue":[{"id":"e2","source":"youtube","sourceId":"dQw4w9WgXcQ","title":"Song","artist":"Band","durationMs":200000,
    "addedBy":"u2","addedByName":"tim"}],"serverTime":1700000001000,"requests":false,"library":true,"share":false}}
    """#

    @Test func musicStateReads() throws {
        guard case .room(.musicState(let channel, let room)) = ServerEvent.decode(Self.musicState) else {
            Issue.record("not a music state")
            return
        }
        #expect(channel == "c1")
        let current = try #require(room.current)
        #expect(current.entry.title == "Harder, Better, Faster, Stronger" && current.entry.durationMs == 224_000)
        #expect(current.entry.quality?.lossless == true && current.entry.albumGain == -7)
        #expect(current.startedAt == 1_700_000_000_000 && current.pausedAt == nil && !current.isPaused)
        #expect(current.startedBy?.username == "tim" && current.toggled?.paused == false)
        #expect(room.queue.map(\.id) == ["e2"] && room.queue[0].isYouTube && room.queue[0].art == nil)
        #expect(room.library && !room.share && room.serverTime == 1_700_000_001_000)
    }

    /// A started track as a real server sent it (the room test's library), with every field it has.
    @Test func aStartedTrackReads() throws {
        let text = #"""
        {"type":"music_state","channelId":"c","state":{"current": {"entry": {"id": "2f24a68e-1fbf-4630-ba31-e09b68920d1e", "source": "library", "sourceId": "trk-a", "title": "Harbor Lights", "artist": "Test Band", "album": "Tones", "durationMs": 60000, "quality": {"codec": "flac", "lossless": true, "bitDepth": 16, "sampleRate": 44100, "channels": 2, "bitrate": 100999}, "image": "album-trk-a", "size": 757495, "gain": -3, "albumId": "album-trk-a", "addedBy": "f43884b0-4f87-4b2a-91d7-73c043b85743", "addedByName": "dana", "art": "http://127.0.0.1:5280/api/music/art/album-trk-a"}, "startedAt": 1796847283847, "pausedAt": null, "loading": false, "startedBy": {"userId": "f43884b0-4f87-4b2a-91d7-73c043b85743", "username": "dana"}}, "queue": [], "serverTime": 1796847286368, "requests": false, "library": true, "share": false}}
        """#
        guard case .room(.musicState(_, let room)) = ServerEvent.decode(text) else {
            Issue.record("not a music state")
            return
        }
        #expect(room.current?.startedAt == 1_796_847_283_847 && room.current?.loading == false)
    }

    @Test func aRoomWithNothingPlayingReads() throws {
        let room = try JSONDecoder().decode(RoomMusic.self, from: Data(#"{"current":null,"queue":[],"serverTime":5,"requests":false,"library":false,"share":true}"#.utf8))
        #expect(room.current == nil && room.queue.isEmpty && room.share)
        // A pause Flux made, and a track still being fetched.
        let paused = try JSONDecoder().decode(MusicCurrent.self, from: Data(#"""
        {"entry":{"id":"e","source":"youtube","sourceId":"x","title":"t","artist":"a","durationMs":1000,"addedBy":"u","addedByName":"n"},
        "startedAt":null,"pausedAt":4000,"loading":false,"toggled":{"paused":true}}
        """#.utf8))
        #expect(paused.isPaused && paused.toggled?.by == nil)
    }

    @Test func soundboardPlayReads() {
        let text = #"{"type":"soundboard_play","channelId":"c","soundId":"s","audioAttachmentId":"a","audioFilename":"airhorn.mp3","volume":0.8,"username":"maya"}"#
        #expect(ServerEvent.decode(text) == .room(.soundboardPlay(channelId: "c", soundId: "s", audioAttachmentId: "a",
                                                                   audioFilename: "airhorn.mp3", volume: 0.8, username: "maya")))
    }

    @Test func playSoundIsTheServersMessage() throws {
        #expect(try ClientEvent.playSound(channelId: "c", soundId: "s").json() == #"{"channelId":"c","soundId":"s","type":"play_sound"}"#)
    }

    @Test func theVoiceTokenCarriesTheScreenRoom() throws {
        let token = try JSONDecoder().decode(VoiceToken.self, from: Data(#"{"token":"t","url":"ws://a","screenToken":"s","screenUrl":"ws://b"}"#.utf8))
        #expect(token.screenToken == "s" && token.screenUrl == "ws://b")
        let older = try JSONDecoder().decode(VoiceToken.self, from: Data(#"{"token":"t","url":"ws://a"}"#.utf8))
        #expect(older.screenToken == nil)
    }

    // MARK: Who is who in the screen room

    @Test func screenIdentitiesAreTheirMembers() {
        #expect(ScreenIdentity.stream("u1") == "u1-stream")
        #expect(ScreenIdentity.member(of: "u1-stream") == "u1")
        #expect(ScreenIdentity.member(of: "u1-viewer") == "u1")
        #expect(ScreenIdentity.member(of: "u1") == "u1")
        // A bare suffix is nobody's stream.
        #expect(!ScreenIdentity.isStream("-stream") && ScreenIdentity.member(of: "-stream") == "-stream")
        #expect(ScreenIdentity.keyIdentities("u1") == ["u1", "u1-stream"])
        #expect(ScreenIdentity.formatWatching(["b", "a", "b"]) == "a,b")
        #expect(ScreenIdentity.parseWatching(" a, b ,,") == ["a", "b"])
        #expect(ScreenIdentity.formatDecoders(["h264", "hevc"]) == "hevc,h264")
    }

    // MARK: Following the room's timeline

    @Test func theRoomsPositionIsServerTimeSinceItsStart() {
        let entry = MusicEntry(id: "e", title: "t", artist: "a", durationMs: 10_000, addedBy: "u", addedByName: "n")
        let playing = MusicCurrent(entry: entry, startedAt: 1_000, pausedAt: nil)
        #expect(MusicSync.roomPosition(playing, serverTime: 4_500) == 3_500)
        #expect(MusicSync.roomPosition(MusicCurrent(entry: entry, startedAt: nil, pausedAt: 2_000), serverTime: 9_000) == nil)
        #expect(MusicSync.roomPosition(MusicCurrent(entry: entry, startedAt: 1_000, pausedAt: nil, loading: true), serverTime: 9_000) == nil)
        #expect(MusicSync.shownPosition(MusicCurrent(entry: entry, startedAt: nil, pausedAt: 2_000), serverTime: 9_000) == 2_000)
        #expect(MusicSync.shownPosition(playing, serverTime: 99_000) == 10_000)
    }

    /// src/stores/music/__tests__: far off jumps, a little off nudges the rate, close is left alone.
    @Test func corrections() {
        #expect(MusicSync.correction(driftMs: 400, correcting: false) == .init(seek: true, rate: 1, correcting: true))
        #expect(MusicSync.correction(driftMs: -301, correcting: false).seek)
        // A thousandth of the gap per ms: 25 ms ahead plays 2.5% slower.
        let ahead = MusicSync.correction(driftMs: 25, correcting: false)
        #expect(!ahead.seek && abs(ahead.rate - 0.975) < 1e-9 && ahead.correcting)
        // At most 3%.
        #expect(abs(MusicSync.correction(driftMs: -200, correcting: false).rate - 1.03) < 1e-9)
        #expect(MusicSync.correction(driftMs: 15, correcting: false) == .init(seek: false, rate: 1, correcting: false))
        // Once correcting, it goes on down to 8 ms.
        #expect(MusicSync.correction(driftMs: 15, correcting: true).correcting)
        #expect(!MusicSync.correction(driftMs: 5, correcting: true).correcting)
        #expect(MusicSync.median([3, 1, 2]) == 2 && MusicSync.median([1, 2, 3, 10]) == 2.5)
    }

    @Test func aConnectionThatCantKeepUp() {
        let fine = Array(repeating: MusicSync.Check(moved: true, fed: true), count: 50)
        #expect(!MusicSync.cantKeepUp(fine, perSecond: 5))
        var starved = fine
        for i in 0..<10 { starved[i] = .init(moved: false, fed: true) }
        #expect(MusicSync.cantKeepUp(starved, perSecond: 5))
        // Standing still with nothing coming is the connection gone, not slow.
        var gone = fine
        for i in 0..<10 { gone[i] = .init(moved: false, fed: false) }
        #expect(!MusicSync.cantKeepUp(gone, perSecond: 5))
        // Under ten seconds says nothing.
        #expect(!MusicSync.cantKeepUp(Array(starved.prefix(40)), perSecond: 5))
    }

    @Test func volumeMatchingGainsAsTheServerSendsThem() {
        let a = MusicEntry(id: "a", title: "t", artist: "x", durationMs: 1, addedBy: "u", addedByName: "n", gain: -6, albumGain: -3, albumId: "al")
        let b = MusicEntry(id: "b", title: "t", artist: "x", durationMs: 1, addedBy: "u", addedByName: "n", gain: 4, albumId: "al")
        let loud = MusicEntry(id: "c", title: "t", artist: "x", durationMs: 1, addedBy: "u", addedByName: "n", gain: 52)
        #expect(abs(MusicSync.gainFactor(a, before: nil, after: nil, peakSafe: true) - pow(10, -6.0 / 20)) < 1e-9)
        // Beside a track of its album, the album's gain.
        #expect(abs(MusicSync.gainFactor(a, before: b, after: nil, peakSafe: true) - pow(10, -3.0 / 20)) < 1e-9)
        // Turned up as far as the server found its peak allows, never past +12 dB.
        #expect(abs(MusicSync.gainFactor(b, before: nil, after: nil, peakSafe: true) - pow(10, 4.0 / 20)) < 1e-9)
        #expect(abs(MusicSync.gainFactor(loud, before: nil, after: nil, peakSafe: true) - pow(10, 12.0 / 20)) < 1e-9)
        // An older server's gains only ever turn a track down.
        #expect(MusicSync.gainFactor(b, before: nil, after: nil, peakSafe: false) == 1)
    }

    @Test func aRoomSaysItsGainsArePeakSafe() throws {
        let decoder = JSONDecoder()
        let now = try decoder.decode(RoomMusic.self, from: Data(#"{"current":null,"queue":[],"serverTime":5,"requests":false,"library":true,"share":false,"peakSafeGains":true}"#.utf8))
        let before = try decoder.decode(RoomMusic.self, from: Data(#"{"current":null,"queue":[],"serverTime":5,"requests":false,"library":true,"share":false}"#.utf8))
        #expect(now.peakSafeGains && !before.peakSafeGains)
    }

    @Test func theClockKeepsTheQuickestSample() {
        #expect(MusicClock.offset(sentAt: 1_000, serverTime: 1_600, roundTripMs: 200) == 500)
        var clock = MusicClock()
        #expect(clock.due())
        clock.take([(sentAt: 0, serverTime: 900, roundTripMs: 400), (sentAt: 0, serverTime: 560, roundTripMs: 20), (sentAt: 0, serverTime: 700, roundTripMs: 90)])
        #expect(clock.offsetMs == 550 && clock.roundTripMs == 20 && !clock.due())
        #expect(clock.due(at: Date().addingTimeInterval(61)))
    }

    // MARK: The desktop's words

    @Test func credits() {
        let entry = MusicEntry(id: "e", title: "t", artist: "a", durationMs: 1, addedBy: "maya-id", addedByName: "maya")
        let maya = MusicBy(userId: "maya-id", username: "maya")
        let tim = MusicBy(userId: "tim-id", username: "tim")
        let ana = MusicBy(userId: "ana-id", username: "ana")
        #expect(MusicText.credits(MusicCurrent(entry: entry, startedAt: 1, pausedAt: nil), me: nil) == ["added by maya"])
        #expect(MusicText.credits(MusicCurrent(entry: entry, startedAt: 1, pausedAt: nil, startedBy: maya), me: nil) == ["played by maya"])
        #expect(MusicText.credits(MusicCurrent(entry: entry, startedAt: 1, pausedAt: nil, startedBy: maya), me: "maya-id") == ["played by you"])
        let busy = MusicCurrent(entry: entry, startedAt: nil, pausedAt: 5, startedBy: tim, toggled: .init(paused: true, by: ana))
        #expect(MusicText.credits(busy, me: "tim-id") == ["added by maya", "started by you"])
        #expect(MusicText.credits(busy, me: nil, compact: true) == ["added by maya", "started by tim"])
        #expect(MusicText.sentence(MusicText.credits(busy, me: nil, compact: true)) == "Added by maya · started by tim")
        // Flux's own pause names nobody.
        #expect(MusicText.credits(MusicCurrent(entry: entry, startedAt: nil, pausedAt: 5, toggled: .init(paused: true, by: nil)), me: nil) == ["added by maya"])
    }

    @Test func qualities() {
        #expect(MusicText.time(187_400) == "3:07" && MusicText.time(-5) == "0:00")
        #expect(MusicText.fileQuality(AudioQuality(codec: "flac", lossless: true, bitDepth: 24, sampleRate: 96_000)) == "FLAC · 24-bit · 96 kHz")
        #expect(MusicText.fileQuality(AudioQuality(codec: "flac", lossless: true, bitDepth: 16, sampleRate: 44_100)) == "FLAC · 16-bit · 44.1 kHz")
        #expect(MusicText.fileQuality(AudioQuality(codec: "mp3", lossless: false, bitrate: 320_000)) == "MP3 · 320 kbps")
        #expect(MusicText.streamLabel(codec: "opus", lossless: false, bitrate: 256_000) == "Opus 256")
        #expect(MusicText.streamLabel(codec: "flac", lossless: true, bitrate: 900_000) == "Lossless")
        #expect(MusicText.streamLabel(codec: "mp3", lossless: false, bitrate: 320_000) == "MP3 320")
        #expect(MusicText.opusReason("share") == "screen share on" && MusicText.opusReason(nil) == nil)
    }

    @Test func soundboardGroups() {
        func sound(_ name: String, by user: String, _ username: String, favorite: Bool = false) -> SoundboardSound {
            SoundboardSound(id: name, serverId: "s", name: name, emoji: nil, audioAttachmentId: "a", audioFilename: "f",
                            volume: 1, createdBy: user, creatorUsername: username, createdAt: "", favorited: favorite)
        }
        let sounds = [sound("horn", by: "u2", "zed"), sound("bell", by: "u1", "me", favorite: true), sound("drum", by: "u3", "amy"),
                      sound("airhorn", by: "u2", "zed")]
        let groups = SoundboardGroups.group(sounds, myUsername: "me", names: ["u2": "Zed", "u3": "amy"])
        #expect(groups.map(\.label) == ["Favorites", "Added by you", "Added by amy", "Added by Zed"])
        #expect(groups[3].sounds.map(\.name) == ["airhorn", "horn"])
    }
}
