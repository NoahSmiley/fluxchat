import Foundation
import OSLog

/// Everything that lives only while a user is signed in: the gateway connection and the chat,
/// crypto and voice state it feeds. Created at sign-in and dropped at sign-out, so nothing from
/// one account carries over into the next.
@MainActor
final class Session {
    let chat: ChatState
    let crypto: CryptoState
    let voice: VoiceState
    private let socket: FluxWebSocket

    init() {
        let socket = FluxWebSocket()
        self.socket = socket
        chat = ChatState(socket: socket)
        crypto = CryptoState(socket: socket)
        voice = VoiceState(socket: socket)

        socket.onConnect = { [weak self] in self?.chat.gatewayDidConnect() }
        socket.onEvent = { [weak self] in self?.route($0) }
    }

    func start(token: String) async {
        socket.connect(token: token)
        await crypto.initialize()
        await chat.loadServers()
    }

    func end() async {
        await voice.leaveVoice()
        socket.disconnect()
    }

    private func route(_ event: WSServerEvent) {
        switch event {
        case .message(let event): chat.handleNewMessage(event)
        case .messageEdit(let event): chat.handleMessageEdit(event)
        case .messageDelete(let event): chat.handleMessageDelete(event)
        case .typing(let event): chat.handleTyping(event)
        case .reactionAdd(let event): chat.handleReactionAdd(event)
        case .reactionRemove(let event): chat.handleReactionRemove(event)
        case .dmMessage(let event): chat.handleDMMessage(event)
        case .memberJoined(let event): chat.handleMemberJoined(event)
        case .memberLeft(let event): chat.handleMemberLeft(event)
        case .channelUpdate(let event): chat.handleChannelUpdate(event)
        case .serverUpdated(let event): chat.handleServerUpdated(event)
        case .presence(let event): chat.handlePresence(event)
        case .profileUpdate(let event): chat.handleProfileUpdate(event)
        case .voiceState(let event): chat.handleVoiceState(event)
        case .serverKeyShared(let event): crypto.handleKeyShared(event)
        case .serverKeyRequested(let event): crypto.handleKeyRequested(event)
        case .error(let message): Logger.gateway.error("Server error: \(message, privacy: .public)")
        case .unhandled: break
        }
    }
}
