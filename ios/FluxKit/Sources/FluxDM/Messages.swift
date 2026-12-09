import CryptoKit
import Foundation

// DM message encryption (src/lib/crypto.ts; docs/E2EE.md, "Messages"). A conversation key comes from
// the ECDH secret of two P-256 keys (one of each person's) via HKDF-SHA256. Messages are AES-256-GCM
// with the 12-byte IV first, base64. Two formats:
// - v1 (0.6): base64(IV || ciphertext), no associated data. Still read; sent only to people who
//   aren't set up.
// - v2: "v2:" id ":" sender's key id ":" recipient's key id ":" set up (1 or 0) ":" base64(IV ||
//   ciphertext), its associated data binding the conversation, the sender, both keys, the id and
//   whether the sender's account is set up.
// Every parameter here is part of the stored and wire format.

/// What a v2 message names.
public struct MessageHeader: Equatable, Sendable, Codable {
    public var id: String
    public var from: String
    public var to: String
    public var setUp: Bool

    public init(id: String, from: String, to: String, setUp: Bool) {
        self.id = id
        self.from = from
        self.to = to
        self.setUp = setUp
    }
}

/// Where a message sits: its conversation and who sent it, as the server says.
public struct MessageContext: Sendable {
    public var dmChannelId: String
    public var senderId: String

    public init(dmChannelId: String, senderId: String) {
        self.dmChannelId = dmChannelId
        self.senderId = senderId
    }
}

public enum DMMessageCrypto {
    static let v2Label = "flux-dm-message-v2"

    /// Both people of a DM derive the same key from their own private key and the other's public key.
    static func deriveKey(_ mine: P256.KeyAgreement.PrivateKey, _ theirs: P256.KeyAgreement.PublicKey, dmChannelId: String) throws -> SymmetricKey {
        let secret = try Keys.ecdh(mine, theirs)
        return HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: secret), salt: Data(dmChannelId.utf8),
                                      info: Data("flux-dm".utf8), outputByteCount: 32)
    }

    /// v1: base64(IV || ciphertext).
    static func encrypt(_ plaintext: String, _ key: SymmetricKey) throws -> String {
        try Seal.seal(key, Data(plaintext.utf8), Data())
    }

    /// v1. Throws when `key` isn't the one it was sealed with.
    static func decrypt(_ sealed: String, _ key: SymmetricKey) throws -> String {
        Bytes.text(try Seal.open(key, sealed, Data()))
    }

    /// A new message's id, as the server stores it (crypto.randomUUID: lowercase).
    static func newMessageId() -> String {
        UUID().uuidString.lowercased()
    }

    private static let messageId = try! NSRegularExpression(pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z")
    private static let keyIdPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{43}\\z")

    static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    /// A v2 message's header; nil for a v1 message, or anything that isn't one.
    public static func header(_ sealed: String) -> MessageHeader? {
        // Split on the colon itself, as JavaScript's split does (Swift's would keep a colon a
        // combining mark follows inside one character).
        let parts = parts(sealed)
        guard parts.count == 6, same(parts[0], "v2"), !parts[5].isEmpty, matches(messageId, parts[1]),
              matches(keyIdPattern, parts[2]), matches(keyIdPattern, parts[3]) else { return nil }
        guard same(parts[4], "0") || same(parts[4], "1") else { return nil }
        return MessageHeader(id: parts[1], from: parts[2], to: parts[3], setUp: same(parts[4], "1"))
    }

    static func parts(_ sealed: String) -> [String] {
        sealed.utf8.split(separator: UInt8(ascii: ":"), omittingEmptySubsequences: false).map { String(decoding: $0, as: UTF8.self) }
    }

    /// label 0 conversation 0 sender 0 from 0 to 0 id 0 set up 0, as UTF-8.
    static func associatedData(_ context: MessageContext, _ header: MessageHeader) -> Data {
        Bytes.aad(v2Label, context.dmChannelId, context.senderId, header.from, header.to, header.id, header.setUp ? "1" : "0")
    }

    static func encryptV2(_ plaintext: String, _ key: SymmetricKey, _ context: MessageContext, _ header: MessageHeader) throws -> String {
        let body = try Seal.seal(key, Data(plaintext.utf8), associatedData(context, header))
        return ["v2", header.id, header.from, header.to, header.setUp ? "1" : "0", body].joined(separator: ":")
    }

    /// v2. Throws unless `key` sealed it for `context` under the header it carries.
    static func decryptV2(_ sealed: String, _ key: SymmetricKey, _ context: MessageContext) throws -> String {
        guard let header = header(sealed), let body = parts(sealed).last else { throw DMCryptoError.notOpened }
        return Bytes.text(try Seal.open(key, body, associatedData(context, header)))
    }
}
