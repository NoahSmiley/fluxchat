import Foundation

struct UploadedFile: Decodable {
    let id: String
}

enum FileAPI {
    static func upload(_ data: Data, filename: String, contentType: String) async throws -> UploadedFile {
        try await APIClient.shared.upload("/upload", file: data, filename: filename, contentType: contentType)
    }
}
