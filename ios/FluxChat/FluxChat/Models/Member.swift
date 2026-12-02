import Foundation

struct Member: Decodable, Identifiable {
    let userId: String
    var username: String
    var image: String?

    var id: String { userId }
}
