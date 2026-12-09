import CryptoKit
import Foundation
import Testing
@testable import FluxDM
@testable import FluxProtocol

/// The DM formats against what the desktop's own code made (Fixtures/dm/vectors.json, written by
/// ios/scripts/dm-vectors.mjs from src/lib/crypto.ts and src/lib/dm-keys on Node's WebCrypto):
/// every key id, wire key, conversation key, sealed message, ring, device seal, statement,
/// signature, write key, vault seal, safety code, re-share and contact rule the phone uses.
@Suite struct DMVectorTests {
    nonisolated(unsafe) static let vectors: [String: Any] = {
        let url = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "Fixtures/dm/vectors.json")
        return try! JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }()

    static func list(_ name: String) -> [[String: Any]] { vectors[name] as! [[String: Any]] }

    static func decode<T: Decodable>(_ type: T.Type, _ value: Any) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]))
    }

    static func data(_ value: Any?) -> Data { try! Base64.decode(value as! String) }

    struct Pair {
        let privateKey: P256.KeyAgreement.PrivateKey
        let publicKey: P256.KeyAgreement.PublicKey
        let publicJwk: JWK
    }

    nonisolated(unsafe) static let keys: [Pair] = list("keys").map { k in
        let priv = try! decode(JWK.self, k["privateJwk"]!)
        let pub = try! decode(JWK.self, k["publicJwk"]!)
        return Pair(privateKey: try! Keys.importPrivate(priv), publicKey: try! Keys.importPublic(pub), publicJwk: pub)
    }

    nonisolated(unsafe) static let signingKeys: [(private: P256.Signing.PrivateKey, public: JWK)] = list("signingKeys").map { k in
        let priv = try! decode(JWK.self, k["privateJwk"]!)
        let d = try! Base64.fromURL(priv.d!)
        return (try! P256.Signing.PrivateKey(rawRepresentation: d), try! decode(JWK.self, k["publicJwk"]!))
    }

    static func pairKey(_ entry: [String: Any]) throws -> SymmetricKey {
        let mine = keys[entry["privateOf"] as! Int]
        let theirs = keys[entry["publicOf"] as! Int]
        return try DMMessageCrypto.deriveKey(mine.privateKey, theirs.publicKey, dmChannelId: entry["dmChannelId"] as! String)
    }

    @Test func keyIdsWireKeysAndPoints() throws {
        for (i, k) in Self.list("keys").enumerated() {
            let pub = try Self.decode(JWK.self, k["publicJwk"]!)
            let priv = try Self.decode(JWK.self, k["privateJwk"]!)
            #expect(try Keys.keyId(pub) == k["keyId"] as! String)
            #expect(Keys.toWire(pub) == k["wire"] as! String)
            #expect(Keys.parseWire(k["wire"] as! String).map { try? Keys.keyId($0) } == k["keyId"] as? String)
            #expect(try Keys.point(pub) == Self.data(k["raw"]))
            #expect(Keys.pairMatches(KeyPairJWK(publicKey: pub, privateKey: priv)))
            // Another key's private half under this public half isn't a sound pair.
            let other = try Self.decode(JWK.self, Self.list("keys")[(i + 1) % 4]["privateJwk"]!)
            #expect(!Keys.pairMatches(KeyPairJWK(publicKey: pub, privateKey: other)))
        }
    }

    @Test func conversationKeysAreTheDesktops() throws {
        for entry in Self.list("conversationKeys") {
            #expect(try Self.pairKey(entry).bytes == Self.data(entry["raw"]))
        }
    }

    @Test func v1MessagesOpenAndSealAlike() throws {
        for entry in Self.list("v1") {
            let key = try Self.pairKey(entry)
            #expect(try DMMessageCrypto.decrypt(entry["sealed"] as! String, key) == entry["plaintext"] as! String)
            let again = try DMMessageCrypto.encrypt(entry["plaintext"] as! String, key)
            #expect(try DMMessageCrypto.decrypt(again, key) == entry["plaintext"] as! String)
            // Another conversation's key opens nothing.
            #expect(throws: (any Error).self) { try DMMessageCrypto.decrypt(entry["sealed"] as! String, SymmetricKey(size: .bits256)) }
        }
    }

    @Test func v2MessagesOpenOnlyAsSent() throws {
        for entry in Self.list("v2") {
            let key = try Self.pairKey(entry)
            let sealed = entry["sealed"] as! String
            let context = MessageContext(dmChannelId: entry["dmChannelId"] as! String, senderId: entry["senderId"] as! String)
            #expect(try DMMessageCrypto.decryptV2(sealed, key, context) == entry["plaintext"] as! String)
            let header = try Self.decode(MessageHeader.self, entry["header"]!)
            #expect(DMMessageCrypto.header(sealed) == header)
            // Another sender, another conversation: nothing opens.
            #expect(throws: (any Error).self) { try DMMessageCrypto.decryptV2(sealed, key, MessageContext(dmChannelId: context.dmChannelId, senderId: "someone-else")) }
            #expect(throws: (any Error).self) { try DMMessageCrypto.decryptV2(sealed, key, MessageContext(dmChannelId: "another", senderId: context.senderId)) }
            let again = try DMMessageCrypto.encryptV2(entry["plaintext"] as! String, key, context, header)
            #expect(try DMMessageCrypto.decryptV2(again, key, context) == entry["plaintext"] as! String)
        }
        for entry in Self.list("headers") {
            let expected = try (entry["header"] as? [String: Any]).map { try Self.decode(MessageHeader.self, $0) }
            #expect(DMMessageCrypto.header(entry["text"] as! String) == expected, "\(entry["text"] as! String)")
        }
    }

    @Test func setUpMarksAreTheSendersOwn() throws {
        for entry in Self.list("setUpMarks") {
            #expect(SetUpMark.mark(entry["senderId"] as! String) == entry["mark"] as! String)
        }
        let mark = SetUpMark.mark("someone")
        #expect(SetUpMark.read(mark + "hi", senderId: "someone") == ("hi", true))
        #expect(SetUpMark.read(mark + "hi", senderId: "another") == ("hi", false))
        #expect(SetUpMark.read("hi", senderId: "someone") == ("hi", false))
    }

    @Test func theRingOpensAsTheDesktopSealedIt() throws {
        let entry = Self.vectors["ring"] as! [String: Any]
        let userId = entry["userId"] as! String
        let version = entry["version"] as! Int
        let current = entry["currentKeyId"] as! String
        let backupKey = Self.data(entry["backupKey"])
        let opened = try Rings.openRing(entry["data"] as! String, backupKey, userId, version, current)
        let fixture = try Self.decode(Ring.self, entry["ring"]!)
        #expect(opened == fixture)
        #expect(Rings.soundRing(opened)?.keys.count == opened.keys.count)
        // Bound to its account, version and current key.
        #expect(throws: (any Error).self) { try Rings.openRing(entry["data"] as! String, backupKey, "another", version, current) }
        #expect(throws: (any Error).self) { try Rings.openRing(entry["data"] as! String, backupKey, userId, version + 1, current) }
        // Sealed here, it opens here (and in the desktop: dmtest.sh checks what the phone writes).
        let sealed = try Rings.sealRing(opened, backupKey, version)
        #expect(try Rings.openRing(sealed, backupKey, userId, version, current) == opened)
        // Every device entry's proof is its own signing key's.
        for device in opened.devices where device.proof != nil {
            #expect(Signing.verify(device.signingKey!, device.proof!, Rings.deviceStatement(userId, device)))
        }
    }

    @Test func deviceSealsOpenWithTheDeviceKey() throws {
        for entry in Self.list("deviceSeals") {
            let key = Self.keys[entry["devicePrivateOf"] as! Int].privateKey
            let opened = try Rings.openForDevice(entry["sealed"] as! String, key, entry["userId"] as! String, entry["deviceId"] as! String, entry["version"] as! Int)
            #expect(opened == Self.data(entry["backupKey"]))
            #expect(throws: (any Error).self) {
                try Rings.openForDevice(entry["sealed"] as! String, key, entry["userId"] as! String, entry["deviceId"] as! String, (entry["version"] as! Int) + 1)
            }
            let jwk = try Self.decode(JWK.self, entry["devicePublicJwk"]!)
            let again = try Rings.sealForDevice(opened, deviceId: entry["deviceId"] as! String, publicKey: jwk, entry["userId"] as! String, entry["version"] as! Int)
            #expect(try Rings.openForDevice(again, key, entry["userId"] as! String, entry["deviceId"] as! String, entry["version"] as! Int) == opened)
        }
    }

    @Test func statementsAreByteForByteTheDesktops() throws {
        for entry in Self.list("deviceStatements") {
            let device = entry["device"] as! [String: Any]
            let publicKey = try Self.decode(JWK.self, device["publicKey"]!)
            let signingKey = try device["signingKey"].map { try Self.decode(JWK.self, $0) }
            let bytes = Rings.deviceStatement(entry["userId"] as! String, id: device["id"] as! String, publicKey: publicKey, signingKey: signingKey)
            #expect(bytes == Self.data(entry["bytes"]))
            if let proof = entry["proof"] as? String, let i = entry["signingOf"] as? Int {
                #expect(Signing.verify(Self.signingKeys[i].public, proof, bytes))
            }
        }
        for entry in Self.list("contactStatements") {
            let contact = try Self.decode(ContactKey.self, entry["contact"]!)
            #expect(Rings.contactStatement(entry["accountId"] as! String, entry["contactId"] as! String, contact) == Self.data(entry["bytes"]))
        }
        for entry in Self.list("claims") {
            let statement = JSText.array([.string("flux-dm-session-v1"), .string(entry["userId"] as! String), .string(entry["deviceId"] as! String),
                                          .string(entry["sessionHash"] as! String)]).utf8
            #expect(statement == Self.data(entry["statement"]))
            #expect(Base64.encode(Bytes.sha256(Data((entry["token"] as! String).utf8))) == entry["sessionHash"] as! String)
            let signingKey = try Self.decode(JWK.self, try JSONSerialization.jsonObject(with: Self.data(entry["signingKey"])))
            #expect(Signing.verify(signingKey, entry["proof"] as! String, statement))
        }
    }

    @Test func versionsAreSignedOverTheSameBytes() throws {
        for entry in Self.list("versions") {
            let c = entry["content"] as! [String: Any]
            let content = VersionContent(userId: c["userId"] as! String, version: c["version"] as! Int, writer: c["writer"] as! String,
                                         publicKey: c["publicKey"] as! String, sealedKey: c["sealedKey"] as! String,
                                         deviceKeys: c["deviceKeys"] as! [String: String], data: c["data"] as! String)
            #expect(Versions.signed(content) == Self.data(entry["signedBytes"]))
            let signer = Self.signingKeys[entry["signingOf"] as! Int]
            #expect(Versions.verify(content, entry["signature"] as! String, signer.public))
            var changed = content
            changed.version += 1
            #expect(!Versions.verify(changed, entry["signature"] as! String, signer.public))
            let mine = try Versions.sign(content, signer.private)
            #expect(Versions.verify(content, mine, signer.public))
        }
        for entry in Self.list("writeFields") {
            let fields = Versions.writeFields(Self.data(entry["backupKey"]), replacing: (entry["replacing"] as? String).map { try! Base64.decode($0) },
                                              entry["userId"] as! String)
            #expect(fields.writeVerifier == entry["writeVerifier"] as! String)
            #expect(fields.writeProof == entry["writeProof"] as? String)
        }
    }

    @Test func vaultSealsOpenWithTheVaultKeyOnly() throws {
        for entry in Self.list("vaultSeals") {
            let userId = entry["userId"] as! String
            let sealed = entry["sealed"] as! String
            #expect(try VaultSeal.open(sealed, entry["vaultKey"] as! String, userId) == Self.data(entry["backupKey"]))
            #expect(throws: DMKeyError.vaultKeyMismatch) { try VaultSeal.open(sealed, Base64.url(Data(repeating: 1, count: 32)), userId) }
            #expect(throws: DMKeyError.vaultKeyMismatch) { try VaultSeal.open(sealed, entry["vaultKey"] as! String, "another") }
            #expect(throws: DMKeyError.vaultKeyMismatch) { try VaultSeal.open(String(sealed.dropFirst(7)), entry["vaultKey"] as! String, userId) }
        }
    }

    @Test func safetyCodesAndDigitGroups() throws {
        for entry in Self.list("safetyCodes") {
            let a = entry["a"] as! [String: Any]
            let b = entry["b"] as! [String: Any]
            let code = SafetyCodes.code((a["userId"] as! String, Self.keys[a["keyOf"] as! Int].publicKey.x963Representation),
                                        (b["userId"] as! String, Self.keys[b["keyOf"] as! Int].publicKey.x963Representation))
            #expect(code == entry["code"] as! String)
        }
        for entry in Self.list("digitGroups") {
            #expect(SafetyCodes.digitGroups(Self.data(entry["input"]), entry["groups"] as! Int) == entry["code"] as! String)
        }
    }

    @Test func resharesAndWhatAShareMayHold() throws {
        for entry in Self.list("reshares") {
            let key = try Self.pairKey(entry)
            let plain = try Seal.open(key, entry["sealed"] as! String,
                                      Bytes.aad(Shares.label, entry["dmChannelId"] as! String, entry["senderId"] as! String, entry["recipientKeyId"] as! String))
            #expect(Shares.sharedKeys(plain) == entry["keys"] as? [String])
        }
        for entry in Self.list("sharedKeys") {
            #expect(Shares.sharedKeys(Self.data(entry["plain"])) == entry["result"] as? [String])
        }
        for entry in Self.list("isConversationKey") {
            // Anything but a string isn't one (the desktop's takes any value; the phone's, strings).
            guard let value = entry["value"] as? String else {
                #expect(entry["result"] as! Bool == false)
                continue
            }
            #expect(Rings.isConversationKey(value) == entry["result"] as! Bool, "\(value)")
        }
    }

    @Test func contactRulesAreTheDesktops() throws {
        for entry in Self.list("observe") {
            let known = try (entry["known"] as? [String: Any]).map { try Self.decode(ContactKey.self, $0) }
            let s = entry["sighting"] as! [String: Any]
            let sighting = Sighting(currentId: s["currentId"] as! String, currentWire: s["currentWire"] as! String, setUp: s["setUp"] as! Bool,
                                    historyIds: s["historyIds"] as! [String], at: s["at"] as! String)
            let result = Contacts.observe(known, sighting, trusted: entry["trusted"] as? [String], movedOn: entry["movedOn"] as? [String])
            let r = entry["result"] as! [String: Any]
            switch r["kind"] as! String {
            case "same": #expect(result == .same)
            case "pin": #expect(result == .pin(try Self.decode(ContactKey.self, r["contact"]!)))
            default: #expect(result == .changed(try Self.decode(ContactKey.self, r["contact"]!)))
            }
        }
        for entry in Self.list("mergeContacts") {
            let a = try Self.decode([String: ContactKey].self, entry["a"]!)
            let b = try Self.decode([String: ContactKey].self, entry["b"]!)
            #expect(Rings.mergeContacts(a, b) == (try Self.decode([String: ContactKey].self, entry["result"]!)))
        }
        for entry in Self.list("mergeConversationKeys") {
            let a = entry["a"] as! [String: [String]]
            let b = entry["b"] as! [String: [String]]
            #expect(Rings.mergeConversationKeys(a, b) == entry["result"] as! [String: [String]])
        }
    }

    /// JSON.stringify's text, as signatures and statements are made over it.
    @Test func jsonTextIsJavaScripts() throws {
        for entry in Self.list("json") {
            let text = entry["text"] as! String
            // Only whole numbers are ever signed (a version's number): JavaScript's text for others isn't needed.
            if let n = entry["value"] as? Double, n != n.rounded() || abs(n) > 9_007_199_254_740_992 { continue }
            var parser = OrderedJSON(Array(text.utf16))
            let value = try parser.value()
            #expect(value.text == text, "\(text)")
        }
    }

    /// The other way: what the phone seals, signs and works out, opened and checked by the desktop's
    /// own code (ios/scripts/dm-vectors.mjs check), with the desktop's node_modules
    /// (FLUX_NODE_MODULES, which selftest.sh and dmtest.sh set). Without them it fails: a check
    /// that can't run isn't a pass.
    @Test func whatThePhoneMakesOpensOnTheDesktop() throws {
        guard let modules = ProcessInfo.processInfo.environment["FLUX_NODE_MODULES"],
              FileManager.default.fileExists(atPath: "\(modules)/esbuild") else {
            Issue.record("set FLUX_NODE_MODULES to the desktop's node_modules (with esbuild): the desktop's code checks what the phone makes")
            return
        }
        _ = modules
        var out: [String: Any] = [:]
        out["conversationKeys"] = try Self.list("conversationKeys").map { e in
            var entry = e
            entry["raw"] = Base64.encode(try Self.pairKey(e).bytes)
            return entry
        }
        out["v1"] = try Self.list("v1").map { e in
            var entry = e
            entry["sealed"] = try DMMessageCrypto.encrypt(e["plaintext"] as! String, Self.pairKey(e))
            return entry
        }
        out["v2"] = try Self.list("v2").map { e in
            var entry = e
            let context = MessageContext(dmChannelId: e["dmChannelId"] as! String, senderId: e["senderId"] as! String)
            entry["sealed"] = try DMMessageCrypto.encryptV2(e["plaintext"] as! String, Self.pairKey(e), context, Self.decode(MessageHeader.self, e["header"]!))
            return entry
        }
        var ring = Self.vectors["ring"] as! [String: Any]
        let opened = try Rings.openRing(ring["data"] as! String, Self.data(ring["backupKey"]), ring["userId"] as! String, ring["version"] as! Int,
                                        ring["currentKeyId"] as! String)
        ring["data"] = try Rings.sealRing(opened, Self.data(ring["backupKey"]), ring["version"] as! Int)
        out["ring"] = ring
        out["deviceSeals"] = try Self.list("deviceSeals").map { e in
            var entry = e
            entry["sealed"] = try Rings.sealForDevice(Self.data(e["backupKey"]), deviceId: e["deviceId"] as! String,
                                                      publicKey: Self.decode(JWK.self, e["devicePublicJwk"]!), e["userId"] as! String, e["version"] as! Int)
            return entry
        }
        out["versions"] = try Self.list("versions").map { e in
            var entry = e
            let c = e["content"] as! [String: Any]
            let content = VersionContent(userId: c["userId"] as! String, version: c["version"] as! Int, writer: c["writer"] as! String,
                                         publicKey: c["publicKey"] as! String, sealedKey: c["sealedKey"] as! String,
                                         deviceKeys: c["deviceKeys"] as! [String: String], data: c["data"] as! String)
            entry["signedBytes"] = Base64.encode(Versions.signed(content))
            entry["signature"] = try Versions.sign(content, Self.signingKeys[e["signingOf"] as! Int].private)
            return entry
        }
        out["vaultSeals"] = try Self.list("vaultSeals").map { e in
            var entry = e
            entry["sealed"] = try VaultSeal.seal(Self.data(e["backupKey"]), e["vaultKey"] as! String, e["userId"] as! String)
            return entry
        }
        out["reshares"] = try Self.list("reshares").map { e in
            var entry = e
            let body = JSText.object([("keys", .array((e["keys"] as! [String]).map(JSText.string)))]).utf8
            entry["sealed"] = try Seal.seal(Self.pairKey(e), body,
                                            Bytes.aad(Shares.label, e["dmChannelId"] as! String, e["senderId"] as! String, e["recipientKeyId"] as! String))
            return entry
        }
        out["safetyCodes"] = Self.list("safetyCodes").map { e in
            var entry = e
            let a = e["a"] as! [String: Any]
            let b = e["b"] as! [String: Any]
            entry["code"] = SafetyCodes.code((a["userId"] as! String, Self.keys[a["keyOf"] as! Int].publicKey.x963Representation),
                                             (b["userId"] as! String, Self.keys[b["keyOf"] as! Int].publicKey.x963Representation))
            return entry
        }
        out["writeFields"] = Self.list("writeFields").map { e in
            var entry = e
            let fields = Versions.writeFields(Self.data(e["backupKey"]), replacing: (e["replacing"] as? String).map { try! Base64.decode($0) }, e["userId"] as! String)
            entry["writeVerifier"] = fields.writeVerifier
            entry["writeProof"] = fields.writeProof ?? NSNull()
            return entry
        }
        let here = URL(filePath: #filePath).deletingLastPathComponent()
        let file = FileManager.default.temporaryDirectory.appending(path: "flux-dm-artifacts-\(UUID().uuidString).json")
        try JSONSerialization.data(withJSONObject: out).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let node = Process()
        node.executableURL = URL(filePath: "/usr/bin/env")
        node.arguments = ["node", here.appending(path: "../../../scripts/dm-vectors.mjs").standardized.path, "check", file.path,
                          here.appending(path: "Fixtures/dm/vectors.json").path]
        let pipe = Pipe()
        node.standardOutput = pipe
        node.standardError = pipe
        try node.run()
        let output = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        node.waitUntilExit()
        #expect(node.terminationStatus == 0, "\(output.split(separator: "\n").filter { $0.hasPrefix("FAIL") }.joined(separator: "\n"))")
        #expect(output.contains("ok "))
    }
}

/// A JSON reader that keeps an object's members in order, for checking JSText against
/// JSON.stringify's own output.
private struct OrderedJSON {
    let s: [UInt16]
    var i = 0

    init(_ s: [UInt16]) { self.s = s }

    struct Bad: Error {}

    mutating func value() throws -> JSText {
        switch s[i] {
        case 0x22: return .string(try string())
        case 0x5B:
            i += 1
            var items: [JSText] = []
            if s[i] == 0x5D { i += 1; return .array(items) }
            while true {
                items.append(try value())
                if s[i] == 0x2C { i += 1; continue }
                guard s[i] == 0x5D else { throw Bad() }
                i += 1
                return .array(items)
            }
        case 0x7B:
            i += 1
            var members: [(String, JSText)] = []
            if s[i] == 0x7D { i += 1; return .object(members) }
            while true {
                let key = try string()
                guard s[i] == 0x3A else { throw Bad() }
                i += 1
                members.append((key, try value()))
                if s[i] == 0x2C { i += 1; continue }
                guard s[i] == 0x7D else { throw Bad() }
                i += 1
                return .object(members)
            }
        case 0x74: i += 4; return .bool(true)
        case 0x66: i += 5; return .bool(false)
        case 0x6E: i += 4; return .null
        default:
            let start = i
            while i < s.count, "-0123456789.eE+".utf16.contains(s[i]) { i += 1 }
            guard let n = Int(String(decoding: s[start..<i], as: UTF16.self)) else { throw Bad() }
            return .int(n)
        }
    }

    mutating func string() throws -> String {
        guard s[i] == 0x22 else { throw Bad() }
        i += 1
        var out: [UInt16] = []
        while s[i] != 0x22 {
            if s[i] == 0x5C {
                i += 1
                switch s[i] {
                case 0x6E: out.append(0x0A)
                case 0x72: out.append(0x0D)
                case 0x74: out.append(0x09)
                case 0x62: out.append(0x08)
                case 0x66: out.append(0x0C)
                case 0x75:
                    out.append(UInt16(String(decoding: s[(i + 1)...(i + 4)], as: UTF16.self), radix: 16)!)
                    i += 4
                default: out.append(s[i])
                }
            } else {
                out.append(s[i])
            }
            i += 1
        }
        i += 1
        return String(decoding: out, as: UTF16.self)
    }
}
