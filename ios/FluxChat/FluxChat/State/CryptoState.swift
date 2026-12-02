import CryptoKit
import OSLog
import SwiftUI

/// The device identity key, the group keys of the user's servers, and derived DM keys.
@MainActor
@Observable
final class CryptoState {
    private let identity = IdentityKey.loadOrCreate()
    private var serverKeys: [String: SymmetricKey] = [:]
    private var dmKeys: [String: SymmetricKey] = [:]
    private let socket: FluxWebSocket

    init(socket: FluxWebSocket) {
        self.socket = socket
    }

    /// Publishes this device's public key so others can derive DM keys and wrap group keys for it.
    func initialize() async {
        do {
            try await KeyAPI.setPublicKey(IdentityKey.exportPublicKey(identity.publicKey))
        } catch {
            Logger.crypto.error("Publishing the public key failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func dmKey(for channel: DMChannel) async throws -> SymmetricKey {
        if let key = dmKeys[channel.id] {
            return key
        }
        let theirs = try await publicKey(of: channel.otherUser.id)
        let key = try MessageCrypto.dmKey(myPrivate: identity, theirPublic: theirs, dmChannelId: channel.id)
        dmKeys[channel.id] = key
        return key
    }

    /// A member shared the server's group key with us.
    func handleKeyShared(_ event: ServerKeySharedEvent) {
        Task {
            do {
                let sender = try await publicKey(of: event.senderId)
                serverKeys[event.serverId] = try KeyWrapping.unwrapGroupKey(
                    event.encryptedKey,
                    senderPublic: sender,
                    myPrivate: identity
                )
            } catch {
                Logger.crypto.error("Unwrapping a shared server key failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// A member without the group key asked for it; if we have it, wrap it for them.
    func handleKeyRequested(_ event: ServerKeyRequestedEvent) {
        guard let groupKey = serverKeys[event.serverId] else { return }

        Task {
            do {
                let requester = try await publicKey(of: event.userId)
                let wrapped = try KeyWrapping.wrapGroupKey(groupKey, recipientPublic: requester, myPrivate: identity)
                socket.send(.shareServerKey(serverId: event.serverId, userId: event.userId, encryptedKey: wrapped))
            } catch {
                Logger.crypto.error("Sharing a server key failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    private func publicKey(of userId: String) async throws -> P256.KeyAgreement.PublicKey {
        guard let key = try await KeyAPI.getPublicKey(userId: userId) else {
            throw CryptoError.missingPublicKey
        }
        return try IdentityKey.importPublicKey(key)
    }
}
