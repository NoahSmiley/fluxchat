import Foundation

enum APIError: LocalizedError {
    case unauthorized
    case forbidden
    case notFound
    case badRequest(String)
    case server(String)

    var errorDescription: String? {
        switch self {
        case .unauthorized: "Unauthorized"
        case .forbidden: "Forbidden"
        case .notFound: "Not found"
        case .badRequest(let message), .server(let message): message
        }
    }
}

/// JSON requests against `Config.apiBase`, authenticated with the stored session token.
final class APIClient: Sendable {
    static let shared = APIClient()

    private let session: URLSession

    private init() {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        session = URLSession(configuration: config)
    }

    func request<Response: Decodable>(
        _ method: String,
        _ path: String,
        body: (any Encodable)? = nil
    ) async throws -> Response {
        try JSONDecoder().decode(Response.self, from: try await send(method, path, body: body))
    }

    /// Like `request`, for endpoints whose response body the app does not need.
    @discardableResult
    func send(_ method: String, _ path: String, body: (any Encodable)? = nil) async throws -> Data {
        var request = try makeRequest(method, path)
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        return try await perform(request)
    }

    func upload<Response: Decodable>(
        _ path: String,
        file: Data,
        filename: String,
        contentType: String
    ) async throws -> Response {
        let boundary = UUID().uuidString
        var request = try makeRequest("POST", path)
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")

        var body = Data()
        body.append("--\(boundary)\r\n")
        body.append("Content-Disposition: form-data; name=\"file\"; filename=\"\(filename)\"\r\n")
        body.append("Content-Type: \(contentType)\r\n\r\n")
        body.append(file)
        body.append("\r\n--\(boundary)--\r\n")
        request.httpBody = body

        return try JSONDecoder().decode(Response.self, from: try await perform(request))
    }

    private func makeRequest(_ method: String, _ path: String) throws -> URLRequest {
        guard let url = URL(string: Config.apiBase + path) else { throw URLError(.badURL) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        if let token = KeychainStore.sessionToken {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func perform(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw APIError.server("Invalid response")
        }
        guard (200...299).contains(http.statusCode) else {
            let message = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
                ?? "Request failed with status \(http.statusCode)"
            switch http.statusCode {
            case 400: throw APIError.badRequest(message)
            case 401: throw APIError.unauthorized
            case 403: throw APIError.forbidden
            case 404: throw APIError.notFound
            default: throw APIError.server(message)
            }
        }
        return data
    }
}

private struct ErrorBody: Decodable {
    let error: String?
}

extension String {
    /// Percent-encodes everything outside RFC 3986's unreserved characters, so the string can
    /// stand alone as a path segment or query value ("a&b", "c++" and "+00:00" survive intact).
    var percentEncodedComponent: String {
        addingPercentEncoding(withAllowedCharacters: .rfc3986Unreserved) ?? self
    }
}

private extension CharacterSet {
    static let rfc3986Unreserved = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )
}

private extension Data {
    mutating func append(_ string: String) {
        append(Data(string.utf8))
    }
}
