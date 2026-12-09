import FluxProtocol

// The app's client is the account's server (FluxProtocol's KeyRoutes.swift and PasswordRoutes.swift
// have the routes as the desktop calls them).
extension APIClient: DMKeysAPI {}
extension APIClient: PasswordAPI {}

extension SealedMessage {
    public init(_ message: DirectMessage) {
        self.init(id: message.id, senderId: message.senderId, ciphertext: message.ciphertext, createdAt: message.createdAt,
                  fromOldApp: message.fromOldApp)
    }
}
