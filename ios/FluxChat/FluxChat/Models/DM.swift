import Foundation

struct DMChannel: Decodable, Identifiable {
    let id: String
    let otherUser: DMUser
}

struct DMUser: Decodable {
    let id: String
    let username: String
    let image: String?
}

struct DMMessage: Decodable, Identifiable {
    let id: String
    let dmChannelId: String
    let senderId: String
    let ciphertext: String
    let mlsEpoch: Int
    let createdAt: String
}
