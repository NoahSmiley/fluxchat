import AVFoundation
import LiveKit

/// The phone's audio for a call. The session is the app's to set, not LiveKit's (which would pick
/// `.videoChat` on the speaker): `.playAndRecord` in `.voiceChat` mode, so Apple's voice
/// processing (echo cancellation, noise suppression, gain) runs on the microphone, out of the
/// speaker unless headphones or Bluetooth are in. The app's background audio mode keeps the call
/// going with the phone locked. Between calls the app goes back to `.ambient`, which never stops
/// someone's music (FluxApp).
@MainActor
enum CallAudio {
    /// Asks once; after that the answer stands until changed in Settings.
    static func requestMicrophone() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    /// Before the room connects. `silent` (the tests): no audio device at all, the call's sound
    /// made and read by the app (CallProbe), so nothing plays and no microphone opens.
    static func start(silent: Bool) throws {
        let manager = AudioManager.shared
        manager.audioSession.isAutomaticConfigurationEnabled = false
        if silent {
            try manager.setManualRenderingMode(true)
            return
        }
        try manager.setManualRenderingMode(false)
        try manager.setVoiceProcessingEnabled(true)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP, .allowBluetoothA2DP, .defaultToSpeaker])
        try session.setActive(true)
    }

    /// After the call: the session goes back to mixing quietly with others.
    static func stop() {
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        try? session.setCategory(.ambient)
    }

    /// Back after an interruption (a phone call, Siri): the session is ours again. LiveKit's
    /// engine stops with the interruption; asking for the engine again restarts it.
    static func resume() {
        try? AVAudioSession.sharedInstance().setActive(true)
        let manager = AudioManager.shared
        try? manager.setEngineAvailability(.none)
        try? manager.setEngineAvailability(.default)
    }
}
