import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

/// Where Swift's own readers and string rules aren't JavaScript's, the port reads and compares as
/// the desktop does, so the phone and the desktop never see two different things in the same bytes
/// (a server serving a key twice in one text, a ring with a null where a key should be).
@Suite struct DMParsingTests {
    static func wire(_ json: String) -> String { Base64.encode(Data(json.utf8)) }

    @Test func aMemberGivenTwiceIsItsLastAsJSONParseReadsIt() throws {
        let a = Keys.exportPair(P256.KeyAgreement.PrivateKey()).publicKey
        let c = Keys.exportPair(P256.KeyAgreement.PrivateKey()).publicKey
        let doubled = Self.wire(#"{"kty":"EC","crv":"P-256","x":"\#(a.x!)","y":"\#(a.y!)","x":"\#(c.x!)","y":"\#(c.y!)"}"#)
        // JSON.parse keeps the last x and y: C, the key the desktop reads.
        #expect(Keys.wireKeyId(doubled) == (try Keys.keyId(c)))
        guard case .object(let members) = try JSJSON.parse(#"{"a":1,"b":2,"a":3}"#) else { Issue.record("not an object"); return }
        #expect(members.map(\.0) == ["a", "b"])
        #expect(JSJSON.Value.object(members).text == #"{"a":3,"b":2}"#)
    }

    @Test func jsonIsReadOnlyAsJSONParseReadsIt() {
        for bad in ["{'a':1}", "[1,]", "01", "1.", "\"\\x\"", "{\"a\" 1}", "\u{FEFF}{}", "\"\\u12G4\"", "\"\\u+123\""] {
            #expect((try? JSJSON.parse(bad)) == nil, "\(bad)")
        }
        for good in ["{}", " [ 1 , -0.5e+3 , true , null ] ", "\"\\u00e9\\n\"", "\"\\ud800\""] {
            #expect((try? JSJSON.parse(good)) != nil, "\(good)")
        }
    }

    @Test func keysImportAsStrictlyAsWebCrypto() throws {
        let pair = Keys.newPair()
        #expect((try? Keys.importPublic(pair.publicKey)) != nil)
        var padded = pair.publicKey
        padded.x = padded.x! + "="
        #expect((try? Keys.importPublic(padded)) == nil, "padding")
        var standard = pair.publicKey
        standard.x = standard.x!.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        if standard.x != pair.publicKey.x { #expect((try? Keys.importPublic(standard)) == nil, "the standard alphabet") }
        // An `ext` JavaScript reads as false, a key_ops that isn't a list, a use that isn't "enc".
        for member in [#""ext":"""#, #""ext":0"#, #""ext":null"#, #""key_ops":"deriveKey""#, #""use":5"#, #""use":"sig""#] {
            let json = #"{"kty":"EC","crv":"P-256","x":"\#(pair.privateKey.x!)","y":"\#(pair.privateKey.y!)","d":"\#(pair.privateKey.d!)",\#(member)}"#
            let jwk = try JSONDecoder().decode(JWK.self, from: Data(json.utf8))
            #expect((try? Keys.importPrivate(jwk)) == nil, "\(member)")
        }
        #expect((try? Keys.importPrivate(pair.privateKey)) != nil)
    }

    @Test func aRingWithANullWhereAKeyGoesIsNoRing() throws {
        let pair = Keys.newPair()
        let id = try Keys.keyId(pair.publicKey)
        let key = String(decoding: try JSONEncoder().encode(StoredKey(publicKey: pair.publicKey, privateKey: pair.privateKey, addedAt: "2026-01-01T00:00:00.000Z")), as: UTF8.self)
        let device = #"{"id":"d1","name":"n","platform":"p","fingerprint":null,"publicKey":\#(String(decoding: try JSONEncoder().encode(pair.publicKey), as: UTF8.self))"#
        func ring(device extra: String, contact: String = "") -> String {
            #"{"v":1,"userId":"u","current":"\#(id)","keys":[\#(key)],"devices":[\#(device)\#(extra)}],"removedDevices":[],"contacts":{\#(contact)},"conversationKeys":{}}"#
        }
        let backupKey = Data(repeating: 9, count: 32)
        func seal(_ text: String) throws -> String {
            try Seal.seal(SymmetricKey(data: backupKey), Data(text.utf8), Bytes.aad(Rings.backupLabel, "u", "1", id))
        }
        #expect((try? Rings.openRing(try seal(ring(device: "")), backupKey, "u", 1, id)) != nil)
        #expect((try? Rings.openRing(try seal(ring(device: #","proof":null"#)), backupKey, "u", 1, id)) == nil)
        #expect((try? Rings.openRing(try seal(ring(device: #","signingKey":null"#)), backupKey, "u", 1, id)) == nil)
        let contact = #""p":{"keyId":"k","publicKey":"w","setUp":true,"seenAt":"2026-01-01T00:00:00.000Z","seen":null}"#
        #expect((try? Rings.openRing(try seal(ring(device: "", contact: contact)), backupKey, "u", 1, id)) == nil)
        // A lone surrogate, which JSON.parse takes, opens here too.
        #expect((try? Rings.openRing(try seal(ring(device: #","addedAt":"\ud83d""#)), backupKey, "u", 1, id)) != nil)
    }

    @Test func stringsCompareAsJavaScriptComparesThem() throws {
        let k = "K1"
        let kelvin = "\u{212A}1"
        #expect(k == kelvin, "Swift takes them for one")
        #expect(!same(k, kelvin), "JavaScript doesn't")
        let entry = ContactKey(keyId: k, publicKey: "w", setUp: true, seenAt: "t")
        var other = entry
        other.keyId = kelvin
        #expect(entry != other)
        #expect(unique([k, kelvin]).count == 2)
        // A colon a combining mark follows still splits a message's parts.
        #expect(DMMessageCrypto.parts("a:\u{301}b").count == 2)
        #expect(!VaultSeal.isVaultSeal("vault\u{0031}\u{301}.x") || VaultSeal.isVaultSeal("vault1.x"))
        #expect(JS.trim("\u{FEFF} a@b.c \u{85}") == "a@b.c \u{85}")
    }

    @Test func aShareWithTwoByteOrderMarksIsNone() {
        let keys = #"{"keys":["\#(Base64.encode(Data(repeating: 1, count: 32)))"]}"#
        #expect(Shares.sharedKeys(Data([0xEF, 0xBB, 0xBF]) + Data(keys.utf8)) != nil)
        #expect(Shares.sharedKeys(Data([0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF]) + Data(keys.utf8)) == nil)
    }

    @Test func aRecordThatCantBeReadIsNeverReplaced() async throws {
        final class Broken: DMKeyStore, @unchecked Sendable {
            var saved = 0
            func load(_ userId: String) throws -> LocalAccount? { throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "newer")) }
            func save(_ account: LocalAccount) throws { saved += 1 }
            func legacyIdentity() -> KeyPairJWK? { nil }
            func saveLegacyIdentity(_ pair: KeyPairJWK) throws {}
            func claimLegacyIdentity(_ userId: String) -> Bool { true }
        }
        let store = Broken()
        let account = DMKeyAccount(userId: "u", api: APIClient(baseURL: URL(string: "http://127.0.0.1:9")!), store: store,
                                   device: { DeviceInfo(name: "t", platform: "iOS", fingerprint: nil) })
        await #expect(throws: (any Error).self) { try await account.start() }
        #expect(store.saved == 0)
    }
}
