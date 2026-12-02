import Foundation

enum ServerAPI {
    static func getServers() async throws -> [Server] {
        try await APIClient.shared.request("GET", "/servers")
    }

    static func getChannels(serverId: String) async throws -> [Channel] {
        try await APIClient.shared.request("GET", "/servers/\(serverId)/channels")
    }

    static func getMembers(serverId: String) async throws -> [Member] {
        try await APIClient.shared.request("GET", "/servers/\(serverId)/members")
    }
}
