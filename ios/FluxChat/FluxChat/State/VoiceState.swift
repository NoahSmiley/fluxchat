import AVFoundation
import LiveKit
import OSLog
import SwiftUI

/// The LiveKit room for the voice channel the user is in, and its local audio controls.
@MainActor
@Observable
final class VoiceState {
    private(set) var isConnected = false
    private(set) var currentChannelId: String?
    private(set) var currentChannelName: String?
    private(set) var isMuted = false
    private(set) var isDeafened = false
    /// User ids of the participants currently speaking.
    private(set) var speakingUsers: Set<String> = []

    private var room: Room?
    private var isJoining = false
    private let socket: FluxWebSocket

    init(socket: FluxWebSocket) {
        self.socket = socket
    }

    func joinVoice(channelId: String, channelName: String) async {
        guard !isJoining else { return }
        isJoining = true
        defer { isJoining = false }

        await leaveVoice()
        configureAudioSession()

        let room = Room()
        room.add(delegate: self)
        do {
            let credentials = try await VoiceAPI.getToken(channelId: channelId)
            try await room.connect(url: credentials.url, token: credentials.token)
            try await room.localParticipant.setMicrophone(enabled: true)
        } catch {
            Logger.voice.error("Joining voice failed: \(error.localizedDescription, privacy: .public)")
            // A room that connected but failed later would keep playing audio with no way to leave.
            await room.disconnect()
            return
        }

        self.room = room
        currentChannelId = channelId
        currentChannelName = channelName
        isMuted = false
        isDeafened = false
        isConnected = true
        socket.send(.voiceStateUpdate(channelId: channelId, action: .join))
    }

    func leaveVoice() async {
        guard let room else { return }
        endCall()
        await room.disconnect()
    }

    func toggleMute() {
        isMuted.toggle()
        let enabled = !isMuted
        Task {
            do {
                try await room?.localParticipant.setMicrophone(enabled: enabled)
            } catch {
                Logger.voice.error("Toggling the microphone failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Deafening also mutes the microphone, and undeafening unmutes it.
    func toggleDeafen() {
        isDeafened.toggle()

        let enabled = !isDeafened
        let remoteAudio = room?.remoteParticipants.values.flatMap(\.audioTracks) ?? []
        for case let publication as RemoteTrackPublication in remoteAudio {
            Task { try? await publication.set(enabled: enabled) }
        }

        if isDeafened != isMuted {
            toggleMute()
        }
    }

    /// Tells the server we left and resets local state; the caller disconnects the room.
    private func endCall() {
        if let channelId = currentChannelId {
            socket.send(.voiceStateUpdate(channelId: channelId, action: .leave))
        }
        room = nil
        isConnected = false
        currentChannelId = nil
        currentChannelName = nil
        isMuted = false
        isDeafened = false
        speakingUsers = []
    }

    private func configureAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try session.setActive(true)
        } catch {
            Logger.voice.error("Configuring the audio session failed: \(error.localizedDescription, privacy: .public)")
        }
    }
}

extension VoiceState: RoomDelegate {
    nonisolated func room(_ room: Room, didUpdateSpeakingParticipants participants: [Participant]) {
        let speaking = Set(participants.compactMap { $0.identity?.stringValue })
        Task { @MainActor in
            if room === self.room {
                self.speakingUsers = speaking
            }
        }
    }

    /// Called after `leaveVoice` too, by which time `room` is already cleared; only a room that is
    /// still current dropped on its own (LiveKit gave up reconnecting).
    nonisolated func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        Task { @MainActor in
            guard room === self.room else { return }
            Logger.voice.error("Voice connection lost: \(error?.localizedDescription ?? "no error", privacy: .public)")
            self.endCall()
        }
    }
}
