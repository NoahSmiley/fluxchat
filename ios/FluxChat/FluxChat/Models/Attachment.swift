import Foundation

struct Attachment: Decodable, Identifiable {
    let id: String
    let filename: String
    let contentType: String
    let size: Int

    var fileURL: String {
        "\(Config.apiBase)/files/\(id)/\(filename)"
    }
}
