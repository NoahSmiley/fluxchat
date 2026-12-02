import Foundation

struct Attachment: Decodable, Identifiable {
    let id: String
    let filename: String
    let contentType: String
    let size: Int

    var isImage: Bool { contentType.hasPrefix("image/") }

    /// The server looks files up by id; the name segment only keeps downloads named sensibly.
    var url: URL? {
        URL(string: "\(Config.apiBase)/files/\(id)/\(filename.percentEncodedComponent)")
    }
}
