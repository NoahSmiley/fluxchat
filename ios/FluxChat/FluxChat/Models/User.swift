import Foundation

struct User: Decodable, Identifiable {
    let id: String
    let username: String
    let email: String
    let image: String?
}

struct SessionResponse: Decodable {
    let user: User?
}
