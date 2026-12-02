import Foundation

enum ChannelType: String, Decodable {
    case text
    case voice
    case game
    case category
}

struct Channel: Decodable, Identifiable {
    let id: String
    var name: String
    let type: ChannelType
    let parentId: String?
    let position: Int
}

struct VoiceParticipant: Decodable, Identifiable {
    let userId: String
    let username: String
    let drinkCount: Int

    var id: String { userId }
}
