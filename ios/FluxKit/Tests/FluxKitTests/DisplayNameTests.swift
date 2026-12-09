import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

@MainActor
@Suite struct DisplayNameTests {
    @Test func aNicknameShowsWhereTheServerGivesOne() async throws {
        let store = ChatStore(me: User(id: "me", username: "noah"), service: FakeService(), gateway: FakeGateway())
        await store.load()
        #expect(store.displayName(of: "maya") == "maya")
        let named = try JSONDecoder().decode(Member.self, from: Data(#"{"userId":"r","serverId":"s","role":"member","username":"rae","nickname":"Rae"}"#.utf8))
        #expect(named.displayName == "Rae")
        #expect(store.displayName(of: "nobody") == "Someone")
    }
}
