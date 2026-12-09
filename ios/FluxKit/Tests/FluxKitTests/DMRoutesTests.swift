import CryptoKit
import Foundation
import Testing
@testable import FluxProtocol

/// The DM key, password and DM routes as APIClient sends them, against what the desktop sends
/// (src/lib/api/dmKeys.ts, password.ts, index.ts) and the server reads (crates/server/src/routes):
/// each request's method, path, query, headers and JSON, and each answer read back, through a
/// stand-in for the network.
@Suite struct DMRoutesTests {
    let server = StubServer()

    // MARK: Keys

    @Test func publicKeys() async throws {
        server.answer(204, "")
        try await server.api.setPublicKey("a2V5")
        try server.expect("PUT", "/api/users/me/public-key", body: #"{"publicKey":"a2V5"}"#)

        server.answer(200, #"{"publicKey":null}"#)
        #expect(try await server.api.getPublicKey("u 1") == nil)
        try server.expect("GET", "/api/users/u%201/public-key")
        server.answer(200, #"{"publicKey":"a2V5"}"#)
        #expect(try await server.api.getPublicKey("u1") == "a2V5")

        server.answer(200, #"{"current":"a2V5","setUp":true,"keys":[{"publicKey":"a2V5"},{"publicKey":"b2xk"}]}"#)
        let history = try await server.api.getPublicKeys("u1")
        try server.expect("GET", "/api/users/u1/public-keys")
        #expect(history == PublicKeyHistory(current: "a2V5", setUp: true, keys: [.init(publicKey: "a2V5"), .init(publicKey: "b2xk")]))
    }

    @Test func theKeyBackup() async throws {
        server.answer(200, #"{"backup":null}"#)
        #expect(try await server.api.getKeyBackup(version: nil) == nil)
        try server.expect("GET", "/api/users/me/dm-key-backup")

        let stored = #"{"backup":{"version":3,"publicKey":"cA","sealedKey":"vault1.x","deviceKeys":{"d1":"s1"},"data":"ZA","createdAt":"t","writer":null,"signature":null}}"#
        server.answer(200, stored)
        let backup = try await server.api.getKeyBackup(version: 3)
        try server.expect("GET", "/api/users/me/dm-key-backup", query: "version=3")
        #expect(backup == KeyBackup(version: 3, publicKey: "cA", sealedKey: "vault1.x", deviceKeys: ["d1": "s1"], data: "ZA", createdAt: "t"))

        server.answer(200, #"{"versions":[{"version":2,"sealedKey":"vault1.y","createdAt":"t2"},{"version":1,"sealedKey":"r","createdAt":"t1"}]}"#)
        #expect(try await server.api.listKeyBackups().map(\.version) == [2, 1])
        try server.expect("GET", "/api/users/me/dm-key-backups")
    }

    /// A write with its grant in `x-flux-reauth`, its nil fields left out as the desktop leaves
    /// them out; without a grant, no header at all.
    @Test func writingAVersion() async throws {
        let write = KeyBackupWrite(expectedVersion: 2, publicKey: "cA", sealedKey: "vault1.x", deviceKeys: ["d1": "s1"], data: "ZA",
                                   pastPublicKeys: ["b2xk"], writer: "d1", signature: "c2ln", writeVerifier: "dg")
        server.answer(200, #"{"version":3,"createdAt":"t"}"#)
        #expect(try await server.api.putKeyBackup(write, grant: "g-1") == KeyBackupWritten(version: 3, createdAt: "t"))
        try server.expect("PUT", "/api/users/me/dm-key-backup", body: """
            {"expectedVersion":2,"publicKey":"cA","sealedKey":"vault1.x","deviceKeys":{"d1":"s1"},"data":"ZA",
             "pastPublicKeys":["b2xk"],"writer":"d1","signature":"c2ln","writeVerifier":"dg"}
            """)
        #expect(server.last?.header("x-flux-reauth") == "g-1")

        var removal = write
        removal.removeDevices = ["d2"]
        removal.signOutOthers = true
        removal.writeProof = "cHJvb2Y"
        removal.writer = nil
        removal.signature = nil
        server.answer(200, #"{"version":4}"#)
        #expect(try await server.api.putKeyBackup(removal, grant: nil) == KeyBackupWritten(version: 4, createdAt: nil))
        try server.expect("PUT", "/api/users/me/dm-key-backup", body: """
            {"expectedVersion":2,"publicKey":"cA","sealedKey":"vault1.x","deviceKeys":{"d1":"s1"},"data":"ZA","pastPublicKeys":["b2xk"],
             "removeDevices":["d2"],"signOutOthers":true,"writeVerifier":"dg","writeProof":"cHJvb2Y"}
            """)
        #expect(server.last?.header("x-flux-reauth") == nil)
    }

    /// The server's answer stays with the error: a 403 that wants an approval, a 409 naming the
    /// latest version, a refusal's reason.
    @Test func aRefusalKeepsTheServersAnswer() async throws {
        let write = KeyBackupWrite(expectedVersion: 0, publicKey: "cA", sealedKey: "s", deviceKeys: [:], data: "ZA",
                                   pastPublicKeys: [], writer: nil, signature: nil, writeVerifier: "dg")
        server.answer(403, #"{"error":"Confirm it's you first","reauth":true}"#)
        let approval = await #expect(throws: APIError.self) { try await server.api.putKeyBackup(write, grant: nil) }
        #expect(approval?.wantsApproval == true && approval?.kind == .forbidden)
        #expect(approval?.message == "Confirm it's you first" && approval?.localizedDescription == "Confirm it's you first")

        server.answer(409, #"{"error":"Another version was written","version":4}"#)
        let conflict = await #expect(throws: APIError.self) { try await server.api.putKeyBackup(write, grant: "g") }
        #expect(conflict?.kind == .conflict && conflict?.body?["version"] == .number(4) && conflict?.wantsApproval == false)

        server.answer(409, #"{"error":"Sign in on athion.me once","reason":"upgrade"}"#)
        let upgrade = await #expect(throws: APIError.self) { try await server.api.passwordLogin(login: "maya", authKey: "k") }
        #expect(upgrade?.reason == "upgrade" && upgrade?.status == 409)

        // Not JSON: no body, and the status speaks.
        server.answer(502, "Bad Gateway")
        let down = await #expect(throws: APIError.self) { try await server.api.listDevices() }
        #expect(down?.body == nil && down?.reason == nil && down?.message == "The server answered 502.")
    }

    @Test func whatAnErrorSaysOfItself() {
        let approval = APIError(status: 403, body: .object(["error": .string("No"), "reauth": .bool(true)]))
        #expect(approval.wantsApproval && approval.message == "No" && approval.reason == nil)
        #expect(!APIError(status: 403, body: .object(["reauth": .string("true")])).wantsApproval)
        #expect(!APIError(status: 401, body: .object(["reauth": .bool(true)])).wantsApproval)
        #expect(!APIError(status: 403, body: nil).wantsApproval)
        let busy = APIError(status: 429, body: .object(["error": .string("Too many"), "reason": .string("busy")]))
        #expect(busy.reason == "busy" && busy.kind == .server)
        #expect(APIError(status: 400, body: .object(["reason": .number(1)])).reason == nil)
        #expect(APIError(status: 404, body: .array([])).message == "The server answered 404.")
    }

    @Test func computersAndShares() async throws {
        server.answer(204, "")
        try await server.api.touchDevice("dev/1", claim: nil)
        try server.expect("PUT", "/api/users/me/dm-devices/dev%2F1", body: "{}")
        try await server.api.touchDevice("ZGV2", claim: DeviceClaim(signingKey: "c2s", proof: "cA"))
        try server.expect("PUT", "/api/users/me/dm-devices/ZGV2", body: #"{"signingKey":"c2s","proof":"cA"}"#)

        server.answer(200, #"[{"id":"ZGV2","createdAt":"t1","lastSeen":"t2"}]"#)
        #expect(try await server.api.listDevices() == [DeviceSeen(id: "ZGV2", createdAt: "t1", lastSeen: "t2")])
        try server.expect("GET", "/api/users/me/dm-devices")

        server.answer(204, "")
        try await server.api.shareKeys("dm1", data: "c2hhcmU")
        try server.expect("POST", "/api/dms/dm1/key-shares", body: #"{"data":"c2hhcmU"}"#)
        server.answer(200, #"{"items":[{"id":"s1","senderId":"u2","data":"c2hhcmU","createdAt":"t"}]}"#)
        #expect(try await server.api.getKeyShares("dm1") == [KeyShare(id: "s1", senderId: "u2", data: "c2hhcmU", createdAt: "t")])
        try server.expect("GET", "/api/dms/dm1/key-shares")
    }

    /// What a computer signs to claim the session: base64 (btoa's, padded) of SHA-256 of the token.
    @Test func theSessionsHash() async throws {
        #expect(try await server.api.sessionHash() == Data(SHA256.hash(data: Data("tok".utf8))).base64EncodedString())
        #expect(try await APIClient(baseURL: server.api.baseURL).sessionHash() == "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=")
        #expect(try await server.api.signedIn(as: "abc").sessionHash() == "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=")
        #expect(server.requests.isEmpty)
    }

    // MARK: The password

    /// The cost is read leniently: anything but argon2id's fields as whole numbers is nil, which
    /// Password.derive refuses.
    @Test func prelogin() async throws {
        server.answer(200, #"{"salt":"AAECAwQFBgcICQoLDA0ODw","kdf":{"alg":"argon2id","m":131072,"t":3,"p":1}}"#)
        let issued = try await server.api.passwordPrelogin("maya@example.com")
        try server.expect("POST", "/api/auth/password/prelogin", body: #"{"login":"maya@example.com"}"#)
        #expect(issued == Prelogin(salt: "AAECAwQFBgcICQoLDA0ODw", kdf: Password.issued))

        for kdf in [#"{"alg":"argon2id","m":"131072","t":3,"p":1}"#, #"{"alg":"argon2id","m":131072.5,"t":3,"p":1}"#,
                    #"{"alg":"argon2id","m":131072,"t":3}"#, #"{"m":131072,"t":3,"p":1}"#, #""argon2id""#, "null", "[]"] {
            server.answer(200, #"{"salt":"AAECAwQFBgcICQoLDA0ODw","kdf":\#(kdf)}"#)
            let answer = try await server.api.passwordPrelogin("maya")
            #expect(answer.kdf == nil, "\(kdf)")
            #expect(throws: Password.WeakKdf.self) { try Password.derive(password: "a long enough password", salt: answer.salt, kdf: answer.kdf) }
        }
        server.answer(200, #"{"salt":7}"#)
        let odd = try await server.api.passwordPrelogin("maya")
        #expect(odd == Prelogin(salt: "", kdf: nil))
        // A cost the server sent that is a cost, but a weak one, is read as it is and refused by derive.
        server.answer(200, #"{"salt":"AAECAwQFBgcICQoLDA0ODw","kdf":{"alg":"argon2id","m":8192,"t":1,"p":1}}"#)
        let weak = try await server.api.passwordPrelogin("maya")
        #expect(weak.kdf == Password.Kdf(alg: "argon2id", m: 8192, t: 1, p: 1))
        #expect(throws: Password.WeakKdf.self) { try Password.derive(password: "a long enough password", salt: weak.salt, kdf: weak.kdf) }
    }

    @Test func signingInAndConfirming() async throws {
        server.answer(200, #"{"user":{"id":"u1","username":"maya","email":"maya@example.com","image":null},"token":"tok2","vault":{"dmVault":null,"epoch":0}}"#)
        let signedIn = try await server.api.passwordLogin(login: "maya", authKey: "YXV0aA")
        try server.expect("POST", "/api/auth/password/login", body: #"{"login":"maya","authKey":"YXV0aA"}"#)
        #expect(signedIn == PasswordSignIn(user: User(id: "u1", username: "maya", email: "maya@example.com"), token: "tok2",
                                           vault: DmVault(dmVault: nil, epoch: 0)))

        server.answer(200, #"{"vault":{"dmVault":"v1.aXY.c2VhbGVk","epoch":2}}"#)
        let plain = try await server.api.passwordConfirm(authKey: "YXV0aA", binding: nil)
        try server.expect("POST", "/api/auth/password/confirm", body: #"{"authKey":"YXV0aA"}"#)
        #expect(plain == PasswordConfirmed(vault: DmVault(dmVault: "v1.aXY.c2VhbGVk", epoch: 2), grant: nil))

        server.answer(200, #"{"vault":{"dmVault":"v1.aXY.c2VhbGVk","epoch":2},"grant":"g-2"}"#)
        let removal = try await server.api.passwordConfirm(authKey: "YXV0aA", binding: KeyChange(action: .remove, deviceId: "ZGV2", keyId: "a2lk"))
        try server.expect("POST", "/api/auth/password/confirm",
                          body: #"{"authKey":"YXV0aA","binding":{"action":"remove","deviceId":"ZGV2","keyId":"a2lk"}}"#)
        #expect(removal.grant == "g-2")
        _ = try await server.api.passwordConfirm(authKey: "YXV0aA", binding: KeyChange(action: .startOver, keyId: "a2lk"))
        try server.expect("POST", "/api/auth/password/confirm", body: #"{"authKey":"YXV0aA","binding":{"action":"start-over","keyId":"a2lk"}}"#)
    }

    @Test func theVaultAndAPasswordChange() async throws {
        server.answer(200, #"{"epoch":3}"#)
        #expect(try await server.api.passwordVault(authKey: "YQ", dmVault: "v1.a.b", epoch: 3) == 3)
        try server.expect("POST", "/api/auth/password/vault", body: #"{"authKey":"YQ","dmVault":"v1.a.b","epoch":3}"#)
        #expect(try await server.api.passwordVaultReplace(authKey: "YQ", dmVault: "v1.c.d", current: "v1.a.b") == 3)
        try server.expect("POST", "/api/auth/password/vault-replace", body: #"{"authKey":"YQ","dmVault":"v1.c.d","current":"v1.a.b"}"#)

        server.answer(200, #"{"epoch":4,"vault":false}"#)
        #expect(try await server.api.passwordVaultStatus() == VaultStatus(epoch: 4, vault: false))
        try server.expect("GET", "/api/auth/password/vault-status")

        server.answer(200, #"{"epoch":5}"#)
        let salt = Password.newSalt()
        #expect(try await server.api.passwordChange(oldAuthKey: "b2xk", salt: salt, kdf: Password.issued, authKey: "bmV3") == 5)
        try server.expect("POST", "/api/auth/password/change",
                          body: #"{"oldAuthKey":"b2xk","salt":"\#(salt)","kdf":{"alg":"argon2id","m":131072,"t":3,"p":1},"authKey":"bmV3"}"#)

        server.answer(200, #"{"status":"complete","grant":"g-3"}"#)
        #expect(try await server.api.testReauth(KeyChange(action: .setup, keyId: "a2lk")) == "g-3")
        try server.expect("POST", "/api/auth/test-reauth", body: #"{"action":"setup","keyId":"a2lk"}"#)
    }

    // MARK: Conversations

    @Test func conversations() async throws {
        server.answer(200, #"{"id":"dm1","otherUser":{"id":"u2","username":"tim","image":null},"createdAt":"t"}"#)
        let made = try await server.api.createDirectConversation(with: "u2")
        try server.expect("POST", "/api/dms", body: #"{"userId":"u2"}"#)
        #expect(made == DirectConversation(id: "dm1", otherUser: .init(id: "u2", username: "tim"), createdAt: "t"))

        let page = #"{"items":[{"id":"m1","dmChannelId":"dm1","senderId":"u2","ciphertext":"djI6","mlsEpoch":1,"createdAt":"t","fromOldApp":true}],"cursor":"t","hasMore":true}"#
        server.answer(200, page)
        let older = try await server.api.directMessages(in: "dm1", before: "2026-12-07T12:00:15.000000+00:00")
        // The time's "+" goes as %2B, or the server would read a space.
        try server.expect("GET", "/api/dms/dm1/messages", query: "cursor=2026-12-07T12:00:15.000000%2B00:00")
        #expect(older.cursor == "t" && older.hasMore && older.items.first?.fromOldApp == true)
        _ = try await server.api.directMessages(in: "dm1", before: nil)
        try server.expect("GET", "/api/dms/dm1/messages")
        _ = try await server.api.directMessages(in: "dm1", before: "")
        try server.expect("GET", "/api/dms/dm1/messages")
        _ = try await server.api.directMessages(in: "dm1")
        try server.expect("GET", "/api/dms/dm1/messages")

        server.answer(200, #"{"items":[{"id":"m1","dmChannelId":"dm1","senderId":"u2","ciphertext":"djI6","mlsEpoch":1,"createdAt":"t"}]}"#)
        let searchable = try await server.api.directMessagesToSearch(in: "dm1")
        try server.expect("GET", "/api/dms/dm1/messages/search")
        #expect(searchable == [DirectMessage(id: "m1", dmChannelId: "dm1", senderId: "u2", ciphertext: "djI6", mlsEpoch: 1, createdAt: "t")])
    }
}

/// A server of canned answers on a host of its own, so suites run side by side: each request is
/// recorded, and answered with the latest answer set.
final class StubServer: @unchecked Sendable {
    struct Request: Sendable {
        let method: String
        let url: URL
        let headers: [String: String]
        let body: Data?

        func header(_ name: String) -> String? {
            headers.first { $0.key.lowercased() == name.lowercased() }?.value
        }
    }

    let host = "stub-\(UUID().uuidString.lowercased()).test"
    let api: APIClient
    private let lock = NSLock()
    private var reply: (status: Int, body: String) = (404, "")
    private var seen: [Request] = []

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        api = APIClient(baseURL: URL(string: "http://\(host)")!, token: "tok", session: URLSession(configuration: configuration))
        StubProtocol.register(self)
    }

    deinit { StubProtocol.unregister(host) }

    func answer(_ status: Int, _ body: String) {
        lock.withLock { reply = (status, body) }
    }

    var requests: [Request] { lock.withLock { seen } }
    var last: Request? { requests.last }

    func take(_ request: Request) -> (status: Int, body: String) {
        lock.withLock {
            seen.append(request)
            return reply
        }
    }

    /// The last request was this one: its JSON body equal to `body`'s (key order aside), or none.
    func expect(_ method: String, _ path: String, query: String? = nil, body: String? = nil,
                sourceLocation: SourceLocation = #_sourceLocation) throws {
        let request = try #require(last, sourceLocation: sourceLocation)
        let parts = try #require(URLComponents(url: request.url, resolvingAgainstBaseURL: false), sourceLocation: sourceLocation)
        #expect(request.method == method, sourceLocation: sourceLocation)
        #expect(parts.percentEncodedPath == path, sourceLocation: sourceLocation)
        #expect(parts.percentEncodedQuery == query, sourceLocation: sourceLocation)
        #expect(request.header("Authorization") == "Bearer tok", sourceLocation: sourceLocation)
        if let body {
            let sent = try JSONDecoder().decode(JSONValue.self, from: try #require(request.body, sourceLocation: sourceLocation))
            #expect(sent == (try JSONDecoder().decode(JSONValue.self, from: Data(body.utf8))), sourceLocation: sourceLocation)
            #expect(request.header("Content-Type") == "application/json", sourceLocation: sourceLocation)
        } else {
            #expect(request.body == nil || request.body?.isEmpty == true, sourceLocation: sourceLocation)
        }
    }
}

final class StubProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var servers: [String: StubServer] = [:]

    static func register(_ server: StubServer) {
        lock.withLock { servers[server.host] = server }
    }

    static func unregister(_ host: String) {
        lock.withLock { servers[host] = nil }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let server = Self.lock.withLock({ Self.servers[url.host() ?? ""] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        // URLSession hands a request's body to a protocol as a stream.
        var body = request.httpBody
        if body == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(buffer, count: count)
            }
            stream.close()
            body = data
        }
        let reply = server.take(.init(method: request.httpMethod ?? "GET", url: url, headers: request.allHTTPHeaderFields ?? [:], body: body))
        let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(reply.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
