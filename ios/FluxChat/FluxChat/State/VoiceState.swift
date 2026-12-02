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
    private let socket: FluxWebSocket

    init(socket: FluxWebSocket) {
        self.socket = socket
    }

    func joinVoice(channelId: String, channelName: String? = nil) async throws {
        if isConnected {
            await leaveVoice()
        }

        configureAudioSession()

        let credentials = try await VoiceAPI.getToken(channelId: channelId)
        let room = Room()
        room.add(delegate: self)
        try await room.connect(url: credentials.url, token: credentials.token)
        try await room.localParticipant.setMicrophone(enabled: true)

        socket.send(.voiceStateUpdate(channelId: channelId, action: .join))

        self.room = room
        isConnected = true
        currentChannelId = channelId
        currentChannelName = channelName
        isMuted = false
        isDeafened = false
    }

    func leaveVoice() async {
        if let room {
            await room.disconnect()
        }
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

    func toggleMute() {
        isMuted.toggle()
        let enabled = !isMuted
        Task {
            try? await room?.localParticipant.setMicrophone(enabled: enabled)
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
            self.speakingUsers = speaking
        }
    }

    nonisolated func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        Task { @MainActor in
            self.isConnected = false
        }
    }
}
