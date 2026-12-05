import CryptoKit
import OSLog
import SwiftUI

/// The device identity key and derived DM keys.
@MainActor
@Observable
final class CryptoState {
    private let identity = IdentityKey.loadOrCreate()
    private var dmKeys: [String: SymmetricKey] = [:]

    /// Publishes this device's public key so others can derive DM keys with it.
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

    private func publicKey(of userId: String) async throws -> P256.KeyAgreement.PublicKey {
        guard let key = try await KeyAPI.getPublicKey(userId: userId) else {
            throw CryptoError.missingPublicKey
        }
        return try IdentityKey.importPublicKey(key)
    }
}
